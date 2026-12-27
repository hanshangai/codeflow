import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createClientRuntime } from "../src/clientRuntime.js";
import type { ProcessIdentity } from "../src/windowsProcessIdentity.js";

/** 分别驱动exit和close，暴露直接child尚未收口的真实事件窗口。 */
class ControlledChild extends EventEmitter {
  sent: unknown[] = [];
  constructor(autoSpawn = true) { super(); if (autoSpawn) queueMicrotask(() => this.emit("spawn")); }
  /** 只确认IPC发送，由测试明确交还进程终止和资源关闭事实。 */
  send(message: unknown, callback: (error: Error | null) => void): boolean {
    this.sent.push(message); callback(null); return true;
  }
}

/** 临时目录跟随本轮D盘TEMP，清理前确保可控child已完成close。 */
async function fixture(t: TestContext) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cf-client-close-"));
  const child = new ControlledChild();
  const runtime = createClientRuntime({ entry: "fixture.cjs", dataDir, spawn: () => child });
  await runtime.start();
  t.after(async () => { child.emit("close", 0, null); await fs.rm(dataDir, { recursive: true }); });
  return { child, runtime, dataDir };
}

test("drain retains the child owner until close and rejects a successor after exit", async t => {
  const f = await fixture(t);
  let settled = false;
  const draining = f.runtime.drain(1000).then(() => { settled = true; });
  f.child.emit("exit", 0, null);
  await new Promise(setImmediate);
  assert.equal(settled, false, "exit cannot confirm closed stdio and IPC resources");
  await assert.rejects(f.runtime.start(), /CLIENT_RUNTIME_ALREADY_RUNNING/u);
  f.child.emit("close", 0, null);
  await draining;
  assert.equal(f.runtime.snapshot().status, "stopped");
});

test("a crashed Client cannot hand off while its worker is still alive after close", { timeout: 25_000 }, async t => {
  t.mock.property(process, "env", { ...process.env, CODEFLOWAI_LOG_LEVEL: "debug" });
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cf-client-orphan-"));
  const entry = path.join(dataDir, "client.cjs");
  let workerPid: number | undefined;
  t.after(async () => {
    if (workerPid) process.kill(workerPid);
    await fs.rm(dataDir, { recursive: true });
  });
  await fs.writeFile(entry, [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' });",
    "worker.once('spawn', () => { fs.writeFileSync('worker.pid', String(worker.pid)); setTimeout(() => process.exit(7), process.platform === 'win32' ? 0 : 1100); });",
  ].join('\n'));
  let exited!: () => void;
  const exit = new Promise<void>(resolve => { exited = resolve; });
  const runtime = createClientRuntime({ entry, dataDir, onExit: exited });
  await runtime.start();
  await exit;
  workerPid = Number(await fs.readFile(path.join(dataDir, "worker.pid"), "utf8"));
  assert.ok(Number.isSafeInteger(workerPid) && workerPid > 0);
  assert.equal(process.kill(workerPid, 0), true);
  await assert.rejects(runtime.drain(1_000), { code: "CLIENT_EXIT_TREE_UNCONFIRMED", retryable: false });
  await assert.rejects(runtime.start(), /CLIENT_EXIT_TREE_UNCONFIRMED/u);
  await runtime.drain(1_000, { force: true, allowClosedFailure: () => true });
  workerPid = undefined;
  const lines = (await fs.readFile(path.join(dataDir, "logs", "desktop-errors.jsonl"), "utf8")).trim().split("\n");
  const checks = lines.map(line => JSON.parse(line)).filter(record => record.event === "desktop_client_exit_tree");
  assert.deepEqual(checks.map(record => record.phase), ["checking", "failed", "checking", "confirmed"]);
  assert.ok(checks.every(record => record.level === "debug" && record.requestId === runtime.snapshot().requestId));
  assert.equal(checks[1]?.failureCode, "CLIENT_EXIT_TREE_REMAINS");
});

test("Windows 重新强退能清理首轮快照后的后代，避开复用 PID 的进程", { skip: process.platform !== "win32" }, async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cf-client-late-descendant-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  let clock = 10_000;
  t.mock.method(Date, "now", () => clock);
  const identity = (pid: number, parentPid: number, created: number): ProcessIdentity =>
    ({ pid, parentPid, created, executable: "C:/fixture.exe", commandLine: "fixture" });
  const child = Object.assign(new ControlledChild(), { pid: 4500 });
  const worker = identity(4501, child.pid, 10_010);
  const late = identity(4502, worker.pid, 10_035);
  const reused = identity(worker.pid, 4509, 10_045);
  const unrelated = identity(4503, reused.pid, 10_050);
  const stops: ProcessIdentity[] = [];
  let rows = [worker];
  const runtime = createClientRuntime({ entry: "fixture.cjs", dataDir, spawn: () => child, exitedWindowsProcesses: {
    snapshot: async () => rows,
    stop: async target => {
      stops.push(target);
      if (target === worker) {
        rows = [late, reused, unrelated];
        clock = 10_060;
        return 10_040;
      }
      assert.equal(target, late);
      rows = [reused, unrelated];
      return 10_060;
    },
  } });
  await runtime.start();
  clock = 10_020;
  child.emit("exit", 7, null);
  child.emit("close", 7, null);
  const options = { force: true, allowClosedFailure: () => true };
  await assert.rejects(runtime.drain(1, options), { code: "CLIENT_EXIT_TREE_UNCONFIRMED", retryable: false });
  await assert.rejects(runtime.start(), /CLIENT_EXIT_TREE_UNCONFIRMED/u);
  await runtime.drain(1, options);
  assert.deepEqual(stops, [worker, late]);
  assert.deepEqual(rows, [reused, unrelated]);
});

test("Client 在强退请求发出后自行退出仍须复查后代", async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cf-client-raced-stop-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const child = Object.assign(new ControlledChild(), { pid: 4500 });
  const runtime = createClientRuntime({ entry: "fixture.cjs", dataDir, spawn: () => child,
    forceKill: async () => {
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
      throw Object.assign(new Error("CLIENT_FORCE_PROCESS_GONE"), { code: "ESRCH" });
    },
    confirmExitedTree: async pid => {
      assert.equal(pid, child.pid);
      throw Object.assign(new Error("CLIENT_EXIT_TREE_REMAINS"), { code: "CLIENT_EXIT_TREE_REMAINS" });
    },
  });
  await runtime.start();
  await assert.rejects(runtime.drain(1, { force: true }), { code: "CLIENT_EXIT_TREE_UNCONFIRMED", retryable: false });
  await assert.rejects(runtime.start(), /CLIENT_EXIT_TREE_UNCONFIRMED/u);
});

test("drain called after exit only waits for the original close without sending shutdown", async t => {
  const f = await fixture(t);
  f.child.emit("exit", 0, null);
  let settled = false;
  const draining = f.runtime.drain(1000).then(() => { settled = true; });
  await new Promise(setImmediate);
  assert.equal(settled, false);
  assert.equal(f.child.sent.length, 0);
  f.child.emit("close", 0, null);
  await draining;
});

test("Client 收尾失败立即返回具体阶段，升级重试仍拒绝异常退出", async t => {
  const f = await fixture(t);
  const requestId = f.runtime.snapshot().requestId;
  const failed = assert.rejects(f.runtime.drain(), {
    code: "CLIENT_SHUTDOWN_CLEANUP_FAILED", phase: "thread-sessions-drain",
  });
  f.child.emit("message", { t: "desktop.shutdown.failed", requestId, phase: "thread-sessions-drain" });
  await failed;
  f.child.emit("exit", 1, null);
  f.child.emit("close", 1, null);
  await assert.rejects(f.runtime.drain(), /CLIENT_EXIT_1|CLIENT_SHUTDOWN_CLEANUP_FAILED/u);
  await assert.rejects(f.runtime.drain(), /CLIENT_SHUTDOWN_CLEANUP_FAILED/u);
});

test("普通退出重试可关闭已经退出的 Client，保留异常事实", async t => {
  const f = await fixture(t);
  f.child.emit("exit", 1, null);
  f.child.emit("close", 1, null);
  await f.runtime.drain(undefined, { force: false, allowClosedFailure: () => true });
  assert.equal(f.runtime.snapshot().errorCode, "CLIENT_EXIT_1");
  assert.equal(f.child.sent.length, 0);
});

test("close timeout retains ownership so a later drain can finish the same child", async t => {
  const f = await fixture(t);
  f.child.emit("exit", 0, null);
  await assert.rejects(f.runtime.drain(15), /CLIENT_DRAIN_TIMEOUT/u);
  await assert.rejects(f.runtime.start(), /CLIENT_RUNTIME_ALREADY_RUNNING/u);
  assert.equal(f.child.sent.length, 0);
  f.child.emit("close", 0, null);
  await f.runtime.drain(100);
  assert.equal(f.runtime.snapshot().status, "failed");
});

test("a later clean exit and close cannot erase an already observed drain failure", async t => {
  const f = await fixture(t);
  await assert.rejects(f.runtime.drain(15), /CLIENT_DRAIN_TIMEOUT/u);
  f.child.emit("exit", 0, null);
  f.child.emit("close", 0, null);
  await f.runtime.drain();
  assert.equal(f.runtime.snapshot().status, "failed");
  assert.equal(f.runtime.snapshot().errorCode, "CLIENT_DRAIN_TIMEOUT");
});

test("nonzero exit remains a failure but drain waits for close before returning it", async t => {
  const f = await fixture(t);
  let outcome: unknown;
  const draining = f.runtime.drain(1000).then(() => { outcome = "success"; return "success"; }, error => { outcome = error; return error as unknown; });
  f.child.emit("exit", 7, null);
  await new Promise(setImmediate);
  assert.equal(outcome, undefined);
  f.child.emit("close", 7, null);
  const result = await draining;
  assert.ok(result instanceof Error);
  assert.match(result.message, /CLIENT_EXIT_7/u);
});

test("close timeout preserves a nonzero exit observed while drain was already waiting", async t => {
  const f = await fixture(t);
  const observed = assert.rejects(f.runtime.drain(15), error => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.errors.some(value => value instanceof Error && value.message === "CLIENT_EXIT_7"));
    assert.ok(error.errors.some(value => value instanceof Error && value.message === "CLIENT_DRAIN_TIMEOUT"));
    return true;
  });
  f.child.emit("exit", 7, null);
  await observed;
  f.child.emit("close", 7, null);
  await f.runtime.drain();
});

test("an undefined process error remains an explicit original cause through close", async t => {
  const f = await fixture(t);
  const observed = assert.rejects(f.runtime.drain(1000), error => {
    assert.ok(error instanceof Error);
    assert.equal(Object.hasOwn(error, "cause"), true);
    assert.equal(error.cause, undefined);
    return true;
  });
  f.child.emit("error", undefined);
  f.child.emit("exit", 0, null);
  f.child.emit("close", 0, null);
  await observed;
});

test("a thrown undefined shutdown send failure keeps its cause and pending close owner", async t => {
  const f = await fixture(t);
  f.child.send = () => { throw undefined; };
  await assert.rejects(f.runtime.drain(1000), error => {
    assert.ok(error instanceof Error);
    assert.equal(Object.hasOwn(error, "cause"), true);
    assert.equal(error.cause, undefined);
    return true;
  });
  await assert.rejects(f.runtime.start(), /CLIENT_RUNTIME_ALREADY_RUNNING/u);
  f.child.emit("exit", 0, null);
  f.child.emit("close", 0, null);
  await f.runtime.drain();
});

test("an error between exit and close preserves the original exit failure", async t => {
  const f = await fixture(t), cause = Object.assign(new Error("close boundary failed"), { code: "EIO" });
  const draining = f.runtime.drain(1000);
  const observed = assert.rejects(draining, error => {
    const values: unknown[] = [];
    /** 原始异常身份与退出码都必须保留，不能被后到错误覆盖。 */
    const collect = (value: unknown): void => { values.push(value); if (value instanceof AggregateError) value.errors.forEach(collect); if (value instanceof Error && Object.hasOwn(value, "cause")) collect(value.cause); };
    collect(error);
    assert.ok(values.includes(cause));
    assert.ok(values.some(value => value instanceof Error && value.message === "CLIENT_EXIT_7"));
    return true;
  });
  f.child.emit("exit", 7, null);
  f.child.emit("error", cause);
  f.child.emit("close", 7, null);
  await observed;
});

test("shutdown delivery failure remains alongside exit failure when the same child closes during drain", async t => {
  const f = await fixture(t);
  let finishShutdown!: (error: Error | null) => void;
  f.child.send = (message, callback) => {
    assert.equal((message as { t: string }).t, "desktop.shutdown");
    finishShutdown = callback;
    return true;
  };
  const shutdownFailure = Object.assign(new Error("SHUTDOWN_DELIVERY_FAILED"), { code: "EPIPE" });
  const outcome = f.runtime.drain(1000).then(() => undefined, error => error as unknown);
  assert.equal(typeof finishShutdown, "function");
  f.child.emit("exit", 7, null);
  f.child.emit("close", 7, null);
  finishShutdown(shutdownFailure);
  const values: unknown[] = [];
  /** 同一异常对象只交还一次，退出主因和关闭请求投递副因都不能丢。 */
  const collect = (value: unknown): void => { values.push(value); if (value instanceof AggregateError) value.errors.forEach(collect); };
  collect(await outcome);
  assert.equal(values.filter(value => value === shutdownFailure).length, 1);
  assert.equal(values.filter(value => value instanceof Error && value.message === "CLIENT_EXIT_7").length, 1);
  await f.runtime.drain();
});

test("drain does not duplicate a shutdown cause already contained in its failure aggregate", async t => {
  const f = await fixture(t);
  let finishShutdown!: (error: Error | null) => void;
  f.child.send = (message, callback) => {
    assert.equal((message as { t: string }).t, "desktop.shutdown");
    finishShutdown = callback; return true;
  };
  const shutdownFailure = Object.assign(new Error("SHUTDOWN_DELIVERY_FAILED"), { code: "EPIPE" });
  const outcome = f.runtime.drain(1000).then(() => undefined, error => error as unknown);
  finishShutdown(shutdownFailure);
  const values: unknown[] = [];
  /** 展开聚合只计实际原异常身份，防止catch重复包入同一失败。 */
  const collect = (value: unknown): void => { values.push(value); if (value instanceof AggregateError) value.errors.forEach(collect); };
  collect(await outcome);
  assert.equal(values.filter(value => value === shutdownFailure).length, 1);
  f.child.emit("exit", 0, null);
  f.child.emit("close", 0, null);
  await f.runtime.drain();
});

test("exit immediately rejects pending API work and revokes events while close is pending", async t => {
  const f = await fixture(t), received: unknown[] = [];
  const requestId = f.runtime.snapshot().requestId;
  f.child.emit("message", { t: "desktop.ready", requestId, health: { protocolVersion: 1, clientVersion: "1", dbSchemaVersion: 1, database: "ready" } });
  f.runtime.onEvent(event => received.push(event));
  const response = assert.rejects(f.runtime.request({ method: "workspaces.list" }), /DESKTOP_API_CLIENT_EXIT/u);
  f.child.emit("exit", 0, null);
  await response;
  const before = f.child.sent.length;
  f.child.emit("message", { t: "desktop.event", requestId, event: { t: "thread.queue.changed", workspaceId: "w", threadId: "t", reason: "paused" } });
  f.child.emit("message", { t: "desktop.orchAsset.trust.req", requestId, id: "late" });
  assert.deepEqual(received, []);
  assert.equal(f.child.sent.length, before);
  await assert.rejects(f.runtime.request({ method: "workspaces.list" }), /CLIENT_NOT_READY/u);
  f.child.emit("close", 0, null);
});

test("spawn failure keeps its resource owner until the subsequent close", { timeout: 2000 }, async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cf-client-close-spawn-"));
  const child = new ControlledChild(false), cause = Object.assign(new Error("spawn rejected"), { code: "ENOENT" });
  const runtime = createClientRuntime({ entry: "fixture.cjs", dataDir, spawn: () => {
    queueMicrotask(() => child.emit("error", cause)); return child;
  } });
  t.after(async () => { child.emit("close", -1, null); await fs.rm(dataDir, { recursive: true }); });
  await assert.rejects(runtime.start(), error => error === cause);
  await assert.rejects(runtime.start(), /CLIENT_RUNTIME_ALREADY_RUNNING/u);
  const draining = runtime.drain(1000);
  assert.equal(child.sent.length, 0);
  child.emit("close", -1, null);
  await draining;
});

/** 真实Windows探针按PID读取创建时间、路径与命令，不按名称清理其他进程。 */
function readProcessIdentity(pid: number): unknown {
  if (process.platform !== "win32") return { pid };
  const script = `$ErrorActionPreference='Stop';[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}';if(!$p){'null'}else{[pscustomobject]@{pid=[int]$p.ProcessId;createdAt=$p.CreationDate.ToUniversalTime().ToString('o');executable=$p.ExecutablePath;commandLine=$p.CommandLine}|ConvertTo-Json -Compress}`;
  return JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, encoding: "utf8", timeout: 15000 }));
}

for (const exitCode of [0, 7]) {
  test(`real child retains IPC cleanup until close and reports exit code ${exitCode}`, { timeout: 30000 }, async t => {
    const evidence = process.env.CF_CLOSE_EVIDENCE_ROOT ?? os.tmpdir();
    await fs.mkdir(evidence, { recursive: true });
    const dataDir = await fs.mkdtemp(path.join(evidence, "cf-client-close-real-"));
    const entry = path.join(dataDir, "fixture.cjs");
    await fs.writeFile(entry, `process.on("message", message => { if (message.t === "desktop.shutdown" && message.requestId === process.env.CODEFLOWAI_DESKTOP_REQUEST_ID) process.exit(${exitCode}); });
process.send({ t: "desktop.ready", requestId: process.env.CODEFLOWAI_DESKTOP_REQUEST_ID, health: { protocolVersion: 1, clientVersion: "1", dbSchemaVersion: 1, database: "ready" } });
`, "utf8");
    const events: Array<{ event: string; at: number; code?: number | null }> = [];
    let child!: ChildProcess;
    let identity: unknown;
    let resolveClosed!: () => void;
    const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
    const runtime = createClientRuntime({ entry, dataDir, spawn(file, args, options) {
      child = spawn(file, args, options);
      child.once("spawn", () => { identity = readProcessIdentity(child.pid!); events.push({ event: "spawn", at: performance.now() }); });
      child.once("exit", code => events.push({ event: "exit", at: performance.now(), code }));
      child.once("close", code => { events.push({ event: "close", at: performance.now(), code }); resolveClosed(); });
      return child;
    } });
    t.after(async () => {
      await runtime.drain(5000);
      await closed;
      const after = process.platform === "win32" ? readProcessIdentity(child.pid!) : null;
      assert.equal(after, null);
      await fs.writeFile(path.join(dataDir, "result.json"), JSON.stringify({ identity, events, snapshot: runtime.snapshot(), owned: 0 }, null, 2) + "\n", { flag: "wx" });
    });
    await runtime.start();
    await runtime.waitReady(10000);
    if (exitCode === 0) await runtime.drain(5000);
    else await assert.rejects(runtime.drain(5000), /CLIENT_EXIT_7/u);
    events.push({ event: "drain-returned", at: performance.now() });
    assert.deepEqual(events.map(event => event.event), ["spawn", "exit", "close", "drain-returned"]);
    assert.equal(events[1]!.code, exitCode);
    assert.equal(events[2]!.code, exitCode);
    assert.equal(runtime.snapshot().pid, null);
    assert.equal(runtime.snapshot().status, exitCode === 0 ? "stopped" : "failed");
  });
}
