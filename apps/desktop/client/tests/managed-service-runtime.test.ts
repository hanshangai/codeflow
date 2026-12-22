import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { OrchestrationId, ThreadId, TurnId, WorkspaceId } from "@codeflowai/shared";

import { ManagedServiceRuntime } from "../src/orchestration/managedServiceRuntime.ts";
import { resolveManagedServiceCommand } from "../src/orchestration/managedServiceCommand.ts";
import { ToolRuntimeService } from "../src/orchestration/toolRuntimeService.ts";
import { openClientDb } from "../src/db/clientDb.js";
import type { WorkspaceLogEntry } from "../src/logger.js";

const scopes = new WeakMap<ManagedServiceRuntime, { db: ReturnType<typeof openClientDb>; root: string; workspaceId: WorkspaceId; instanceId: OrchestrationId }>();

/** 原公开 Runtime 使用真实 SQLite 归属，所有文件留在测试临时根。 */
function createRuntime(t: test.TestContext, options: Omit<ConstructorParameters<typeof ManagedServiceRuntime>[0], "db"> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "managed-runtime-")), db = openClientDb({ dbPath: path.join(root, "application.db") });
  const workspaceId = "runtime-workspace" as WorkspaceId;
  db.workspaces.upsert({ id: workspaceId, title: "服务", path: root });
  const instance = db.orchInstances.create({ workspaceId, workflowId: "runtime-workflow" as any,
    workflowSnapshot: { id: "runtime-workflow", workspaceId, name: "服务", nodes: [], edges: [] } as any,
    intakeSnapshot: { id: "runtime-intake", workspaceId, title: "服务", goal: "服务", workspaceScope: { scopeType: "local_workspace", scopeId: workspaceId } } as any });
  const runtime = new ManagedServiceRuntime({ db, ...options });
  scopes.set(runtime, { db, root, workspaceId, instanceId: instance.id });
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return runtime;
}

/** 持久 thread 与真实 instance 先建好，再给原公开执行入口传上下文。 */
function runtimeContext(runtime: ManagedServiceRuntime, threadId: ThreadId, instanceId: OrchestrationId | null = null) {
  const scope = scopes.get(runtime)!;
  if (!scope.db.threads.get(threadId)) scope.db.threads.create({ id: threadId, workspaceId: scope.workspaceId, engine: "codex", title: "服务" });
  return { workspacePath: scope.root, threadId, instanceId };
}

/** 只返回本例已经持久化的实例身份。 */
function runtimeInstance(runtime: ManagedServiceRuntime): OrchestrationId { return scopes.get(runtime)!.instanceId; }

test("手动停止工具先返回派发结果，实际退出前保留进程状态", async t => {
  const f = stopFixture(t);
  let accepted: unknown;
  const stopping = f.runtime.executeBuiltinTool(getBuiltinTool(f.runtime), {
    action: "stop", serviceId: f.record.serviceId,
  }, runtimeContext(f.runtime, f.threadId, f.instanceId)).then(result => { accepted = result; });
  await new Promise(setImmediate);
  try {
    assert.equal((accepted as { stopDispatched?: boolean } | undefined)?.stopDispatched, true);
    assert.equal(f.record.status, "ready");
    assert.deepEqual(f.child.signals, ["SIGKILL"]);
  } finally {
    f.child.emit("exit");
    await stopping;
  }
});

test("有限任务收到进程面板的停止派发后仍等待实际退出", async t => {
  const f = stopFixture(t);
  const turnId = "panel-stop-turn" as TurnId;
  const done = Promise.withResolvers<void>();
  Object.assign(f.record, { task: { progress: { turnId }, waitForExit: true, done: done.promise, finish: done.resolve } });
  let settled = false;
  const result = f.runtime.waitForTurnTasks(f.threadId, turnId).finally(() => { settled = true; });
  try {
    assert.equal(await f.runtime.stopThreadService(f.threadId, f.record.serviceId, "panel-stop-test"), true);
    await new Promise(setImmediate);
    assert.equal(settled, false);
  } finally {
    (f.runtime as any).finalizeTerminalRecord(f.record, "stopped", "manual-stop");
  }
  assert.equal((await result)[0]?.status, "stopped");
});

test("有限任务根进程已退出仍持有输出时，面板不能报告停止已派发", async t => {
  const f = stopFixture(t);
  const turnId = "panel-unconfirmed" as TurnId;
  const done = Promise.withResolvers<void>();
  Object.assign(f.record, { task: { progress: { turnId }, waitForExit: true, done: done.promise, finish: done.resolve } });
  f.child.exitCode = 0;
  try {
    await assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId, "panel-unconfirmed-test"),
      { code: "MANAGED_SERVICE_STOP_DISPATCH_FAILED" });
    assert.equal(f.runtime.hasLiveTurnTasks(f.threadId, turnId), true);
    assert.equal(f.runtime.listThreadServices(f.threadId)[0]?.stopDispatched, undefined);
    assert.deepEqual(f.child.signals, []);
  } finally {
    (f.runtime as any).finalizeTerminalRecord(f.record, "exited", "process-exit");
  }
});

test("升级已派发停止的托管进程无需等退出便可关闭原 Client", { timeout: 1500 }, async t => {
  const f = stopFixture(t);
  await f.runtime.requestUpdateStops("update-dispatch", new AbortController().signal, () => null);
  assert.deepEqual(f.child.signals, ["SIGKILL"]);
  assert.equal(f.runtime.listThreadServices(f.threadId)[0]?.stopDispatched, true);
  await f.runtime.disposeInstanceServices(f.instanceId);
  await f.runtime.disposeAllServices();
  assert.equal(f.child.exitCode, null);
  assert.deepEqual(f.child.signals, ["SIGKILL"]);
});

test("普通桌面退出发出强制停止后立即解除回合等待，不发布已停止", { timeout: 5000 }, async t => {
  const changes: string[] = [];
  const runtime = createRuntime(t, { onChanged: event => { changes.push(event.status); } });
  const ctx = { ...runtimeContext(runtime, "desktop-quit" as ThreadId), turnId: "quit-turn" as TurnId };
  await runtime.executeBuiltinTool(getBuiltinTool(runtime), {
    serviceId: "task", command: process.execPath, args: ["-e", "setTimeout(() => {}, 3500)"],
  }, ctx);
  const waiting = assert.rejects(runtime.waitForTurnTasks(ctx.threadId, ctx.turnId), { terminationKind: "manual_interrupt" });
  runtime.requestDesktopQuitStops("quit-test");
  try {
    await waiting;
    assert.equal(runtime.hasLiveTurnTasks(ctx.threadId, ctx.turnId), false);
  } finally {
    // 测试保留工作目录到子进程实际退出，避免 Windows 在测试清理时报目录占用。
    const deadline = Date.now() + 4000;
    while (runtime.listThreadServices(ctx.threadId)[0]?.exitedAt == null && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const [service] = runtime.listThreadServices(ctx.threadId);
  assert.ok(service?.exitedAt);
  assert.notEqual(service.exitCode, 0, "测试进程应收到强制停止");
  assert.equal(changes.includes("stopped"), false);
});

test("普通退出解除进程面板里已在等待的停止请求", { timeout: 1500 }, async t => {
  const f = stopFixture(t);
  const stopping = assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), { terminationKind: "manual_interrupt" });
  await new Promise(setImmediate);
  assert.deepEqual(f.child.signals, [undefined]);
  f.runtime.requestDesktopQuitStops("quit-existing-stop");
  await stopping;
  assert.deepEqual(f.child.signals, [undefined, "SIGKILL"]);
  assert.equal(f.record.status, "ready");
  // 只清理测试留下的模拟监听器，无需让业务等待这个事件。
  f.child.emit("exit");
});

test("普通回合自动等待无探针后台任务的退出，重复请求沿用同一次运行", { timeout: 5000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "monitored" as ThreadId), turnId: "turn-monitored" as TurnId };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const input = { serviceId: "build", command: process.execPath,
    args: ["-e", `console.log('[release] phase local-materials');
      setTimeout(()=>console.error('[release] phase desktop-build'),30);
      setTimeout(()=>console.log('build output'),60);
      setTimeout(()=>process.exit(7),100);`] };
  await runtime.executeBuiltinTool(tool, input, ctx);
  while (runtime.listThreadServices(ctx.threadId)[0]?.exitedAt == null) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await assert.rejects(runtime.executeBuiltinTool(tool, { ...input, ready: { delayMs: 200 } }, ctx), /MANAGED_TURN_TASK_ALREADY_RUNNING/);
  const [result] = await runtime.waitForTurnTasks(ctx.threadId, ctx.turnId);
  assert.equal(result?.exitCode, 7);
  assert.equal(result?.progress?.phase, "desktop-build");
  const retry = await runtime.executeBuiltinTool(tool, input, ctx) as { reused: boolean; exitCode: number };
  assert.equal(retry.reused, true);
  assert.equal(retry.exitCode, 7);
});

test("有限任务在退出后交付结果，保留阶段与双路输出供下一步使用", { timeout: 5000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "awaited" as ThreadId), turnId: "turn-awaited" as TurnId, waitForExit: true };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  let ready = false;
  const result = await runtime.executeBuiltinTool(tool, {
    serviceId: "build", logFile: "build.log", command: process.execPath,
    args: ["-e", "console.log('[release] phase build'); console.error('stderr output');"],
  }, { ...ctx, onProgress: snapshot => { ready ||= snapshot.status === "ready"; } });
  assert.ok(ready);
  assert.match(fs.readFileSync(path.join(ctx.workspacePath, "build.log"), "utf8"), /\[release\] phase build/u);
  assert.match(fs.readFileSync(path.join(ctx.workspacePath, "build.log"), "utf8"), /stderr output/u);
  const { status, exitCode, logFile, progress } = result as { status: string; exitCode: number; logFile: string; progress: { phase: string } };
  assert.deepEqual({ status, exitCode, logFile, phase: progress.phase }, { status: "exited", exitCode: 0, logFile: "build.log", phase: "build" });
  const next = await runtime.executeBuiltinTool(tool, { serviceId: "next", command: process.execPath, args: ["-e", ""] }, ctx) as { status: string; exitCode: number };
  assert.equal(next.status, "exited");
  assert.equal(next.exitCode, 0);
});

test("有限任务非零退出后返回诊断，串行诊断和重试保留原失败记录", { timeout: 5000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "failed" as ThreadId), turnId: "turn-failed" as TurnId, waitForExit: true };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const started = Promise.withResolvers<void>();
  const toolRuntime = new ToolRuntimeService(ctx.workspacePath, {
    db: scopes.get(runtime)!.db, managedServices: runtime, threadId: ctx.threadId,
    managedServiceTurn: { ...ctx, onProgress: snapshot => { if (snapshot.status === "ready") started.resolve(); } },
  });
  const build = {
    action: "ensure", serviceId: "build", command: process.execPath, logFile: "build.log",
    args: ["-e", "console.error('build diagnostic token=example-token'); setTimeout(() => process.exit(7), 300)"],
  };
  const resultPromise = toolRuntime.execute(tool, build, "full-access");
  await started.promise;
  const skipped = toolRuntime.execute(tool, {
    action: "ensure", serviceId: "publish", command: process.execPath, args: ["-e", ""],
  }, "full-access");
  const [result, blocked] = await Promise.all([resultPromise, skipped]);
  assert.equal(result.ok, false);
  if (result.ok) assert.fail("应返回后台任务失败");
  assert.equal(result.code, "MANAGED_TURN_TASK_NONZERO_EXIT");
  assert.equal(result.exitCode, 7);
  assert.equal(result.logFile, "build.log");
  assert.match(result.stderr ?? "", /build diagnostic token=\[REDACTED\]/);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, "MANAGED_TURN_TASK_NONZERO_EXIT");
  assert.equal(blocked.exitCode, 7);
  assert.deepEqual(runtime.listThreadServices(ctx.threadId).map(service => service.serviceId), ["build"]);
  const reused = await toolRuntime.execute(tool, { ...build, args: ["-e", ""] }, "full-access");
  assert.equal(reused.ok, false);
  if (!reused.ok) assert.equal(reused.code, "MANAGED_TURN_TASK_NONZERO_EXIT");
  assert.deepEqual(runtime.listThreadServices(ctx.threadId).map(service => service.serviceId), ["build"]);
  const repeated = await toolRuntime.execute(tool, build, "full-access");
  assert.equal(repeated.ok, false);
  assert.equal(repeated.code, "MANAGED_TURN_TASK_NONZERO_EXIT");
  assert.equal(repeated.exitCode, 7);
  const changedLog = await toolRuntime.execute(tool, { ...build, logFile: "build-copy.log" }, "full-access");
  assert.equal(changedLog.ok, false);
  assert.equal(changedLog.logFile, "build.log");
  assert.equal(fs.existsSync(path.join(ctx.workspacePath, "build-copy.log")), false);
  const diagnosis = await toolRuntime.execute(tool, {
    action: "ensure", serviceId: "diagnosis", command: process.execPath, args: ["-e", ""],
  }, "full-access");
  assert.equal(diagnosis.ok, true, JSON.stringify(diagnosis));
  const retry = await toolRuntime.execute(tool, {
    action: "ensure", serviceId: "build", command: process.execPath, args: ["-e", ""], reuseExisting: false, logFile: "build-retry.log",
  }, "full-access");
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(runtime.listThreadServices(ctx.threadId).find(service => service.serviceId === "build")?.exitCode, 0);
  assert.ok(runtime.listThreadServices(ctx.threadId).some(service => service.displayName === "build" && service.exitCode === 7));
  assert.match(fs.readFileSync(path.join(ctx.workspacePath, "build.log"), "utf8"), /build diagnostic/);
});

test("未指定日志文件时在非零退出结果中返回有界脱敏诊断", { timeout: 5000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "failed-output" as ThreadId), turnId: "turn-output" as TurnId, waitForExit: true };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const toolRuntime = new ToolRuntimeService(ctx.workspacePath, {
    db: scopes.get(runtime)!.db, managedServices: runtime, threadId: ctx.threadId, managedServiceTurn: ctx,
  });
  const failed = await toolRuntime.execute(tool, {
    action: "ensure", serviceId: "test", command: process.execPath,
    args: ["-e", "console.log('x'.repeat(5000)); console.log('check summary'); const b=Buffer.from('failure token=demo-sensitive\\n错误','utf8'); process.stderr.write(b.subarray(0,-4)); setTimeout(()=>process.stderr.write(b.subarray(-4)),100); process.exitCode=1"],
  }, "full-access");
  if (failed.ok) assert.fail("应保留非零退出失败");
  assert.equal(failed.code, "MANAGED_TURN_TASK_NONZERO_EXIT");
  assert.equal(failed.logFile, undefined);
  assert.match(failed.stdout ?? "", /check summary/);
  assert.ok(failed.stdout!.length <= 4000);
  assert.equal(failed.stderr, "failure token=[REDACTED]\n错误");

  const boundary = await toolRuntime.execute(tool, {
    action: "ensure", serviceId: "exact-limit", command: process.execPath,
    args: ["-e", "process.stderr.write('x'.repeat(3997)+'END'); process.exitCode=1"],
  }, "full-access");
  if (boundary.ok) assert.fail("应保留非零退出失败");
  assert.equal(boundary.stderr?.length, 4000);
  assert.ok(boundary.stderr?.endsWith("END"));
});

test("有限任务拒绝隐藏输出的 shell 重定向及覆盖现有日志", { timeout: 5000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "redirected" as ThreadId), turnId: "turn-redirected" as TurnId, waitForExit: true };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const logfile = path.join(ctx.workspacePath, "build.log");
  fs.writeFileSync(logfile, "original");
  for (const [command, args] of [
    ["cmd.exe", ["/c", "node build.js > build.log 2>&1"]],
    ["cmd.exe", ["/d", "/c", '"echo payload > nul"']],
    ["cmd.exe", ["/d/c", "echo payload > nul"]],
    ["cmd.exe", ["/d", "/cecho payload > nul"]],
    ["cmd.exe", ["/d", "/s", "/c", '"echo BEFORE & echo HIDDEN > NUL & echo AFTER"']],
    ["powershell.exe", ["-Command", "node build.js *> build.log"]],
    ["powershell.exe", ["-NoProfile", "-ec", Buffer.from("Write-Output HIDDEN > $null", "utf16le").toString("base64")]],
    ["powershell.exe", ["-NoProfile", "-ec", Buffer.from('Write-Output @"\n$(Write-Output HIDDEN > $null)\n"@', "utf16le").toString("base64")]],
    ["/bin/bash", ["-lc", "node build.js >> build.log 2>&1"]],
    ["/bin/bash", ["-c", 'printf "<%s>\\n" "$(printf HIDDEN > /dev/null)"']],
  ] as const) {
    await assert.rejects(runtime.executeBuiltinTool(tool, {
      serviceId: "redirected", command, args,
    }, ctx), { code: "MANAGED_TASK_OUTPUT_REDIRECTED" });
  }
  await assert.rejects(runtime.executeBuiltinTool(tool, {
    serviceId: "redirected", command: "/bin/bash", args: ["-c", "(printf HIDDEN; exit 17) &"],
  }, ctx), { code: "MANAGED_TASK_BACKGROUND_OPERATOR" });
  await assert.rejects(runtime.executeBuiltinTool(tool, {
    serviceId: "redirected", command: "cmd.exe", args: ["/d", "/k", "cmd /d /c exit 7"],
  }, ctx), { code: "MANAGED_TASK_BACKGROUND_OPERATOR" });
  await assert.rejects(runtime.executeBuiltinTool(tool, {
    serviceId: "next", command: process.execPath, args: ["-e", ""],
  }, ctx), { code: "MANAGED_TASK_BACKGROUND_OPERATOR" });
  await assert.rejects(runtime.executeBuiltinTool(tool, {
    serviceId: "redirected", logFile: "build.log", command: process.execPath, args: ["-e", ""],
  }, ctx), { code: "MANAGED_TASK_LOG_OPEN_FAILED" });
  assert.equal(fs.readFileSync(logfile, "utf8"), "original");
});

test("有限任务允许引号内的字面大于号和 Bash 位置参数", { timeout: 10_000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "literal-shell" as ThreadId), turnId: "turn-literal-shell" as TurnId, waitForExit: true };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const windows = process.platform === "win32";
  const shell = windows ? "powershell.exe" : "/bin/sh";
  const args = windows ? ["-NoProfile", "-NonInteractive", "-Command", "Write-Output 'A > B' # > in a comment"]
    : ["-c", "printf '%s\\n' 'A > B' # > in a comment"];
  await runtime.executeBuiltinTool(tool, { serviceId: "literal", command: shell, args, logFile: "literal.log" }, ctx);
  assert.match(fs.readFileSync(path.join(ctx.workspacePath, "literal.log"), "utf8"), /A > B/u);
  if (windows) {
    const code = Buffer.from("Write-Output 'A > B'", "utf16le").toString("base64");
    await runtime.executeBuiltinTool(tool, { serviceId: "encoded-literal", command: shell,
      args: ["-NoProfile", "-ec", code], logFile: "encoded.log" }, ctx);
    assert.match(fs.readFileSync(path.join(ctx.workspacePath, "encoded.log"), "utf8"), /A > B/u);
    await runtime.executeBuiltinTool(tool, { serviceId: "here-string", command: shell,
      args: ["-NoProfile", "-NonInteractive", "-Command", "Write-Output @'\nIt's > still text\n'@"], logFile: "here-string.log" }, ctx);
    assert.match(fs.readFileSync(path.join(ctx.workspacePath, "here-string.log"), "utf8"), /It's > still text/u);
  }
  const bash = windows ? path.join(process.env.ProgramFiles ?? "", "Git", "bin", "bash.exe") : "/bin/bash";
  if (fs.existsSync(bash)) {
    await runtime.executeBuiltinTool(tool, { serviceId: "positional", command: bash,
      args: ["-c", "[[ z > a ]] && printf '%s\\n' \"$1\" && printf '%s\\n' $((3 & 1))", "_", "A > B"], logFile: "positional.log" }, ctx);
    assert.match(fs.readFileSync(path.join(ctx.workspacePath, "positional.log"), "utf8"), /A > B/u);
    await runtime.executeBuiltinTool(tool, { serviceId: "here-document", command: bash,
      args: ["-c", "cat <<EOF # > in a comment\nA > B\nEOF"], logFile: "here-document.log" }, ctx);
    assert.match(fs.readFileSync(path.join(ctx.workspacePath, "here-document.log"), "utf8"), /A > B/u);
  }
});

test("有限任务通过显式 cmd 保留含空格程序路径的原生命令引号", { skip: process.platform !== "win32", timeout: 5000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "cmd-quoted" as ThreadId), turnId: "turn-cmd-quoted" as TurnId, waitForExit: true };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const script = path.join(ctx.workspacePath, "build script.cmd");
  fs.writeFileSync(script, "@echo off\r\necho quoted executable\r\n");
  await runtime.executeBuiltinTool(tool, { serviceId: "cmd", command: "cmd.exe",
    args: ["/d", "/s", "/c", '""' + script + '""'], logFile: "cmd.log" }, ctx);
  assert.match(fs.readFileSync(path.join(ctx.workspacePath, "cmd.log"), "utf8"), /quoted executable/u);
  await runtime.executeBuiltinTool(tool, { serviceId: "cmd-argv", command: "cmd.exe",
    args: ["/d", "/c", "node", "-p", "JSON.stringify(process.argv.slice(1))", "hello world", "A > B"],
    logFile: "cmd-argv.log", env: { PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH ?? "") } }, ctx);
  assert.equal(fs.readFileSync(path.join(ctx.workspacePath, "cmd-argv.log"), "utf8").trim(), '["hello world","A > B"]');
});

test("有限任务启动失败后须修正原任务，才允许启动下一步", { timeout: 5000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "startup-gate" as ThreadId), turnId: "turn-startup-gate" as TurnId, waitForExit: true };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const normal = { command: process.execPath, args: ["-e", ""] };
  const advance = { ...normal, serviceId: "next", args: ["-e", "require('node:fs').writeFileSync('side-effect', '')"] };
  const sideEffect = path.join(ctx.workspacePath, "side-effect");
  await assert.rejects(runtime.executeBuiltinTool(tool, {
    ...normal, serviceId: "build", command: path.join(ctx.workspacePath, "missing-command"),
  }, ctx), /ENOENT/u);
  await assert.rejects(runtime.executeBuiltinTool(tool, advance, ctx), /ENOENT/u);
  assert.equal(fs.existsSync(sideEffect), false);
  fs.writeFileSync(path.join(ctx.workspacePath, "build.log"), "keep");
  await assert.rejects(runtime.executeBuiltinTool(tool, {
    ...normal, serviceId: "build", logFile: "build.log",
  }, ctx), { code: "MANAGED_TASK_LOG_OPEN_FAILED" });
  await assert.rejects(runtime.executeBuiltinTool(tool, advance, ctx), { code: "MANAGED_TASK_LOG_OPEN_FAILED" });
  assert.equal(fs.existsSync(sideEffect), false);
  await runtime.executeBuiltinTool(tool, { ...normal, serviceId: "build", logFile: "fresh.log" }, ctx);
  await runtime.executeBuiltinTool(tool, advance, ctx);
  assert.equal(fs.existsSync(sideEffect), true);
});

for (const boundary of ["database", "events"] as const) test("前项退出码为零也须等待终态收尾 " + boundary, { timeout: 5000 }, async t => {
  const threadId = "terminal-gate" as ThreadId;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const terminalFailure = new Error("terminal-notification-failed");
  let buildNotifications = 0;
  /** 延迟终态确认，暴露后续命令是否提前启动。 */
  const failTerminal = async () => { reached.resolve(); await release.promise; throw terminalFailure; };
  const runtime = createRuntime(t, { async withLegacyDatabase(requestId, operation) {
    if (boundary === "database" && requestId === "managed-service:" + threadId + ":build" && ++buildNotifications === 3) {
      await failTerminal();
    }
    return operation();
  } });
  const ctx = { ...runtimeContext(runtime, threadId), turnId: "turn-terminal-gate" as TurnId, waitForExit: true,
    flushTerminalProgress: boundary === "events" ? failTerminal : undefined };
  const tool = getBuiltinTool(runtime);
  const build = runtime.executeBuiltinTool(tool, { serviceId: "build", command: process.execPath, args: ["-e", ""] }, ctx);
  const buildFailed = assert.rejects(build, { code: "MANAGED_TURN_TASK_FAILED", cause: terminalFailure });
  try {
    assert.equal(await Promise.race([reached.promise.then(() => true), build.then(() => false, () => false)]), true);
    const next = runtime.executeBuiltinTool(tool, {
      serviceId: "next", command: process.execPath, args: ["-e", "require('node:fs').writeFileSync('side-effect', '')"],
    }, ctx);
    const nextFailed = assert.rejects(next, { code: "MANAGED_TURN_TASK_FAILED", cause: terminalFailure });
    await new Promise(setImmediate);
    release.resolve();
    await Promise.all([buildFailed, nextFailed]);
    assert.equal(fs.existsSync(path.join(ctx.workspacePath, "side-effect")), false);
  } finally {
    release.resolve();
    await buildFailed;
    await assert.rejects(runtime.disposeAllServices(), error => error === terminalFailure);
  }
});

test("停止回合只停止其后台任务，带探针的常驻服务就绪后独立运行", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "monitored-stop" as ThreadId), turnId: "turn-stop" as TurnId };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const input = { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] };
  await runtime.executeBuiltinTool(tool, { ...input, serviceId: "server", ready: { delayMs: 50 } }, ctx);
  assert.deepEqual(await runtime.waitForTurnTasks(ctx.threadId, ctx.turnId), []);
  await runtime.executeBuiltinTool(tool, { ...input, serviceId: "build" }, ctx);
  const completion = runtime.waitForTurnTasks(ctx.threadId, ctx.turnId);
  assert.equal(await runtime.stopTurnTasks(ctx.threadId, "other-turn" as TurnId), false);
  assert.equal(await runtime.stopTurnTasks(ctx.threadId, ctx.turnId), true);
  assert.equal((await completion)[0]?.status, "stopped");
  assert.equal(runtime.listThreadServices(ctx.threadId).find(item => item.serviceId === "server")?.status, "ready");
});

test("带就绪探针的服务服从回合取消，启动被拒绝后没有进程记录", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "cancel-before-ready" as ThreadId), turnId: "turn-cancel" as TurnId };
  const cancelled = new Error("turn cancelled");
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  await assert.rejects(runtime.executeBuiltinTool(tool, { serviceId: "server", command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 200 } }, {
    ...ctx, assertCurrent() { throw cancelled; },
  }), error => error === cancelled);
  assert.deepEqual(runtime.listThreadServices(ctx.threadId), []);
});

test("停止回合会回收仍在等待就绪的服务", { timeout: 5000 }, async t => {
  let starting!: () => void;
  const registered = new Promise<void>(resolve => { starting = resolve; });
  const runtime = createRuntime(t, { onChanged: event => { if (event.reason === "starting") starting(); } }), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "cancel-starting" as ThreadId), turnId: "turn-cancel" as TurnId };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const attempt = runtime.executeBuiltinTool(tool, { serviceId: "server", command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 2000 } }, ctx);
  const settled = Promise.allSettled([attempt]);
  await registered;
  assert.equal(await runtime.stopTurnTasks(ctx.threadId, ctx.turnId), true);
  assert.equal((await settled)[0]?.status, "rejected");
  assert.equal(runtime.listThreadServices(ctx.threadId)[0]?.status, "stopped");
});

test("Windows 托管命令从任务 PATH 解析批处理，并保留空参数与带空格参数", { skip: process.platform !== "win32", timeout: 8000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "windows-launch" as ThreadId), turnId: "windows-launch-turn" as TurnId };
  const bin = path.join(ctx.workspacePath, "shim bin");
  fs.mkdirSync(bin);
  const fixture = path.join(bin, "arg probe.cjs");
  const resultFile = path.join(bin, "args.json");
  fs.writeFileSync(fixture, "require('node:fs').writeFileSync(process.env.MANAGED_TEST_RESULT, JSON.stringify(process.argv.slice(2))); console.log('args-recorded');");
  fs.writeFileSync(path.join(bin, "managed-fixture.cmd"), `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`);
  const env = { PATH: bin, MANAGED_TEST_RESULT: resultFile };
  const args = ["--filter", "@scope/pkg", "含 空格", "", "C:\\Program Files\\test\\"];
  await runtime.executeBuiltinTool(tool, { serviceId: "shim", command: "managed-fixture", args, env }, ctx);
  assert.equal((await runtime.waitForTurnTasks(ctx.threadId, ctx.turnId))[0]?.exitCode, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(resultFile, "utf8")), args);
  const invalid = { serviceId: "invalid-shim", command: "managed-fixture", args: ["%MANAGED_TEST_RESULT%"], env };
  await assert.rejects(runtime.executeBuiltinTool(tool, invalid, ctx), /MANAGED_SERVICE_BATCH_ARGUMENT_INVALID/u);
  assert.equal(runtime.listThreadServices(ctx.threadId).find(item => item.serviceId === invalid.serviceId)?.startupFailure?.code,
    "MANAGED_SERVICE_BATCH_ARGUMENT_INVALID");
});

test("Windows 托管 pnpm 使用原生入口保留正则参数", { skip: process.platform !== "win32", timeout: 12000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const threadContext = runtimeContext(runtime, "windows-pnpm-argv" as ThreadId);
  const ctx = { ...threadContext, turnId: "windows-pnpm-argv-turn" as TurnId, waitForExit: true };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const bin = path.join(ctx.workspacePath, "npm bin");
  const cli = path.join(bin, "node_modules", "pnpm", "bin", "pnpm.cjs");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "console.log(JSON.stringify(process.argv.slice(2)));");
  const shim = path.join(bin, "pnpm.cmd");
  fs.writeFileSync(shim, [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pnpm\\bin\\pnpm.cjs" %*', '',
  ].join("\r\n"));
  const env = { PATH: [bin, path.dirname(process.execPath)].join(path.delimiter), PATHEXT: ".EXE;.CMD" };
  const args = ["exec", "playwright", "test", "--grep", "慢速历史分页|会话贴底", '含 "引号"', "", "C:\\Program Files\\test\\"];
  const task = await runtime.executeBuiltinTool(tool, { serviceId: "pnpm-regex", command: "pnpm", args, env, logFile: "pnpm-regex.log" }, ctx) as { exitCode: number };
  assert.equal(task?.exitCode, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ctx.workspacePath, "pnpm-regex.log"), "utf8")), args);
  assert.equal(runtime.listThreadServices(ctx.threadId).some(item => item.startupFailure), false);

  const customBin = path.join(ctx.workspacePath, "custom bin");
  fs.mkdirSync(path.join(customBin, "node_modules", "pnpm", "bin"), { recursive: true });
  fs.copyFileSync(cli, path.join(customBin, "node_modules", "pnpm", "bin", "pnpm.cjs"));
  fs.writeFileSync(path.join(customBin, "pnpm.cmd"), "echo custom setup\r\n" + fs.readFileSync(shim, "utf8"));
  const customEnv = { ...env, PATH: [customBin, env.PATH].join(path.delimiter) };
  assert.throws(() => resolveManagedServiceCommand("pnpm", args, ctx.workspacePath, customEnv),
    { code: "MANAGED_SERVICE_BATCH_ARGUMENT_INVALID" });
  assert.throws(() => resolveManagedServiceCommand("pnpm", ["bad\0arg"], ctx.workspacePath, env),
    { code: "MANAGED_SERVICE_BATCH_ARGUMENT_INVALID" });

  const standardShim = fs.readFileSync(shim, "utf8");
  const assertRejected = (taskEnv: NodeJS.ProcessEnv) => assert.throws(
    () => resolveManagedServiceCommand("pnpm", args, ctx.workspacePath, taskEnv),
    { code: "MANAGED_SERVICE_BATCH_ARGUMENT_INVALID" });
  await t.test("模板中的非标准空白不能被忽略", () => {
    fs.writeFileSync(shim, "\u00a0" + standardShim);
    assertRejected(env);
  });
  fs.writeFileSync(shim, standardShim);
  await t.test("不能越过 PATH 中更早的 node 命令", () => {
    fs.writeFileSync(path.join(bin, "node.cmd"), "@echo fixture\r\n");
    assertRejected(env);
    fs.rmSync(path.join(bin, "node.cmd"));
  });
  await t.test("不能越过批处理会优先搜索的工作目录", () => {
    fs.writeFileSync(path.join(ctx.workspacePath, "node.cmd"), "@echo fixture\r\n");
    assertRejected(env);
    assert.equal(resolveManagedServiceCommand("pnpm", args, ctx.workspacePath,
      { ...env, NODEFAULTCURRENTDIRECTORYINEXEPATH: "1" }).command.toLowerCase(), process.execPath.toLowerCase());
    fs.rmSync(path.join(ctx.workspacePath, "node.cmd"));
  });
  await t.test("遵循任务 PATHEXT", () => {
    assertRejected({ ...env, PATHEXT: ".CMD" });
  });
  await t.test("任务非零退出时保留退出码且只运行一次", async () => {
    fs.writeFileSync(cli, "console.log('ran'); process.exitCode = 7;");
    await assert.rejects(runtime.executeBuiltinTool(tool, {
      serviceId: "pnpm-exit", command: "pnpm", args, env, logFile: "pnpm-exit.log",
    }, ctx), { code: "MANAGED_TURN_TASK_NONZERO_EXIT", serviceId: "pnpm-exit", exitCode: 7 });
    assert.equal(fs.readFileSync(path.join(ctx.workspacePath, "pnpm-exit.log"), "utf8").trim(), "ran");
  });
  await t.test("停止独立服务时回收备用入口与其子进程", async () => {
    const pidFile = path.join(ctx.workspacePath, "pnpm-child.pid");
    fs.writeFileSync(cli, `const child = require('node:child_process').spawn(process.execPath,
      ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      console.log('pnpm-ready'); setTimeout(() => {}, 5000);`);
    const running = await runtime.executeBuiltinTool(tool, {
      serviceId: "pnpm-service", command: "pnpm", args, env, ready: { stdoutPattern: "pnpm-ready" },
    }, threadContext) as { pid: number };
    const childPid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(running.pid > 0 && childPid > 0);
    assert.equal(await runtime.stopThreadService(ctx.threadId, "pnpm-service"), true);
    assert.throws(() => process.kill(running.pid, 0), { code: "ESRCH" });
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
  });
});

test("Windows 批处理的位置参数保留等号、逗号和分号", { skip: process.platform !== "win32", timeout: 8000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = runtimeContext(runtime, "windows-batch-delimiters" as ThreadId);
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const batch = path.join(ctx.workspacePath, "args.cmd");
  fs.writeFileSync(batch, `@echo off\r\nif not "%~1:%~2:%~3"=="--filter=app:a,b:a;b" exit /b 1\r\necho ready\r\n"${process.execPath}" -e "setTimeout(()=>{},5000)"\r\n`);
  await runtime.executeBuiltinTool(tool, { serviceId: "args", command: batch, args: ["--filter=app", "a,b", "a;b"],
    ready: { stdoutPattern: "ready" } }, ctx);
});

test("Windows 拒绝在命令解释器会换目录的路径下启动批处理，且查找遵循 PATHEXT", { skip: process.platform !== "win32" }, t => {
  const runtime = createRuntime(t);
  const ctx = runtimeContext(runtime, "windows-command-boundary" as ThreadId);
  const batch = path.join(ctx.workspacePath, "service.cmd");
  fs.writeFileSync(batch, "@echo off\r\n");
  assert.throws(() => resolveManagedServiceCommand(batch, [], "\\\\example.invalid\\repo", {}),
    { code: "MANAGED_SERVICE_BATCH_CWD_UNSUPPORTED" });
  // 用隔离目录验证 PATHEXT，避免宿主 Node 目录中的同名命令影响断言。
  const nativePath = path.join(ctx.workspacePath, "resolve-only.EXE");
  fs.writeFileSync(nativePath, "");
  assert.equal(resolveManagedServiceCommand("resolve-only", [], ctx.workspacePath,
    { PATH: ctx.workspacePath, PATHEXT: ".EXE" }).command, nativePath);
  assert.throws(() => resolveManagedServiceCommand("resolve-only", [], ctx.workspacePath,
    { PATH: ctx.workspacePath, PATHEXT: ".CMD" }), { code: "ENOENT" });
});

test("取消 Windows 批处理任务时回收命令解释器和其子进程", { skip: process.platform !== "win32", timeout: 12000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "windows-cancel" as ThreadId), turnId: "windows-cancel-turn" as TurnId };
  const childScript = path.join(ctx.workspacePath, "wait.cjs");
  const childPidFile = path.join(ctx.workspacePath, "child.pid");
  const batch = path.join(ctx.workspacePath, "wait.cmd");
  fs.writeFileSync(childScript, "require('node:fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);");
  fs.writeFileSync(batch, `@echo off\r\n"${process.execPath}" "${childScript}" "${childPidFile}"\r\n`);
  const started = await runtime.executeBuiltinTool(tool, { serviceId: "wait", command: batch }, ctx) as { pid: number };
  t.after(async () => { await runtime.stopTurnTasks(ctx.threadId, ctx.turnId); });
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(childPidFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  const childPid = Number(fs.readFileSync(childPidFile, "utf8"));
  assert.ok(childPid > 0 && started.pid > 0);
  assert.equal(await runtime.stopTurnTasks(ctx.threadId, ctx.turnId), true);
  assert.throws(() => process.kill(started.pid, 0), { code: "ESRCH" });
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
});

test("停止独立 Windows 批处理服务时回收实际服务进程", { skip: process.platform !== "win32", timeout: 12000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = runtimeContext(runtime, "windows-standalone" as ThreadId);
  const script = path.join(ctx.workspacePath, "service.cjs");
  const pidFile = path.join(ctx.workspacePath, "child.pid");
  const batch = path.join(ctx.workspacePath, "service.cmd");
  fs.writeFileSync(script, "require('node:fs').writeFileSync(process.argv[2], String(process.pid)); console.log('service-ready'); setTimeout(() => {}, 5000);");
  fs.writeFileSync(batch, `@echo off\r\n"${process.execPath}" "${script}" "${pidFile}"\r\n`);
  const running = await runtime.executeBuiltinTool(tool, { serviceId: "service", command: batch,
    ready: { stdoutPattern: "service-ready" } }, ctx) as { pid: number };
  const childPid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(childPid > 0 && running.pid > 0);
  const stopped = await runtime.stopThreadService(ctx.threadId, "service");
  assert.equal(stopped, true);
  assert.throws(() => process.kill(running.pid, 0), { code: "ESRCH" });
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
});

test("等待就绪超时保留同一请求编号，回收后仍显示启动失败", { timeout: 8000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = runtimeContext(runtime, "probe-timeout" as ThreadId);
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  const input = { serviceId: "server", command: process.execPath,
    args: ["-e", "console.log('probe-output-sentinel'); setInterval(()=>{},1000)"],
    ready: { stdoutPattern: "service-ready" }, startupTimeoutMs: 1000 };
  let message = "";
  await assert.rejects(runtime.executeBuiltinTool(tool, input, ctx), (error: Error) => {
    message = error.message;
    return /MANAGED_SERVICE_READY_TIMEOUT/u.test(message) && !message.includes("probe-output-sentinel");
  });
  const [failed] = runtime.listThreadServices(ctx.threadId);
  assert.equal(failed?.pid, null);
  assert.equal(failed?.startupFailure?.code, "MANAGED_SERVICE_READY_TIMEOUT");
  assert.ok(failed.startupFailure.requestId && message.includes(failed.startupFailure.requestId));
  await runtime.executeBuiltinTool(tool, { ...input, args: ["-e", "console.log('service-ready'); setInterval(()=>{},1000)"],
    startupTimeoutMs: 4000 }, ctx);
  assert.ok(runtime.listThreadServices(ctx.threadId).some(item => item.serviceId !== input.serviceId
    && item.startupFailure?.requestId === failed.startupFailure?.requestId));
});

test("就绪前正常退出也保留启动失败原因", { timeout: 5000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = runtimeContext(runtime, "probe-early-exit" as ThreadId);
  await assert.rejects(runtime.executeBuiltinTool(tool, { serviceId: "server", command: process.execPath,
    args: ["-e", "process.exit(0)"], ready: { stdoutPattern: "service-ready" } }, ctx), /MANAGED_SERVICE_EXIT_BEFORE_READY/u);
  const [failed] = runtime.listThreadServices(ctx.threadId);
  assert.equal(failed?.startupFailure?.code, "MANAGED_SERVICE_EXIT_BEFORE_READY");
  assert.equal(failed?.exitCode, 0);
});

test("启动失败保持失败结果，重复停止也不能改成用户中断", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const progress: string[] = [];
  const ctx = { ...runtimeContext(runtime, "failed-spawn" as ThreadId), turnId: "turn-spawn" as TurnId,
    onProgress: (snapshot: { startupFailure?: { requestId: string } }) => {
      if (snapshot.startupFailure) progress.push(snapshot.startupFailure.requestId);
    } };
  await assert.rejects(runtime.executeBuiltinTool(tool, { serviceId: "missing",
    command: path.join(ctx.workspacePath, "missing-executable") }, ctx), (error: Error) => {
    assert.match(error.message, /missing.*missing-executable.*ENOENT.*requestId/u);
    assert.ok(progress[0] && error.message.includes(progress[0]));
    assert.ok(!error.message.includes(ctx.workspacePath));
    return true;
  });
  await assert.rejects(runtime.waitForTurnTasks(ctx.threadId, ctx.turnId), /MANAGED_SERVICE_PROCESS_FAILED|ENOENT/u);
  await assert.rejects(runtime.stopThreadService(ctx.threadId, "missing"), /MANAGED_SERVICE_PROCESS_FAILED|ENOENT/u);
  await runtime.executeBuiltinTool(tool, { serviceId: "healthy", command: process.execPath,
    args: ["-e", "process.exit(0)"] }, { ...ctx, turnId: "healthy-turn" as TurnId });
  await runtime.waitForTurnTasks(ctx.threadId, "healthy-turn" as TurnId);
  for (let read = 0; read < 2; read++) {
    const items = runtime.listThreadServices(ctx.threadId);
    const missing = items.find(item => item.serviceId === "missing");
    assert.equal(missing?.status, "exited");
    assert.equal(missing?.progress?.outcome, "failed");
    assert.equal(missing?.startupFailure?.code, "ENOENT");
    assert.match(missing?.readySummary ?? "", /启动失败.*找不到/u);
    assert.equal(items.find(item => item.serviceId === "healthy")?.exitCode, 0);
  }
  assert.equal(await runtime.stopTurnTasks(ctx.threadId, ctx.turnId), false);
  assert.deepEqual(await runtime.waitForTurnTasks(ctx.threadId, ctx.turnId, { cleanup: true }), []);
});

test("迟到的停止保留任务已经观测到的退出状态", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "stop-after-exit" as ThreadId), turnId: "turn-exited" as TurnId };
  await runtime.executeBuiltinTool(tool, { serviceId: "build", command: process.execPath, args: ["-e", "process.exit(7)"] }, ctx);
  await runtime.waitForTurnTasks(ctx.threadId, ctx.turnId);
  const stopped = await runtime.executeBuiltinTool(tool, { action: "stop", serviceId: "build" }, ctx) as { status: string; exitCode: number };
  assert.equal(stopped.status, "exited");
  assert.equal(stopped.exitCode, 7);
});

test("后台任务未启动时允许在同一回合用同名修正命令，并能正常释放会话", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "retry-spawn" as ThreadId), turnId: "turn-spawn" as TurnId };
  const input = { serviceId: "build", command: path.join(ctx.workspacePath, "missing-executable") };
  await assert.rejects(runtime.executeBuiltinTool(tool, input, ctx), /ENOENT/u);
  await assert.rejects(runtime.executeBuiltinTool(tool, input, ctx), /MANAGED_SERVICE_PROCESS_FAILED|ENOENT/u);
  await runtime.executeBuiltinTool(tool, { ...input, command: process.execPath, args: ["-e", "process.exit(0)"] }, ctx);
  const completed = await runtime.waitForTurnTasks(ctx.threadId, ctx.turnId);
  assert.deepEqual(completed.map(item => [item.serviceId, item.exitCode]), [["build", 0]]);
  const attempts = runtime.listThreadServices(ctx.threadId);
  const previous = attempts.find(item => item.startupFailure);
  assert.equal(attempts.length, 2);
  assert.equal(previous?.startupFailure?.code, "ENOENT");
  assert.equal(previous?.stopSupported, false);
  assert.notEqual(previous?.serviceId, "build");
  await runtime.disposeThreadServices(ctx.threadId);
  assert.deepEqual(runtime.listThreadServices(ctx.threadId), []);
});

test("启动失败已收口时支持并发释放、实例释放和 Client 退出", async t => {
  let release: Promise<PromiseSettledResult<void>[]> | undefined;
  const runtime = createRuntime(t, { onChanged: event => {
    if (event.reason === "starting" && event.serviceId === "in-flight") {
      release = Promise.allSettled([runtime.disposeThreadServices(event.threadId)]);
    }
  } });
  const tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "release-failed-spawn" as ThreadId, runtimeInstance(runtime)), turnId: "turn-spawn" as TurnId };
  const command = path.join(ctx.workspacePath, "missing-executable");
  await assert.rejects(runtime.executeBuiltinTool(tool, { serviceId: "in-flight", command }, ctx), /ENOENT/u);
  assert.ok(release);
  assert.deepEqual(await release, [{ status: "fulfilled", value: undefined }]);
  assert.deepEqual(runtime.listThreadServices(ctx.threadId), []);

  await assert.rejects(runtime.executeBuiltinTool(tool, { serviceId: "instance", command }, ctx), /ENOENT/u);
  await runtime.disposeInstanceServices(ctx.instanceId!);
  await assert.rejects(runtime.executeBuiltinTool(tool, { serviceId: "client", command }, ctx), /ENOENT/u);
  await runtime.disposeAllServices();
  assert.deepEqual(runtime.listThreadServices(ctx.threadId), []);
});

test("未启动的任务仍会向列表和释放入口报告诊断写入失败", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "failed-spawn-diagnostic" as ThreadId), turnId: "turn-spawn" as TurnId };
  const loggingError = new Error("spawn-diagnostic-write-failed");
  let diagnosticWrites = 0;
  t.mock.method(scopes.get(runtime)!.db, "writeWorkspaceLog", (_workspaceId: WorkspaceId, entry: WorkspaceLogEntry) => {
    diagnosticWrites++;
    if (entry.data?.reason === "process-error") throw loggingError;
  });
  const input = { serviceId: "missing", command: path.join(ctx.workspacePath, "missing-executable") };
  let retained: unknown;
  await assert.rejects(runtime.executeBuiltinTool(tool, input, ctx), error => {
    retained = error;
    return error instanceof AggregateError && error.errors.includes(loggingError);
  });
  assert.equal(diagnosticWrites, 1);
  assert.throws(() => runtime.listThreadServices(ctx.threadId), error => error === retained);
  await assert.rejects(runtime.waitForTurnTasks(ctx.threadId, ctx.turnId, { cleanup: true }), error => error === retained);
  await assert.rejects(runtime.disposeThreadServices(ctx.threadId), error => error === retained);
  await assert.rejects(runtime.executeBuiltinTool(tool, { ...input, command: process.execPath }, ctx), error => error === retained);
});

test("不带回合的托管服务保留启动失败，手动停止不会改写终态", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = runtimeContext(runtime, "standalone-spawn-failure" as ThreadId, runtimeInstance(runtime));
  const serviceId = "missing";
  await assert.rejects(runtime.executeBuiltinTool(tool, {
    serviceId, command: path.join(ctx.workspacePath, "missing-executable"),
  }, ctx), /MANAGED_SERVICE_PROCESS_FAILED|ENOENT/u);
  const [failed] = runtime.listThreadServices(ctx.threadId);
  assert.equal(failed?.status, "exited");
  assert.ok(failed?.startupFailure?.requestId.includes(serviceId));
  await assert.rejects(runtime.executeBuiltinTool(tool, { serviceId, action: "status" }, ctx), { code: "MANAGED_SERVICE_PROCESS_FAILED" });
  await assert.rejects(runtime.stopThreadService(ctx.threadId, serviceId), { code: "MANAGED_SERVICE_PROCESS_FAILED" });
  assert.equal(runtime.listThreadServices(ctx.threadId)[0]?.status, "exited");
  await runtime.disposeAllServices();
  assert.deepEqual(runtime.listThreadServices(ctx.threadId), []);
});

for (const action of ["interrupt", "shutdown", "manual-stop"] as const) {
  test(`无 PID 的启动与 ${action} 并发时保留启动错误并正常回收`, async t => {
    const threadId = "closing-failed-spawn" as ThreadId, turnId = "closing-turn" as TurnId;
    let stopping: Promise<PromiseSettledResult<unknown>[]> | undefined;
    const runtime = createRuntime(t, { onChanged: event => {
      if (event.reason !== "starting") return;
      stopping = Promise.allSettled([action === "interrupt" ? runtime.stopTurnTasks(threadId, turnId)
        : action === "manual-stop" ? runtime.stopThreadService(threadId, event.serviceId) : runtime.stopAllTurnTasks()]);
    } });
    const ctx = { ...runtimeContext(runtime, threadId), turnId };
    await assert.rejects(runtime.executeBuiltinTool(getBuiltinTool(runtime), {
      serviceId: "missing", command: path.join(ctx.workspacePath, "missing-executable"),
    }, ctx), /ENOENT/u);
    assert.ok(stopping);
    const [outcome] = await stopping;
    if (action === "manual-stop") {
      assert.equal(outcome?.status, "rejected");
      assert.equal(outcome.reason.code, "MANAGED_SERVICE_PROCESS_FAILED");
      assert.equal(outcome.reason.cause.code, "ENOENT");
    } else {
      assert.deepEqual(outcome, { status: "fulfilled", value: action === "interrupt" ? true : undefined });
    }
    assert.equal(runtime.listThreadServices(threadId)[0]?.startupFailure?.code, "ENOENT");
    assert.equal(runtime.listThreadServices(threadId)[0]?.status, "exited");
    await runtime.disposeAllServices();
  });
}

test("实例释放和回合清理等待未启动任务的迟到诊断", { timeout: 8_000 }, async t => {
  let entered!: () => void, resume!: () => void;
  const diagnosticPending = new Promise<void>(resolve => { entered = resolve; });
  const permit = new Promise<void>(resolve => { resume = resolve; });
  let eventWrites = 0;
  const runtime = createRuntime(t, { async withLegacyDatabase(requestId, operation) {
    if (requestId.startsWith("managed-service:") && ++eventWrites === 2) {
      entered();
      await permit;
    }
    return operation();
  } });
  const db = scopes.get(runtime)!.db;
  const loggingError = new Error("late-spawn-diagnostic-failed");
  const write = db.writeWorkspaceLog.bind(db);
  t.mock.method(db, "writeWorkspaceLog", (workspaceId: WorkspaceId, entry: WorkspaceLogEntry) => {
    if (entry.data?.reason === "process-error") throw loggingError;
    write(workspaceId, entry);
  });
  const ctx = { ...runtimeContext(runtime, "late-spawn-diagnostic" as ThreadId, runtimeInstance(runtime)), turnId: "turn-spawn" as TurnId };
  const launching = Promise.allSettled([runtime.executeBuiltinTool(getBuiltinTool(runtime), {
    serviceId: "missing", command: path.join(ctx.workspacePath, "missing-executable"),
  }, ctx)]);
  await diagnosticPending;
  let finished = 0;
  const settling = Promise.allSettled([
    runtime.disposeInstanceServices(ctx.instanceId!).finally(() => { finished++; }),
    runtime.waitForTurnTasks(ctx.threadId, ctx.turnId, { cleanup: true }).finally(() => { finished++; }),
  ]);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, 0);
  } finally {
    resume();
  }
  const [original] = await launching;
  assert.ok(original?.status === "rejected" && original.reason instanceof AggregateError);
  assert.ok(original.reason.errors.includes(loggingError));
  for (const result of await settling) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") assert.equal(result.reason, original.reason);
  }
});

test("根进程退出但子进程继续占用管道时，监测按时返回未确认", { timeout: 5000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "lingering-pipes" as ThreadId), turnId: "turn-lingering" as TurnId };
  const setTimeoutReal = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number) => setTimeoutReal(fn, ms === 5000 ? 80 : ms));
  await runtime.executeBuiltinTool(tool, { serviceId: "build", command: process.execPath,
    args: ["-e", "setTimeout(()=>{},700)"] }, ctx);
  const child = (runtime as any).servicesByThread.get(ctx.threadId).get("build").child as import("node:child_process").ChildProcess;
  const closed = new Promise<void>(resolve => { child.once("close", () => resolve()); });
  // 模拟根退出先于继承管道关闭，不依赖平台对 stdio 句柄的传递方式。
  child.emit("exit", 7, null);
  try {
    await assert.rejects(runtime.waitForTurnTasks(ctx.threadId, ctx.turnId), { code: "MANAGED_TURN_TASK_EXIT_UNCONFIRMED", exitCode: 7 });
    await assert.rejects(runtime.waitForTurnTasks(ctx.threadId, ctx.turnId, { cleanup: true }), { code: "MANAGED_TURN_TASK_EXIT_UNCONFIRMED" });
    assert.throws(() => runtime.listThreadServices(ctx.threadId), { code: "MANAGED_TURN_TASK_EXIT_UNCONFIRMED" });
  } finally { await closed; }
});

test("托管任务定时刷新检查时间，应用退出接管在途的单进程停止", { timeout: 5000 }, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const ctx = { ...runtimeContext(runtime, "monitored-progress" as ThreadId), turnId: "turn-progress" as TurnId };
  const setIntervalReal = globalThis.setInterval;
  let ticked!: () => void;
  const tick = new Promise<void>(resolve => { ticked = resolve; });
  t.mock.method(globalThis, "setInterval", (fn: () => void, ms: number) => ms === 60_000
    ? setIntervalReal(() => { fn(); ticked(); }, 20) : setIntervalReal(fn, ms));
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  await runtime.executeBuiltinTool(tool, { serviceId: "progress", command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"] }, ctx);
  const initial = runtime.listThreadServices(ctx.threadId)[0]?.progress?.checkedAt ?? 0;
  await tick;
  assert.ok((runtime.listThreadServices(ctx.threadId)[0]?.progress?.checkedAt ?? 0) > initial);
  const completion = runtime.waitForTurnTasks(ctx.threadId, ctx.turnId);
  await Promise.all([runtime.stopThreadService(ctx.threadId, "progress"), runtime.stopAllTurnTasks()]);
  const [task] = await completion;
  assert.equal(task?.status, "stopped");
  assert.equal(task?.stopReason, "client-shutdown");
  await assert.rejects(runtime.executeBuiltinTool(tool, { serviceId: "late", command: process.execPath, args: ["-e", "process.exit(0)"] }, ctx),
    { code: "MANAGED_TURN_TASK_ADMISSION_CLOSED" });
});

test("子进程已退出但停止通知仍在写入时，应用退出接管该任务", { timeout: 5000 }, async t => {
  let entered!: () => void, resume!: () => void;
  const notifying = new Promise<void>(resolve => { entered = resolve; });
  const permit = new Promise<void>(resolve => { resume = resolve; });
  const threadId = "shutdown-during-stop-notification" as ThreadId;
  let holdNotification = false;
  const runtime = createRuntime(t, { async withLegacyDatabase(requestId, operation) {
    if (holdNotification && requestId === `managed-service:${threadId}:job`) {
      entered();
      await permit;
    }
    return operation();
  } });
  const ctx = { ...runtimeContext(runtime, threadId), turnId: "turn-shutdown" as TurnId };
  await using _cleanup = { [Symbol.asyncDispose]: () => runtime.disposeAllServices() };
  await runtime.executeBuiltinTool(getBuiltinTool(runtime), { serviceId: "job", command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"] }, ctx);
  holdNotification = true;
  const tasks = runtime.waitForTurnTasks(ctx.threadId, ctx.turnId);
  const stopped = runtime.stopThreadService(ctx.threadId, "job");
  await notifying;
  const shutdown = runtime.stopAllTurnTasks();
  resume();
  const [[task]] = await Promise.all([tasks, stopped, shutdown]);
  assert.equal(task?.status, "stopped");
  assert.equal(task?.stopReason, "client-shutdown");
});

test("单个进程已退出但停止通知失败时，回合等待返回原错误", { timeout: 5000 }, async t => {
  const cause = new Error("managed-task-stop-notification-failed");
  const repeated = new Error("managed-task-terminal-notification-repeated");
  const runtime = createRuntime(t, { onChanged(event) {
    if (event.status === "stopped") throw cause;
    if (event.status === "exited") throw repeated;
  } });
  const ctx = { ...runtimeContext(runtime, "turn-stop-notification-failure" as ThreadId), turnId: "turn-stop" as TurnId };
  await runtime.executeBuiltinTool(getBuiltinTool(runtime), { serviceId: "job", command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"] }, ctx);
  const tasks = runtime.waitForTurnTasks(ctx.threadId, ctx.turnId);
  const stopped = runtime.stopThreadService(ctx.threadId, "job");
  await Promise.all([assert.rejects(stopped, error => error === cause), assert.rejects(tasks, error => error === cause)]);
  await assert.rejects(runtime.waitForTurnTasks(ctx.threadId, ctx.turnId), error => error === cause);
});

test("Client关闭释放全部已持有线程的托管服务，无需重新查询线程列表", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime), children = captureStartedProcesses(t, runtime);
  const threads = ["shutdown-first", "shutdown-second"] as ThreadId[];
  for (const threadId of threads) await runtime.executeBuiltinTool(tool, {
    action: "ensure", serviceId: "background", command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 100 },
  }, runtimeContext(runtime, threadId));
  assert.equal(children.length, 2);
  await runtime.disposeAllServices("client-shutdown");
  for (const child of children) assert.notEqual(child.exitCode ?? child.signalCode, null);
  for (const threadId of threads) assert.deepEqual(runtime.listThreadServices(threadId), []);
});

test("N1 线程释放复用已含停止诊断的最终启动对象且重复消费稳定", async t => {
  const startup = new Error("N1-startup"), notification = new Error("N1-terminal-notify"), logging = new Error("N1-terminal-log");
  const runtime = createRuntime(t, { onChanged: event => { if (event.status === "stopped") throw notification; } }), tool = getBuiltinTool(runtime), ctx = runtimeContext(runtime, "n1-disposal" as ThreadId), children = captureStartedProcesses(t, runtime);
  let entered!: () => void, rejectProbe!: (error: unknown) => void, firstLogged!: () => void;
  const probing = new Promise<void>(resolve => { entered = resolve; }), probe = new Promise<string>((_resolve, reject) => { rejectProbe = reject; }), logged = new Promise<void>(resolve => { firstLogged = resolve; });
  t.mock.method(runtime as any, "checkReady", async () => { entered(); return probe; });
  const db = scopes.get(runtime)!.db, write = db.writeWorkspaceLog.bind(db);
  let writes = 0;
  t.mock.method(db, "writeWorkspaceLog", ((...args: Parameters<typeof write>) => { if (++writes === 1) { write(...args); firstLogged(); return; } throw logging; }) as typeof db.writeWorkspaceLog);
  const input = { action: "ensure", serviceId: "n1", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 100 } };
  const starting = runtime.executeBuiltinTool(tool, input, ctx), started = Promise.allSettled([starting]);
  await probing;
  const child = children[0]!, kill = child.kill.bind(child);
  child.kill = () => true;
  const firstDisposal = runtime.disposeThreadServices(ctx.threadId), concurrentDisposal = runtime.disposeThreadServices(ctx.threadId), disposed = Promise.allSettled([firstDisposal, concurrentDisposal]);
  await new Promise<void>(resolve => setImmediate(resolve));
  rejectProbe(startup); await logged; await new Promise<void>(resolve => setImmediate(resolve));
  child.kill = kill;
  const exited = new Promise<void>((resolve, reject) => { const timeout = setTimeout(() => reject(new Error("N1 exit timeout")), 3000); child.once("close", () => { clearTimeout(timeout); resolve(); }); });
  assert.equal(kill(), true);
  await exited;
  const startResult = (await started)[0]!, disposalResults = await disposed;
  assert.equal(startResult.status, "rejected");
  if (startResult.status !== "rejected") throw new Error("N1 expected startup failure");
  const final = startResult.reason;
  for (const result of disposalResults) { assert.equal(result.status, "rejected"); if (result.status === "rejected") assert.equal(result.reason, final, "释放不能重复包装最终启动链已包含的停止诊断"); }
  assert.equal(final.message, "MANAGED_SERVICE_STARTUP_CLEANUP_FAILED"); assert.equal(final.code, "MANAGED_SERVICE_FAILURE_LOG_FAILED");
  assert.equal(final.errors.length, 2); assert.equal(final.errors[0], startup); assert.equal(final.cause, startup);
  const diagnosis = final.errors[1]; assert.equal(diagnosis.errors.length, 2); assert.equal(diagnosis.errors[0], notification); assert.equal(diagnosis.errors[1], logging); assert.equal(diagnosis.cause, notification);
  assert.throws(() => runtime.listThreadServices(ctx.threadId), error => error === final);
  await assert.rejects(runtime.executeBuiltinTool(tool, { action: "status", serviceId: "n1" }, ctx), error => error === final);
  await assert.rejects(runtime.stopThreadService(ctx.threadId, "n1"), error => error === final);
  await assert.rejects(runtime.disposeThreadServices(ctx.threadId), error => error === final);
  await assert.rejects(runtime.executeBuiltinTool(tool, input, ctx), error => error === final);
  assert.equal(writes, 2); assert.equal(children.length, 1); assert.notEqual(child.exitCode ?? child.signalCode, null);
});

test("F1 线程释放收齐在途启动最终诊断并保留原公开消费者", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime), ctx = runtimeContext(runtime, "f1-dispose-startup" as ThreadId), children = captureStartedProcesses(t, runtime);
  let entered!: () => void, release!: () => void;
  const probing = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(runtime as any, "checkReady", async () => { entered(); await gate; return "late-ready"; });
  const logging = new Error("F1-late-startup-log"), input = { action: "ensure", serviceId: "f1", command: process.execPath, args: ["-e", "require('node:fs').appendFileSync('runs.txt','1');setInterval(()=>{},1000)"], ready: { delayMs: 100 } };
  let writes = 0;
  t.mock.method(scopes.get(runtime)!.db, "writeWorkspaceLog", () => { writes++; throw logging; });
  const starting = runtime.executeBuiltinTool(tool, input, ctx), started = Promise.allSettled([starting]);
  await probing;
  const child = children[0]!, closed = new Promise<void>(resolve => child.once("close", resolve));
  let disposalSettled = false;
  const disposal = runtime.disposeThreadServices(ctx.threadId), disposed = Promise.allSettled([disposal]).then(value => { disposalSettled = true; return value; });
  await closed; await new Promise<void>(resolve => setImmediate(resolve));
  const settledBeforeProbe = disposalSettled;
  release();
  const [startResult, disposalResult] = [(await started)[0]!, (await disposed)[0]!];
  assert.equal(settledBeforeProbe, false, "物理退出后仍须等待原启动尾链");
  assert.equal(startResult.status, "rejected"); assert.equal(disposalResult.status, "rejected");
  if (startResult.status !== "rejected" || disposalResult.status !== "rejected") throw new Error("F1 expected both failures");
  const failure = startResult.reason;
  assert.equal(disposalResult.reason, failure);
  assert.equal(failure.errors[0].code, "MANAGED_SERVICE_STARTUP_INTERRUPTED"); assert.equal(failure.errors[1], logging);
  assert.throws(() => runtime.listThreadServices(ctx.threadId), error => error === failure);
  await assert.rejects(runtime.executeBuiltinTool(tool, { action: "status", serviceId: "f1" }, ctx), error => error === failure);
  await assert.rejects(runtime.stopThreadService(ctx.threadId, "f1"), error => error === failure);
  await assert.rejects(runtime.executeBuiltinTool(tool, input, ctx), error => error === failure);
  assert.equal(children.length, 1); assert.equal(writes, 1);
  assert.notEqual(child.exitCode ?? child.signalCode, null);
});

for (const firstLog of [undefined, false, -0] as const) test(`F2 停止在途收齐迟到启动诊断 ${String(firstLog)} 并共享稳定最终尾链`, async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime), ctx = runtimeContext(runtime, "f2-stop-startup" as ThreadId), children = captureStartedProcesses(t, runtime);
  const startup = new Error("F2-startup-root"), cleanup = new Error("F2-stop-root"), secondLog = new Error("F2-second-log");
  let entered!: () => void, rejectProbe!: (error: unknown) => void, logged!: () => void;
  const probing = new Promise<void>(resolve => { entered = resolve; }), probe = new Promise<string>((_resolve, reject) => { rejectProbe = reject; }), firstLogged = new Promise<void>(resolve => { logged = resolve; });
  t.mock.method(runtime as any, "checkReady", async () => { entered(); return probe; });
  let writes = 0;
  t.mock.method(scopes.get(runtime)!.db, "writeWorkspaceLog", () => { if (++writes === 1) { logged(); throw firstLog; } throw secondLog; });
  const input = { action: "ensure", serviceId: "f2", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 100 } };
  const starting = runtime.executeBuiltinTool(tool, input, ctx), started = Promise.allSettled([starting]);
  await probing;
  const child = children[0]!, kill = child.kill.bind(child);
  child.kill = () => true;
  const stopping = runtime.stopThreadService(ctx.threadId, "f2"), secondStop = runtime.stopThreadService(ctx.threadId, "f2"), stopped = Promise.allSettled([stopping, secondStop]);
  await new Promise<void>(resolve => setImmediate(resolve));
  rejectProbe(startup); await firstLogged; await new Promise<void>(resolve => setImmediate(resolve));
  let first: any;
  assert.throws(() => runtime.listThreadServices(ctx.threadId), (error: any) => { first = error; assert.equal(error.errors[0], startup); assert.ok(Object.is(error.errors[1], firstLog)); return true; });
  child.emit("error", cleanup);
  const outcomes = [(await started)[0]!, ...(await stopped)];
  child.kill = kill;
  const cleaned = await Promise.allSettled([runtime.stopThreadService(ctx.threadId, "f2")]);
  assert.ok(outcomes.every(result => result.status === "rejected"));
  const final = (outcomes[0] as PromiseRejectedResult).reason;
  assert.equal(final.errors[0].errors?.[0], first, "停止结算不得用开始时旧快照覆盖在途新增诊断");
  assert.equal(final.errors[0].errors[1].cause, cleanup); assert.equal(final.errors[1], secondLog);
  assert.equal(final.cause, final.errors[0]); assert.equal(final.errors[0].cause, first);
  for (const result of outcomes) if (result.status === "rejected") assert.equal(result.reason, final);
  assert.equal((cleaned[0] as PromiseRejectedResult).reason, final);
  await assert.rejects(runtime.stopThreadService(ctx.threadId, "f2"), error => error === final);
  await assert.rejects(runtime.disposeThreadServices(ctx.threadId), error => error === final);
  await assert.rejects(runtime.executeBuiltinTool(tool, input, ctx), error => error === final);
  assert.equal(writes, 2); assert.equal(children.length, 1); assert.notEqual(child.exitCode ?? child.signalCode, null);
});

test("启动探针在途日志失败保留到原启动 Promise 并实际回收进程", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime), ctx = runtimeContext(runtime, "startup-diagnostic" as ThreadId), children = captureStartedProcesses(t, runtime);
  let release!: () => void, entered!: () => void;
  const probing = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const original = (runtime as any).checkReady.bind(runtime);
  t.mock.method(runtime as any, "checkReady", async (...args: unknown[]) => { entered(); await gate; return original(...args); });
  const logging = new Error("startup-log-root"), business = new Error("startup-process-root");
  t.mock.method(scopes.get(runtime)!.db, "writeWorkspaceLog", () => { throw logging; });
  const starting = runtime.executeBuiltinTool(tool, { action: "ensure", serviceId: "probe", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 100 } }, ctx);
  const observed = Promise.allSettled([starting]);
  await probing;
  const child = children[0]!;
  assert.doesNotThrow(() => child.emit("error", business));
  let failure: unknown;
  assert.throws(() => runtime.listThreadServices(ctx.threadId), (error: any) => { failure = error; assert.equal(error.errors[0].cause, business); assert.equal(error.errors[1], logging); return true; });
  release();
  const result = (await observed)[0]!;
  assert.equal(result.status, "rejected"); if (result.status === "rejected") assert.equal(result.reason, failure);
  assert.notEqual(child.exitCode ?? child.signalCode, null);
  await assert.rejects(runtime.stopThreadService(ctx.threadId, "probe"), error => error === failure);
});

test("运行诊断后清理新错与再次日志错按顺序保全且清理成功后稳定", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime), ctx = runtimeContext(runtime, "cleanup-diagnostic" as ThreadId), children = captureStartedProcesses(t, runtime);
  await runtime.executeBuiltinTool(tool, { action: "ensure", serviceId: "cleanup", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 100 } }, ctx);
  const child = children[0]!, kill = child.kill.bind(child), original = new Error("process-root"), firstLog = new Error("log-one"), cleanup = new Error("cleanup-root"), secondLog = new Error("log-two");
  let writes = 0, first: any, final: any;
  t.mock.method(scopes.get(runtime)!.db, "writeWorkspaceLog", () => { throw ++writes === 1 ? firstLog : secondLog; });
  child.emit("error", original);
  assert.throws(() => runtime.listThreadServices(ctx.threadId), (error: any) => { first = error; return true; });
  child.kill = () => { throw cleanup; };
  await assert.rejects(runtime.stopThreadService(ctx.threadId, "cleanup"), (error: any) => {
    final = error; assert.equal(error.errors[0].errors[0], first); assert.equal(error.errors[0].errors[1].cause, cleanup); assert.equal(error.errors[1], secondLog); return true;
  });
  child.kill = kill;
  await assert.rejects(runtime.disposeThreadServices(ctx.threadId), error => error === final);
  await assert.rejects(runtime.stopThreadService(ctx.threadId, "cleanup"), error => error === final);
  assert.throws(() => runtime.listThreadServices(ctx.threadId), error => error === final);
  assert.equal(writes, 2);
});

test("启动诊断与清理再诊断不得重复包装同一原因", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime), ctx = runtimeContext(runtime, "startup-three" as ThreadId), children = captureStartedProcesses(t, runtime);
  const startup = new Error("startup-three-root"), cleanup = new Error("startup-three-cleanup"), firstLog = new Error("startup-three-log-one"), secondLog = new Error("startup-three-log-two");
  let first: any, final: any, writes = 0, kill!: import("node:child_process").ChildProcess["kill"];
  t.mock.method((runtime as any), "checkReady", async (record: any) => { kill = record.child.kill.bind(record.child); record.child.kill = () => { throw cleanup; }; throw startup; });
  t.mock.method(scopes.get(runtime)!.db, "writeWorkspaceLog", () => { if (++writes === 2) { assert.throws(() => runtime.listThreadServices(ctx.threadId), error => { first = error; return true; }); throw secondLog; } throw firstLog; });
  await assert.rejects(runtime.executeBuiltinTool(tool, { action: "ensure", serviceId: "three", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] }, ctx), (error: any) => {
    final = error;
    assert.equal(error.message, "MANAGED_SERVICE_FAILURE_LOG_FAILED", "启动 catch 不得再次嵌入已经包含启动诊断的清理尾链");
    assert.equal(error.errors[0].errors[0].errors[0], startup);
    assert.equal(error.errors[0].errors[0].errors[1], firstLog);
    assert.equal(error.errors[0].errors[1].cause, cleanup);
    assert.equal(error.errors[1], secondLog);
    return true;
  });
  assert.ok(first);
  children[0]!.kill = kill;
  await assert.rejects(runtime.stopThreadService(ctx.threadId, "three"), error => error === final);
  assert.equal(writes, 2);
});

test("自然退出通知与日志双错不逃 emitter且真实终态不回滚", async t => {
  const notification = new Error("natural-notify-root"), logging = new Error("natural-log-root"), changes: string[] = [];
  const runtime = createRuntime(t, { onChanged: event => { changes.push(event.reason); if (event.reason === "process-exit") throw notification; } }), tool = getBuiltinTool(runtime), ctx = runtimeContext(runtime, "natural-diagnostic" as ThreadId), children = captureStartedProcesses(t, runtime);
  await runtime.executeBuiltinTool(tool, { action: "ensure", serviceId: "natural", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 100 } }, ctx);
  t.mock.method(scopes.get(runtime)!.db, "writeWorkspaceLog", () => { throw logging; });
  const child = children[0]!;
  await new Promise<void>((resolve, reject) => { const timeout = setTimeout(() => reject(new Error("natural exit timeout")), 3000); child.once("exit", () => { clearTimeout(timeout); resolve(); }); child.kill(); });
  let failure: unknown;
  assert.throws(() => runtime.listThreadServices(ctx.threadId), (error: any) => { failure = error; assert.equal(error.errors[0], notification); assert.equal(error.errors[1], logging); return true; });
  await assert.rejects(runtime.stopThreadService(ctx.threadId, "natural"), error => error === failure);
  assert.deepEqual(changes, ["starting", "ready", "process-exit"]);
});

test("普通运行错误日志成功后自然退出仍按原语义恢复终态快照", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime), ctx = runtimeContext(runtime, "ordinary-exit" as ThreadId), children = captureStartedProcesses(t, runtime);
  await runtime.executeBuiltinTool(tool, { action: "ensure", serviceId: "ordinary", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 100 } }, ctx);
  const child = children[0]!;
  child.emit("error", new Error("ordinary-process-root"));
  assert.throws(() => runtime.listThreadServices(ctx.threadId), { code: "MANAGED_SERVICE_PROCESS_FAILED" });
  await new Promise<void>((resolve, reject) => { const timeout = setTimeout(() => reject(new Error("ordinary exit timeout")), 3000); child.once("exit", () => { clearTimeout(timeout); resolve(); }); child.kill(); });
  assert.equal(runtime.listThreadServices(ctx.threadId)[0]?.status, "exited");
});

test("退出通知的反射 Proxy 副错留在原 record 且不逃事件边界", async t => {
  const reflection = new Error("exit-proxy-reflection"), notification = new Proxy({}, { getPrototypeOf() { throw reflection; }, getOwnPropertyDescriptor() { throw reflection; } });
  const runtime = createRuntime(t, { onChanged: event => { if (event.reason === "process-exit") throw notification; } }), tool = getBuiltinTool(runtime), ctx = runtimeContext(runtime, "exit-proxy" as ThreadId), children = captureStartedProcesses(t, runtime);
  await runtime.executeBuiltinTool(tool, { action: "ensure", serviceId: "proxy", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 100 } }, ctx);
  const child = children[0]!, escaped: unknown[] = [], emit = child.emit.bind(child);
  /** 测试边界记录任何全局逃逸；Runtime 必须把同一原因交回公开查询。 */
  child.emit = ((...args: Parameters<typeof child.emit>) => { try { return emit(...args); } catch (error) { escaped.push(error); return false; } }) as typeof child.emit;
  await new Promise<void>((resolve, reject) => { const timeout = setTimeout(() => reject(new Error("proxy exit timeout")), 3000); child.once("close", () => { clearTimeout(timeout); resolve(); }); child.kill(); });
  assert.deepEqual(escaped, []);
  assert.throws(() => runtime.listThreadServices(ctx.threadId), (error: any) => { assert.equal(error.errors[0], notification); assert.equal(error.errors[1], reflection); return true; });
});

test("停止在途 error与日志双错由原 stop Promise 收齐", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime), ctx = runtimeContext(runtime, "stop-inflight" as ThreadId), children = captureStartedProcesses(t, runtime);
  await runtime.executeBuiltinTool(tool, { action: "ensure", serviceId: "stopping", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], ready: { delayMs: 100 } }, ctx);
  const child = children[0]!, kill = child.kill.bind(child), business = new Error("stop-event-root"), logging = new Error("stop-event-log-root");
  child.kill = () => true;
  t.mock.method(scopes.get(runtime)!.db, "writeWorkspaceLog", () => { throw logging; });
  const stopped = runtime.stopThreadService(ctx.threadId, "stopping"), result = Promise.allSettled([stopped]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.doesNotThrow(() => child.emit("error", business));
  const settlement = (await result)[0]!;
  assert.equal(settlement.status, "rejected");
  if (settlement.status !== "rejected") throw new Error("stop should fail");
  assert.equal(settlement.reason.errors[0].cause, business); assert.equal(settlement.reason.errors[1], logging);
  child.kill = kill;
  await assert.rejects(runtime.stopThreadService(ctx.threadId, "stopping"), error => error === settlement.reason);
});

test("安全 descriptor 反射失败保留未知原对象且不调用 getter或toString", async t => {
  const f = stopFixture(t), reflection = new Error("descriptor-root");
  let getter = 0, stringified = 0;
  const unknown = new Proxy({}, { getOwnPropertyDescriptor() { throw reflection; }, get() { getter++; throw new Error("getter forbidden"); } });
  f.child.kill = () => { throw unknown; };
  let failure: any;
  await assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), (error: any) => { failure = error; assert.equal(error.errors[0].cause, unknown); assert.equal(error.errors[1], reflection); return true; });
  assert.equal(getter, 0);
  f.child.kill = () => { f.child.exitCode = 0; f.child.emit("exit", 0, null); return true; };
  await assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), error => error === failure);
  const safe = stopFixture(t), cause = Object.defineProperties({ toString() { stringified++; return "secret"; } }, { message: { get() { getter++; return "secret"; } }, cause: { value: false } });
  safe.child.kill = () => { throw cause; };
  await assert.rejects(safe.runtime.stopThreadService(safe.threadId, safe.record.serviceId));
  assert.equal(getter, 0); assert.equal(stringified, 0); assert.equal(safe.logs[0].rootCause.cause.cause.message, "false");
});

function getBuiltinTool(runtime: ManagedServiceRuntime) {
  const tool = runtime.buildBuiltinTools()[0];
  assert.ok(tool, "expected managed service builtin tool");
  return tool;
}

/** 只替换操作系统进程边界，所有停止与快照逻辑仍经过真实 Runtime。 */
function stopFixture(t: test.TestContext) {
  const logs: any[] = [];
  const runtime = createRuntime(t), scope = scopes.get(runtime)!;
  t.mock.method(scope.db, "writeWorkspaceLog", (_workspaceId: WorkspaceId, entry: WorkspaceLogEntry) => { logs.push(entry.data); });
  const child = Object.assign(new EventEmitter(), {
    pid: 32109, exitCode: null as number | null, signalCode: null as string | null, killed: false,
    signals: [] as Array<string | undefined>,
    kill(signal?: string): boolean { this.signals.push(signal); this.killed = true; return true; },
  });
  const threadId = "thread-stop" as ThreadId, instanceId = runtimeInstance(runtime);
  runtimeContext(runtime, threadId, instanceId);
  const record = { workspaceId: scope.workspaceId, instanceId, threadId, serviceId: "service-stop", fingerprint: "same", command: "node", args: [], workingDirectory: scope.root, env: {}, startupTimeoutMs: 1000, ready: { kind: "delay", delayMs: 100 }, status: "ready", pid: child.pid, startedAt: Date.now(), readyAt: Date.now(), exitedAt: null, exitCode: null, exitSignal: null, readySummary: "ready", readinessStdoutTail: "", readinessStderrTail: "", startPromise: null, child, stopRequested: false };
  (runtime as any).servicesByThread.set(threadId, new Map([[record.serviceId, record]]));
  (runtime as any).threadIdsByInstance.set(instanceId, new Set([threadId]));
  return { runtime, child, record, threadId, instanceId, logs };
}

/** 回归使用真实进程并记录全部创建结果，即使断言失败也清理未进入服务表的进程。 */
function captureStartedProcesses(t: test.TestContext, runtime: ManagedServiceRuntime) {
  const children: Array<import("node:child_process").ChildProcess> = [];
  const waitUntilReady = (runtime as any).waitUntilReady.bind(runtime);
  t.mock.method(runtime as any, "waitUntilReady", (record: any) => { children.push(record.child); return waitUntilReady(record); });
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode != null || child.signalCode != null) continue;
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`测试进程 ${child.pid} 清理超时`)), 3000);
        child.once("exit", () => { clearTimeout(timeout); resolve(); });
        if (!Reflect.apply(Object.getPrototypeOf(child).kill, child, [])) { clearTimeout(timeout); reject(new Error(`测试进程 ${child.pid} 未接受停止信号`)); }
      });
    }
  });
  return children;
}

for (const action of ["stop", "dispose-thread", "dispose-instance", "startup"] as const) test(`并发 ensure 在 ${action} 等待后重读唯一服务和归属`, async t => {
  const f = stopFixture(t), children = captureStartedProcesses(t, f.runtime), tool = getBuiltinTool(f.runtime);
  let releaseStart!: () => void;
  if (action === "startup") {
    (f.record as any).startPromise = new Promise<void>(resolve => { releaseStart = () => { (f.record as any).startPromise = null; resolve(); }; });
  }
  const stopping = action === "dispose-thread" ? f.runtime.disposeThreadServices(f.threadId)
    : action === "dispose-instance" ? f.runtime.disposeInstanceServices(f.instanceId)
    : action === "startup" ? Promise.resolve() : f.runtime.stopThreadService(f.threadId, f.record.serviceId);
  const input = { action: "ensure", serviceId: f.record.serviceId, command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], ready: { delayMs: 100 } };
  const context = runtimeContext(f.runtime, f.threadId, f.instanceId);
  const first = f.runtime.executeBuiltinTool(tool, input, context), second = f.runtime.executeBuiltinTool(tool, input, context);
  if (action === "startup") releaseStart();
  await new Promise<void>(resolve => setImmediate(resolve));
  f.child.exitCode = 0; f.child.emit("exit", 0, null);
  await Promise.all([stopping, first, second]);
  assert.equal(children.length, 1, "等待后只能创建一个替代进程");
  const services = f.runtime.listThreadServices(f.threadId);
  assert.equal(services.length, 1);
  assert.equal(services[0]?.pid, children[0]?.pid);
  assert.ok((f.runtime as any).threadIdsByInstance.get(f.instanceId)?.has(f.threadId), "新进程保留实例归属");
  await f.runtime.disposeInstanceServices(f.instanceId);
  assert.ok(children.every(child => child.exitCode != null || child.signalCode != null));
});

test("迟到就绪探针不能把已停止服务恢复为 ready", async t => {
  const changes: string[] = [], runtime = createRuntime(t, { onChanged: event => { changes.push(event.status); } });
  let releaseProbe!: () => void, probeStarted!: () => void;
  const probing = new Promise<void>(resolve => { probeStarted = resolve; });
  const probe = new Promise<string>(resolve => { releaseProbe = () => resolve("late-ready"); });
  t.mock.method(runtime as any, "checkReady", async () => { probeStarted(); return probe; });
  const threadId = "late-ready-thread" as ThreadId, tool = getBuiltinTool(runtime);
  const starting = runtime.executeBuiltinTool(tool, { action: "ensure", serviceId: "late-ready", command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }, runtimeContext(runtime, threadId));
  const result = Promise.allSettled([starting]);
  await probing;
  await runtime.stopThreadService(threadId, "late-ready");
  releaseProbe();
  assert.equal((await result)[0]?.status, "rejected");
  assert.deepEqual(changes, ["starting", "stopped"]);
  assert.equal(runtime.listThreadServices(threadId)[0]?.status, "stopped");
});

test("停止失败后迟到的运行错误不能丢弃活进程，查询和复用显式失败", async t => {
  const runtime = createRuntime(t), children = captureStartedProcesses(t, runtime), tool = getBuiltinTool(runtime);
  const logs: any[] = [];
  t.mock.method(scopes.get(runtime)!.db, "writeWorkspaceLog", (_workspaceId: WorkspaceId, entry: WorkspaceLogEntry) => { logs.push(entry.data); });
  const threadId = "late-error-thread" as ThreadId, ctx = runtimeContext(runtime, threadId);
  const input = { action: "ensure", serviceId: "late-error", command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], ready: { delayMs: 100 } };
  await runtime.executeBuiltinTool(tool, input, ctx);
  const child = children[0]!, record = (runtime as any).servicesByThread.get(threadId).get(input.serviceId);
  const originalKill = child.kill.bind(child), killFailure = new Error("kill-failed");
  try {
    child.kill = () => { throw killFailure; };
    await assert.rejects(runtime.stopThreadService(threadId, input.serviceId), { code: "MANAGED_SERVICE_KILL_FAILED" });
    const cause = new Error("late-process-error token=d09j-late-private");
    child.emit("error", cause);
    assert.equal(record.child, child);
    assert.equal(record.pid, child.pid);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.notEqual(record.status, "stopped");
    await assert.rejects(runtime.executeBuiltinTool(tool, { action: "status", serviceId: input.serviceId }, ctx), { code: "MANAGED_SERVICE_PROCESS_FAILED", cause });
    await assert.rejects(runtime.executeBuiltinTool(tool, input, ctx), { code: "MANAGED_SERVICE_PROCESS_FAILED", cause });
    assert.equal(children.length, 1);
    assert.equal(logs.length, 2);
    assert.equal(JSON.stringify(logs).includes("d09j-late-private"), false);
  } finally { child.kill = originalKill; }
  await runtime.stopThreadService(threadId, input.serviceId);
  assert.equal((await runtime.executeBuiltinTool(tool, { action: "status", serviceId: input.serviceId }, ctx) as any).status, "stopped");
});

test("托管服务发出停止信号后仍等待真实退出，并发调用共享结果", async t => {
  const f = stopFixture(t);
  let finished = false;
  const first = f.runtime.stopThreadService(f.threadId, f.record.serviceId).then(() => { finished = true; });
  const second = f.runtime.stopThreadService(f.threadId, f.record.serviceId);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  assert.equal(f.record.child, f.child);
  assert.equal(f.record.pid, f.child.pid);
  assert.deepEqual(f.child.signals, [undefined]);
  f.child.emit("exit", 0, null);
  await Promise.all([first, second]);
  assert.equal(f.record.child, null);
  assert.equal(f.record.pid, null);
  assert.equal(f.child.listenerCount("exit"), 0);
});

for (const mode of ["throw", "false"] as const) test(`托管服务 kill ${mode} 显式失败，保留原进程并允许重试`, async t => {
  const f = stopFixture(t), cause = new Error("kill denied token=d09j-synthetic-secret-token");
  f.child.kill = () => { if (mode === "throw") throw cause; return false; };
  await assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), { code: "MANAGED_SERVICE_KILL_FAILED" });
  assert.equal(f.record.child, f.child);
  assert.equal(f.record.pid, f.child.pid);
  assert.equal(f.record.status, "ready");
  assert.equal(f.child.listenerCount("exit"), 0);
  assert.equal(f.logs.length, 1);
  assert.equal(f.logs[0].threadId, f.threadId);
  assert.equal(f.logs[0].serviceId, f.record.serviceId);
  assert.ok(f.logs[0].requestId);
  assert.equal(JSON.stringify(f.logs).includes("d09j-synthetic-secret-token"), false);
  f.child.kill = () => { f.child.emit("exit", 0, null); return true; };
  assert.equal(await f.runtime.stopThreadService(f.threadId, f.record.serviceId), true);
});

test("托管服务停止超时失败保留已发信号的进程，重试仍等待退出", async t => {
  const f = stopFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopping = assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), { code: "MANAGED_SERVICE_EXIT_TIMEOUT" });
  await Promise.resolve();
  t.mock.timers.tick(2001);
  await stopping;
  assert.equal(f.record.child, f.child);
  assert.equal(f.record.pid, f.child.pid);
  assert.equal(f.child.killed, true);
  assert.equal(f.child.listenerCount("exit"), 0);
  const retry = f.runtime.stopThreadService(f.threadId, f.record.serviceId);
  await Promise.resolve();
  assert.equal(f.record.child, f.child);
  f.child.emit("exit", 0, null);
  await retry;
});

test("实例服务清理在首个停止失败时中止并保留归属", async t => {
  const f = stopFixture(t), bucket = (f.runtime as any).servicesByThread.get(f.threadId);
  const later = { ...f.record, serviceId: "later", child: { ...f.child } };
  bucket.set(later.serviceId, later);
  f.child.kill = () => { throw new Error("first-stop-failed"); };
  await assert.rejects(f.runtime.disposeInstanceServices(f.instanceId));
  assert.equal(later.stopRequested, false);
  assert.ok((f.runtime as any).threadIdsByInstance.get(f.instanceId).has(f.threadId));
});

test("并发停止共同观察同一失败，临时资源释放后可以重试", async t => {
  const f = stopFixture(t), cause = new Error("shared-stop-failure");
  f.child.kill = () => { throw cause; };
  const results = await Promise.allSettled([
    f.runtime.stopThreadService(f.threadId, f.record.serviceId),
    f.runtime.stopThreadService(f.threadId, f.record.serviceId),
    f.runtime.disposeThreadServices(f.threadId),
  ]);
  assert.ok(results.every(result => result.status === "rejected"));
  const errors = results.map(result => (result as PromiseRejectedResult).reason);
  assert.equal(errors[0], errors[1]);
  assert.equal(errors[0], errors[2]);
  assert.equal(errors[0].cause, cause);
  assert.equal(f.logs.length, 1);
  assert.equal(f.child.listenerCount("exit"), 0);
  assert.equal(f.child.listenerCount("error"), 0);
  assert.ok((f.runtime as any).servicesByThread.has(f.threadId));
});

test("托管停止聚合异常日志保留各项根因并脱敏", async t => {
  const f = stopFixture(t);
  const cause = new AggregateError([new Error("kill-root authorization=Bearer d09j-private-token"), new Error("native-root password=d09j-private-password", { cause: new Error("nested-root apiKey=d09j-private-key") })], "native-aggregate");
  f.child.kill = () => { throw cause; };
  await assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), { code: "MANAGED_SERVICE_KILL_FAILED", cause });
  const text = JSON.stringify(f.logs);
  for (const root of ["kill-root", "native-root", "nested-root"]) assert.ok(text.includes(root));
  assert.equal(text.includes("d09j-private"), false);
});

for (const mode of ["throw", "false", "error-event"] as const) test(`升级停止信号 ${mode} 不能被超时成功覆盖`, async t => {
  const f = stopFixture(t), cause = new Error("escalation-failure");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.child.kill = signal => {
    f.child.signals.push(signal);
    if (signal === "SIGKILL") {
      if (mode === "throw") throw cause;
      if (mode === "error-event") f.child.emit("error", cause);
      return false;
    }
    return true;
  };
  const stopping = assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), { code: "MANAGED_SERVICE_KILL_FAILED" });
  await Promise.resolve();
  t.mock.timers.tick(1000);
  await stopping;
  assert.equal(f.record.child, f.child);
  assert.equal(f.record.pid, f.child.pid);
  assert.equal(f.record.status, "ready");
  t.mock.timers.tick(5000);
  assert.deepEqual(f.child.signals, [undefined, "SIGKILL"]);
  assert.equal(f.logs.length, 1);
});

test("停止结束立即清理计时器，不能在退出后发送升级信号", async t => {
  const f = stopFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopping = f.runtime.stopThreadService(f.threadId, f.record.serviceId);
  await Promise.resolve();
  f.child.emit("exit", 0, null);
  await stopping;
  t.mock.timers.tick(5000);
  assert.deepEqual(f.child.signals, [undefined]);
});

test("同步退出不能隐藏随后抛出的 kill 错误", async t => {
  const f = stopFixture(t), cause = new Error("native-kill-after-exit");
  f.child.kill = () => { f.child.emit("exit", 0, null); throw cause; };
  await assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), { code: "MANAGED_SERVICE_KILL_FAILED", cause });
  assert.equal(f.logs.length, 1);
});

test("停止执行前自然退出不能被误报 kill 失败", async t => {
  const f = stopFixture(t);
  f.child.kill = () => false;
  const stopping = f.runtime.stopThreadService(f.threadId, f.record.serviceId);
  f.child.exitCode = 0;
  f.child.emit("exit", 0, null);
  await stopping;
  assert.equal(f.record.child, null);
  assert.equal(f.logs.length, 0);
});

test("真实服务的停止通知失败必须返回原错并释放临时监听", async t => {
  const cause = new Error("stop-change-persistence-failed");
  const runtime = createRuntime(t, { onChanged: event => { if (event.status === "stopped") throw cause; } });
  const tool = getBuiltinTool(runtime), threadId = "notice-failure" as ThreadId;
  await runtime.executeBuiltinTool(tool, { action: "ensure", serviceId: "notice-failure", command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], ready: { delayMs: 100 } }, runtimeContext(runtime, threadId));
  const record = (runtime as any).servicesByThread.get(threadId).get("notice-failure"), child = record.child;
  const received: unknown[] = [];
  /** 在测试边界接住进程事件异常，验证 Runtime 必须通过停止 Promise 交付错误。 */
  const emit = child.emit.bind(child);
  child.emit = (...args: unknown[]) => { try { return emit(...args); } catch (error) { received.push(error); return false; } };
  await assert.rejects(runtime.stopThreadService(threadId, "notice-failure"), error => error === cause);
  assert.deepEqual(received, []);
  assert.equal(child.listenerCount("exit"), 1);
  t.mock.method((runtime as any).options, "onChanged", () => {});
  assert.equal(record.child, null, "通知失败不能回滚真实退出或阻止资源释放");
  await runtime.stopThreadService(threadId, "notice-failure");
  assert.equal(record.child, null);
});

test("已退出进程终态通知失败仍经停止边界记录并保留失败", async t => {
  const f = stopFixture(t), cause = new Error("exited-notification-root");
  f.child.exitCode = 0;
  (f.runtime as any).options.onChanged = () => { throw cause; };
  await assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), error => error === cause);
  assert.equal(f.logs.length, 1);
  assert.equal(f.logs[0].rootCause.message, cause.message);
  assert.equal(f.record.child, null);
});

for (const queued of [false, true]) test(`进程树停止与${queued ? "异步" : "同步"}退出通知同时失败时保留两个根因`, async t => {
  const f = stopFixture(t), notification = new Error("owned-process-exit-notification-failed");
  // 模拟停止确认期间已观察到根进程关闭，记录仍由停止请求持有。
  Object.assign(f.record, { ownedProcessTree: true, exitedAt: Date.now() });
  f.child.exitCode = 0;
  const options = (f.runtime as any).options as ConstructorParameters<typeof ManagedServiceRuntime>[0];
  options.onChanged = () => { throw notification; };
  if (queued) options.withLegacyDatabase = async (_requestId, operation) => operation();
  let original: AggregateError | undefined;
  await assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors[0]?.code, "MANAGED_SERVICE_KILL_FAILED");
    assert.equal(error.errors[1], notification);
    original = error;
    return true;
  });
  await assert.rejects(f.runtime.stopThreadService(f.threadId, f.record.serviceId), error => error === original);
  assert.equal(f.record.child, null);
  const stopLogs = f.logs.filter(entry => entry.reason === "manual-stop");
  assert.equal(stopLogs.length, 1);
  assert.equal(stopLogs[0].rootCause.errors[1].message, notification.message);
});

test("服务正在停止时不能被 ensure 复用", async t => {
  const f = stopFixture(t);
  const tool = getBuiltinTool(f.runtime);
  const args = { action: "ensure", serviceId: f.record.serviceId, command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], ready: { delayMs: 100 } };
  const parsed = (f.runtime as any).parseInput(args, scopes.get(f.runtime)!.root);
  f.record.fingerprint = JSON.stringify({ args: parsed.args, command: parsed.command, env: parsed.env, ready: { delayMs: 100, kind: "delay" }, startupTimeoutMs: parsed.startupTimeoutMs, workingDirectory: parsed.workingDirectory });
  let done = false;
  const stopping = f.runtime.stopThreadService(f.threadId, f.record.serviceId);
  const ensuring = f.runtime.executeBuiltinTool(tool, args, runtimeContext(f.runtime, f.threadId, f.instanceId)).then(value => { done = true; return value; });
  await new Promise<void>(resolve => setImmediate(resolve));
  try { assert.equal(done, false); }
  finally {
    f.child.emit("exit", 0, null);
    await stopping;
    await ensuring;
    await f.runtime.disposeThreadServices(f.threadId);
  }
});

test("启动失败和停止清理失败同时保留根因", async t => {
  const runtime = createRuntime(t), tool = getBuiltinTool(runtime);
  const startup = new Error("startup-root"), cleanup = new Error("startup-cleanup-root");
  const originalStop = (runtime as any).stopProcess.bind(runtime);
  t.mock.method(runtime as any, "waitUntilReady", async () => { throw startup; });
  t.mock.method(runtime as any, "stopProcess", async (...args: unknown[]) => { await originalStop(...args); throw cleanup; });
  await assert.rejects(runtime.executeBuiltinTool(tool, { action: "ensure", serviceId: "startup-failure", command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }, runtimeContext(runtime, "startup-thread" as ThreadId)), (error: any) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [startup, cleanup]);
    return true;
  });
});

test("managed service runtime emits lifecycle changes and keeps stopped snapshot", { timeout: 5000 }, async t => {
  const changes: Array<{ reason: string; status: string }> = [];
  let notifyExit!: () => void;
  const exited = new Promise<void>(resolve => { notifyExit = resolve; });
  const runtime = createRuntime(t, {
    onChanged: (event) => {
      changes.push({ reason: event.reason, status: event.status });
      if (event.status === "stopped") notifyExit();
    },
  });
  const tool = getBuiltinTool(runtime);
  const instanceId = runtimeInstance(runtime);
  const threadId = "thread-managed-runtime-1" as ThreadId;

  await runtime.executeBuiltinTool(
    tool,
    {
      action: "ensure",
      serviceId: "svc-ready-stop",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      startupTimeoutMs: 3_000,
      ready: { delayMs: 100 },
    },
    runtimeContext(runtime, threadId, instanceId),
  );

  const readyItems = runtime.listThreadServices(threadId);
  assert.equal(readyItems.length, 1);
  assert.equal(readyItems[0]?.status, "ready");

  await runtime.executeBuiltinTool(
    tool,
    { action: "stop", serviceId: "svc-ready-stop" },
    runtimeContext(runtime, threadId, instanceId),
  );
  await exited;

  const stoppedItems = runtime.listThreadServices(threadId);
  assert.equal(stoppedItems.length, 1);
  assert.equal(stoppedItems[0]?.status, "stopped");
  assert.equal(stoppedItems[0]?.pid, null);
  assert.ok(!("logPath" in (stoppedItems[0] ?? {})));
  assert.ok(!("stdoutTail" in (stoppedItems[0] ?? {})));
  assert.ok(!("stderrTail" in (stoppedItems[0] ?? {})));
  assert.deepEqual(
    changes.map((item) => item.reason),
    ["starting", "ready", "stopped"],
  );
});

test("managed service runtime supports thread-owned services without orchestration instance", async t => {
  const runtime = createRuntime(t);
  const tool = getBuiltinTool(runtime);
  const threadId = "thread-managed-runtime-standalone" as ThreadId;

  const ensureResult = await runtime.executeBuiltinTool(
    tool,
    {
      action: "ensure",
      serviceId: "svc-standalone",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      startupTimeoutMs: 3_000,
      ready: { delayMs: 100 },
    },
    runtimeContext(runtime, threadId),
  ) as Record<string, unknown>;

  assert.equal(ensureResult.status, "ready");
  assert.equal(runtime.listThreadServices(threadId)[0]?.serviceId, "svc-standalone");

  await runtime.disposeThreadServices(threadId);

  assert.equal(runtime.listThreadServices(threadId).length, 0);
});

test("managed service runtime scopes same serviceId by thread", async t => {
  const runtime = createRuntime(t);
  const tool = getBuiltinTool(runtime);
  const instanceId = runtimeInstance(runtime);
  const threadA = "thread-managed-runtime-a" as ThreadId;
  const threadB = "thread-managed-runtime-b" as ThreadId;

  await runtime.executeBuiltinTool(
    tool,
    {
      action: "ensure",
      serviceId: "shared-service-id",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      startupTimeoutMs: 3_000,
      ready: { delayMs: 100 },
    },
    runtimeContext(runtime, threadA, instanceId),
  );

  await runtime.executeBuiltinTool(
    tool,
    {
      action: "ensure",
      serviceId: "shared-service-id",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      startupTimeoutMs: 3_000,
      ready: { delayMs: 100 },
    },
    runtimeContext(runtime, threadB, instanceId),
  );

  const threadAItems = runtime.listThreadServices(threadA);
  const threadBItems = runtime.listThreadServices(threadB);
  assert.equal(threadAItems.length, 1);
  assert.equal(threadBItems.length, 1);
  assert.notEqual(threadAItems[0]?.pid, threadBItems[0]?.pid);

  await runtime.disposeInstanceServices(instanceId);

  assert.equal(runtime.listThreadServices(threadA)[0]?.status, "stopped");
  assert.equal(runtime.listThreadServices(threadB)[0]?.status, "stopped");
});

test("managed service runtime prunes expired and overflow stopped snapshots", t => {
  const runtime = createRuntime(t);
  const instanceId = "orch-managed-runtime-2" as OrchestrationId;
  const threadId = "thread-managed-runtime-2" as ThreadId;
  const internals = runtime as any;
  const bucket = new Map<string, any>();
  const now = Date.now();

  for (let index = 0; index < 25; index += 1) {
    const exitedAt = index < 2
      ? now - (25 * 60 * 60_000) - index * 1_000
      : now - index * 1_000;
    bucket.set(`svc-${index}`, {
      instanceId,
      threadId,
      serviceId: `svc-${index}`,
      fingerprint: "",
      command: process.execPath,
      args: [],
      workingDirectory: process.cwd(),
      env: {},
      startupTimeoutMs: 1_000,
      ready: { kind: "delay", delayMs: 100 },
      status: "stopped",
      pid: null,
      startedAt: exitedAt - 1_000,
      readyAt: null,
      exitedAt,
      exitCode: 0,
      exitSignal: null,
      readySummary: "stopped",
      readinessStdoutTail: "",
      readinessStderrTail: "",
      startPromise: null,
      child: null,
      stopRequested: true,
    });
  }

  internals.servicesByThread.set(threadId, bucket);

  const items = runtime.listThreadServices(threadId);
  assert.equal(items.length, 20);
  assert.ok(!items.some((item) => item.serviceId === "svc-0" || item.serviceId === "svc-1"));
  assert.ok(!items.some((item) => item.serviceId === "svc-22" || item.serviceId === "svc-23" || item.serviceId === "svc-24"));
  assert.ok(items.some((item) => item.serviceId === "svc-2"));
  assert.ok(items.some((item) => item.serviceId === "svc-21"));
});
