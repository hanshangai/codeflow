import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import type { ScheduledTask, WorkspaceId } from "@codeflowai/shared";
import { executeDesktopAccountTaskRequest } from "../src/app/executeDesktopAccountTaskRequest.js";
import type { ApiHandlerContext, ApiRequestMessage } from "../src/app/handleApiRequest.js";
import { openClientDb } from "../src/db/clientDb.js";
import { ScheduledTaskScheduler } from "../src/scheduled-tasks/scheduledTaskScheduler.js";
import type { ClientConfig } from "../src/config.js";
import type { DesktopCloudAccount, DesktopCloudAccountOwner } from "../src/runtime/desktopCloudAccount.js";
import { logger } from "../src/logger.js";
import { initializeLocalEngineModelCatalog, resetEngineModelCatalogRuntimeForTest } from "../src/engines/engineModelCatalogRuntime.js";

/** 真实工作区SQLite和中央处理器；只控制已完成认证的云owner及Server任务响应。 */
function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cf-account-task-rpc-")); t.mock.method(os, "homedir", () => root);
  const db = openClientDb({ dbPath: path.join(root, "client.db") });
  const workspaceId = "desktop:project" as WorkspaceId, other = "foreign:project" as WorkspaceId;
  const local = path.join(root, "local"), foreign = path.join(root, "foreign"); fs.mkdirSync(local); fs.mkdirSync(foreign);
  db.workspaces.upsert({ id: workspaceId, title: "local", path: local }); db.workspaces.upsert({ id: other, title: "foreign", path: foreign });
  const owner: DesktopCloudAccountOwner = { serverOrigin: "https://cloud.test", ownerUserId: "A", accountSessionId: "session-A", generation: 1 };
  const identity = { active: true }, sent: unknown[] = [], logs: unknown[][] = [], calls: unknown[][] = [];
  const cloud = { getOwner: () => identity.active ? { ...owner } : null,
    assertOwner(captured: DesktopCloudAccountOwner) { assert.equal(identity.active, true, "OWNER_REVOKED"); assert.deepEqual(captured, owner); } } as unknown as DesktopCloudAccount;
  const ctx = { db, clientId: "desktop", deviceId: "installation", localWorkspaceOnly: true,
    desktopCloudAccount: cloud, workspaces: new Map([[workspaceId, local], [other, foreign]]),
    sessions: { beginThreadOperation: () => () => {} } as unknown as ApiHandlerContext["sessions"],
    send(message) { sent.push(message); } } as ApiHandlerContext;
  t.mock.method(logger, "warn", (...args: unknown[]) => { logs.push(args); });
  const task: ScheduledTask = { id: "account-task", ownerUserId: "A", clientId: "desktop", deviceId: "installation", deviceKind: "desktop", configRevision: 1,
    clientNameSnapshot: "desktop", deviceLabelSnapshot: null, name: "account", description: null, taskType: "script", cronExpr: "0 0 1 1 *", timezone: "UTC", enabled: true,
    payload: { shell: process.platform === "win32" ? "cmd" : "sh", command: "echo account-rpc", contextWorkspaceId: null },
    concurrencyPolicy: "skip_if_running", missedPolicy: "skip_missed", timeoutMs: 10_000, nextRunAt: null, lastRunAt: null, lastStatus: null, lastSyncAt: null, createdAt: 1, updatedAt: 1 };
  const scheduler = new ScheduledTaskScheduler({ config: { clientId: "desktop", apiKey: "FORBIDDEN_LEGACY_KEY", serverWsUrl: "ws://127.0.0.1:1/ws" } as ClientConfig,
    deviceId: "installation", apiContext: ctx, localApiContext: ctx,
    captureAccountContext: () => identity.active ? { ...owner, clientId: "desktop", deviceId: "installation", assertCurrent() { cloud.assertOwner(owner); } } : null,
    requestAccountTasks: async (_owner, action, body) => { calls.push([action, body]); return action === "sync" ? { tasks: [task], configRevisionFloors: [{ taskId: task.id, localRevision: 0 }], serverNow: Date.now() } : { serverNow: Date.now() }; } });
  ctx.scheduledTaskScheduler = scheduler;
  t.after(async () => { try { await scheduler.stopAndDrain(); } finally { db.close(); fs.rmSync(root, { recursive: true }); } });
  /** 仅拼真实api.req信封，不复制任何产品校验或响应收集逻辑。 */
  const call = (method: string, body: unknown = {}) => executeDesktopAccountTaskRequest(ctx,
    { t: "api.req", id: "rpc-request", method, path: "/account-task", body } as ApiRequestMessage,
    { owner, clientVersion: "test", startedAt: 1 });
  return { root, local, db, ctx, owner, identity, sent, logs, calls, scheduler, task, workspaceId, other, call };
}

test("桌面云账号沿 Server 认证身份读写本地与共享 Profile", async t => {
  const f = fixture(t);
  const local = await f.call("workspaceExecutionProfile.update",
    { workspaceId: f.workspaceId, userId: "A", profileScopeType: "local_workspace", profileScopeId: null, profileText: "账号 Profile" });
  assert.equal(local.status, 200);
  assert.equal((local.body as any).profile.userId, "A");
  assert.deepEqual((local.body as any).profile.scope, { scopeType: "local_workspace", scopeId: f.workspaceId });
  const readBack = await f.call("workspaceExecutionProfile.get",
    { workspaceId: f.workspaceId, userId: "A", profileScopeType: "local_workspace", profileScopeId: null });
  assert.equal((readBack.body as any).profile.profileText, "账号 Profile");

  const shared = await f.call("workspaceExecutionProfile.update",
    { workspaceId: f.workspaceId, userId: "A", profileScopeType: "shared_workspace", profileScopeId: "shared-1", profileText: "共享 Profile" });
  assert.equal(shared.status, 200);
  assert.deepEqual((shared.body as any).profile.scope, { scopeType: "shared_workspace", scopeId: "shared-1" });
  const status = await f.call("workspaceExecutionProfile.status",
    { workspaceId: f.workspaceId, userId: "A", profileScopeType: "shared_workspace", profileScopeId: "shared-1", userIds: ["A", "other-user"] });
  assert.equal(status.status, 200);
  assert.deepEqual((status.body as any).statuses.map((item: any) => [item.userId, item.hasProfile]), [["A", true], ["other-user", false]]);
});

test("桌面云账号拒绝伪造或越界的 Profile 请求", async t => {
  const f = fixture(t);
  for (const body of [
    { workspaceId: f.workspaceId, userId: "other", profileScopeType: "local_workspace", profileScopeId: null, profileText: "x" },
    { workspaceId: f.workspaceId, userId: "A", profileScopeType: "local_workspace", profileScopeId: "other", profileText: "x" },
    { workspaceId: f.workspaceId, userId: "A", profileScopeType: "shared_workspace", profileScopeId: "", profileText: "x" },
    { workspaceId: f.workspaceId, userId: "A", profileScopeType: "local_workspace", profileScopeId: null, profileText: "x", extra: true },
    { workspaceId: f.workspaceId, userId: "A", profileScopeType: "local_workspace", profileScopeId: null, userIds: ["A"] },
  ]) {
    assert.equal((await f.call("workspaceExecutionProfile.update", body)).status, 400);
  }
  assert.equal((await f.call("workspaceExecutionProfile.status",
    { workspaceId: f.workspaceId, userId: "A", profileScopeType: "local_workspace", profileScopeId: null, userIds: [] })).status, 400);
  const readBack = await f.call("workspaceExecutionProfile.get",
    { workspaceId: f.workspaceId, userId: "A", profileScopeType: "local_workspace", profileScopeId: null });
  assert.equal((readBack.body as any).profile.source, "missing");
});

test("桌面云账号列出、读取和下载本设备诊断日志", async t => {
  const f = fixture(t);
  const logDir = path.join(f.root, "logs");
  fs.mkdirSync(logDir);
  const previous = process.env.CODEFLOWAI_CLIENT_LOG_DIR;
  process.env.CODEFLOWAI_CLIENT_LOG_DIR = logDir;
  t.after(() => { if (previous === undefined) delete process.env.CODEFLOWAI_CLIENT_LOG_DIR; else process.env.CODEFLOWAI_CLIENT_LOG_DIR = previous; });
  const at = "2026-12-06T10:53:05.000Z";
  const errorCode = "DESKTOP_CLIENT_RECOVERY_CANCELLED";
  const raw = JSON.stringify({ at, errorCode, level: "error", clientRecovery: { stopReason: "system_shutdown" } });
  for (const name of ["client.log", "desktop-errors.jsonl", "desktop-errors.jsonl.5", "desktop-runtime-errors.jsonl", "desktop-errors.jsonl.6", "desktop-startup.jsonl"]) {
    fs.writeFileSync(path.join(logDir, name), `${raw}\n`);
  }
  fs.symlinkSync(f.root, path.join(logDir, "desktop-runtime-errors.jsonl.1"), "junction");
  const target = { clientId: f.ctx.clientId, deviceId: f.ctx.deviceId };
  const list = await f.call("client.logs.files", target);
  assert.equal(list.status, 200);
  const files = (list.body as { files: { fileName: string }[] }).files;
  assert.deepEqual(files.map(file => file.fileName).sort(), ["client.log", "desktop-errors.jsonl", "desktop-errors.jsonl.5", "desktop-runtime-errors.jsonl"]);

  const tail = await f.call("client.logs.tail", { ...target, fileName: "desktop-errors.jsonl", lines: 20 });
  assert.equal(tail.status, 200);
  assert.deepEqual((tail.body as { lines: unknown[] }).lines, [{ time: at, module: null, level: "error", message: errorCode, raw }]);
  const download = await f.call("client.logs.download", { ...target, fileName: "desktop-errors.jsonl.5" });
  assert.equal(download.status, 200);
  assert.equal(Buffer.from((download.body as { contentBase64: string }).contentBase64, "base64").toString("utf8"), `${raw}\n`);

  for (const fileName of ["../desktop-errors.jsonl", "desktop-errors.jsonl.6", "desktop-runtime-errors.jsonl.1", "desktop-startup.jsonl"]) {
    for (const method of ["client.logs.tail", "client.logs.download"]) {
      assert.equal((await f.call(method, { ...target, fileName })).status, fileName === "desktop-runtime-errors.jsonl.1" ? 404 : 400);
    }
  }
  assert.equal((await f.call("client.logs.files", { ...target, deviceId: "other-device" })).status, 403);
  assert.equal((await f.call("client.logs.files", { ...target, clientId: "other-client" })).status, 403);
  assert.equal((await f.call("client.logs.files", { ...target, logDir })).status, 400);
  assert.equal((await f.call("client.logs.tail", { ...target, fileName: [], lines: "20" })).status, 400);
  f.identity.active = false;
  await assert.rejects(f.call("client.logs.files", target), /OWNER_REVOKED/);
});

test("桌面云账号列出本机工作区并读取指定工作区Claude日志", async t => {
  const f = fixture(t);
  const workspaceLogs = path.join(f.local, ".codeflowai", "logs");
  fs.mkdirSync(workspaceLogs, { recursive: true });
  const fileName = "client-20261209.1.log";
  fs.writeFileSync(path.join(workspaceLogs, fileName), "Claude diagnostic\n");
  const target = { clientId: f.ctx.clientId, deviceId: f.ctx.deviceId, workspaceId: f.workspaceId };
  const workspaces = await f.call("client.logs.workspaces", { clientId: target.clientId, deviceId: target.deviceId });
  assert.equal(workspaces.status, 200);
  assert.deepEqual((workspaces.body as any).workspaces, [{ id: f.workspaceId, title: "local" }]);
  if (process.platform === "win32") {
    f.ctx.workspaces.set(f.workspaceId, f.local.toUpperCase());
    const caseVariant = await f.call("client.logs.workspaces", { clientId: target.clientId, deviceId: target.deviceId });
    assert.equal(caseVariant.status, 200);
    assert.deepEqual((caseVariant.body as any).workspaces, [{ id: f.workspaceId, title: "local" }]);
    f.ctx.workspaces.set(f.workspaceId, f.local);
  }
  const files = await f.call("client.logs.files", target);
  assert.equal((files.body as any).workspaceId, f.workspaceId);
  assert.deepEqual((files.body as any).files.map((file: any) => file.fileName), [fileName]);
  const tail = await f.call("client.logs.tail", { ...target, fileName });
  assert.equal((tail.body as any).workspaceId, f.workspaceId);
  assert.deepEqual((tail.body as any).lines.map((line: any) => line.raw), ["Claude diagnostic"]);
  const download = await f.call("client.logs.download", { ...target, fileName });
  assert.equal((download.body as any).workspaceId, f.workspaceId);
  assert.equal(Buffer.from((download.body as any).contentBase64, "base64").toString("utf8"), "Claude diagnostic\n");
  const legacyDirectory = path.join(f.local, ".codeflowai"), legacyOnly = "client-20261208.1.log";
  fs.writeFileSync(path.join(legacyDirectory, fileName), "Legacy shadow\n");
  fs.writeFileSync(path.join(legacyDirectory, legacyOnly), "Legacy only\n");
  const withLegacy = await f.call("client.logs.files", target);
  assert.deepEqual((withLegacy.body as any).files.map((file: any) => file.fileName).sort(), [fileName, legacyOnly].sort());
  const shadowed = await f.call("client.logs.tail", { ...target, fileName });
  assert.deepEqual((shadowed.body as any).lines.map((line: any) => line.raw), ["Claude diagnostic"]);
  const legacyTail = await f.call("client.logs.tail", { ...target, fileName: legacyOnly });
  assert.deepEqual((legacyTail.body as any).lines.map((line: any) => line.raw), ["Legacy only"]);
  assert.equal((await f.call("client.logs.files", { ...target, workspaceId: f.other })).status, 404);
  assert.equal((await f.call("client.logs.files", { ...target, logDir: f.local })).status, 400);
  const linkedRoot = path.join(f.root, "linked-workspace");
  fs.mkdirSync(linkedRoot);
  fs.symlinkSync(workspaceLogs, path.join(linkedRoot, ".codeflowai"), "junction");
  f.db.workspaces.upsert({ id: `${f.ctx.clientId}:linked` as WorkspaceId, title: "linked", path: linkedRoot });
  f.ctx.workspaces.set(`${f.ctx.clientId}:linked` as WorkspaceId, linkedRoot);
  assert.equal((await f.call("client.logs.files", { ...target, workspaceId: `${f.ctx.clientId}:linked` })).status, 409);
  const linkPath = path.join(workspaceLogs, "client-20261209.2.log");
  fs.linkSync(path.join(workspaceLogs, fileName), linkPath);
  assert.equal((await f.call("client.logs.files", target)).status, 409);
  fs.unlinkSync(linkPath);

  const filePath = path.join(workspaceLogs, fileName);
  const realFilePath = fs.realpathSync.native(filePath);
  const open = fs.promises.open;
  t.mock.method(fs.promises, "open", (...args: Parameters<typeof open>) => {
    if (String(args[0]) === realFilePath) {
      fs.unlinkSync(filePath);
      fs.writeFileSync(filePath, "replacement\n");
    }
    return open(...args);
  });
  assert.equal((await f.call("client.logs.tail", { ...target, fileName })).status, 409);
});

test("桌面云账号允许服务端读取引擎配置并拒绝伪造退出请求", async t => {
  const f = fixture(t);
  const config = await f.call("engines.config.get", {});
  assert.equal(config.status, 200, JSON.stringify(config.body));
  assert.equal((config.body as any).ok, true);
  const forgedExit = await f.call("client.exit", { clientId: "other-client" });
  assert.equal(forgedExit.status, 403);
});

test("桌面云账号文件传输 RPC 允许服务端下载 Stat/Chunk/File", async t => {
  const f = fixture(t);
  const fileName = "download-demo.txt";
  const content = "download-demo-content";
  fs.writeFileSync(path.join(f.local, fileName), content, "utf8");
  const stat = await f.call("fs.downloadStat", { workspaceId: f.workspaceId, path: fileName });
  assert.equal(stat.status, 200, JSON.stringify(stat.body));
  assert.equal((stat.body as any).size, Buffer.byteLength(content));
  const file = await f.call("fs.downloadFile", { workspaceId: f.workspaceId, path: fileName });
  assert.equal(file.status, 200, JSON.stringify(file.body));
  assert.equal(Buffer.from((file.body as any).base64, "base64").toString("utf8"), content);
  const chunk = await f.call("fs.downloadChunk", { workspaceId: f.workspaceId, path: fileName, offset: 0, length: 8 });
  assert.equal(chunk.status, 200, JSON.stringify(chunk.body));
  assert.equal(Buffer.from((chunk.body as any).base64, "base64").toString("utf8"), content.slice(0, 8));
});

test("桌面壳日志尾读保留窗口内的完整行且无需 Client 主日志", async t => {
  const f = fixture(t);
  const logDir = path.join(f.root, "logs");
  fs.mkdirSync(logDir);
  const previous = process.env.CODEFLOWAI_CLIENT_LOG_DIR;
  process.env.CODEFLOWAI_CLIENT_LOG_DIR = logDir;
  t.after(() => { if (previous === undefined) delete process.env.CODEFLOWAI_CLIENT_LOG_DIR; else process.env.CODEFLOWAI_CLIENT_LOG_DIR = previous; });
  const fileName = "desktop-errors.jsonl";
  const raw = JSON.stringify({ errorCode: "DESKTOP_CLIENT_RECOVERY_CANCELLED", clientRecovery: { stopReason: "user_exit" }, message: "恢复已取消" });
  const last = "最后一行";
  const lineEnd = "\r\n";
  const rest = `${lineEnd}${last}${lineEnd}`;
  const window = raw + " ".repeat(32 * 1024 - Buffer.byteLength(raw + rest)) + rest;
  const logPath = path.join(logDir, fileName);
  fs.writeFileSync(logPath, `旧记录${lineEnd}${window}`);
  const target = { clientId: f.ctx.clientId, deviceId: f.ctx.deviceId, maxBytes: 32 * 1024 };
  const read = await f.call("client.logs.tail", { ...target, fileName });
  assert.equal(read.status, 200);
  const body = read.body as { truncated: boolean; lines: { raw: string }[]; logFileName: string };
  assert.equal(body.truncated, true);
  assert.deepEqual(body.lines.map(line => line.raw.trimEnd()), [raw, last]);
  assert.equal(((await f.call("client.logs.tail", target)).body as typeof body).logFileName, fileName);
  fs.writeFileSync(logPath, `旧记录${lineEnd}中${window.slice(1)}`);
  const partial = await f.call("client.logs.tail", { ...target, fileName });
  assert.equal(partial.status, 200);
  assert.deepEqual((partial.body as typeof body).lines.map(line => line.raw), [last]);
  fs.unlinkSync(logPath);
  for (const method of ["client.logs.tail", "client.logs.download"]) {
    const missing = await f.call(method, { clientId: target.clientId, deviceId: target.deviceId, fileName });
    assert.equal(missing.status, 404);
    assert.equal((missing.body as { code: string }).code, "NOT_FOUND");
  }
});

test("日志轮转返回冲突，文件读写不持有数据库许可且注销阻止迟到响应", async t => {
  const f = fixture(t);
  const logDir = path.join(f.root, "logs");
  fs.mkdirSync(logDir);
  const previous = process.env.CODEFLOWAI_CLIENT_LOG_DIR;
  process.env.CODEFLOWAI_CLIENT_LOG_DIR = logDir;
  t.after(() => { if (previous === undefined) delete process.env.CODEFLOWAI_CLIENT_LOG_DIR; else process.env.CODEFLOWAI_CLIENT_LOG_DIR = previous; });
  const fileName = "desktop-errors.jsonl";
  const filePath = path.join(logDir, fileName);
  const target = { clientId: f.ctx.clientId, deviceId: f.ctx.deviceId, fileName };
  let databaseLocked = false;
  f.ctx.withDatabase = async (_requestId, operation) => {
    databaseLocked = true;
    try { return await operation(); } finally { databaseLocked = false; }
  };
  const open = fs.promises.open;
  let onOpen: () => void = () => {};
  t.mock.method(fs.promises, "open", (...args: Parameters<typeof open>) => {
    if (args[0] === filePath) {
      assert.equal(databaseLocked, false);
      onOpen();
    }
    return open(...args);
  });
  for (const method of ["client.logs.tail", "client.logs.download"]) {
    fs.writeFileSync(filePath, "before rotation\n");
    onOpen = () => fs.unlinkSync(filePath);
    const result = await f.call(method, target);
    assert.equal(result.status, 409);
    assert.equal((result.body as { code: string }).code, "CONFLICT");
  }
  fs.writeFileSync(filePath, "diagnostic\n");
  onOpen = () => { f.identity.active = false; };
  await assert.rejects(f.call("client.logs.download", target), /OWNER_REVOKED/);
  assert.deepEqual(f.sent, []);
});

test("desktop 账号任务RPC沿原桌面过滤只返回本机W和真实流程", async t => {
  const f = fixture(t);
  const workspaces = await f.call("workspaces.list");
  assert.equal(workspaces.status, 200); assert.equal(workspaces.id, "rpc-request");
  assert.deepEqual((workspaces.body as any).workspaces.map((row: any) => row.id), [f.workspaceId]);
  const scoped = f.db.forWorkspace(f.workspaceId);
  scoped.orchWorkflows.upsert({ id: "workflow" as any, workspaceId: f.workspaceId, family: "feature-dev", name: "flow", description: "local", version: 1,
    nodes: [{ id: "start", type: "start", label: "start", position: { x: 0, y: 0 } }, { id: "end", type: "end", label: "end", position: { x: 1, y: 0 } }],
    edges: [{ id: "link", sourceNodeId: "start", targetNodeId: "end", dataMappings: [] }], kind: "custom" });
  const workflows = await f.call("orch.workflows.list", { workspaceId: f.workspaceId });
  assert.equal(workflows.status, 200); assert.equal((workflows.body as any).workflows[0].id, "workflow");
  assert.equal((await f.call("orch.workflows.list", { workspaceId: f.other })).status, 400);
  assert.deepEqual(f.sent, []); assert.deepEqual(f.calls, []);
});

test("desktop 账号任务RPC允许同账号远程只读方法", async t => {
  const f = fixture(t);
  const read = await f.call("fs.readFile", { workspaceId: f.workspaceId, path: "missing.txt" });
  assert.notEqual(read.status, 403);
});

test("desktop 账号任务RPC允许同账号远程读写会话团队协作", async t => {
  const f = fixture(t), threadId = "thread-account-chat" as any;
  f.db.forWorkspace(f.workspaceId).threads.create({ id: threadId, workspaceId: f.workspaceId, engine: "codex", title: "account chat" });
  // Server 附带身份与执行范围，客户端校验身份一致后剔除，由本机重新解析。
  const snapshot = await f.call("orch.chat.get", { workspaceId: f.workspaceId, threadId, actorUserId: f.owner.ownerUserId });
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
  assert.deepEqual((snapshot.body as any).tasks, []);
  const prepare = await f.call("orch.chat.prepare", { workspaceId: f.workspaceId, threadId, taskId: "missing", expectedVersion: 0, actorUserId: f.owner.ownerUserId });
  assert.equal(prepare.status, 404, JSON.stringify(prepare.body));
  assert.equal((prepare.body as any).code, "CHAT_WORKFLOW_TASK_NOT_FOUND");
  const action = await f.call("orch.chat.action", { workspaceId: f.workspaceId, threadId, taskId: "missing", action: "start",
    requestId: "req", expectedVersion: 0, actorUserId: f.owner.ownerUserId,
    executionProfileScope: { scopeType: "shared_workspace", scopeId: "forged" } });
  assert.equal(action.status, 404, JSON.stringify(action.body));
  assert.equal((action.body as any).code, "CHAT_WORKFLOW_TASK_NOT_FOUND");
  const forged = await f.call("orch.chat.get", { workspaceId: f.workspaceId, threadId, actorUserId: "other-user" });
  assert.equal(forged.status, 400);
});

test("desktop 云连接允许已认证账号查询已知本机工作区引擎状态", async t => {
  const f = fixture(t);
  initializeLocalEngineModelCatalog();
  t.after(resetEngineModelCatalogRuntimeForTest);
  const result = await f.call("engines.status", { workspaceId: f.workspaceId });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual((result.body as { engines: Array<{ engineType: string }> }).engines.map(e => e.engineType), ["claude", "codex"]);
  for (const body of [{}, { workspaceId: f.other }, { workspaceId: "shared:joined" }, { workspaceId: f.workspaceId, apiKey: "forged" }]) {
    assert.ok((await f.call("engines.status", body)).status >= 400);
  }
  assert.deepEqual(f.sent, []);
});

test("desktop 云账号请求的已投递失败响应不会中断云连接", async t => {
  const f = fixture(t);
  f.ctx.isTaskAdmissionPaused = () => true;
  t.mock.method(logger, "isDebugEnabled", () => true);
  t.mock.method(logger, "debug", tag => { if (tag === "client-api") throw new Error("injected completion log failure"); });
  const result = await f.call("scheduledTasks.runNow", { taskId: f.task.id });
  assert.equal(result.id, "rpc-request");
  assert.equal(result.status, 409);
  assert.equal((result.body as { code?: string }).code, "DESKTOP_UPDATE_TASKS_PAUSED");
  assert.equal(f.identity.active, true);
});

test("desktop 云账号请求不会吞掉已投递响应后的清理失败", async t => {
  const f = fixture(t), cleanupFailure = new Error("injected account task cleanup failure");
  const threadId = "thread-account-cleanup" as any;
  f.db.forWorkspace(f.workspaceId).threads.create({ id: threadId, workspaceId: f.workspaceId, engine: "codex", title: "cleanup" });
  let cleanupCalled = false;
  f.ctx.sessions.beginThreadOperation = () => () => { cleanupCalled = true; throw cleanupFailure; };
  t.mock.method(logger, "isDebugEnabled", () => true);
  t.mock.method(logger, "debug", tag => { if (tag === "client-api") throw new Error("injected completion log failure"); });
  const request = f.call("threads.fileChanges.accept", { workspaceId: f.workspaceId, threadId, paths: ["missing.txt"] });
  let failure: unknown;
  try { await request; } catch (error) { failure = error; }
  assert.equal(cleanupCalled, true);
  assert.ok(failure instanceof AggregateError);
  const containsCleanupFailure = (value: unknown): boolean => value === cleanupFailure
    || value instanceof AggregateError && value.errors.some(containsCleanupFailure);
  assert.equal(containsCleanupFailure(failure), true);
});

test("desktop 账号任务RPC接受 Server 附带的一致账号身份并拒绝不一致身份", async t => {
  const f = fixture(t);
  // 只读线程列表要求工作区 Profile 已初始化；先按真实桌面路径打开一次。
  f.db.forWorkspace(f.workspaceId);
  const listed = await f.call("threads.list", { workspaceId: f.workspaceId, actorUserId: f.owner.ownerUserId });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal((listed.body as { ok?: boolean }).ok, true);
  const forged = await f.call("threads.list", { workspaceId: f.workspaceId, actorUserId: "other-user" });
  assert.equal(forged.status, 400);
  assert.equal((forged.body as { code?: string }).code, "BAD_REQUEST");
});

test("desktop 账号任务RPC允许 Client 历史清理并透传截止时间", async t => {
  const f = fixture(t);
  const status = await f.call("clientDb.cleanup.status", { clientId: "desktop" });
  assert.equal(status.status, 503, "缺少清理服务时应到达处理器而不是被账号任务过滤拒绝");
  const start = await f.call("clientDb.cleanup.start", { clientId: "desktop", inactiveBefore: Date.now() - 1_000 });
  assert.equal(start.status, 503);
  assert.notEqual((status.body as { code?: string }).code, "FORBIDDEN");
});

test("desktop 账号任务RPC将Key和模型列表交给统一桌面API处理器", async t => {
  const f = fixture(t);
  f.db.engineKeys.insert({ label: "personal", engine: "codex", providerId: "openai", apiKey: "account-owned-secret" });
  const keys = await f.call("engineKeys.list", { workspaceId: f.workspaceId });
  assert.equal(keys.status, 200, JSON.stringify(keys.body));
  assert.equal((keys.body as any).keys[0].apiKey, "account-owned-secret");
  const models = await f.call("engineCustomModels.list", { workspaceId: f.workspaceId });
  assert.equal(models.status, 200, JSON.stringify(models.body));
  assert.deepEqual(f.sent, []);
});

test("desktop 账号任务RPC将参数错误交给统一桌面API校验", async t => {
  const f = fixture(t);
  const result = await f.call("workspaces.delete", {});
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.notEqual((result.body as any).code, "FORBIDDEN");
  assert.deepEqual(f.sent, []); assert.deepEqual(f.calls, []);
  assert.equal(f.db.scheduledTaskConfigs.list({ clientId: "desktop", deviceId: "installation" }).length, 0);
});

test("desktop 账号任务RPC的未知方法由统一桌面API返回Not Found", async t => {
  const f = fixture(t), result = await f.call("client.unknown");
  assert.equal(result.status, 404, JSON.stringify(result.body));
  assert.notEqual((result.body as any).code, "FORBIDDEN");
  assert.deepEqual(f.sent, []); assert.deepEqual(f.calls, []);
});

for (const body of [{ taskId: "account-task", ownerUserId: "B" }, { taskId: 1 }, {}, { taskId: " account-task" }, []]) {
  test(`desktop 账号任务RPC坏参数不派发：${JSON.stringify(body)}`, async t => {
    const f = fixture(t), result = await f.call("scheduledTasks.runNow", body);
    assert.equal(result.status, 400); assert.deepEqual(f.calls, []); assert.deepEqual(f.sent, []);
  });
}

test("desktop 账号任务RPC手动运行走原账号Scheduler和耐久回执，零本机运行记录", async t => {
  const f = fixture(t), result = await f.call("scheduledTasks.runNow", { taskId: f.task.id });
  assert.equal(result.status, 200); assert.equal((result.body as any).run.status, "success"); assert.match((result.body as any).run.outputExcerpt, /account-rpc/u);
  assert.equal(f.db.scheduledTaskRuns.list({}).total, 0);
  assert.ok(f.calls.some(([action, body]) => action === "report" && (body as any).run?.status === "success"));
  assert.deepEqual(f.sent, []);
});

test("desktop 账号任务RPC在await后重核原owner，旧响应不得落到新连接", async t => {
  const f = fixture(t); let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(f.scheduler, "runNow", async () => { await pending; return { id: "run", taskId: f.task.id } as any; });
  const request = f.call("scheduledTasks.runNow", { taskId: f.task.id }), rejected = assert.rejects(request, /OWNER_REVOKED/u);
  await new Promise(setImmediate); f.identity.active = false; release(); await rejected;
  assert.deepEqual(f.sent, []);
  await assert.rejects(f.call("workspaces.list"), /OWNER_REVOKED/u);
});

test("desktop 账号任务RPC身份校验诊断失败保原错误且零派发", async t => {
  const f = fixture(t), cause = new Error("CONTROLLED_RPC_LOG_FAILURE");
  t.mock.method(logger, "warn", () => { throw cause; });
  await assert.rejects(f.call("threads.list", { workspaceId: f.workspaceId, actorUserId: "other-user" }), error => error === cause);
  assert.deepEqual(f.sent, []); assert.deepEqual(f.calls, []);
});

test("desktop 账号任务RPC只读列表完成后注销也不返回旧数据", async t => {
  const f = fixture(t), list = f.db.workspaces.list.bind(f.db.workspaces);
  t.mock.method(f.db.workspaces, "list", (...args: Parameters<typeof list>) => { const result = list(...args); f.identity.active = false; return result; });
  await assert.rejects(f.call("workspaces.list"), /OWNER_REVOKED/u);
  assert.deepEqual(f.sent, []); assert.deepEqual(f.calls, []);
});

/** 直接执行index原云回调；WS/HTTP不得另造白名单或通用转发路径。 */
function cloudCallbacks(ctx: ApiHandlerContext) {
  const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8"), tree = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
  let object: ts.ObjectLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === "createDesktopCloudAccount" && ts.isObjectLiteralExpression(node.arguments[0]!)) object = node.arguments[0] as ts.ObjectLiteralExpression;
    ts.forEachChild(node, visit);
  };
  visit(tree); assert.ok(object);
  /** 只注入真实装配依赖，不复制产品方法的路由判断。 */
  const read = (name: string): (...args: any[]) => Promise<any> => {
    const property = object!.properties.find(value => ts.isPropertyAssignment(value) && value.name.getText(tree) === name);
    assert.ok(property && ts.isPropertyAssignment(property));
    const script = ts.transpileModule(`(${property.initializer.getText(tree)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
    return new Function("env", `with(env) { return ${script}; }`)({ desktopCloudAccount: ctx.desktopCloudAccount, desktopApiHandlerContext: ctx,
      executeDesktopAccountTaskRequest, sendToServer: (message: unknown) => ctx.desktopCloudAccount!.send(message as any), selfVersion: "test", runtimeStartedAt: 1 });
  };
  return { onMessage: read("onMessage"), executeHostTask: read("executeHostTask") };
}

for (const transport of ["ws", "http"] as const) test(`index 桌面${transport}复用统一桌面API响应`, async t => {
  const f = fixture(t), replies: any[] = [];
  f.ctx.desktopCloudAccount!.send = ((message: unknown) => { replies.push(message); return { accepted: true }; }) as any;
  const handlers = cloudCallbacks(f.ctx);
  const request = { t: "api.req", id: "wire", method: "workspaces.list", path: "/workspaces/list", body: {} };
  if (transport === "ws") await handlers.onMessage(request, f.owner);
  else replies.push(...await handlers.executeHostTask({ operationId: "host-task", message: request }, f.owner));
  assert.equal(replies.length, 1); assert.equal(replies[0].status, 200); assert.equal(replies[0].id, "wire");
  assert.deepEqual(replies[0].body.workspaces.map((row: any) => row.id), [f.workspaceId]);
  replies.length = 0; request.method = "engineKeys.list";
  request.body = { workspaceId: f.workspaceId };
  if (transport === "ws") await handlers.onMessage(request, f.owner);
  else replies.push(...await handlers.executeHostTask({ operationId: "host-task", message: request }, f.owner));
  assert.equal(replies.length, 1); assert.equal(replies[0].status, 200);

  const logDir = path.join(f.root, "logs");
  fs.mkdirSync(logDir);
  const previousLogDir = process.env.CODEFLOWAI_CLIENT_LOG_DIR;
  process.env.CODEFLOWAI_CLIENT_LOG_DIR = logDir;
  t.after(() => { if (previousLogDir === undefined) delete process.env.CODEFLOWAI_CLIENT_LOG_DIR; else process.env.CODEFLOWAI_CLIENT_LOG_DIR = previousLogDir; });
  const raw = JSON.stringify({ errorCode: "DESKTOP_CLIENT_RECOVERY_CANCELLED", clientRecovery: { stopReason: "user_exit" } });
  fs.writeFileSync(path.join(logDir, "desktop-errors.jsonl"), `${raw}\n`);
  replies.length = 0;
  const logRequest = { ...request, id: "device-log", method: "client.logs.tail", path: "/client/logs/tail",
    body: { clientId: f.ctx.clientId, deviceId: f.ctx.deviceId, fileName: "desktop-errors.jsonl" } };
  if (transport === "ws") await handlers.onMessage(logRequest, f.owner);
  else replies.push(...await handlers.executeHostTask({ operationId: "host-log", message: logRequest }, f.owner));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].status, 200);
  assert.equal(replies[0].id, "device-log");
  assert.equal(replies[0].body.lines[0].raw, raw);
});
