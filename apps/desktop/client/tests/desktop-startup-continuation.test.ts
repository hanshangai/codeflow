import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createClientRuntime } from "../../../desktop/src/clientRuntime.js";
import { loadOrCreateDeviceIdentity } from "../../../desktop/src/deviceIdentity.js";
import { openClientDb } from "../src/db/clientDb.js";
import type { ApiHandlerContext } from "../src/app/handleApiRequest.js";
import { resumeThreadDeletions } from "../src/app/handlers/threadHandlers.js";
import type { ClientConfig } from "../src/config.js";
import { ScheduledTaskScheduler } from "../src/scheduled-tasks/scheduledTaskScheduler.js";
import { createDesktopStartupRecovery, createDesktopWorkspaceStartupRecovery } from "../src/runtime/desktopStartupRecovery.js";
import { DesktopWorkspaceBuiltinAssetError } from "../src/orchestration/desktopBuiltinAssetService.js";
import { createDesktopLifecycle } from "../src/runtime/desktopLifecycle.js";
import { CLIENT_DB_SCHEMA_VERSION } from "../src/db/migrateClientDb.js";
import { logger } from "../src/logger.js";

test("first recovery registers existing owners in order without waiting for a long orchestration", async () => {
  const { createDesktopStartupRecovery } = await import("../src/runtime/desktopStartupRecovery.js");
  const calls: string[] = [], controller = new AbortController();
  const hooks = createDesktopStartupRecovery({
    scheduler: { start() { calls.push("start"); }, syncAndTick(reason: string) { calls.push(reason); return Promise.resolve(); }, isIsolatedLocalConfigScanFailure() { return false; } },
    recoverQueue() { calls.push("queue"); }, recoverOrchestrations() { calls.push("orchestration"); return new Promise<void>(() => {}); },
  });
  hooks.recover({ requestId: "startup", signal: controller.signal, fail() { assert.fail("unexpected recovery failure"); } });
  assert.deepEqual(calls, ["start", "desktop.ready", "queue", "orchestration"]);
});

test("synchronous queue failure stops later recovery while an earlier tick rejection stays observed", async () => {
  const { createDesktopStartupRecovery } = await import("../src/runtime/desktopStartupRecovery.js");
  const calls: string[] = [], failures: unknown[] = [], cause = new Error("queue preparation failed"), tickCause = new Error("tick entry failed");
  let rejectTick!: (error: unknown) => void;
  const hooks = createDesktopStartupRecovery({
    scheduler: { start() { calls.push("start"); }, syncAndTick() { calls.push("tick"); return new Promise<void>((_resolve, reject) => { rejectTick = reject; }); }, isIsolatedLocalConfigScanFailure() { return false; } },
    recoverQueue() { calls.push("queue"); throw cause; }, recoverOrchestrations() { calls.push("orchestration"); return Promise.resolve(); },
  });
  assert.throws(() => hooks.recover({ requestId: "startup", signal: new AbortController().signal, fail(error) { failures.push(error); } }), error => error === cause);
  rejectTick(tickCause); await new Promise(setImmediate);
  assert.deepEqual(calls, ["start", "tick", "queue"]); assert.deepEqual(failures, [tickCause]);
});

test("队列等待Writer后失败回到启动owner，禁止继续恢复编排", async () => {
  const calls: string[] = [], failures: unknown[] = [], cause = new Error("QUEUE_WRITER_PREPARATION_FAILED");
  let reject!: (cause: unknown) => void;
  const hooks = createDesktopStartupRecovery({
    scheduler: { start() { calls.push("scheduler"); }, syncAndTick() { return Promise.resolve(); }, isIsolatedLocalConfigScanFailure() { return false; } },
    recoverQueue() { calls.push("queue"); return new Promise<void>((_resolve, no) => { reject = no; }); },
    async recoverOrchestrations() { calls.push("orchestration"); },
  });
  hooks.recover({ requestId: "queue-recovery", signal: new AbortController().signal, fail(error, stage) { failures.push({ error, stage }); } });
  assert.deepEqual(calls, ["scheduler", "queue"]);
  reject(cause); await new Promise(setImmediate);
  assert.deepEqual(calls, ["scheduler", "queue"]);
  assert.deepEqual(failures, [{ error: cause, stage: "queue" }]);
});

test("desktop startup environment is strict and never infers held identity from a partial input", async () => {
  const { readDesktopStartupMode } = await import("../src/runtime/desktopStartupRecovery.js");
  assert.deepEqual(readDesktopStartupMode(undefined, undefined), { mode: "automatic" });
  assert.deepEqual(readDesktopStartupMode("held", "candidate-1"), { mode: "held", continuationId: "candidate-1" });
  for (const pair of [["held", undefined], [undefined, "candidate-1"], ["automatic", "candidate-1"], ["other", undefined], ["held", "../escape"]]) {
    assert.throws(() => readDesktopStartupMode(pair[0], pair[1]), /DESKTOP_STARTUP_INPUT_INVALID/u);
  }
});

for (const mode of ["automatic", "held"] as const) for (const failure of ["corrupt", "storage", "logging"] as const)
test(`ER01 原 lifecycle 与真实 Scheduler ${mode} ${failure} 保登记和失败归属`, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cf-er01-continuation-"));
  const db = openClientDb({ dbPath: path.join(root, "client.db") });
  const channel = new EventEmitter() as EventEmitter & { connected: boolean; send(message: unknown, callback: (error: Error | null) => void): void };
  const sent: any[] = [], calls: string[] = [], logs: unknown[][] = [], closed: unknown[] = [];
  channel.connected = true; channel.send = (message, callback) => { sent.push(message); callback(null); };
  const lifecycle = createDesktopLifecycle(channel, "er01-parent", { startup: mode === "held" ? { mode, continuationId: "er01-continue" } : { mode }, abortStartup() { assert.fail("unexpected emergency exit"); } });
  const context = { clientId: "er01-client", db, workspaces: new Map(), sessions: {}, localWorkspaceOnly: true } as unknown as ApiHandlerContext;
  const scheduler = new ScheduledTaskScheduler({ config: { clientId: "er01-client", serverWsUrl: "ws://127.0.0.1:1/ws" } as ClientConfig,
    deviceId: "er01-device", apiContext: context, localApiContext: context, isTaskAdmissionPaused: () => lifecycle.isTaskAdmissionPaused() });
  db.scheduledTaskConfigs.create({ at: 1, config: { id: "er01-bad", source: "local", clientId: "er01-client", deviceId: "er01-device", workspaceScope: null,
    name: "bad config", description: null, taskType: "script", cronExpr: "* * * * *", timezone: "UTC", enabled: true,
    payload: { shell: "sh", command: "PRIVATE_NEVER_RUN" }, concurrencyPolicy: "queue_one", missedPolicy: "run_once_on_reconnect", timeoutMs: 1_000 } });
  if (failure === "storage") db.db.exec("ALTER TABLE scheduled_task_configs RENAME TO hidden_configs");
  else db.db.prepare("UPDATE scheduled_task_configs SET payload_json = ?").run("{PRIVATE_CONTINUATION_CONFIG");
  const logError = new Error("controlled scan log failure");
  t.mock.method(logger, "error", (...args: unknown[]) => {
    logs.push(args);
    if (failure === "logging" && args[1] === "local scheduled task configuration scan failed") throw logError;
  });
  try {
    await lifecycle.ready(async (_reason, error) => {
      calls.push("shutdown"); closed.push(error); await lifecycle.drainRequests();
      // 已知首个业务故障仍由排空明确拒绝；断言原因，不能误当成功或清理异常。
      if (failure === "corrupt") await scheduler.stopAndDrain();
      else await assert.rejects(scheduler.stopAndDrain(), reason => {
        const primary = (error as AggregateError).cause;
        return reason === primary || reason instanceof AggregateError && reason.errors.includes(primary);
      });
      calls.push("cleaned");
    },
      () => ({ protocolVersion: 1, clientVersion: "1.0.0", dbSchemaVersion: CLIENT_DB_SCHEMA_VERSION, database: "ready" }),
      async () => ({ status: 200, body: { ok: true } }), undefined,
      createDesktopStartupRecovery({ scheduler, recoverQueue() { calls.push("queue"); }, recoverOrchestrations() { calls.push("orch"); return new Promise<void>(() => {}); } }));
    if (mode === "held") {
      assert.equal(lifecycle.isTaskAdmissionPaused(), true); assert.deepEqual(calls, []); assert.equal(logs.length, 0);
      channel.emit("message", { t: "desktop.api.req", requestId: "er01-parent", id: "continue-first", request: { method: "runtime.startup.continue", body: { continuationId: "er01-continue" } } });
    }
    await new Promise(setImmediate); await new Promise(setImmediate);
    assert.equal(sent[0].t, "desktop.ready");
    assert.deepEqual(calls.slice(0, 2), ["queue", "orch"]);
    assert.equal(db.scheduledTaskRuns.list({}).total, 0);
    assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_CONTINUATION_CONFIG|PRIVATE_NEVER_RUN/);
    if (failure === "corrupt") {
      assert.deepEqual(closed, []); assert.equal(lifecycle.isTaskAdmissionPaused(), false);
      assert.equal(logs.length, 1); assert.match(JSON.stringify(logs), /SCHEDULED_TASK_CONFIG_CORRUPT/);
      channel.emit("message", { t: "desktop.api.req", requestId: "er01-parent", id: "info-after-corrupt", request: { method: "runtime.info" } });
      if (mode === "held") channel.emit("message", { t: "desktop.api.req", requestId: "er01-parent", id: "continue-replay", request: { method: "runtime.startup.continue", body: { continuationId: "er01-continue" } } });
      await new Promise(setImmediate);
      assert.equal(sent.find(message => message.id === "info-after-corrupt").response.status, 200);
      assert.deepEqual(calls, ["queue", "orch"]);
      if (mode === "held") assert.equal(sent.find(message => message.id === "continue-replay").response.status, 200);
    } else {
      assert.equal(closed.length, 1); assert.equal(lifecycle.isTaskAdmissionPaused(), true);
      assert.deepEqual(calls, ["queue", "orch", "shutdown", "cleaned"]);
      const startupError = closed[0] as AggregateError;
      assert.ok(startupError instanceof AggregateError);
      if (failure === "logging") {
        const cause = startupError.cause as AggregateError;
        assert.equal((cause as AggregateError & { code: string }).code, "SCHEDULED_TASK_SCAN_LOG_FAILED"); assert.equal(cause.errors[1], logError);
      }
    }
  } finally { await lifecycle.drainRequests(); await scheduler.stopAndDrain(); db.close(); await fs.rm(root, { recursive: true }); }
});

test("停机期间返回的待删除会话不再启动恢复清理", async () => {
  const controller = new AbortController(), read = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let started = 0;
  const context = {
    db: { threads: { listQueuedDeletions: () => [{ threadId: "old-thread" }] } },
    async withDatabase<T>(_requestId: string, operation: () => T) {
      const result = operation();
      read.resolve();
      await resume.promise;
      return result;
    },
    sessions: { beginThreadDeletion() { started++; return () => {}; } },
  } as unknown as ApiHandlerContext;
  const recovery = resumeThreadDeletions(context, controller.signal);
  await read.promise;
  controller.abort();
  resume.resolve();
  await recovery;
  assert.equal(started, 0);
});

test("桌面启动按工作区续跑队列和编排，异常 SHM 恢复后不重复已完成步骤", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cf-workspace-startup-shm-"));
  const db = openClientDb({ dbPath: path.join(root, "app.db") });
  const controller = new AbortController();
  t.after(async () => { controller.abort(); db.close(); await fs.rm(root, { recursive: true }); });
  const workspaces = new Map([["queue", path.join(root, "queue")], ["orchestration", path.join(root, "orchestration")], ["healthy", path.join(root, "healthy")]]);
  for (const [id, workspace] of workspaces) {
    await fs.mkdir(workspace);
    db.workspaces.upsert({ id, path: workspace, title: id });
    db.forWorkspace(id);
  }
  const calls: string[] = [], failures: unknown[] = [], deferred: string[] = [];
  const jobs: Promise<void>[] = [];
  let eventsBusy = true, retryAllowed = true;
  const broken = new Map([["queue", "queue"], ["orchestration", "orchestration"]]);
  /** 故障发生在指定步骤首次读取真实工作区库时。 */
  const step = async (stage: string, workspaceId: string) => {
    const sidecar = path.join(workspaces.get(workspaceId)!, ".codeflowai", "workspace.db-shm");
    if (broken.get(workspaceId) === stage) await fs.mkdir(sidecar, { recursive: true });
    db.forWorkspace(workspaceId).threads.listByWorkspace(workspaceId);
    calls.push(`${workspaceId}:${stage}`);
  };
  const recovery = createDesktopWorkspaceStartupRecovery({
    workspaces,
    steps: {
      cards() {}, assets() {}, prepare: workspaceId => step("prepare", workspaceId),
      events: workspaceId => workspaceId === "queue" && eventsBusy ? false : step("events", workspaceId),
      queue: workspaceId => step("queue", workspaceId), orchestration: workspaceId => step("orchestration", workspaceId),
    },
    onDeferred: (workspaceId, stage) => { deferred.push(`${workspaceId}:${stage}`); },
    onAssetFailure: () => assert.fail("unexpected asset failure"),
    track: work => { jobs.push(work); }, canRetry: () => retryAllowed, retryMs: 10,
  });
  await recovery.prepare("startup");
  assert.equal(calls.length, 5);
  assert.equal(recovery.isDeferred("queue"), true);
  recovery.start({ requestId: "startup", signal: controller.signal, fail(error) { failures.push(error); } });
  await Promise.all(jobs);
  assert.deepEqual(deferred, ["orchestration:orchestration"]);
  assert.deepEqual(calls.filter(call => call.startsWith("healthy:")), ["healthy:prepare", "healthy:events", "healthy:queue", "healthy:orchestration"]);
  eventsBusy = false;
  retryAllowed = true;
  for (let count = 0; !deferred.includes("queue:queue") && count < 100; count++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(deferred.includes("queue:queue"));
  retryAllowed = false;
  const affected = [...broken.keys()];
  broken.clear();
  await Promise.all(jobs);
  for (const id of affected) await fs.rmdir(path.join(workspaces.get(id)!, ".codeflowai", "workspace.db-shm"));
  retryAllowed = true;
  for (let count = 0; workspaces.size * 4 > calls.length && count < 100; count++) await new Promise(resolve => setTimeout(resolve, 10));
  await Promise.all(jobs);
  assert.deepEqual(failures, []);
  for (const id of workspaces.keys()) assert.deepEqual(calls.filter(call => call.startsWith(`${id}:`)),
    [`${id}:prepare`, `${id}:events`, `${id}:queue`, `${id}:orchestration`]);
});

test("坏资产仅暂停所属工作区的编排，普通队列继续，修复后只接续编排步骤", async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const calls: string[] = [];
  const reported: DesktopWorkspaceBuiltinAssetError[] = [];
  const jobs: Promise<void>[] = [];
  const conflict = new DesktopWorkspaceBuiltinAssetError("DESKTOP_BUILTIN_TARGET_CONFLICT", "broken", "role-id", "角色 ID 冲突");
  let fixed = false;
  const recovery = createDesktopWorkspaceStartupRecovery({
    workspaces: new Map([["broken", "broken"], ["healthy", "healthy"]]),
    steps: {
      cards: id => { calls.push(`${id}:cards`); },
      assets: id => { calls.push(`${id}:assets`); if (id === "broken" && !fixed) throw conflict; },
      prepare: id => { calls.push(`${id}:prepare`); },
      events: id => { calls.push(`${id}:events`); },
      queue: id => { calls.push(`${id}:queue`); },
      orchestration: (id, repaired) => { calls.push(`${id}:orchestration:${repaired}`); },
    },
    onDeferred: () => assert.fail("unexpected storage failure"),
    onAssetFailure: (_id, _requestId, error) => { reported.push(error); },
    track: job => { jobs.push(job); }, canRetry: () => true, retryMs: 10,
  });
  await recovery.prepare("startup-assets");
  assert.deepEqual(reported, [conflict]);
  assert.equal(recovery.isDeferred("broken"), false);
  assert.throws(() => recovery.assertAssetsAvailable("broken"), { code: "WORKSPACE_BUILTIN_ASSETS_UNAVAILABLE", cause: conflict });
  recovery.assertAssetsAvailable("healthy");
  recovery.start({ requestId: "startup-assets", signal: controller.signal, fail(error) { assert.fail(String(error)); } });
  await Promise.all(jobs);
  assert.deepEqual(calls.filter(call => call.startsWith("broken:")), ["broken:cards", "broken:assets", "broken:events", "broken:queue", "broken:assets"]);
  assert.ok(calls.includes("healthy:orchestration:false"));
  fixed = true;
  for (let attempt = 0; !calls.includes("broken:orchestration:true") && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(calls.filter(call => call.startsWith("broken:")).slice(5), ["broken:assets", "broken:prepare", "broken:orchestration:true"]);
  recovery.assertAssetsAvailable("broken");
});

test("更新开始后暂停资产恢复，取消更新后从下一步继续", async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const calls: string[] = [], jobs: Promise<void>[] = [];
  const conflict = new DesktopWorkspaceBuiltinAssetError("DESKTOP_BUILTIN_TARGET_CONFLICT", "current", "role-id", "角色 ID 冲突");
  let paused = false;
  const recovery = createDesktopWorkspaceStartupRecovery({
    workspaces: new Map([["current", "current"]]), retryMs: 10,
    steps: {
      cards() {}, events() {}, queue() {},
      assets() {
        calls.push("assets");
        if (calls.length === 1) throw conflict;
        // 模拟取得 Writer 后完成安装时，桌面已开始准备更新。
        paused = true;
      },
      prepare() { calls.push("prepare"); },
      orchestration() { calls.push("orchestration"); },
    },
    onDeferred() { assert.fail("unexpected storage failure"); }, onAssetFailure() {},
    track: work => { jobs.push(work); }, canRetry: () => !paused,
  });
  await recovery.prepare("startup");
  recovery.start({ requestId: "startup", signal: controller.signal, fail(error) { assert.fail(String(error)); } });
  await Promise.all(jobs);
  assert.deepEqual(calls, ["assets", "assets"]);
  assert.throws(() => recovery.assertAssetsAvailable("current"), { code: "WORKSPACE_BUILTIN_ASSETS_UNAVAILABLE" });
  paused = false;
  for (let attempt = 0; !calls.includes("orchestration") && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(calls, ["assets", "assets", "prepare", "orchestration"]);
  recovery.assertAssetsAvailable("current");
});

test("等待 Writer 时暂停接续，保留原步骤且不标记存储故障", async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const jobs: Promise<void>[] = [], calls: string[] = [];
  let paused = false;
  let releaseWriter!: () => void;
  const writer = new Promise<void>(resolve => { releaseWriter = resolve; });
  const recovery = createDesktopWorkspaceStartupRecovery({
    workspaces: new Map([["current", "current"]]), retryMs: 10,
    steps: {
      cards() {}, assets() {}, prepare() {}, events() {},
      async queue(_id, _repaired, canStart) {
        calls.push("waiting");
        await writer;
        if (!canStart()) return "paused";
        calls.push("queue");
      },
      orchestration() { calls.push("orchestration"); },
    },
    onDeferred() { assert.fail("unexpected storage failure"); },
    onAssetFailure() { assert.fail("unexpected asset failure"); },
    track: work => { jobs.push(work); }, canRetry: () => !paused,
  });
  await recovery.prepare("startup");
  recovery.start({ requestId: "startup", signal: controller.signal, fail(error) { assert.fail(String(error)); } });
  assert.deepEqual(calls, ["waiting"]);
  paused = true;
  releaseWriter();
  await Promise.all(jobs);
  assert.deepEqual(calls, ["waiting"]);
  assert.equal(recovery.isDeferred("current"), false);
  paused = false;
  for (let attempt = 0; !calls.includes("orchestration") && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(calls, ["waiting", "waiting", "queue", "orchestration"]);
});

test("启动资产阶段保留未知错误和其他工作区错误的失败边界", async () => {
  const unexpected = [new Error("SQLITE_TRANSACTION_ROLLBACK_FAILED"),
    new DesktopWorkspaceBuiltinAssetError("DESKTOP_BUILTIN_TARGET_CONFLICT", "other", "role-id", "角色 ID 冲突")];
  for (const error of unexpected) {
    const recovery = createDesktopWorkspaceStartupRecovery({
      workspaces: new Map([["current", "current"]]),
      steps: { cards() {}, assets() { throw error; }, prepare() {}, events() {}, queue() {}, orchestration() {} },
      onDeferred() { assert.fail("unexpected storage failure"); }, onAssetFailure() { assert.fail("unexpected isolation"); },
      track() {}, canRetry: () => true,
    });
    await assert.rejects(() => recovery.prepare("startup-assets"), e => e === error);
  }
});

for (const fault of ["none", "sidecar", "assets"] as const) test(`real current Client holds startup and keeps healthy APIs available (${fault})`, { timeout: 60_000 }, async t => {
  const withSidecarFailure = fault === "sidecar";
  const evidence = process.env.CF_CONTINUATION_EVIDENCE_ROOT ?? path.join(os.tmpdir(), "cf-startup-continuation");
  await fs.mkdir(evidence, { recursive: true });
  const root = await fs.mkdtemp(path.join(evidence, "current-client-")), dataDir = path.join(root, "data"), builtin = path.join(root, "builtin");
  await fs.mkdir(builtin); await loadOrCreateDeviceIdentity(dataDir);
  await fs.copyFile(fileURLToPath(new URL("../assets/orchestration-builtin/defaultAssetBundle.v1.json", import.meta.url)), path.join(builtin, "defaultAssetBundle.v1.json"));
  const clientId = `continuation-${crypto.randomUUID()}`, dbPath = path.join(dataDir, "codeflowai.db"), marker = path.join(root, "executed.txt");
  await fs.writeFile(path.join(dataDir, "config.json"), JSON.stringify({ clientId, apiKey: "" }), "utf8");
  const db = openClientDb({ dbPath, localCanonicalEvents: true });
  const workspaceId = `${clientId}:broken`, workspace = path.join(root, "broken");
  const healthyWorkspaceId = `${clientId}:healthy`, healthyWorkspace = path.join(root, "healthy");
  let persistedInstanceId = "";
  try {
    db.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('client_id',?), ('built_in_relay_auto_enable_v1','1')").run(clientId);
    if (fault !== "none") {
      await fs.mkdir(workspace);
      db.workspaces.upsert({ id: workspaceId, path: workspace, title: "broken workspace" });
      db.forWorkspace(workspaceId);
      await fs.mkdir(healthyWorkspace);
      db.workspaces.upsert({ id: healthyWorkspaceId, path: healthyWorkspace, title: "healthy workspace" });
      db.forWorkspace(healthyWorkspaceId);
      if (fault === "assets") {
        const scoped = db.forWorkspace(workspaceId);
        const workflow = scoped.orchWorkflows.upsert({ id: "persisted-flow", workspaceId, name: "Persisted workflow", nodes: [], edges: [], version: 1 });
        const instance = scoped.orchInstances.create({ workspaceId, workflowId: workflow.id, workflowSnapshot: workflow,
          intakeSnapshot: { id: "persisted-intake", workspaceId, title: "Persisted task", goal: "Persisted task", taskType: "feature",
            triggerMode: "manual", workspaceScope: { scopeType: "local_workspace", scopeId: workspaceId } } as never });
        scoped.orchInstances.updateStatus(instance.id, "running");
        persistedInstanceId = instance.id;
        for (const [id, legacyId] of [[workspaceId, "invalid-other-id"], [healthyWorkspaceId, ""]] as const) {
          db.forWorkspace(id).db.prepare(`INSERT INTO orch_roles (id, workspace_id, name, definition_json, created_at, updated_at)
            VALUES ('legacy-role', ?, 'Legacy', ?, 1, 1)`).run(id, JSON.stringify({ id: legacyId, workspaceId: id, name: "Legacy", systemPrompt: "legacy" }));
        }
      }
    }
  }
  finally { db.close(); }
  if (withSidecarFailure) await fs.mkdir(path.join(workspace, ".codeflowai", "workspace.db-shm"));
  await fs.writeFile(`${dbPath}.meta.json`, JSON.stringify({ schemaVersion: 3, storageMode: "plain_sqlite", ownership: "local_os_user", initializationState: "ready" }), "utf8");
  const continuationId = `candidate-${crypto.randomUUID()}`, output: string[] = [], messages: unknown[] = [];
  let child: ChildProcess | undefined, closed = false, exitCode: number | null = null;
  const runtime = createClientRuntime({ entry: fileURLToPath(new URL("../src/index.ts", import.meta.url)), dataDir, startup: { mode: "held", continuationId },
    spawn(file, args, options) {
      const keep = ["CODEFLOWAI_DESKTOP_REQUEST_ID", "CODEFLOWAI_CLIENT_CONFIG_PATH", "CODEFLOWAI_CLIENT_DB_PATH", "CODEFLOWAI_CLIENT_LOG_DIR", "CODEFLOWAI_DESKTOP_STARTUP_MODE", "CODEFLOWAI_DESKTOP_STARTUP_CONTINUATION_ID"];
      const env = Object.fromEntries(Object.entries(options.env).filter(([key]) => !key.startsWith("CODEFLOWAI_") || keep.includes(key)));
      child = spawn(file, ["--conditions=development", "--import", "tsx", ...args], { ...options, cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: { ...env, CODEX_HOME: path.join(root, "codex"), CLAUDE_CONFIG_DIR: path.join(root, "claude"), CODEFLOWAI_VERSION: "2026.10.28.01", CODEFLOWAI_DESKTOP_BUILTIN_ASSET_DIR: builtin } });
      child.stdout!.on("data", chunk => output.push(String(chunk))); child.stderr!.on("data", chunk => output.push(String(chunk)));
      child.on("message", message => messages.push(message)); child.once("close", code => { closed = true; exitCode = code; });
      return child as ChildProcess & { send(message: unknown, callback: (error: Error | null) => void): boolean };
    } });
  t.after(async () => {
    try { await runtime.drain(20_000); }
    finally {
      await fs.writeFile(path.join(root, "stdout-stderr.log"), output.join(""), "utf8");
      await fs.writeFile(path.join(root, "ipc.json"), JSON.stringify(messages, null, 2), "utf8");
      await fs.writeFile(path.join(root, "owned.json"), JSON.stringify({ closed, exitCode, pid: child?.pid ?? null, runtime: runtime.snapshot() }, null, 2), "utf8");
    }
  });
  await runtime.start(); await runtime.waitReady(25_000);
  const workspaces = await runtime.request({ method: "workspaces.list", body: {} });
  assert.equal(workspaces.status, 200);
  if (withSidecarFailure) {
    const ids = (workspaces.body as { workspaces: Array<{ id: string }> }).workspaces.map(item => item.id);
    assert.ok(ids.includes(workspaceId) && ids.includes(healthyWorkspaceId));
    assert.deepEqual(await runtime.request({ method: "runtime.startup.continue", body: { continuationId } }), { status: 200, body: { ok: true } });
    const healthy = await runtime.request({ method: "threads.list", body: { workspaceId: healthyWorkspaceId } });
    assert.equal(healthy.status, 200, JSON.stringify(healthy.body));
    await fs.rmdir(path.join(workspace, ".codeflowai", "workspace.db-shm"));
    const blocked = await runtime.request({ method: "threads.list", body: { workspaceId: ` ${workspaceId} ` } });
    assert.equal(blocked.status, 503);
    assert.equal((blocked.body as { code: string }).code, "WORKSPACE_STARTUP_RECOVERY_PENDING");
    await runtime.drain(20_000);
    assert.equal(closed, true);
    assert.equal(exitCode, 0);
    return;
  }
  if (fault === "assets") {
    assert.deepEqual(await runtime.request({ method: "runtime.startup.continue", body: { continuationId } }), { status: 200, body: { ok: true } });
    // 在任何会话或编排 API 初始化工作区引擎之前，走一次真实的更新停止。
    const prepareUpdate = await runtime.request({ method: "runtime.update.prepare" });
    assert.deepEqual(prepareUpdate, { status: 200, body: { ok: true, hasRunningSessions: true } });
    const stopForUpdate = await runtime.request({ method: "runtime.update.interrupt" });
    assert.equal(stopForUpdate.status, 200, JSON.stringify(stopForUpdate.body));
    assert.equal((await runtime.request({ method: "runtime.update.cancel" })).status, 200);
    const created = await runtime.request({ method: "threads.create", body: { workspaceId, engine: "codex", title: "ordinary chat" } });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const { threadId } = created.body as { threadId: string };
    const start = await runtime.request({ method: "orch.chat.action", body: { workspaceId, threadId,
      action: "start", requestId: "asset-start", workflowId: "team-workflow", goal: "team goal" } });
    assert.equal(start.status, 503, JSON.stringify(start.body));
    assert.equal((start.body as { code: string }).code, "WORKSPACE_BUILTIN_ASSETS_UNAVAILABLE");
    const analysisThread = await runtime.request({ method: "threads.create", body: { workspaceId, engine: "codex", title: "analysis chat", threadSubtype: "requirement-analysis" } });
    assert.equal(analysisThread.status, 200, JSON.stringify(analysisThread.body));
    const analysisThreadId = (analysisThread.body as { threadId: string }).threadId;
    const resume = await runtime.request({ method: "threads.queue.resume", body: { workspaceId, threadId: analysisThreadId } });
    assert.equal(resume.status, 503, JSON.stringify(resume.body));
    assert.equal((resume.body as { code: string }).code, "WORKSPACE_BUILTIN_ASSETS_UNAVAILABLE");
    const healthy = await runtime.request({ method: "orch.workflows.list", body: { workspaceId: healthyWorkspaceId } });
    assert.equal(healthy.status, 200, JSON.stringify(healthy.body));
    assert.ok((healthy.body as { workflows: unknown[] }).workflows.length > 0);
    await runtime.drain(20_000);
    assert.equal(exitCode, 0);
    const reopened = openClientDb({ dbPath, localCanonicalEvents: true });
    try {
      assert.equal(reopened.forWorkspace(workspaceId).orchInstances.get(persistedInstanceId)?.status, "cancelled");
      for (const [id, expected] of [[workspaceId, "invalid-other-id"], [healthyWorkspaceId, ""]] as const) {
        const scoped = reopened.forWorkspace(id);
        assert.deepEqual(scoped.db.prepare("SELECT json_extract(definition_json, '$.id') AS id FROM orch_roles WHERE id = 'legacy-role'").get(), { id: expected });
        assert.deepEqual(scoped.db.prepare("SELECT COUNT(*) AS count FROM chat_workflow_tasks").get(), { count: 0 });
      }
    } finally { reopened.close(); }
    return;
  }
  assert.deepEqual(runtime.snapshot().startup, { continuationId, admission: "paused" });
  const create = await runtime.request({ method: "scheduledTasks.local.create", body: { name: "startup continuation probe", description: null, taskType: "script", cronExpr: "0 0 1 1 *", timezone: "UTC", enabled: true,
    payload: { shell: process.platform === "win32" ? "powershell" : "sh", command: process.platform === "win32" ? `[IO.File]::WriteAllText('${marker.replaceAll("'", "''")}', 'executed')` : `printf executed > '${marker.replaceAll("'", "'\\''")}'` },
    concurrencyPolicy: "queue_one", missedPolicy: "skip_missed", timeoutMs: 10_000 } });
  assert.equal(create.status, 200, JSON.stringify(create.body));
  const taskId = (create.body as { task: { id: string } }).task.id;
  const held = await runtime.request({ method: "scheduledTasks.local.runNow", body: { taskId } });
  assert.equal(held.status, 409, JSON.stringify(held.body));
  const heldHistory = await runtime.request({ method: "scheduledTasks.local.runs", body: { taskId } });
  assert.equal(heldHistory.status, 200); assert.equal((heldHistory.body as { total: number }).total, 0);
  await assert.rejects(fs.stat(marker), { code: "ENOENT" });
  assert.equal((await runtime.request({ method: "runtime.update.cancel" })).status, 409);
  assert.deepEqual(await runtime.request({ method: "runtime.startup.continue", body: { continuationId } }), { status: 200, body: { ok: true } });
  assert.deepEqual(await runtime.request({ method: "runtime.startup.continue", body: { continuationId } }), { status: 200, body: { ok: true } });
  const run = await runtime.request({ method: "scheduledTasks.local.runNow", body: { taskId } }, 20_000);
  assert.equal(run.status, 200, JSON.stringify(run.body)); assert.equal((run.body as { run: { status: string } }).run.status, "success");
  assert.equal(await fs.readFile(marker, "utf8"), "executed");
  const history = await runtime.request({ method: "scheduledTasks.local.runs", body: { taskId } }); assert.equal((history.body as { total: number }).total, 1);
  await runtime.drain(20_000); assert.equal(closed, true); assert.equal(exitCode, 0); assert.equal(runtime.snapshot().pid, null);
});
