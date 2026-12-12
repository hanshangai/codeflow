import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { once } from "node:events";
import fsp from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MANUAL_TURN_INTERRUPT_CODE, type ManagedServiceSnapshot, type RawEngineEventInput } from "@codeflowai/shared";
import { ClaudeThreadSession } from "../src/engines/claude/claudeThreadSession.js";
import { initializeLocalEngineModelCatalog, resetEngineModelCatalogRuntimeForTest } from "../src/engines/engineModelCatalogRuntime.js";
import type { SendMessageInput } from "../src/engines/threadSession.js";

/** 生成可应答 initialize/mcp_status 的隔离 Claude 测试子进程。 */
function createPreflightProviderCode(servers: Array<{ name: string; url: string; token: string; tools: string[] }>, ready: boolean, sessionId: string, legacyPending: boolean): string {
  return String.raw`
    let buffer = '';
    const servers = ${JSON.stringify(servers)};
    const sessionId = ${JSON.stringify(sessionId)};
    const ready = ${JSON.stringify(ready)};
    const legacyPending = ${JSON.stringify(legacyPending)};
    const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const m = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        if (m.type === 'control_request') {
          const response = m.request.subtype === 'mcp_status' ? {
            mcpServers: servers.map(server => ({
              name: server.name,
              status: server.name === 'codeflow' && !ready ? 'failed'
                : server.name === 'aidt_runtime' && legacyPending ? 'pending' : 'connected',
              tools: server.tools.map(name => ({ name })),
            })),
          } : {};
          emit({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
        } else if (m.type === 'user') {
          emit({ type: 'system', subtype: 'init', session_id: sessionId });
          emit({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
          process.stdin.end();
        }
      }
    });
    for (const server of servers) {
      fetch(server.url + '/ready', { method: 'POST', headers: { authorization: 'Bearer ' + server.token } }).then(response => {
        if (!response.ok) throw new Error('MCP readiness rejected: ' + response.status);
      });
    }
  `;
}

/** 在真实准备边界插入门闩；provider 只运行测试拥有的 Node 进程。 */
async function fixture(t: test.TestContext, stage: "prompt" | "bridge" | "stdin" | "stdin-no-prompt", failCleanup = false,
  termination?: { failure: boolean; exitCode?: number }, complete = false,
  providerOptions: { outputBeforeInput?: boolean; descendant?: boolean; failBridgeCleanup?: boolean; localImage?: boolean; passThroughStdin?: boolean;
    preflight?: boolean; mcpReady?: boolean; legacyMcpPending?: boolean; initialSessionId?: string | null; actualSessionId?: string; backgroundShell?: boolean } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "claude-start-interrupt-"));
  const imagePath = path.join(root, "input.png");
  if (providerOptions.localImage) await fsp.writeFile(imagePath, Buffer.from([0, 1, 2, 3, 4]));
  const open = fsp.open, unlink = fsp.unlink, rm = fsp.rm, createServer = http.createServer, spawn = childProcess.spawn;
  let reached!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { reached = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const servers: http.Server[] = [], children: childProcess.ChildProcess[] = [];
  const rawEvents: RawEngineEventInput[] = [];
  const processSnapshots: ManagedServiceSnapshot[] = [];
  let observedBackground!: () => void;
  const backgroundStarted = new Promise<void>(resolve => { observedBackground = resolve; });
  const conversationEvents: any[] = [], stdinWrites: string[] = [];
  let imageReadCount = 0;
  if (providerOptions.localImage) {
    const readFileSync = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
      if (String(args[0]) === imagePath) imageReadCount++;
      return readFileSync(...args);
    });
  }
  let outputReady: Promise<unknown> | undefined;
  let spawns = 0, rejectCleanup = failCleanup;
  const cleanupError = Object.assign(new Error("synthetic prompt unlink failure"), { code: "EPERM" });
  let bridgeCleanupAttempts = 0, rejectBridgeCleanup = Boolean(providerOptions.failBridgeCleanup);
  const bridgeCleanupError = Object.assign(new Error("synthetic bridge rm failure"), { code: "EPERM" });
  t.mock.method(os, "tmpdir", () => root);
  if (stage === "prompt") t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
    if (path.basename(String(args[0])) === "append-system-prompt.txt") { reached(); await gate; }
    return open(...args);
  });
  t.mock.method(fsp, "unlink", async (...args: Parameters<typeof unlink>) => {
    if (rejectCleanup && path.basename(String(args[0])) === "append-system-prompt.txt") throw cleanupError;
    return unlink(...args);
  });
  t.mock.method(fsp, "rm", async (...args: Parameters<typeof rm>) => {
    if (path.basename(String(args[0])).startsWith("codeflowai-claude-platform-tools-")) {
      bridgeCleanupAttempts++;
      if (rejectBridgeCleanup) throw bridgeCleanupError;
    }
    return rm(...args);
  });
  t.mock.method(http, "createServer", (...args: Parameters<typeof createServer>) => {
    const server = createServer(...args);
    servers.push(server);
    if (stage === "bridge") {
      const listen = server.listen;
      t.mock.method(server, "listen", function (this: http.Server, ...values: any[]) {
        reached();
        void gate.then(() => (listen as (...args: any[]) => http.Server).apply(this, values));
        return this;
      });
    }
    return server;
  });
  t.mock.method(childProcess, "spawn", (command: string, args: readonly string[], options: childProcess.SpawnOptions) => {
    if (path.basename(String(command)).toLowerCase() === "taskkill.exe") {
      if (termination?.failure) throw new Error("synthetic taskkill denied");
      if (termination?.exitCode) return spawn(process.execPath,
        ["-e", `process.kill(${children[0]!.pid});process.exit(${termination.exitCode})`], options);
      return spawn(command, args, options);
    }
    spawns++;
    const preflightServers: Parameters<typeof createPreflightProviderCode>[0] = [];
    if (providerOptions.preflight) {
      const configIndex = args.indexOf("--mcp-config");
      if (configIndex >= 0) {
        const config = JSON.parse(fs.readFileSync(String(args[configIndex + 1]), "utf8"));
        for (const [name, server] of Object.entries<{ env: Record<string, string> }>(config.mcpServers)) {
          const registry = JSON.parse(fs.readFileSync(server.env.CODEFLOWAI_PLATFORM_TOOLS_REGISTRY_PATH!, "utf8"));
          preflightServers.push({ name, url: server.env.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_URL!,
            token: server.env.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_TOKEN!, tools: registry.tools.map((tool: { name: string }) => tool.name) });
        }
      }
    }
    const providerCode = providerOptions.backgroundShell ? String.raw`
      process.stdin.once('data', () => {
        const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
        emit({ type: 'system', subtype: 'init', session_id: 'starting-session' });
        emit({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [
          { type: 'tool_use', id: 'bash-call', name: 'Bash', input: { command: 'build', run_in_background: true } }
        ] } });
        emit({ type: 'system', subtype: 'task_started', task_type: 'local_bash', task_id: 'build-task', tool_use_id: 'bash-call' });
        emit({ type: 'result', subtype: 'success', is_error: false, result: 'started' });
      });
      setInterval(() => {}, 1000);
    ` : providerOptions.preflight
      ? createPreflightProviderCode(preflightServers, providerOptions.mcpReady !== false, providerOptions.actualSessionId ?? providerOptions.initialSessionId ?? "new-session", providerOptions.legacyMcpPending === true)
      : complete
      ? `process.stdin.once('data',()=>{process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'ok'})+'\\n');process.stdin.destroy();});`
      : "process.stdin.resume();setInterval(()=>{},1000)";
    const startup = providerOptions.descendant
      ? `const {spawn}=require('node:child_process');const descendant=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit'],windowsHide:true,detached:true});descendant.once('error',error=>{throw error;});descendant.once('spawn',()=>{process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'starting-session',childPid:descendant.pid})+'\\n');process.stderr.write('synthetic startup stderr\\n');});`
      : providerOptions.outputBeforeInput
        ? `process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'starting-session'})+'\\n');process.stderr.write('synthetic startup stderr\\n');`
        : "";
    const child = spawn(process.execPath, ["-e", startup + providerCode], options);
    children.push(child);
    if (providerOptions.outputBeforeInput || providerOptions.descendant) outputReady = Promise.all([once(child.stdout!, "data"), once(child.stderr!, "data")]);
    if (stage.startsWith("stdin")) {
      const write = child.stdin!.write.bind(child.stdin!);
      t.mock.method(child.stdin!, "write", (line: string, encoding: BufferEncoding, callback: (error?: Error | null) => void) => {
        stdinWrites.push(line);
        reached();
        if (providerOptions.passThroughStdin) void gate.then(() => write(line, encoding, callback));
        else void gate.then(callback);
        return true;
      });
    } else {
      const write = child.stdin!.write.bind(child.stdin!);
      t.mock.method(child.stdin!, "write", (line: string, encoding: BufferEncoding, callback: (error?: Error | null) => void) => {
        stdinWrites.push(line);
        return write(line, encoding, callback);
      });
    }
    return child;
  });
  syncBuiltinESMExports();
  resetEngineModelCatalogRuntimeForTest();
  initializeLocalEngineModelCatalog();
  const session = new ClaudeThreadSession({ workspacePath: root, workspaceId: "start:workspace", threadId: "starting-thread", initialSessionId: (providerOptions.initialSessionId ?? null) as any,
    onSessionId() {}, onEngineProcessSnapshot(snapshot) {
      if (!providerOptions.backgroundShell) return false;
      processSnapshots.push(snapshot);
      if (snapshot.status === "ready") observedBackground();
      return true;
    }, writeWorkspaceLog() {},
    hasConfiguredProviderCredentials: () => true,
    readProviderCredentials: () => ({ apiKey: "synthetic-test-key", baseUrl: "http://invalid.local" }),
  });
  const testTool = { toolsetId: "test", toolsetName: "Test", toolId: "test", name: "Test",
    description: "test", runtime: "node" as const, code: "", permissions: { requiresWrite: false } };
  const tools = providerOptions.preflight ? [testTool, { ...testTool, toolId: "runtime.manageBackgroundService" }] : [testTool];
  const input: SendMessageInput = { turnId: "starting-turn", userItemId: "user", assistantItemId: "assistant", reasoningItemId: "reasoning",
    text: "synthetic", images: providerOptions.localImage ? [imagePath] : [], systemMessage: stage === "bridge" || stage === "stdin-no-prompt" ? null : "synthetic system prompt",
    monitorNativeBackgroundTasks: providerOptions.backgroundShell,
    ...(stage === "bridge" ? { toolRegistry: { tools },
    executeHostTool: async () => { throw new Error("provider tool must not run"); } } : {}),
    timeoutPolicy: { mode: "legacy-turn", timeoutMs: 5_000, startupTimeoutMs: 2_000 },
  };
  const outcome = session.sendMessage(input, { conversation(event) { conversationEvents.push(event); }, raw(event) { rawEvents.push(event); } })
    .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
  t.after(async () => {
    release();
    rejectCleanup = false;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    for (const event of rawEvents) {
      const pid = (event.data as { childPid?: number }).childPid;
      if (!pid) continue;
      try { process.kill(pid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") continue; throw error; }
      const helper = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      const [code] = await once(helper, "close");
      assert.equal(code, 0, "测试拥有的子进程必须清理成功");
    }
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await outcome;
    await session.dispose();
    for (const server of servers) if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (providerOptions.localImage) await fsp.unlink(imagePath);
    resetEngineModelCatalogRuntimeForTest();
    await fsp.rmdir(root);
  });
  await Promise.race([entered, outcome.then(result => { throw new Error(`preparation did not reach gate: ${JSON.stringify(result)}`); })]);
  return { session, outcome, release, root, servers, cleanupError, bridgeCleanupError, rawEvents, conversationEvents, stdinWrites, backgroundStarted, processSnapshots,
    get imageReadCount() { return imageReadCount; },
    /** 仅观测测试 provider 已输出，不消费或解析实际 session 的原始事件。 */
    waitForOutput() { assert.ok(outputReady); return outputReady; },
    get spawns() { return spawns; }, get provider() { return children[0]; }, allowCleanup() { rejectCleanup = false; },
    get bridgeCleanupAttempts() { return bridgeCleanupAttempts; }, allowBridgeCleanup() { rejectBridgeCleanup = false; },
  };
}

test("Claude 中断后以已确认的进程树停止结算无通知的后台任务", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "stdin", false, undefined, false, { backgroundShell: true, passThroughStdin: true });
  f.release();
  await Promise.race([f.backgroundStarted, f.outcome.then(() => assert.fail("后台任务登记前 Claude 提前退出"))]);
  assert.equal(await f.session.interrupt("starting-turn"), true);
  assert.equal((await f.outcome).ok, false);
  assert.deepEqual(f.processSnapshots.map(item => [item.serviceId, item.status]), [
    ["engine:claude:build-task", "ready"], ["engine:claude:build-task", "stopped"],
  ]);
});

test("Claude完整图片 trace 与实际 stdin 复用同一份编码内容", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "stdin", false, undefined, true, { localImage: true, passThroughStdin: true });
  const trace = f.conversationEvents.find(event => event.type === "item.userMessage.engineCall.created")?.payload.call.stdin;
  assert.equal(trace?.kind, "stream-json");
  assert.equal(trace?.redacted, undefined);
  assert.equal(f.imageReadCount, 1, "本地图片只应读取和编码一次");
  assert.equal(f.stdinWrites.length, 1);
  assert.equal(f.stdinWrites[0], `${trace.line}\n`);
  const input = JSON.parse(trace.line);
  assert.deepEqual(input.message.content.find((block: any) => block.type === "image")?.source, {
    type: "base64", media_type: "image/png", data: Buffer.from([0, 1, 2, 3, 4]).toString("base64"),
  });
  f.release();
  const result = await f.outcome;
  assert.equal(result.ok, true, result.ok ? undefined : String(result.error));
  await f.session.dispose();
});

test("Claude 恢复前先确认 initialize 和 MCP bridge 就绪，再写用户消息", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "bridge", false, undefined, true, { preflight: true, mcpReady: true });
  f.release();
  const result = await f.outcome;
  assert.equal(result.ok, true, result.ok ? undefined : String(result.error));
  const messages = f.stdinWrites.map(line => JSON.parse(line));
  assert.deepEqual(messages.map(message => message.type === "control_request" ? message.request.subtype : message.type), ["initialize", "mcp_status", "user"]);
  assert.equal(f.session.getSessionId(), "new-session");
  await f.session.dispose();
});

test("Claude 必需 MCP 失败时不写用户消息", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "bridge", false, undefined, true, { preflight: true, mcpReady: false });
  f.release();
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(String(result.error), /server=codeflow, status=failed/);
  assert.deepEqual(f.stdinWrites.map(line => JSON.parse(line).type === "control_request" ? JSON.parse(line).request.subtype : JSON.parse(line).type), ["initialize", "mcp_status"]);
  assert.equal(f.session.getSessionId(), null);
});

test("Claude 有必需 MCP 已失败时不继续等待另一个连接", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "bridge", false, undefined, true, { preflight: true, mcpReady: false, legacyMcpPending: true });
  f.release();
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(String(result.error), /server=codeflow, status=failed/);
  assert.deepEqual(f.stdinWrites.map(line => JSON.parse(line).request?.subtype), ["initialize", "mcp_status"]);
});

test("Windows Claude 成功收口后有界回收仍占用 stdout 的进程树", {
  skip: process.platform !== "win32", timeout: 12_000,
}, async t => {
  const f = await fixture(t, "stdin", false, undefined, true, { descendant: true, passThroughStdin: true });
  await f.waitForOutput();
  f.release();
  const result = await f.outcome;
  assert.equal(result.ok, true, result.ok ? undefined : String(result.error));
  assert.equal(f.provider?.exitCode, null);
  assert.equal(f.provider?.signalCode, null);
  assert.equal(f.session.hasActiveTurn(), false);
  const descendantPid = f.rawEvents.map(event => (event.data as { childPid?: number }).childPid).find(Boolean);
  assert.ok(descendantPid);
  await f.session.dispose();
  assert.throws(() => process.kill(descendantPid, 0), { code: "ESRCH" });
  assert.equal(f.session.canIdleDispose(), true);
  assert.deepEqual(await fsp.readdir(f.root), []);
});

test("Claude 恢复后的 system.init 会校验原 session ID", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "stdin-no-prompt", false, undefined, true, { preflight: true, passThroughStdin: true, initialSessionId: "bound-session", actualSessionId: "other-session" });
  f.release();
  const result = await f.outcome;
  assert.equal(result.ok, false);
  assert.equal(f.session.getSessionId(), "bound-session");
  const users = f.stdinWrites.map(line => JSON.parse(line)).filter(message => message.type === "user");
  assert.equal(users.length, 1, "不确定的已写入用户消息不得自动重发");
});

for (const stage of ["prompt", "bridge", "stdin", "stdin-no-prompt"] as const) test(`Claude ${stage} 准备窗口终止等待原 owner 释放，禁止迟到启动`, { timeout: 12_000 }, async t => {
  const f = await fixture(t, stage);
  const running = f.session.hasActiveTurn(), turnId = f.session.getActiveTurnId();
  let stopFinished = false;
  const stopping = f.session.interrupt("starting-turn").then(result => { stopFinished = true; return result; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const premature = stopFinished;
  f.release();
  assert.equal(await stopping, true);
  const idleAfterStop = f.session.canIdleDispose();
  const result = await f.outcome;
  assert.equal(running, true);
  assert.equal(turnId, "starting-turn");
  if (!stage.startsWith("stdin")) assert.equal(premature, false, "准备资源释放前不能确认停止");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, MANUAL_TURN_INTERRUPT_CODE);
  assert.equal(f.spawns, stage.startsWith("stdin") ? 1 : 0);
  assert.equal(f.session.hasActiveTurn(), false);
  assert.equal(f.session.canIdleDispose(), true);
  assert.equal(idleAfterStop, true, "停止成功必须等待提示文件和凭据收尾");
  assert.ok(f.servers.every(server => !server.listening));
  assert.deepEqual(await fsp.readdir(f.root), []);
});

test("Claude 初始输入未确认时终止仍归档已收到的 stdout 和 stderr", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "stdin", false, undefined, false, { outputBeforeInput: true });
  await f.waitForOutput();
  const stopping = f.session.interrupt("starting-turn");
  f.release();
  assert.equal(await stopping, true);
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, MANUAL_TURN_INTERRUPT_CODE);
  assert.equal(f.rawEvents.some(event => event.source === "claude.stream-json.stdout" && (event.data as { type?: string }).type === "system"), true);
  assert.equal(f.rawEvents.some(event => event.source === "claude.stderr" && (event.data as { line?: string }).line === "synthetic startup stderr"), true);
});

test("Windows Claude 带提示文件的初始输入窗口关闭先回收子树再释放文件", {
  skip: process.platform !== "win32", timeout: 15_000,
}, async t => {
  const f = await fixture(t, "stdin", false, undefined, false, { descendant: true });
  await f.waitForOutput();
  await new Promise<void>(resolve => setImmediate(resolve));
  const descendantPid = f.rawEvents.map(event => (event.data as { childPid?: number }).childPid).find(Boolean);
  assert.ok(descendantPid);
  const closing = f.session.dispose();
  f.release();
  await closing;
  assert.throws(() => process.kill(descendantPid, 0), { code: "ESRCH" });
  const result = await f.outcome;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, MANUAL_TURN_INTERRUPT_CODE);
  assert.equal(f.session.canIdleDispose(), true);
});

test("Claude 未取消的提示准备完成后正常发送，不被运行代切换误判失效", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "prompt", false, undefined, true);
  f.release();
  const result = await f.outcome;
  assert.equal(result.ok, true, result.ok ? undefined : String(result.error));
  assert.equal(f.spawns, 1);
  await f.session.dispose();
  assert.equal(f.session.canIdleDispose(), true);
});

test("Claude 初始 stdin 期间终止进程树失败保留 owner，显式重试才释放", {
  skip: process.platform !== "win32", timeout: 12_000,
}, async t => {
  const termination = { failure: true };
  const f = await fixture(t, "stdin", false, termination);
  const stopping = f.session.interrupt("starting-turn");
  f.release();
  await assert.rejects(stopping, error => (error as { code?: string }).code === "claude_interrupt_unconfirmed");
  assert.equal(f.session.hasActiveTurn(), true);
  assert.equal(f.provider?.exitCode, null);
  assert.equal(f.provider?.signalCode, null);
  termination.failure = false;
  assert.equal(await f.session.interrupt("starting-turn"), true);
  const result = await f.outcome;
  assert.equal(result.ok, false);
  assert.equal(f.session.hasActiveTurn(), false);
});

test("Windows Claude 初始 stdin 期间终止返回128但真实进程已退出时释放提示文件", {
  skip: process.platform !== "win32", timeout: 12_000,
}, async t => {
  const f = await fixture(t, "stdin", false, { failure: false, exitCode: 128 });
  const stopping = f.session.interrupt("starting-turn");
  f.release();
  assert.equal(await stopping, true);
  assert.equal((await f.outcome).ok, false);
  assert.equal(f.session.hasActiveTurn(), false);
  assert.equal(f.session.canIdleDispose(), true);
  assert.equal((await fsp.readdir(f.root)).some(name => name.startsWith("codeflowai-claude-system-prompt-")), false);
});

test("Claude 准备期关闭入口终止失败后仍可从中断入口重试", {
  skip: process.platform !== "win32", timeout: 12_000,
}, async t => {
  const termination = { failure: true };
  const f = await fixture(t, "stdin-no-prompt", false, termination);
  const closing = f.session.dispose();
  f.release();
  await assert.rejects(closing, error => (error as { code?: string }).code === "claude_interrupt_unconfirmed");
  assert.equal(f.session.hasActiveTurn(), true);
  termination.failure = false;
  assert.equal(await f.session.interrupt("starting-turn"), true);
  const result = await f.outcome;
  assert.equal(result.ok, false);
  assert.equal(f.session.hasActiveTurn(), false);
});

test("Claude 准备期拒绝旧 turnId，当前 owner 仍能精确终止", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "prompt");
  assert.equal(await f.session.interrupt("previous-turn"), false);
  const current = f.session.getActiveTurnId();
  const stopping = f.session.interrupt("starting-turn");
  f.release();
  assert.equal(await stopping, true);
  assert.equal(current, "starting-turn");
  assert.equal(f.spawns, 0);
});

test("Claude 准备期清理失败不确认停止，修复资源后可重试", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "prompt", true);
  const stopping = f.session.interrupt("starting-turn");
  f.release();
  await assert.rejects(stopping, error => error instanceof AggregateError && error.errors.includes(f.cleanupError));
  assert.equal(f.session.canIdleDispose(), false);
  assert.equal(f.spawns, 0);
  f.allowCleanup();
  assert.equal(await f.session.interrupt("starting-turn"), true);
  assert.equal(f.session.canIdleDispose(), true);
});

test("Claude 工具桥清理持续失败时重复终止仍失败，恢复后必须重新释放", { timeout: 12_000 }, async t => {
  const f = await fixture(t, "bridge", false, undefined, false, { failBridgeCleanup: true });
  const stopping = f.session.interrupt("starting-turn");
  f.release();
  await assert.rejects(stopping, error => error instanceof AggregateError && error.errors.includes(f.bridgeCleanupError));
  await f.outcome;
  assert.equal(f.bridgeCleanupAttempts, 1);
  await assert.rejects(f.session.interrupt("starting-turn"), error => error === f.bridgeCleanupError);
  assert.equal(f.bridgeCleanupAttempts, 2);
  assert.equal(f.session.hasActiveTurn(), true);
  assert.equal(f.session.canIdleDispose(), false);
  f.allowBridgeCleanup();
  assert.equal(await f.session.interrupt("starting-turn"), true);
  assert.equal(f.bridgeCleanupAttempts, 3);
  assert.equal(f.session.canIdleDispose(), true);
  assert.deepEqual(await fsp.readdir(f.root), []);
});
