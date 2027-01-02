import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import type { ConversationEventInput, ManagedServiceSnapshot, RawEngineEventInput } from "@codeflowai/shared";
import { ClaudeThreadSession } from "../src/engines/claude/claudeThreadSession.js";
import { initializeLocalEngineModelCatalog, resetEngineModelCatalogRuntimeForTest } from "../src/engines/engineModelCatalogRuntime.js";
import { createLocalEventPipeline } from "../src/runtime/localEventPersistence.js";
import { logger } from "../src/logger.js";

let nextFakePid = 12345;
const fakeChildren = new Map<number, FakeClaudeChild>();

class FakeClaudeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  readonly pid = nextFakePid++;
  killed = false;
  exitCode: number | null = null;
  closed = false;

  /** 模拟 stdio 已结束的 child close，不启动任何外部程序。 */
  close(code = 0, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }

  /** 中断异步交还 close；已退出的进程拒绝重复信号，与真实 child 一致。 */
  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.closed) return false;
    this.killed = true;
    setImmediate(() => this.close(0, signal));
    return true;
  }
}

/** 生成可直接映射 reasoning 的一组合法 stdout 行及最终 result。 */
function output(count = 6): string {
  return [...Array.from({ length: count }, (_, index) => JSON.stringify({ type: "stream_event", event: {
    type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: String(index) },
  } })), JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", uuid: "result-1" })].join("\n") + "\n";
}

/** 先让真实readline收到EOF尾行；child close不能先于stdio的end事实。 */
async function endWithEofTail(child: FakeClaudeChild): Promise<void> {
  const ended = new Promise<void>(resolve => child.stdout.once("end", resolve));
  child.stdout.end(output().trimEnd());
  await ended;
}

/** 只替换 provider 子进程；保留实际 session、stream processor 和退出状态流转。 */
async function fixture(t: TestContext, hooks: {
  raw?: (event: RawEngineEventInput) => void;
  conversation?: (event: ConversationEventInput) => void;
  startupTimeoutMs?: number;
  treeExitCode?: number;
  providerChildren?: FakeClaudeChild[];
  processSnapshots?: Array<Array<{ pid: number; parentPid: number; created: number }> | Error>;
  processSnapshotDurationMs?: number;
  flush?: () => Promise<void>;
  waitForEventCapacity?: () => Promise<void> | undefined;
  withLegacyDatabase?: <T>(requestId: string, operation: () => T) => Promise<T>;
  onSessionId?: () => void;
  threadId?: string;
  monitorNativeBackgroundTasks?: boolean;
  onEngineProcessSnapshot?: (snapshot: ManagedServiceSnapshot) => void;
  subscribeManagedTaskActivity?: (listener: (running: boolean) => void) => () => void;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cf-claude-stdout-"));
  resetEngineModelCatalogRuntimeForTest();
  initializeLocalEngineModelCatalog();
  const child = new FakeClaudeChild();
  const providerChildren = [child, ...(hooks.providerChildren ?? [])];
  for (const providerChild of providerChildren) fakeChildren.set(providerChild.pid, providerChild);
  let providerSpawnCount = 0;
  let treeStops = 0;
  const previousSpawn = childProcess.spawn;
  t.mock.method(childProcess, "spawn", (command: string, args: readonly string[], options?: childProcess.SpawnOptions) => {
    if (path.basename(command).toLowerCase() !== "taskkill.exe") {
      return (providerChildren[providerSpawnCount++] ?? child) as unknown as childProcess.ChildProcess;
    }
    if (args[1] !== String(child.pid)) return previousSpawn(command, args, options);
    assert.deepEqual(args, ["/PID", String(child.pid), "/T", "/F"]);
    treeStops++;
    const helper = new EventEmitter();
    setImmediate(() => {
      if (hooks.treeExitCode === 255) {
        helper.emit("close", 255);
        setImmediate(() => child.close(1));
      } else { child.close(1); helper.emit("close", hooks.treeExitCode ?? 0); }
    });
    return helper as childProcess.ChildProcess;
  });
  const processSnapshots = hooks.processSnapshots;
  if (process.platform === "win32") {
    t.mock.method(childProcess, "execFile", (command: string, _args: unknown, options: { timeout: number },
      callback: (error: Error | null, stdout: string) => void) => {
      assert.equal(command, "powershell.exe");
      const rows = processSnapshots ? processSnapshots.shift() : [
        { pid: 1, parentPid: 0, created: 1 },
        ...[...fakeChildren.values()].filter(item => !item.closed).map(item => ({ pid: item.pid, parentPid: process.pid, created: 1 })),
      ];
      assert.ok(rows, "只读取预期的进程快照");
      if ((hooks.processSnapshotDurationMs ?? 0) > options.timeout) {
        setImmediate(() => callback(Object.assign(new Error("fixture process query timed out"), { killed: true, signal: "SIGTERM" }), ""));
        return;
      }
      setImmediate(() => rows instanceof Error ? callback(rows, "") : callback(null, JSON.stringify(rows)));
    });
  }
  syncBuiltinESMExports();
  const events: string[] = [];
  const raw: RawEngineEventInput[] = [];
  const logs: unknown[] = [];
  const session = new ClaudeThreadSession({
    workspacePath: root, workspaceId: "stdout-probe:workspace", threadId: hooks.threadId ?? "stdout-thread", initialSessionId: null,
    onEngineProcessSnapshot(snapshot) {
      hooks.onEngineProcessSnapshot?.(snapshot);
      return false;
    },
    onSessionId: hooks.onSessionId ?? (() => {}),
    withLegacyDatabase: hooks.withLegacyDatabase,
    waitForEventCapacity: hooks.waitForEventCapacity,
    writeWorkspaceLog(_workspaceId, entry) { logs.push(entry); },
    hasConfiguredProviderCredentials: () => true,
    readProviderCredentials: () => ({ apiKey: "synthetic-test-key", baseUrl: "http://invalid.local" }),
  });
  let settled = false;
  const emitters = {
    flush: hooks.flush,
    raw(event: RawEngineEventInput) { hooks.raw?.(event); raw.push(event); events.push(`raw:${String((event.data as any)?.event?.delta?.thinking ?? (event.data as any)?.type)}`); },
    conversation(event: ConversationEventInput) {
      hooks.conversation?.(event);
      if (event.type === "item.reasoning.delta") events.push(`canonical:${event.payload.delta}`);
    },
  };
  const inputFor = (turnId: Parameters<ClaudeThreadSession["sendMessage"]>[0]["turnId"]) => ({
    turnId, userItemId: "user", assistantItemId: "assistant", reasoningItemId: "reasoning",
    text: "synthetic", images: [], monitorNativeBackgroundTasks: hooks.monitorNativeBackgroundTasks,
    subscribeManagedTaskActivity: hooks.subscribeManagedTaskActivity,
    timeoutPolicy: { mode: "legacy-turn" as const, timeoutMs: 10_000, startupTimeoutMs: hooks.startupTimeoutMs ?? 1_000 },
  });
  const outcome = session.sendMessage(inputFor("stdout-turn"), emitters)
    .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error })).finally(() => { settled = true; });
  t.after(async () => {
    for (const providerChild of providerChildren) {
      providerChild.close();
      fakeChildren.delete(providerChild.pid);
    }
    await outcome;
    fs.rmSync(root, { recursive: true, force: false });
    resetEngineModelCatalogRuntimeForTest();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (let attempt = 0; child.stdout.listenerCount("data") === 0 && !settled && attempt < 100; attempt++) await nextTick();
  assert.ok(child.stdout.listenerCount("data") > 0, `实际 session 必须完成 stdout 监听；outcome=${JSON.stringify(await Promise.race([outcome, Promise.resolve("pending")]))}`);
  return { child, session, raw, events, logs, outcome, emitters, inputFor, providerChildren,
    providerSpawns: () => providerSpawnCount, isSettled: () => settled, treeStops: () => treeStops };
}

/** 聚合及 cause 中仍必须能找到原始异常，包括 falsy 值。 */
function hasCause(error: unknown, expected: unknown): boolean {
  if (Object.is(error, expected)) return true;
  if (!error || typeof error !== "object") return false;
  return error instanceof AggregateError && error.errors.some(item => hasCause(item, expected))
    || Object.hasOwn(error, "cause") && hasCause((error as Error).cause, expected);
}

test("Claude 收口诊断关联后台任务快照、等待开关和关闭决定", async t => {
  const diagnostics: Array<{ action: string; fields: Record<string, unknown> }> = [];
  t.mock.method(logger, "isDebugEnabled", () => true);
  t.mock.method(logger, "debug", (tag: string, action: string, fields: Record<string, unknown>) => {
    if (tag === "engine-interaction") diagnostics.push({ action, fields });
  });
  const { child, outcome } = await fixture(t);
  const stdinClosed = new Promise<void>(resolve => child.stdin.once("finish", resolve));
  const task = { task_id: "release-task", task_type: "local_bash", description: "private release command" };
  child.stdout.write(JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [task] }) + "\n" + output(0));
  await stdinClosed;
  child.close();
  assert.equal((await outcome).ok, true);

  const snapshot = diagnostics.find(log => log.action === "stdout.frame" && log.fields.subtype === "background_tasks_changed");
  assert.deepEqual(snapshot?.fields.backgroundTasks, [{ taskId: "release-task", taskType: "local_bash", status: undefined }]);
  assert.doesNotMatch(JSON.stringify(snapshot), /private release command/u);
  const decision = diagnostics.find(log => log.action === "turn.result_gate");
  assert.equal(decision?.fields.decision, "close-stdin");
  assert.equal(decision?.fields.monitorNativeBackgroundTasks, false);
  assert.equal(decision?.fields.pendingMonitoredShells, 0);
  assert.equal(decision?.fields.turnId, "stdout-turn");
});

for (const delivery of ["missing", "received", "late"] as const) test("Claude 只在托管工具结果实际送达后完成回合 " + delivery, async t => {
  const { child, outcome } = await fixture(t, { monitorNativeBackgroundTasks: true });
  const toolUse = { type: "tool_use", id: "managed-release", name: "mcp__codeflow__manageBackgroundService",
    input: { action: "ensure", serviceId: "release" } };
  const result = { type: "tool_result", tool_use_id: toolUse.id, content: JSON.stringify({ ok: true, output: { exitCode: 0 } }) };
  const events: object[] = [{ type: "assistant", message: { id: "managed-message", content: [toolUse] } }];
  const toolResultEvent = { type: "user", message: { content: [result] } };
  if (delivery === "received") events.push(toolResultEvent);
  const stdinClosed = new Promise<void>(resolve => child.stdin.once("finish", resolve));
  const trailing = delivery === "late" ? JSON.stringify(toolResultEvent) + "\n" : "";
  child.stdout.write(events.map(event => JSON.stringify(event)).join("\n") + "\n" + output(0) + trailing);
  await stdinClosed;
  child.close();
  const completed = await outcome;
  assert.equal(completed.ok, delivery === "received");
  if (!completed.ok) assert.equal(completed.error.code, "MANAGED_TASK_RESULT_UNDELIVERED");
});

test("Claude 只在本回合所有原生后台命令终态后关闭输入", async t => {
  const diagnostics: Array<{ action: string; fields: Record<string, unknown> }> = [];
  t.mock.method(logger, "isDebugEnabled", () => true);
  t.mock.method(logger, "debug", (tag: string, action: string, fields: Record<string, unknown>) => {
    if (tag === "engine-interaction") diagnostics.push({ action, fields });
  });
  let rootReceived!: () => void;
  const rootSeen = new Promise<void>(resolve => { rootReceived = resolve; });
  const f = await fixture(t, { monitorNativeBackgroundTasks: true, raw(event) {
    if ((event.data as any)?.type === "result") rootReceived();
  } });
  const stdinClosed = new Promise<void>(resolve => f.child.stdin.once("finish", resolve));
  f.child.stdout.write([
    JSON.stringify({ type: "assistant", session_id: "session-1", uuid: "background-tools", message: { id: "message-1", type: "message", role: "assistant", content: [
      { type: "tool_use", id: "bash-1", name: "Bash", input: { command: "first", run_in_background: true } },
      { type: "tool_use", id: "bash-2", name: "Bash", input: { command: "second", run_in_background: true } },
    ] } }),
    JSON.stringify({ type: "system", subtype: "task_started", task_id: "task-1", task_type: "local_bash", tool_use_id: "bash-1" }),
    JSON.stringify({ type: "system", subtype: "task_started", task_id: "task-2", task_type: "local_bash", tool_use_id: "bash-2" }),
    JSON.stringify({ type: "user", uuid: "tool-results", message: { content: [
      { type: "tool_result", tool_use_id: "bash-1", content: "first task started" },
      { type: "tool_result", tool_use_id: "bash-2", content: "second task started" },
    ] } }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "starting tasks", uuid: "root-result" }),
  ].join("\n") + "\n");
  await rootSeen;
  await nextTick();
  assert.equal(f.child.stdin.writable, true);
  assert.equal(f.isSettled(), false);
  assert.equal(diagnostics.filter(log => log.action === "timeout.pause").length, 1);
  assert.equal(diagnostics.filter(log => log.action === "background_task.observed" && log.fields.monitored).length, 2);

  f.child.stdout.write([
    { type: "system", subtype: "task_notification", task_id: "task-1", status: "completed" },
    { type: "system", subtype: "task_notification", task_id: "task-1", status: "completed" },
    { type: "system", subtype: "task_started", task_id: "task-1", task_type: "local_bash", tool_use_id: "bash-1" },
  ].map(event => JSON.stringify(event)).join("\n") + "\n");
  await nextTick();
  assert.equal(f.child.stdin.writable, true);
  assert.equal(f.isSettled(), false);
  assert.equal(diagnostics.filter(log => log.action === "timeout.resume").length, 0);

  f.child.stdout.write(JSON.stringify({ type: "system", subtype: "task_notification", task_id: "task-2", status: "completed" }) + "\n");
  await stdinClosed;
  f.child.close();
  assert.equal((await f.outcome).ok, true);
  assert.equal(diagnostics.filter(log => log.action === "timeout.resume").length, 1);
  assert.doesNotMatch(JSON.stringify(diagnostics), /first|second/iu);
});

test("Claude 只认 task ID 与本回合原生后台 Bash tool use 的关联", async t => {
  const diagnostics: Array<{ action: string; fields: Record<string, unknown> }> = [];
  t.mock.method(logger, "isDebugEnabled", () => true);
  t.mock.method(logger, "debug", (tag: string, action: string, fields: Record<string, unknown>) => {
    if (tag === "engine-interaction") diagnostics.push({ action, fields });
  });
  const f = await fixture(t, { monitorNativeBackgroundTasks: true });
  const stdinClosed = new Promise<void>(resolve => f.child.stdin.once("finish", resolve));
  f.child.stdout.write(JSON.stringify({ type: "assistant", session_id: "session-1", uuid: "tool-use",
    message: { id: "message-1", type: "message", role: "assistant", content: [
      { type: "tool_use", id: "bash-1", name: "Bash", input: { command: "build", run_in_background: true } },
    ] } }) + "\n"
    + JSON.stringify({ type: "system", subtype: "task_started", task_id: "task-1", task_type: "local_bash", tool_use_id: "bash-1" }) + "\n"
    + JSON.stringify({ type: "user", uuid: "tool-result", message: { content: [{ type: "tool_result", tool_use_id: "bash-1", content: "started" }] } }) + "\n"
    + JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "started", uuid: "root-result" }) + "\n");
  await nextTick();
  assert.ok(diagnostics.some(log => log.action === "background_task.observed"
    && log.fields.taskId === "task-1" && log.fields.toolUseId === "bash-1" && log.fields.monitored === true));
  assert.equal(f.child.stdin.writable, true);
  f.child.stdout.write(JSON.stringify({ type: "system", subtype: "task_notification", task_id: "task-1", status: "completed" }) + "\n");
  await stdinClosed;
  f.child.close();
  assert.equal((await f.outcome).ok, true);
});

test("Claude 根结果先于后台 task_started 时仍等明确发起的 Bash", async t => {
  let rootReceived!: () => void;
  const rootSeen = new Promise<void>(resolve => { rootReceived = resolve; });
  const f = await fixture(t, { monitorNativeBackgroundTasks: true, raw(event) {
    if ((event.data as any)?.type === "result") rootReceived();
  } });
  const stdinClosed = new Promise<void>(resolve => f.child.stdin.once("finish", resolve));
  f.child.stdout.write(JSON.stringify({ type: "assistant", message: { id: "early-root-message", content: [
    { type: "tool_use", id: "late-bash", name: "Bash", input: { command: "private-build", run_in_background: true } },
  ] } }) + "\n" + output(0));
  await rootSeen;
  await nextTick();
  assert.equal(f.child.stdin.writable, true);
  f.child.stdout.write(JSON.stringify({ type: "system", subtype: "task_started", task_id: "late-task", task_type: "local_bash", tool_use_id: "late-bash" }) + "\n"
    + JSON.stringify({ type: "system", subtype: "task_notification", task_id: "late-task", status: "completed" }) + "\n");
  await stdinClosed;
  f.child.close();
  assert.equal((await f.outcome).ok, true);
});

for (const resultFormat of ["user", "assistant", "stream-block", "stream-delta"] as const) for (const resultFirst of [false, true]) {
  test(`Claude 后台 Bash 启动工具明确失败时释放等待 ${resultFormat}结果先到=${resultFirst}`, async t => {
    const f = await fixture(t, { monitorNativeBackgroundTasks: true });
    const failedResult = { type: "tool_result", tool_use_id: "failed-bash", is_error: true, content: "launch rejected" };
    const resultEvent = resultFormat === "stream-block"
      ? { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: failedResult } }
      : resultFormat === "stream-delta"
        ? { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: failedResult } }
        : { type: resultFormat, message: { id: "failure-result", content: [failedResult] } };
    f.child.stdout.write([
      ...(resultFirst ? [resultEvent] : []),
      { type: "assistant", message: { id: "failed-background", content: [
        { type: "tool_use", id: "failed-bash", name: "Bash", input: { command: "invalid", run_in_background: true } },
      ] } },
      ...(!resultFirst ? [resultEvent] : []),
      { type: "result", subtype: "success", is_error: false, result: "reported launch failure" },
    ].map(event => JSON.stringify(event)).join("\n") + "\n");
    for (let tick = 0; tick < 100 && !f.raw.some(event => (event.data as any)?.type === "result"); tick++) await nextTick();
    assert.ok(f.raw.some(event => (event.data as any)?.type === "result"));
    assert.equal(f.child.stdin.writable, false);
    f.child.close();
    assert.equal((await f.outcome).ok, true);
  });
}

for (const terminalBeforeInput of [false, true]) for (const withToolUseId of [false, true]) {
  test(`Claude 后台task_started先于完整Bash输入且终态先到=${terminalBeforeInput}含工具身份=${withToolUseId}`, async t => {
    let rootReceived!: () => void;
    const rootSeen = new Promise<void>(resolve => { rootReceived = resolve; });
    const f = await fixture(t, { monitorNativeBackgroundTasks: true, raw(event) {
      if ((event.data as any)?.type === "result") rootReceived();
    } });
    const stdinClosed = new Promise<void>(resolve => f.child.stdin.once("finish", resolve));
    const terminal = { type: "system", subtype: "task_notification", task_id: "early-task", status: "completed",
      ...(withToolUseId ? { tool_use_id: "early-bash" } : {}) };
    f.child.stdout.write([
      { type: "system", subtype: "task_started", task_id: "early-task", task_type: "local_bash", tool_use_id: "early-bash" },
      ...(terminalBeforeInput ? [terminal] : []),
      { type: "assistant", message: { id: "late-tool-message", content: [
        { type: "tool_use", id: "early-bash", name: "Bash", input: { command: "build", run_in_background: true } },
      ] } },
      { type: "result", subtype: "success", is_error: false, result: "started" },
    ].map(event => JSON.stringify(event)).join("\n") + "\n");
    await rootSeen;
    if (!terminalBeforeInput) {
      assert.equal(f.child.stdin.writable, true);
      f.child.stdout.write(JSON.stringify(terminal) + "\n");
    }
    let timeout: ReturnType<typeof setTimeout>;
    try {
      await Promise.race([stdinClosed, new Promise<void>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("后台终态未能释放本回合等待")), 500);
      })]);
    } finally { clearTimeout(timeout!); }
    f.child.close();
    assert.equal((await f.outcome).ok, true);
  });
}

for (const includeStarted of [false, true]) for (const withTaskType of [false, true]) {
  test(`Claude 终态先于工具输入且启动事件存在=${includeStarted}含类型=${withTaskType}仍释放等待`, async t => {
    const f = await fixture(t, { monitorNativeBackgroundTasks: true });
    const terminal = { type: "system", subtype: "task_notification", task_id: "early-terminal-task",
      ...(withTaskType ? { task_type: "local_bash" } : {}), tool_use_id: "early-terminal-bash", status: "completed" };
    f.child.stdout.write([
      terminal,
      ...(includeStarted ? [{ ...terminal, subtype: "task_started", task_type: "local_bash", status: undefined }] : []),
      { type: "assistant", message: { id: "early-terminal-input", content: [
        { type: "tool_use", id: "early-terminal-bash", name: "Bash", input: { command: "build", run_in_background: true } },
      ] } },
      { type: "result", subtype: "success", is_error: false, result: "done" },
    ].map(event => JSON.stringify(event)).join("\n") + "\n");
    for (let tick = 0; tick < 100 && !f.raw.some(event => (event.data as any)?.type === "result"); tick++) await nextTick();
    assert.ok(f.raw.some(event => (event.data as any)?.type === "result"));
    assert.equal(f.child.stdin.writable, false);
    f.child.close();
    assert.equal((await f.outcome).ok, true);
  });
}

for (const inputFormat of ["block", "delta", "json-delta", "alias"] as const) {
  test(`Claude 流式后台输入在根结果早到时保持等待 ${inputFormat}`, async t => {
    const f = await fixture(t, { monitorNativeBackgroundTasks: true });
    const input = { command: "build", run_in_background: true };
    const tool = { type: "tool_use", name: "Bash", input,
      ...(inputFormat === "alias" ? { toolUseId: "stream-bash" } : { id: "stream-bash" }) };
    const toolEvents = inputFormat === "json-delta" ? [
      { type: "content_block_start", index: 0, content_block: { ...tool, input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    ] : inputFormat === "delta" ? [{ type: "content_block_delta", index: 0, delta: tool }]
      : [{ type: "content_block_start", index: 0, content_block: tool }];
    f.child.stdout.write([
      ...toolEvents.map(event => ({ type: "stream_event", event })),
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "result", subtype: "success", is_error: false, result: "started" },
    ].map(event => JSON.stringify(event)).join("\n") + "\n");
    for (let tick = 0; tick < 100 && !f.raw.some(event => (event.data as any)?.type === "result"); tick++) await nextTick();
    assert.ok(f.raw.some(event => (event.data as any)?.type === "result"));
    assert.equal(f.child.stdin.writable, true);
    const stdinClosed = new Promise<void>(resolve => f.child.stdin.once("finish", resolve));
    f.child.stdout.write([
      { type: "system", subtype: "task_started", task_id: "stream-task", task_type: "local_bash", tool_use_id: "stream-bash" },
      { type: "system", subtype: "task_notification", task_id: "stream-task", status: "completed" },
    ].map(event => JSON.stringify(event)).join("\n") + "\n");
    await stdinClosed;
    f.child.close();
    assert.equal((await f.outcome).ok, true);
  });
}

for (const scenario of ["retry", "notification-result", "unrelated-result", "undelivered", "unknown", "stopped"] as const) {
  test(`Claude 原生后台 Bash 失败后按交付状态收尾 ${scenario}`, async t => {
    const snapshots: ManagedServiceSnapshot[] = [];
    const f = await fixture(t, { monitorNativeBackgroundTasks: true, onEngineProcessSnapshot: value => snapshots.push(value) });
    /** 发送真实会话解析器所需的 JSONL 帧。 */
    const write = (...frames: object[]) => f.child.stdout.write(frames.map(frame => JSON.stringify(frame)).join("\n") + "\n");
    const terminalStatus = scenario === "unknown" ? "unknown" : scenario === "stopped" ? "stopped" : "failed";
    write(
      { type: "assistant", message: { id: "original", content: [
        { type: "tool_use", id: "bash-original", name: "Bash", input: { command: "build", run_in_background: true } },
      ] } },
      { type: "system", subtype: "task_started", task_id: "original-task", task_type: "local_bash", tool_use_id: "bash-original" },
      { type: "result", subtype: "success", is_error: false, result_index: 0, result: "started" },
      { type: "system", subtype: "task_notification", task_id: "original-task", status: terminalStatus, summary: "first attempt failed" },
    );
    for (let tick = 0; tick < 100 && !f.raw.some(event => (event.data as any)?.subtype === "task_notification"); tick++) await nextTick();
    assert.ok(f.raw.some(event => (event.data as any)?.subtype === "task_notification"));
    assert.equal(f.child.stdin.writable, scenario !== "stopped");

    if (scenario === "retry") {
      write(
        { type: "assistant", message: { id: "retry", content: [
          { type: "tool_use", id: "bash-retry", name: "Bash", input: { command: "build", run_in_background: true } },
        ] } },
        { type: "system", subtype: "task_started", task_id: "retry-task", task_type: "local_bash", tool_use_id: "bash-retry" },
        { type: "system", subtype: "task_notification", task_id: "retry-task", status: "completed" },
        { type: "assistant", message: { id: "answer", content: [{ type: "text", text: "Retry passed" }] } },
        { type: "result", subtype: "success", is_error: false, result_index: 1, result: "Retry passed" },
      );
      for (let tick = 0; tick < 100 && f.child.stdin.writable; tick++) await nextTick();
      assert.equal(f.child.stdin.writable, false);
    } else if (scenario === "notification-result" || scenario === "unrelated-result") {
      write({ type: "result", subtype: "success", is_error: false, result_index: 1, result: "handled",
        origin: { kind: "task-notification", task_id: scenario === "notification-result" ? "original-task" : "different-task" } });
      for (let tick = 0; tick < 100 && !f.raw.some(event => (event.data as any)?.result_index === 1); tick++) await nextTick();
      assert.ok(f.raw.some(event => (event.data as any)?.result_index === 1));
      assert.equal(f.child.stdin.writable, scenario === "unrelated-result");
    }
    if (terminalStatus === "failed") {
      assert.ok(snapshots.some(snapshot => snapshot.serviceId === "engine:claude:original-task" && snapshot.progress?.outcome === "failed"));
    }
    f.child.close();
    const outcome = await f.outcome;
    if (scenario === "retry") {
      if (!outcome.ok) throw outcome.error;
      assert.equal(outcome.value.responseText, "Retry passed");
    } else if (scenario === "notification-result") {
      assert.equal(outcome.ok, true);
    } else {
      if (outcome.ok) assert.fail("未交付、未确认或已停止的任务应使回合失败");
      assert.equal(outcome.error.code, scenario === "unknown" ? "CLAUDE_BACKGROUND_TASK_UNCONFIRMED"
        : scenario === "stopped" ? "CLAUDE_BACKGROUND_TASK_FAILED" : "CLAUDE_BACKGROUND_TASK_RESULT_UNDELIVERED");
    }
  });
}

for (const scenario of ["after-input", "before-input", "confirmed-later"] as const) test(`Claude 原生后台 Bash 未知终态恢复回合计时 ${scenario}`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = await fixture(t, { monitorNativeBackgroundTasks: true });
  const input = { type: "assistant", message: { id: "unknown-terminal", content: [
      { type: "tool_use", id: "unknown-bash", name: "Bash", input: { command: "build", run_in_background: true } },
  ] } };
  const started = { type: "system", subtype: "task_started", task_id: "unknown-task", task_type: "local_bash", tool_use_id: "unknown-bash" };
  const unknown = { type: "system", subtype: "task_notification", task_id: "unknown-task", status: "unknown" };
  /** 按场景写入工具、进程和结果帧。 */
  const write = (...frames: object[]) => f.child.stdout.write(frames.map(frame => JSON.stringify(frame)).join("\n") + "\n");
  if (scenario === "before-input") write(started, unknown, input);
  else write(input, started);
  write({ type: "result", subtype: "success", is_error: false, result: "started" });
  for (let tick = 0; tick < 100 && !f.raw.some(event => (event.data as any)?.type === "result"); tick++) await nextTick();
  assert.ok(f.raw.some(event => (event.data as any)?.type === "result"));
  if (scenario !== "before-input") {
    t.mock.timers.tick(20_000);
    assert.equal(f.child.killed, false);
    write(unknown);
  }
  for (let tick = 0; tick < 100 && !f.raw.some(event => (event.data as any)?.subtype === "task_notification"); tick++) await nextTick();
  assert.ok(f.raw.some(event => (event.data as any)?.subtype === "task_notification"));
  assert.equal(f.child.stdin.writable, true);
  if (scenario === "confirmed-later") {
    const stdinClosed = new Promise<void>(resolve => f.child.stdin.once("finish", resolve));
    write({ ...unknown, status: "completed" });
    await stdinClosed;
    f.child.close();
    assert.equal((await f.outcome).ok, true);
    return;
  }
  t.mock.timers.tick(10_000);
  assert.equal(f.child.killed, true);
  const outcome = await f.outcome;
  if (outcome.ok) assert.fail("未知终态后未收到确认应明确超时");
  assert.equal(outcome.error.code, "legacy_turn_timeout");
});

test("Claude 失败根结果在后台任务终态后关闭输入并保留原错误", async t => {
  const f = await fixture(t, { monitorNativeBackgroundTasks: true });
  f.child.stdout.write([
    { type: "assistant", message: { id: "failed-root-tool", content: [
      { type: "tool_use", id: "failed-root-bash", name: "Bash", input: { command: "build", run_in_background: true } },
      { type: "text", text: "部分结果" },
    ] } },
    { type: "system", subtype: "task_started", task_id: "failed-root-task", task_type: "local_bash", tool_use_id: "failed-root-bash" },
    { type: "result", subtype: "error_during_execution", is_error: true, errors: ["provider execution failed"] },
    { type: "system", subtype: "task_notification", task_id: "failed-root-task", status: "completed" },
  ].map(event => JSON.stringify(event)).join("\n") + "\n");
  for (let tick = 0; tick < 100 && !f.raw.some(event => (event.data as any)?.subtype === "task_notification"); tick++) await nextTick();
  assert.ok(f.raw.some(event => (event.data as any)?.subtype === "task_notification"));
  assert.equal(f.child.stdin.writable, false);
  f.child.close(1);
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.message, "provider execution failed");
});

test("Claude 清理诊断保留阶段和去敏根因", async t => {
  const failure = new Error("private-cleanup-detail");
  const f = await fixture(t, { raw() { throw failure; } });
  f.child.stdout.write(output());
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(hasCause(result.error, failure));
  const logs = f.logs as Array<{ message: string; data?: Record<string, any> }>;
  const boundary = logs.find(log => log.message === "Claude send resource boundary failed");
  assert.ok(boundary?.data?.cleanupPhases.some((phase: any) => phase.phase === "drain-stdout" && phase.outcome === "failure"));
  assert.ok(Array.isArray(boundary?.data?.cleanupCauses));
  assert.match(boundary?.data?.cleanupPhases.find((phase: any) => phase.phase === "drain-stdout")?.rootCause.fingerprint, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(boundary?.data?.cleanupPhases), /private-cleanup-detail/);
});

test("Claude 托管有限任务暂停回合超时并在终态后恢复", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let update!: (running: boolean) => void;
  let unsubscribed = 0;
  let frameReceived!: () => void;
  const frameSeen = new Promise<void>(resolve => { frameReceived = resolve; });
  const f = await fixture(t, { subscribeManagedTaskActivity(listener) {
    update = listener;
    listener(true);
    return () => { unsubscribed++; };
  }, raw() { frameReceived(); } });
  f.child.stdout.write(JSON.stringify({ type: "keep_alive" }) + "\n");
  await frameSeen;
  t.mock.timers.tick(20_000);
  assert.equal(f.child.killed, false);
  assert.equal(f.isSettled(), false);
  update(false);
  t.mock.timers.tick(10_000);
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal((result.error as any).code, "legacy_turn_timeout");
  assert.equal(unsubscribed, 1);
});

test("Claude绑定变化等待短许可时保留stdout owner，delta不重复申请许可", async t => {
  let permitted = false, blocked = false, calls = 0, bindings = 0, allow!: () => void;
  const gate = new Promise<void>(resolve => { allow = resolve; });
  const f = await fixture(t, {
    withLegacyDatabase: async (_requestId, operation) => {
      calls++;
      if (blocked) await gate;
      permitted = true;
      try { return operation(); } finally { permitted = false; }
    },
    onSessionId() { assert.equal(permitted, true); bindings++; },
  });
  const preparationCalls = calls;
  blocked = true;
  const first = JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "before-init" } } });
  const binding = JSON.stringify({ type: "system", subtype: "init", session_id: "guarded-session", slash_commands: [], skills: [] });
  const malformed = '{"stdoutProbe":"malformed"';
  const lines = [first, binding, malformed, ...output(2).trimEnd().split("\n")];
  const parseCalls = new Map(lines.map(line => [line, 0]));
  const originalParse = JSON.parse;
  t.mock.method(JSON, "parse", (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (parseCalls.has(text)) parseCalls.set(text, parseCalls.get(text)! + 1);
    return originalParse(text, reviver);
  });
  f.child.stdout.write(lines.join("\n") + "\n");
  f.child.close();
  await nextTick();
  assert.equal(f.isSettled(), false);
  assert.equal(bindings, 0);
  allow();
  assert.equal((await f.outcome).ok, true);
  assert.equal(bindings, 1);
  assert.equal(calls, preparationCalls + 1);
  assert.equal(f.raw.length, 6);
  assert.equal(f.raw[2]?.action, "parseError");
  assert.deepEqual(f.raw[2]?.data, { rawLine: malformed, error: "invalid_json" });
  assert.deepEqual(f.raw[2]?.emittedTypes, []);
  assert.deepEqual([...parseCalls.values()], lines.map(() => 1));
});

test("Claude持续输出在存储屏障未完成时暂停消费，完成后保留全部事件顺序", async t => {
  let release!: () => void, flushes = 0, permitted = false;
  const storage = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, {
    withLegacyDatabase: async (_requestId, operation) => { permitted = true; try { return operation(); } finally { permitted = false; } },
    flush: async () => { assert.equal(permitted, false, "等待落盘不能持有数据库短许可"); flushes++; await storage; },
  });
  f.child.stdout.write(output(120));
  try {
    for (let tick = 0; flushes === 0 && f.raw.length < 121 && tick < 200; tick++) await nextTick();
    assert.ok(flushes > 0, "provider仍运行时即应等待存储，不能只在回合结束时flush");
    const count = f.raw.length;
    assert.ok(count > 0 && count < 121);
    await nextTick(); await nextTick();
    assert.equal(f.raw.length, count, "存储积压时不得继续消费后续stdout");
  } finally { release(); f.child.close(); }
  assert.equal((await f.outcome).ok, true);
  assert.equal(f.raw.length, 121);
  assert.deepEqual(f.events.filter(event => event.startsWith("canonical:")), Array.from({ length: 120 }, (_, index) => `canonical:${index}`));
});

test("Claude输出保存屏障失败停止后续事件，保留原失败并释放调度", async t => {
  const failure = new Error("STREAM_STORAGE_FAILED");
  const f = await fixture(t, { flush: async () => { throw failure; } });
  f.child.stdout.write(output(120));
  f.child.close();
  const outcome = await f.outcome;
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.ok(hasCause(outcome.error, failure));
  assert.ok(f.raw.length < 121, "保存失败后不能继续交付后续输出");
});

test("Claude大输出按字节预算等待存储，不必等到行数阈值", async t => {
  let release!: () => void, entered!: () => void;
  const storage = new Promise<void>(resolve => { release = resolve; });
  const flushing = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture(t, { flush: async () => { entered(); await storage; } });
  const line = JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0,
    delta: { type: "thinking_delta", thinking: "a".repeat(80 * 1024) } } });
  f.child.stdout.write(Array.from({ length: 8 }, () => line).join("\n") + "\n");
  try {
    await flushing;
    assert.ok(f.raw.length > 0 && f.raw.length < 8);
    await nextTick(); assert.ok(f.raw.length < 8);
  } finally { release(); f.child.stdout.write(output(0)); f.child.close(); }
  assert.equal((await f.outcome).ok, true);
  assert.equal(f.raw.length, 9);
});

test("Claude流式保存等待中仍可先停止进程，再排空原事件", async t => {
  let release!: () => void, entered!: () => void;
  const storage = new Promise<void>(resolve => { release = resolve; });
  const flushing = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture(t, { flush: async () => { entered(); await storage; } });
  f.child.stdout.write(output(80));
  await flushing;
  let confirmed = false, settled = false;
  const stopping = f.session.interrupt("stdout-turn", { onStopConfirmed() { confirmed = true; } })
    .then(value => { settled = true; return value; });
  try {
    for (let tick = 0; !confirmed && tick < 10; tick++) await nextTick();
    assert.equal(confirmed, true);
    assert.equal(settled, false, "停止证明不能代替保存完成");
  } finally { release(); }
  assert.equal(await stopping, true);
  assert.equal(f.raw.length, 81);
  assert.equal((await f.outcome).ok, false);
});

test("五路Claude持续输出超过管线容量时等待慢存储，恢复后全部保存不丢事件", { timeout: 20_000 }, async t => {
  let release!: () => void, persisted = 0;
  const storage = new Promise<void>(resolve => { release = resolve; });
  const flushing = new Set<string>();
  let allFlushing!: () => void;
  const backpressured = new Promise<void>(resolve => { allFlushing = resolve; });
  const failures: unknown[] = [];
  const pipeline = createLocalEventPipeline({ writer: {
    async submit(batch) {
      await storage;
      const messages = batch.events.map(message => ({ ...message, event: { ...message.event, schema: 1, seq: ++persisted } })) as any;
      return { batchId: batch.batchId, digest: "test", messages, indexedCount: messages.length, indexedThroughSeq: persisted };
    },
    async completeIndexes(_workspaceId, _batchId, count) { return count; },
    async withLegacyDatabase(_requestId, operation) { return operation(); },
    failIndexes(_workspaceId, _batchId, error) { failures.push(error); },
  }, apply() {}, publish() {}, onFailure(error) { failures.push(error); } });
  const sessions = [];
  for (let index = 0; index < 5; index++) {
    const threadId = `stream-${index}`;
    sessions.push(await fixture(t, { threadId,
      raw: event => pipeline.enqueue({ t: "raw.event", event }, "stdout-turn", 1),
      conversation: event => pipeline.enqueue({ t: "conversation.event", event }, "stdout-turn", 1),
      waitForEventCapacity: () => pipeline.waitForCapacity("stdout-probe:workspace"),
      flush: () => { flushing.add(threadId); if (flushing.size === 5) allFlushing(); return pipeline.flush("stdout-probe:workspace", threadId); },
    }));
  }
  for (const f of sessions) { f.child.stdout.write(output(1000)); f.child.close(); }
  await backpressured;
  assert.equal(persisted, 0);
  release();
  for (const f of sessions) {
    assert.equal((await f.outcome).ok, true);
    assert.equal(f.raw.length, 1001);
  }
  await pipeline.close();
  assert.equal(persisted, 10_015);
  assert.deepEqual(failures, []);
});

test("Claude异步绑定排空后继续读取后续chunk，无需等待child关闭", async t => {
  let bindings = 0;
  const f = await fixture(t, {
    withLegacyDatabase: async (_requestId, operation) => operation(),
    onSessionId() { bindings++; },
  });
  f.child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "new-session", slash_commands: [], skills: [] }) + "\n");
  for (let attempt = 0; bindings === 0 && attempt < 100; attempt++) await nextTick();
  assert.equal(bindings, 1);
  await nextTick();

  f.child.stdout.write(output(2));
  for (let attempt = 0; !f.events.includes("raw:result") && attempt < 100; attempt++) await nextTick();
  assert.deepEqual(f.events, ["raw:system", "raw:0", "canonical:0", "raw:1", "canonical:1", "raw:result"]);
  assert.equal(f.child.closed, false);
  f.child.close();
  assert.equal((await f.outcome).ok, true);
});

test("Claude异步绑定后恢复读取失败归stdout owner返回", async t => {
  const failure = new Error("SESSION_STDOUT_RESUME_FAILED");
  const f = await fixture(t, { withLegacyDatabase: async (_requestId, operation) => operation() });
  t.mock.method(f.child.stdout, "resume", () => { throw failure; });
  f.child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "new-session", slash_commands: [], skills: [] }) + "\n");
  for (let attempt = 0; !f.isSettled() && attempt < 100; attempt++) await nextTick();
  assert.equal(f.isSettled(), true, "恢复读取失败必须结束回合");
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(hasCause(result.error, failure));
  assert.equal(f.child.killed, true);
});

test("Claude短许可中的绑定失败归stdout owner返回且阻止后续canonical", async t => {
  const failure = new Error("SESSION_BINDING_DATABASE_FAILED");
  const f = await fixture(t, { withLegacyDatabase: async (_requestId, operation) => operation(), onSessionId() { throw failure; } });
  f.child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "failed-session", slash_commands: [], skills: [] }) + "\n" + output(2));
  f.child.close();
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (result.ok) assert.fail("binding failure must fail send");
  assert.ok(hasCause(result.error, failure));
  assert.equal(f.events.some(event => event.startsWith("canonical:")), false);
});

test("Claude stdout 单 chunk 有界处理，close 等待已接收行且保持 raw/canonical 顺序", async t => {
  const f = await fixture(t);
  f.child.stdout.write(output());
  const acceptedSynchronously = f.raw.length;
  f.child.close();
  assert.ok(acceptedSynchronously <= 2, `当前 chunk 连续处理了 ${acceptedSynchronously} 行，必须让出执行机会`);
  await nextTick();
  assert.ok(f.raw.length > 0 && f.raw.length < 7, "单 tick 不能消耗整批已接收行");
  assert.equal(f.isSettled(), false, "close 不能越过 stdout 排空");
  const result = await f.outcome;
  assert.equal(result.ok, true);
  assert.equal(f.raw.length, 7);
  assert.deepEqual(f.events, ["raw:0", "canonical:0", "raw:1", "canonical:1", "raw:2", "canonical:2", "raw:3", "canonical:3", "raw:4", "canonical:4", "raw:5", "canonical:5", "raw:result"]);
});

test("Claude 等待事件管道容量后按原顺序保存输出与 EOF", async t => {
  let release!: () => void;
  let waiting = true;
  const capacity = new Promise<void>(resolve => { release = () => { waiting = false; resolve(); }; });
  const f = await fixture(t, { waitForEventCapacity: () => waiting ? capacity : undefined });
  try {
    f.child.stdout.write(output(2));
    f.child.close();
    await nextTick();
    await nextTick();
    assert.deepEqual(f.events, []);
    assert.equal(f.isSettled(), false);
  } finally { release(); }
  assert.equal((await f.outcome).ok, true);
  assert.deepEqual(f.events, ["raw:0", "canonical:0", "raw:1", "canonical:1", "raw:result"]);
});

for (const lineCostMs of [5, 9]) {
  test(`Claude 多 session 共享 stdout 时间预算，单行耗时 ${lineCostMs}ms 后公平让出`, async t => {
    let now = 0;
    const sessions = [];
    for (let index = 0; index < 4; index++) sessions.push(await fixture(t, { raw() { now += lineCostMs; } }));
    t.mock.method(performance, "now", () => now);
    for (const f of sessions) { f.child.stdout.write(output(4)); f.child.close(); }
    await nextTick();
    assert.equal(sessions.reduce((count, f) => count + f.raw.length, 0), lineCostMs === 5 ? 2 : 1,
      "全部 session 必须共用单 tick 预算，不能各自消耗两行或各自获得 8ms");
    assert.equal(sessions[1]!.raw.length, 0, "预算用尽后其他 session 等下一 tick");
    await nextTick();
    assert.ok(sessions[1]!.raw.length > 0, "持续积压的首个 session 必须轮转，让下一 session 先执行");
    for (const f of sessions) {
      assert.equal((await f.outcome).ok, true);
      assert.deepEqual(f.events, ["raw:0", "canonical:0", "raw:1", "canonical:1", "raw:2", "canonical:2", "raw:3", "canonical:3", "raw:result"]);
    }
  });
}

test("Claude 共享 stdout 调度中一 session 失败不阻止其他 session 完成", async t => {
  const failure = new Error("synthetic isolated stdout failure");
  const failed = await fixture(t, { raw() { throw failure; } });
  const healthy = await fixture(t);
  failed.child.stdout.write(output());
  healthy.child.stdout.write(output());
  healthy.child.close();
  const failedResult = await failed.outcome;
  assert.equal(failedResult.ok, false);
  if (!failedResult.ok) assert.equal(hasCause(failedResult.error, failure), true);
  assert.equal((await healthy.outcome).ok, true);
  assert.equal(healthy.raw.length, 7);
  const completed = healthy.events.length;
  await nextTick();
  assert.equal(healthy.events.length, completed, "排空后不能残留输出回调");
});

for (const stop of ["interrupt", "dispose"] as const) {
  test(`Claude 共享 stdout 预算下 ${stop} 仍排空原 owner 且其他 session 的 EOF 正常完成`, async t => {
    let now = 0;
    const stopped = await fixture(t, { raw() { now += 9; } });
    const healthy = await fixture(t, { raw() { now += 9; } });
    t.mock.method(performance, "now", () => now);
    stopped.child.stdout.write(output());
    await endWithEofTail(healthy.child);
    healthy.child.close();
    if (stop === "interrupt") assert.equal(await stopped.session.interrupt("stdout-turn"), true);
    else await stopped.session.dispose();
    assert.equal(stopped.raw.length, 7);
    assert.equal((await stopped.outcome).ok, false);
    assert.equal((await healthy.outcome).ok, true);
    assert.equal(healthy.raw.length, 7);
    const counts = [stopped.events.length, healthy.events.length];
    await nextTick();
    assert.deepEqual([stopped.events.length, healthy.events.length], counts, "收口后不遗留跨 session 回调");
  });
}

test("Claude stdout EOF无换行尾行自动关闭后仍正常完成已接收FIFO", async t => {
  const f = await fixture(t);
  await endWithEofTail(f.child);
  f.child.close();
  const result = await f.outcome;
  assert.equal(result.ok, true, result.ok ? undefined : String(result.error));
  assert.equal(f.raw.length, 7);
  assert.deepEqual(f.events, ["raw:0", "canonical:0", "raw:1", "canonical:1", "raw:2", "canonical:2", "raw:3", "canonical:3", "raw:4", "canonical:4", "raw:5", "canonical:5", "raw:result"]);
});

test("Claude stdout EOF尾行回调失败保首因并停止后续canonical", async t => {
  const failure = Object.assign(new Error("synthetic EOF callback failure"), { code: "EIO" });
  const f = await fixture(t, { raw(event) { if ((event.data as any)?.type === "result") throw failure; } });
  await endWithEofTail(f.child);
  f.child.close();
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(hasCause(result.error, failure), true);
    assert.equal(hasCauseCode(result.error, "ERR_USE_AFTER_CLOSE"), false);
  }
  assert.equal(f.raw.length, 6);
  assert.equal(f.events.includes("raw:result"), false);
});

/** 只核结构化code及原cause，不靠异常文案判断关闭或恢复。 */
function hasCauseCode(error: unknown, code: string): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { code?: unknown }).code === code
    || error instanceof AggregateError && error.errors.some(item => hasCauseCode(item, code))
    || Object.hasOwn(error, "cause") && hasCauseCode((error as Error).cause, code);
}

test("Claude 中断时EOF无换行尾行仍排空且保手动中断终态", async t => {
  const f = await fixture(t);
  await endWithEofTail(f.child);
  assert.equal(await f.session.interrupt("stdout-turn"), true);
  assert.equal(f.raw.length, 7);
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(String(result.error), /turn interrupted/);
    assert.equal(hasCauseCode(result.error, "ERR_USE_AFTER_CLOSE"), false);
  }
});

for (const flushActiveTurn of [true, false]) {
  test(`Claude dispose flushActiveTurn=${flushActiveTurn} 等待EOF尾行并释放资源`, async t => {
    const f = await fixture(t);
    await endWithEofTail(f.child);
    await f.session.dispose({ flushActiveTurn });
    assert.equal(f.raw.length, 7);
    const result = await f.outcome;
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(hasCauseCode(result.error, "ERR_USE_AFTER_CLOSE"), false);
    const count = f.events.length;
    await nextTick();
    assert.equal(f.events.length, count);
  });
}

for (const boundary of ["raw", "canonical"] as const) {
  for (const failure of [Object.assign(new Error("synthetic persistence failure"), { code: "EIO" }), null, undefined]) {
    test(`Claude stdout ${boundary} 回调失败保留 ${failure === null ? "null" : failure === undefined ? "undefined" : "Error"} 首因并停止后续副作用`, async t => {
      const f = await fixture(t, boundary === "raw" ? { raw(event) {
        if ((event.data as any)?.event?.delta?.thinking === "2") throw failure;
      } } : { conversation(event) {
        if (event.type === "item.reasoning.delta" && event.payload.delta === "2") throw failure;
      } });
      f.child.stdout.write(output());
      const result = await f.outcome;
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(hasCause(result.error, failure), true);
      assert.equal(f.events.includes("raw:3"), false);
      assert.equal(f.events.includes("canonical:3"), false);
      assert.equal(f.child.killed, true);
    });
  }
}

test("Claude child error 先到仍排空已接收行并保留 child 首因", async t => {
  const f = await fixture(t);
  const failure = Object.assign(new Error("synthetic child error"), { code: "EPIPE" });
  f.child.stdout.write(output());
  f.child.emit("error", failure);
  f.child.close();
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(hasCause(result.error, failure), true);
  assert.equal(f.raw.length, 7);
});

test("Claude 手动中断不把 stdout 回调失败确认成成功", async t => {
  const failure = Object.assign(new Error("synthetic callback failure"), { code: "EIO" });
  const f = await fixture(t, { raw(event) {
    if ((event.data as any)?.event?.delta?.thinking === "2") throw failure;
  } });
  f.child.stdout.write(output());
  await assert.rejects(f.session.interrupt("stdout-turn"), error => hasCause(error, failure));
  assert.equal((await f.outcome).ok, false);
});

test("Claude 失败后恢复 stdout 再失败会释放管道并保留两因", async t => {
  const failure = Object.assign(new Error("synthetic callback failure"), { code: "EIO" });
  const resumeFailure = Object.assign(new Error("synthetic resume failure"), { code: "EPIPE" });
  const f = await fixture(t, { raw(event) {
    if ((event.data as any)?.event?.delta?.thinking === "2") throw failure;
  } });
  t.mock.method(f.child.stdout, "resume", () => { throw resumeFailure; });
  f.child.stdout.write(output());
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(hasCause(result.error, failure), true);
    assert.equal(hasCause(result.error, resumeFailure), true);
  }
  assert.equal(f.child.stdout.destroyed, true, "恢复失败不能使暂停管道悬挂");
});

test("Claude 正常排空恢复 stdout 失败也释放暂停管道", async t => {
  const failure = Object.assign(new Error("synthetic resume failure"), { code: "EPIPE" });
  const f = await fixture(t);
  t.mock.method(f.child.stdout, "resume", () => { throw failure; });
  f.child.stdout.write(output());
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(hasCause(result.error, failure), true);
  assert.equal(f.child.stdout.destroyed, true);
});

test("Claude 已接收首行在队列执行前取消 startup watchdog", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { startupTimeoutMs: 1 });
  f.child.stdout.write(output());
  t.mock.timers.tick(5);
  assert.equal(f.child.killed, false);
  f.child.close();
  assert.equal((await f.outcome).ok, true);
});

test("Claude 手动中断等待当前 chunk 排空后返回", async t => {
  const f = await fixture(t);
  f.child.stdout.write(output());
  assert.equal(await f.session.interrupt("stdout-turn"), true);
  assert.equal(f.raw.length, 7);
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(String(result.error), /turn interrupted/);
});

test("Claude 进程停止证明先于积压输出收尾，重复停止共享证明且保留draining", async t => {
  const f = await fixture(t);
  f.child.stdout.write(output(80));
  let confirmations = 0, finished = false;
  const stopping = f.session.interrupt("stdout-turn", { onStopConfirmed() { confirmations++; } })
    .then(value => { finished = true; return value; });
  for (let tick = 0; confirmations === 0 && tick < 8; tick++) await nextTick();
  assert.equal(confirmations, 1, "真实进程退出后立即提供停止证明");
  assert.equal(finished, false, "停止证明不等待已接收输出排空");
  assert.equal(f.session.getTurnPhase("stdout-turn"), "draining");
  assert.equal(await stopping, true);
  assert.equal(f.raw.length, 81);
});

test("Claude 停止已确认后保存超过30秒仍持有原owner，保存失败显式返回", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let rejectFlush!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, reject) => { rejectFlush = reject; });
  const failure = new Error("EVENT_WRITE_FAILED");
  const f = await fixture(t, { flush: () => pending });
  let confirmed = false, settled = false;
  const stopping = f.session.interrupt("stdout-turn", { onStopConfirmed() { confirmed = true; } })
    .then(value => ({ value }), error => ({ error })).finally(() => { settled = true; });
  for (let tick = 0; !confirmed && tick < 8; tick++) await nextTick();
  assert.equal(confirmed, true);
  t.mock.timers.tick(31_000);
  await nextTick();
  assert.equal(settled, false);
  assert.equal(f.session.hasActiveTurn(), true);
  rejectFlush(failure);
  const result = await stopping;
  assert.ok("error" in result && hasCause(result.error, failure));
  assert.equal((await f.outcome).ok, false);
  assert.equal(f.session.getTurnPhase("stdout-turn"), "failed");
  assert.equal(f.session.getTurnFailure("stdout-turn"), "TURN_EVENT_FLUSH_FAILED");
  assert.equal(f.session.hasActiveTurn(), true);
});

for (const failDrain of [false, true]) {
  test(`Claude 进程关闭后收尾超过 3 秒可重复终止，输出失败=${failDrain}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const failure = new Error("synthetic late stdout persistence failure");
    const f = await fixture(t, { raw(event) {
      if (failDrain && (event.data as any)?.event?.delta?.thinking === "8") throw failure;
    } });
    const kill = t.mock.method(f.child, "kill");
    f.child.stdout.write(output(30));
    const first = f.session.interrupt("stdout-turn").then(value => ({ value }), error => ({ error }));
    for (let tick = 0; !f.child.closed && tick < 8; tick++) await nextTick();
    assert.equal(f.child.closed, true);
    assert.equal(f.isSettled(), false, "进程已关，已接收输出仍待处理");
    t.mock.timers.tick(3_100);
    await nextTick();
    assert.equal(kill.mock.calls.filter(call => call.arguments[0] === "SIGKILL").length, 0,
      "排空超时不能再次终止已关闭进程");
    assert.equal(f.isSettled(), false);
    const second = f.session.interrupt("stdout-turn").then(value => ({ value }), error => ({ error }));
    const results = await Promise.all([first, second]);
    if (process.platform === "win32") assert.equal(f.treeStops(), 1, "重复停止复用已确认的进程树终止");
    if (failDrain) {
      for (const result of results) assert.equal("error" in result && hasCause(result.error, failure), true);
    } else {
      assert.deepEqual(results, [{ value: true }, { value: true }]);
      assert.equal(f.raw.length, 31, "停止成功前完整保存已接收输出");
    }
    assert.equal((await f.outcome).ok, false);
  });
}

test("Claude 同一回合并发终止共用进程停止任务", async t => {
  const f = await fixture(t);
  f.child.stdout.write(output());
  assert.deepEqual(await Promise.all([f.session.interrupt("stdout-turn"), f.session.interrupt("stdout-turn")]), [true, true]);
  if (process.platform === "win32") assert.equal(f.treeStops(), 1);
  assert.equal(f.raw.length, 7);
});

for (const scenario of ["none", "child", "grandchild", "reused-parent", "reused-no-residue", "unknown-identity", "query-error", "root-reused"] as const) {
  test(`Windows Claude 结果已交付后复核退出与子进程 scenario=${scenario}`,
    { skip: process.platform !== "win32" }, async t => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const pid = nextFakePid;
      const owned = { pid: pid + 100_000, parentPid: pid, created: 2 };
      const grandchild = { pid: owned.pid + 100_000, parentPid: owned.pid, created: 3 };
      const unrelated = { pid: 123, parentPid: 1, created: 1 };
      const after = [unrelated];
      if (scenario === "child") after.push(owned);
      if (scenario === "grandchild" || scenario === "reused-parent") after.push(grandchild);
      if (scenario === "reused-parent" || scenario === "reused-no-residue") {
        after.push({ ...owned, parentPid: 1, created: 4 }, { ...grandchild, pid: grandchild.pid + 1, created: 5 });
      }
      if (scenario === "unknown-identity") after.push({ ...owned, parentPid: 1, created: 0 });
      const invalidBefore = scenario === "query-error" || scenario === "root-reused";
      const f = await fixture(t, { treeExitCode: invalidBefore ? 0 : 255,
        processSnapshots: scenario === "query-error" ? [new Error("fixture-query-failed")] : [
          [{ pid, parentPid: scenario === "root-reused" ? 1 : process.pid, created: 1 }, owned], after,
        ] });
      f.child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cleanup-test", skills: [] }) + "\n" + output());
      assert.equal((await f.outcome).ok, true);
      await nextTick();
      t.mock.timers.tick(3_000);
      if (invalidBefore) {
        await assert.rejects(f.session.dispose(), scenario === "query-error"
          ? /CLAUDE_POST_RESULT_PROCESS_QUERY_FAILED/ : /CLAUDE_POST_RESULT_PROCESS_IDENTITY_INVALID/);
        assert.equal(f.treeStops(), 0);
      } else if (scenario !== "none" && scenario !== "reused-no-residue") {
        await assert.rejects(f.session.dispose(), /taskkill exit code=255/);
        assert.equal(f.session.canIdleDispose(), false);
      } else {
        await f.session.dispose();
        assert.equal(f.session.canIdleDispose(), true);
      }
      if (!invalidBefore) assert.equal(f.treeStops(), 1);
    });
}

for (const retry of ["interrupt", "dispose"] as const) {
  test(`Windows Claude 树终止失败且后代仍存在时 ${retry} 保留失败`, { skip: process.platform !== "win32" }, async t => {
    const pid = nextFakePid;
    const root = { pid, parentPid: process.pid, created: 1 };
    const descendant = { pid: pid + 100_000, parentPid: pid, created: 2 };
    const f = await fixture(t, { treeExitCode: 7, processSnapshots: [[root, descendant], [descendant]] });
    await assert.rejects(f.session.interrupt("stdout-turn"), /taskkill exit code=7/);
    assert.equal((await f.outcome).ok, false);
    assert.equal(f.child.closed, true);
    await assert.rejects(retry === "interrupt" ? f.session.interrupt("stdout-turn") : f.session.dispose(), {
      code: "claude_interrupt_unconfirmed", verification: "CLAUDE_POST_RESULT_DESCENDANTS_REMAIN",
    });
    assert.equal(f.treeStops(), 1, "根退出不能补发 taskkill 或覆盖原进程树失败");
    assert.equal(f.session.hasActiveTurn(), true, "未确认的失败 owner 必须保留");
  });
}


test("Windows Claude 新回合先复核上一轮未确认的进程树并恢复派发", { skip: process.platform !== "win32" }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const diagnostics: Array<{ action: string; fields: Record<string, unknown> }> = [];
  t.mock.method(logger, "isDebugEnabled", () => true);
  t.mock.method(logger, "debug", (tag: string, action: string, fields: Record<string, unknown>) => {
    if (tag === "engine-interaction") diagnostics.push({ action, fields });
  });
  const secondChild = new FakeClaudeChild();
  const snapshots: Array<Array<{ pid: number; parentPid: number; created: number }> | Error> = [];
  const f = await fixture(t, { treeExitCode: 255, processSnapshots: snapshots, providerChildren: [secondChild] });
  const descendant = { pid: f.child.pid + 100_000, parentPid: f.child.pid, created: 2 };
  const unrelated = { pid: 123, parentPid: 1, created: 1 };
  snapshots.push(
    [{ pid: f.child.pid, parentPid: process.pid, created: 1 }, descendant],
    [descendant],
    [unrelated],
    [{ pid: secondChild.pid, parentPid: process.pid, created: 1 }],
    [unrelated],
  );
  f.child.stdout.write(output());
  assert.equal((await f.outcome).ok, true);
  await nextTick();
  t.mock.timers.tick(3_000);
  for (let attempt = 0; !f.child.closed && attempt < 20; attempt++) await nextTick();
  assert.equal(f.child.closed, true);
  const next = f.session.sendMessage(f.inputFor("next-turn"), f.emitters);
  for (let attempt = 0; secondChild.stdout.listenerCount("data") === 0 && attempt < 100; attempt++) await nextTick();
  assert.ok(secondChild.stdout.listenerCount("data") > 0);
  assert.equal(f.providerSpawns(), 2);
  secondChild.stdout.write(output());
  assert.equal((await next).responseText, "");
  secondChild.close();
  assert.ok(diagnostics.some(log => log.action === "process.tree_stop.started"));
  assert.ok(diagnostics.some(log => log.action === "process.tree_stop.snapshot"));
  assert.ok(diagnostics.some(log => log.action === "process.tree_stop.verified"));
  assert.ok(diagnostics.some(log => log.action === "turn.cleanup_retry.completed"));
});

test("Windows Claude 清理重试仍未确认时阻止新回合派发", { skip: process.platform !== "win32" }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const diagnostics: Array<{ action: string }> = [];
  t.mock.method(logger, "isDebugEnabled", () => true);
  t.mock.method(logger, "debug", (tag: string, action: string) => {
    if (tag === "engine-interaction") diagnostics.push({ action });
  });
  const secondChild = new FakeClaudeChild();
  const snapshots: Array<Array<{ pid: number; parentPid: number; created: number }> | Error> = [];
  const f = await fixture(t, { treeExitCode: 255, providerChildren: [secondChild], processSnapshots: snapshots });
  const descendant = { pid: f.child.pid + 100_000, parentPid: f.child.pid, created: 2 };
  snapshots.push(
    [{ pid: f.child.pid, parentPid: process.pid, created: 1 }, descendant],
    [descendant],
    [descendant],
  );
  f.child.stdout.write(output());
  assert.equal((await f.outcome).ok, true);
  await nextTick();
  t.mock.timers.tick(3_000);
  for (let attempt = 0; !f.child.closed && attempt < 20; attempt++) await nextTick();
  assert.equal(f.child.closed, true);

  await assert.rejects(f.session.sendMessage(f.inputFor("blocked-next-turn"), f.emitters), {
    code: "claude_interrupt_unconfirmed", verification: "CLAUDE_POST_RESULT_DESCENDANTS_REMAIN",
  });
  assert.equal(f.providerSpawns(), 1, "进程树未确认时不得启动新 provider 回合");
  assert.ok(diagnostics.some(log => log.action === "process.tree_stop.started"));
  assert.ok(diagnostics.some(log => log.action === "process.tree_stop.snapshot"));
  assert.ok(diagnostics.some(log => log.action === "process.tree_stop.unconfirmed"));
  assert.ok(diagnostics.some(log => log.action === "turn.cleanup_retry.failed"));
});

test("Windows Claude 进程查询异常只记录安全错误码和指纹", { skip: process.platform !== "win32" }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const diagnostics: Array<{ action: string; fields: Record<string, unknown> }> = [];
  t.mock.method(logger, "isDebugEnabled", () => true);
  t.mock.method(logger, "debug", (tag: string, action: string, fields: Record<string, unknown>) => {
    if (tag === "engine-interaction") diagnostics.push({ action, fields });
  });
  const snapshots: Array<Array<{ pid: number; parentPid: number; created: number }> | Error> = [];
  const f = await fixture(t, { treeExitCode: 255, processSnapshots: snapshots });
  const descendant = { pid: f.child.pid + 100_000, parentPid: f.child.pid, created: 2 };
  snapshots.push(
    [{ pid: f.child.pid, parentPid: process.pid, created: 1 }, descendant],
    [descendant],
    new Error("SENSITIVE_PROCESS_QUERY_DETAIL"),
  );
  f.child.stdout.write(output());
  assert.equal((await f.outcome).ok, true);
  await nextTick();
  t.mock.timers.tick(3_000);
  for (let attempt = 0; !f.child.closed && attempt < 20; attempt++) await nextTick();
  await assert.rejects(f.session.sendMessage(f.inputFor("query-error-next-turn"), f.emitters), {
    code: "claude_interrupt_unconfirmed", verification: "CLAUDE_POST_RESULT_PROCESS_QUERY_FAILED",
  });
  const failed = diagnostics.filter(log => log.action === "process.tree_stop.unconfirmed").at(-1);
  assert.ok(failed);
  assert.equal(failed.fields.verification, "CLAUDE_POST_RESULT_PROCESS_QUERY_FAILED");
  assert.equal(JSON.stringify(failed.fields).includes("SENSITIVE_PROCESS_QUERY_DETAIL"), false);
  assert.equal(typeof (failed.fields.rootCause as Record<string, unknown>).fingerprint, "string");
});

test("Windows Claude 关闭操作可取消清理恢复期间待派发的新回合", { skip: process.platform !== "win32" }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let f!: Awaited<ReturnType<typeof fixture>>;
  let disposePromise: Promise<void> | null = null;
  const diagnostics: Array<{ action: string }> = [];
  t.mock.method(logger, "isDebugEnabled", () => true);
  t.mock.method(logger, "debug", (tag: string, action: string) => {
    if (tag !== "engine-interaction") return;
    diagnostics.push({ action });
    if (action === "turn.cleanup_retry.started" && !disposePromise) {
      queueMicrotask(() => { disposePromise = f.session.dispose(); });
    }
  });
  const secondChild = new FakeClaudeChild();
  const snapshots: Array<Array<{ pid: number; parentPid: number; created: number }> | Error> = [];
  f = await fixture(t, { treeExitCode: 255, processSnapshots: snapshots, providerChildren: [secondChild] });
  const descendant = { pid: f.child.pid + 100_000, parentPid: f.child.pid, created: 2 };
  const unrelated = { pid: 123, parentPid: 1, created: 1 };
  snapshots.push(
    [{ pid: f.child.pid, parentPid: process.pid, created: 1 }, descendant],
    [descendant],
    [unrelated],
  );
  f.child.stdout.write(output());
  assert.equal((await f.outcome).ok, true);
  await nextTick();
  t.mock.timers.tick(3_000);
  for (let attempt = 0; !f.child.closed && attempt < 20; attempt++) await nextTick();
  assert.equal(f.child.closed, true);

  await assert.rejects(f.session.sendMessage(f.inputFor("cancelled-next-turn"), f.emitters), { code: "turn_interrupted" });
  assert.ok(disposePromise, "关闭操作应与自动清理恢复并发执行");
  await disposePromise;
  assert.equal(f.providerSpawns(), 1, "关闭操作发生后不得派发新 provider 回合");
  assert.ok(diagnostics.some(log => log.action === "turn.cleanup_retry.completed"));
  assert.equal(diagnostics.some(log => log.action === "turn.cleanup_retry.failed"), false,
    "清理成功但派发被取消不能记成清理失败");
});

test("Windows Claude 可在进程快照耗时 6 秒时确认手动终止", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t, { processSnapshotDurationMs: 6_000, treeExitCode: 255 });
  assert.equal(await f.session.interrupt("stdout-turn"), true);
  assert.equal(f.treeStops(), 1);
  assert.equal(f.session.hasActiveTurn(), false);
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "turn_interrupted");
});

test("Windows Claude 等待手动终止快照时不触发启动与回合超时", { skip: process.platform !== "win32" }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const stopping = f.session.interrupt("stdout-turn").then(value => ({ value }), error => ({ error }));
  t.mock.timers.tick(11_000);
  const result = await stopping;
  assert.deepEqual(result, { value: true });
  assert.equal(f.child.killed, false, "等待快照期间只允许进程树终止入口发信号");
  assert.equal(f.treeStops(), 1);
  const outcome = await f.outcome;
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.error.code, "turn_interrupted");
});

for (const exitCode of [128, 255]) {
  test(`Windows Claude 手动终止返回 ${exitCode} 且进程树已退出时解除运行态`, { skip: process.platform !== "win32" }, async t => {
    const f = await fixture(t, { treeExitCode: exitCode });
    assert.equal(await f.session.interrupt("stdout-turn"), true);
    assert.equal(f.session.hasActiveTurn(), false);
    const result = await f.outcome;
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "turn_interrupted");
    await f.session.dispose();
    assert.equal(f.session.canIdleDispose(), true);
  });
}

for (const retry of ["interrupt", "dispose"] as const) {
  test(`Windows Claude 根已退出后 ${retry} 重新核验后代并释放原回合`, { skip: process.platform !== "win32" }, async t => {
    const pid = nextFakePid;
    const root = { pid, parentPid: process.pid, created: 1 };
    const descendant = { pid: pid + 100_000, parentPid: pid, created: 2 };
    const unrelated = { pid: 1, parentPid: 0, created: 1 };
    const f = await fixture(t, { treeExitCode: 128, processSnapshots: [[root, descendant], [descendant], [unrelated]] });
    await assert.rejects(f.session.interrupt("stdout-turn"), { code: "claude_interrupt_unconfirmed" });
    assert.equal((await f.outcome).ok, false);
    assert.equal(f.session.hasActiveTurn(), true);
    if (retry === "interrupt") assert.equal(await f.session.interrupt("stdout-turn"), true);
    else await f.session.dispose();
    assert.equal(f.session.hasActiveTurn(), false);
    assert.equal(f.session.canIdleDispose(), true);
    assert.equal(f.treeStops(), 1, "原 PID 退出后重试只核验，避免终止复用 PID 的进程");
  });
}

for (const scenario of ["child", "grandchild", "reused-no-residue", "unknown-identity", "query-error", "root-reused"] as const) {
  test(`Windows Claude 手动终止独立核验 scenario=${scenario}`, { skip: process.platform !== "win32" }, async t => {
    const pid = nextFakePid;
    const root = { pid, parentPid: process.pid, created: 1 };
    const owned = { pid: pid + 100_000, parentPid: pid, created: 2 };
    const after = [{ pid: 1, parentPid: 0, created: 1 }];
    if (scenario === "child") after.push(owned);
    if (scenario === "grandchild") after.push({ pid: owned.pid + 1, parentPid: owned.pid, created: 3 });
    if (scenario === "unknown-identity") after.push({ ...owned, created: 0 });
    if (scenario === "reused-no-residue") after.push({ ...owned, parentPid: 1, created: 4 }, { pid: owned.pid + 1, parentPid: owned.pid, created: 5 });
    const f = await fixture(t, { treeExitCode: 128, processSnapshots: scenario === "query-error" ? [new Error("query failed")] : [
      [{ ...root, parentPid: scenario === "root-reused" ? 1 : process.pid }, owned], after,
    ] });
    if (scenario === "reused-no-residue") {
      assert.equal(await f.session.interrupt("stdout-turn"), true);
      assert.equal(f.session.hasActiveTurn(), false);
    } else {
      await assert.rejects(f.session.interrupt("stdout-turn"), { code: "claude_interrupt_unconfirmed" });
      assert.equal(f.session.hasActiveTurn(), true);
    }
  });
}

for (const reusedRoot of [false, true]) {
  test(`Windows Claude 重试保留已复用父PID的时间上限 根PID=${reusedRoot}`, { skip: process.platform !== "win32" }, async t => {
    const pid = nextFakePid;
    const root = { pid, parentPid: process.pid, created: 1 };
    const child = { pid: pid + 100_000, parentPid: pid, created: 2 };
    const grandchild = { pid: child.pid + 1, parentPid: child.pid, created: 3 };
    const replacement = { ...(reusedRoot ? root : child), parentPid: 1, created: 4 };
    const unrelated = { pid: child.pid + 2, parentPid: replacement.pid, created: 5 };
    const f = await fixture(t, { treeExitCode: 128, processSnapshots: [
      [root, child], [replacement, grandchild, unrelated], [unrelated],
    ] });
    await assert.rejects(f.session.interrupt("stdout-turn"), { code: "claude_interrupt_unconfirmed" });
    assert.equal((await f.outcome).ok, false);
    assert.equal(f.session.hasActiveTurn(), true);
    assert.equal(await f.session.interrupt("stdout-turn"), true);
    assert.equal(f.session.canIdleDispose(), true);
    assert.equal(f.treeStops(), 1);
  });
}

for (const reusedRoot of [false, true]) {
  test(`Windows Claude 追踪后代新建进程复用已退出PID 根PID=${reusedRoot}`, { skip: process.platform !== "win32" }, async t => {
    const pid = nextFakePid;
    const root = { pid, parentPid: process.pid, created: 1 };
    const child = { pid: pid + 100_000, parentPid: pid, created: 2 };
    const sibling = { pid: child.pid + 1, parentPid: pid, created: 3 };
    const replacement = { pid: reusedRoot ? pid : child.pid, parentPid: sibling.pid, created: 4 };
    const descendant = { pid: child.pid + 2, parentPid: replacement.pid, created: 5 };
    const f = await fixture(t, { treeExitCode: 128, processSnapshots: [
      [root, child, sibling], [sibling, replacement], [replacement, descendant], [descendant], [{ pid: 1, parentPid: 0, created: 1 }],
    ] });
    await assert.rejects(f.session.interrupt("stdout-turn"), { code: "claude_interrupt_unconfirmed" });
    assert.equal((await f.outcome).ok, false);
    await assert.rejects(f.session.interrupt("stdout-turn"), {
      code: "claude_interrupt_unconfirmed", verification: "CLAUDE_POST_RESULT_DESCENDANTS_REMAIN",
    });
    assert.equal(f.session.hasActiveTurn(), true);
    await assert.rejects(f.session.interrupt("stdout-turn"), {
      code: "claude_interrupt_unconfirmed", verification: "CLAUDE_POST_RESULT_DESCENDANTS_REMAIN",
    });
    assert.equal(await f.session.interrupt("stdout-turn"), true);
    assert.equal(f.session.canIdleDispose(), true);
    assert.equal(f.treeStops(), 1);
  });
}

for (const retry of ["interrupt", "dispose"] as const) {
  test(`Windows Claude 首次快照根已退出且后代复用根PID后 ${retry} 可继续核验`, { skip: process.platform !== "win32" }, async t => {
    const pid = nextFakePid;
    const child = { pid: pid + 100_000, parentPid: pid, created: 2 };
    const replacement = { pid, parentPid: child.pid, created: 3 };
    const descendant = { pid: child.pid + 1, parentPid: replacement.pid, created: 4 };
    const f = await fixture(t, { processSnapshots: [
      [child], [child, replacement], [replacement, descendant], [descendant], [{ pid: 1, parentPid: 0, created: 1 }],
    ] });
    const stopping = f.session.interrupt("stdout-turn");
    f.child.close(1);
    await assert.rejects(stopping, { code: "claude_interrupt_unconfirmed" });
    assert.equal((await f.outcome).ok, false);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(retry === "interrupt" ? f.session.interrupt("stdout-turn") : f.session.dispose(), {
        code: "claude_interrupt_unconfirmed", verification: "CLAUDE_POST_RESULT_DESCENDANTS_REMAIN",
      });
      assert.equal(f.session.hasActiveTurn(), true);
    }
    if (retry === "interrupt") assert.equal(await f.session.interrupt("stdout-turn"), true);
    else await f.session.dispose();
    assert.equal(f.session.canIdleDispose(), true);
    assert.equal(f.treeStops(), 0);
  });
}

test("Windows Claude 首次快照根已退出时保留后来发现的根PID复用时间", { skip: process.platform !== "win32" }, async t => {
  const pid = nextFakePid;
  const child = { pid: pid + 100_000, parentPid: pid, created: 2 };
  const replacement = { pid, parentPid: 1, created: 3 };
  const unrelated = { pid: child.pid + 1, parentPid: pid, created: 4 };
  const f = await fixture(t, { processSnapshots: [[child], [child, replacement], [unrelated]] });
  const stopping = f.session.interrupt("stdout-turn");
  f.child.close(1);
  await assert.rejects(stopping, { code: "claude_interrupt_unconfirmed" });
  assert.equal((await f.outcome).ok, false);
  assert.equal(await f.session.interrupt("stdout-turn"), true);
  assert.equal(f.session.canIdleDispose(), true);
  assert.equal(f.treeStops(), 0);
});

test("Windows Claude 初始根身份缺失且复用PID再次缺失身份时仍追踪其后代", { skip: process.platform !== "win32" }, async t => {
  const pid = nextFakePid;
  const child = { pid: pid + 100_000, parentPid: pid, created: 2 };
  const replacement = { pid, parentPid: 1, created: 3 };
  const unknown = { pid, parentPid: child.pid, created: 0 };
  const descendant = { pid: child.pid + 1, parentPid: pid, created: 5 };
  const f = await fixture(t, { processSnapshots: [
    [child], [child, replacement], [child, unknown], [descendant], [{ pid: 1, parentPid: 0, created: 1 }],
  ] });
  const stopping = f.session.interrupt("stdout-turn");
  f.child.close(1);
  await assert.rejects(stopping, { code: "claude_interrupt_unconfirmed" });
  assert.equal((await f.outcome).ok, false);
  await assert.rejects(f.session.interrupt("stdout-turn"), {
    code: "claude_interrupt_unconfirmed", verification: "CLAUDE_POST_RESULT_PROCESS_IDENTITY_INVALID",
  });
  await assert.rejects(f.session.interrupt("stdout-turn"), {
    code: "claude_interrupt_unconfirmed", verification: "CLAUDE_POST_RESULT_DESCENDANTS_REMAIN",
  });
  assert.equal(f.session.hasActiveTurn(), true);
  assert.equal(await f.session.interrupt("stdout-turn"), true);
  assert.equal(f.session.canIdleDispose(), true);
  assert.equal(f.treeStops(), 0);
});

for (const unknownGrandchild of [false, true]) {
  test(`Windows Claude 复核身份缺失后重试仍追踪新发现后代 身份缺失=${unknownGrandchild}`, { skip: process.platform !== "win32" }, async t => {
    const pid = nextFakePid;
    const root = { pid, parentPid: process.pid, created: 1 };
    const child = { pid: pid + 100_000, parentPid: pid, created: 2 };
    const grandchild = { pid: child.pid + 1, parentPid: child.pid, created: unknownGrandchild ? 0 : 3 };
    const unknown = { pid: child.pid + 2, parentPid: pid, created: 0 };
    const descendant = { pid: child.pid + 3, parentPid: grandchild.pid, created: 4 };
    const f = await fixture(t, { treeExitCode: 128, processSnapshots: [
      [root, child], [unknown, child, grandchild], [descendant], [{ pid: 1, parentPid: 0, created: 1 }],
    ] });
    await assert.rejects(f.session.interrupt("stdout-turn"), {
      code: "claude_interrupt_unconfirmed", verification: "CLAUDE_POST_RESULT_PROCESS_IDENTITY_INVALID",
    });
    assert.equal((await f.outcome).ok, false);
    await assert.rejects(f.session.interrupt("stdout-turn"), {
      code: "claude_interrupt_unconfirmed", verification: "CLAUDE_POST_RESULT_DESCENDANTS_REMAIN",
    });
    assert.equal(f.session.hasActiveTurn(), true);
    assert.equal(await f.session.interrupt("stdout-turn"), true);
    assert.equal(f.session.canIdleDispose(), true);
    assert.equal(f.treeStops(), 1);
  });
}

test("Windows Claude 初始快照身份不完整时重试重新读取身份", { skip: process.platform !== "win32" }, async t => {
  const pid = nextFakePid;
  const root = { pid, parentPid: process.pid, created: 1 };
  const child = { pid: pid + 100_000, parentPid: pid, created: 2 };
  const f = await fixture(t, { treeExitCode: 128, processSnapshots: [
    [root, { ...child, created: 0 }], [root, child], [{ pid: 1, parentPid: 0, created: 1 }],
  ] });
  await assert.rejects(f.session.interrupt("stdout-turn"), { code: "claude_interrupt_unconfirmed" });
  assert.equal(f.session.hasActiveTurn(), true);
  assert.equal(await f.session.interrupt("stdout-turn"), true);
  assert.equal((await f.outcome).ok, false);
  await f.session.dispose();
  assert.equal(f.session.canIdleDispose(), true);
});

test("Windows Claude 重试保留首次复核才发现的孙进程身份", { skip: process.platform !== "win32" }, async t => {
  const pid = nextFakePid;
  const root = { pid, parentPid: process.pid, created: 1 };
  const child = { pid: pid + 100_000, parentPid: pid, created: 2 };
  const grandchild = { pid: child.pid + 1, parentPid: child.pid, created: 3 };
  const descendant = { pid: grandchild.pid + 1, parentPid: grandchild.pid, created: 4 };
  const f = await fixture(t, { treeExitCode: 128, processSnapshots: [
    [root, child], [child, grandchild], [descendant], [{ pid: 1, parentPid: 0, created: 1 }],
  ] });
  await assert.rejects(f.session.interrupt("stdout-turn"), { code: "claude_interrupt_unconfirmed" });
  assert.equal((await f.outcome).ok, false);
  await assert.rejects(f.session.interrupt("stdout-turn"), { code: "claude_interrupt_unconfirmed" });
  assert.equal(f.session.hasActiveTurn(), true);
  assert.equal(await f.session.interrupt("stdout-turn"), true);
  assert.equal(f.session.canIdleDispose(), true);
});

for (const flushActiveTurn of [true, false]) {
  test(`Claude dispose flushActiveTurn=${flushActiveTurn} 不丢弃已接收 stdout`, async t => {
    const f = await fixture(t);
    f.child.stdout.write(output());
    await f.session.dispose({ flushActiveTurn });
    assert.equal(f.raw.length, 7);
    assert.equal((await f.outcome).ok, false);
    const count = f.events.length;
    await nextTick();
    assert.equal(f.events.length, count, "dispose 后不能再执行遗留行回调");
  });
}
