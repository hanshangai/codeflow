import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { verifyClientMigrationRequest } from "@codeflowai/shared/client-migration-auth";
import { loadOrCreateDeviceIdentity } from "../src/deviceIdentity.js";
import { createLegacyClientMigration, resolveLegacyClientMigrationWorker, type LegacyMigrationExecutor } from "../src/legacyClientMigration.js";
import * as migrationModule from "../src/legacyClientMigration.js";

/** 使用物理临时目录隔离持久记录，仅替换 Worker 和网络边界。 */
async function fixture(t: test.TestContext, execute: LegacyMigrationExecutor) {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "desktop-legacy-")));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const identity = await loadOrCreateDeviceIdentity(dataDir);
  return { dataDir, identity, workerEntry: path.join(dataDir, "worker.cjs"), execute };
}

test("来源失效且无迁移日志时要求重新发现，页面不再用旧候选重试", async t => {
  const f = await fixture(t, async request => {
    if (request.action === "discover") return { candidateId: "source-before-change", workspaceCount: 19 };
    throw Object.assign(new Error("fixture source changed"), { code: "MIGRATION_CANDIDATE_CHANGED" });
  });
  const owner = createLegacyClientMigration(f);
  const waiting = assert.rejects(owner.prepare(), /MIGRATION_STOPPED/u);
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  await assert.rejects(owner.start("source-before-change"), { code: "MIGRATION_CANDIDATE_CHANGED" });
  const state = owner.snapshot();
  assert.equal(state.status, "failed");
  assert.equal(state.candidateId, null);
  assert.equal(state.canDefer, true);
  assert.match(state.message ?? "", /重新打开桌面/);
});

test("候选、停止和校验日志共用请求编号并保留安全的阶段耗时", async t => {
  const requests: Array<string | undefined> = [];
  const f = await fixture(t, async (request, progress) => {
    requests.push(request.requestId);
    if (request.action === "discover") {
      progress({ stage: "discover", completed: 1, total: 2, phase: "source_candidate", stageElapsedMs: 24,
        candidateIndex: 1, candidateCount: 2, candidateState: "initialization", accountMatch: true, clientIdMatch: true, reason: "verified_initialization" });
      return { candidateId: "chosen-source", workspaceCount: 19 };
    }
    progress({ stage: "quiesce", completed: 0, total: null, previousStage: "discover", previousStageElapsedMs: 32 });
    progress({ stage: "verify", completed: 0, total: 4, previousStage: "quiesce", previousStageElapsedMs: 48 });
    return { candidateId: "chosen-source", workspaceCount: 19, completed: true, migrationId: request.migrationId };
  });
  const owner = createLegacyClientMigration(f);
  const preparing = owner.prepare();
  await owner.whenDiscovered();
  await owner.start("chosen-source");
  await preparing;
  const lines = (await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.match(requests[0] ?? "", /^[a-f0-9-]{36}$/u);
  assert.deepEqual(requests, [requests[0], requests[0]]);
  assert.deepEqual(lines.map(row => row.requestId), [requests[0], requests[0], requests[0]]);
  assert.equal(lines[0].candidateState, "initialization");
  assert.equal(lines[0].candidateCount, 2);
  assert.equal(lines[0].clientIdMatch, true);
  assert.equal(lines[0].stageElapsedMs, 24);
  assert.equal(lines[2].previousStage, "quiesce");
  assert.equal(lines[2].previousStageElapsedMs, 48);
});

for (const throws of [false, true]) test(`Worker停止${throws ? "抛错" : "返回false"}后仍释放迁移门禁并保留失败`, async t => {
  const f = await fixture(t, async () => { assert.fail("use the real Worker owner"); });
  const require = createRequire(import.meta.url);
  const worker = Object.assign(new EventEmitter(), {
    /** 只模拟IPC受理，不启动外部进程。 */
    send(_request: unknown, done: (error: null) => void) { done(null); },
    /** 覆盖系统拒绝停止与停止调用抛错两条失败边界。 */
    kill() { if (throws) throw new Error("WORKER_KILL_FAILED"); return false; },
  });
  const source = ts.transpileModule(readFileSync(new URL("../src/legacyClientMigration.ts", import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} as typeof import("../src/legacyClientMigration.js") };
  /** 仅替换进程创建；真实迁移门禁、持久记录与失败传播均由源码执行。 */
  const load = (id: string): unknown => id === "node:child_process" ? { spawn: () => worker }
    : id.startsWith("./") ? require(`../src/${id.slice(2)}`) : require(id);
  new Function("require", "module", "exports", source)(load, module, module.exports);
  const owner = module.exports.createLegacyClientMigration({ dataDir: f.dataDir, identity: f.identity, workerEntry: f.workerEntry });
  let settled = false;
  const preparing = assert.rejects(owner.prepare(), /MIGRATION_STOPPED/u).then(() => { settled = true; });
  t.after(async () => { await owner.stop(); await preparing; });
  await assert.rejects(owner.stop(), new RegExp(throws ? "WORKER_KILL_FAILED" : "MIGRATION_WORKER_STOP_FAILED", "u"));
  worker.emit("close", 1, null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true, "Worker关闭后不能继续等待遗漏释放的门禁");
});

test("卸载持久取消旧账号恢复，重装保留本地数据但不再次登录", async t => {
  const f = await fixture(t, async () => ({ candidateId: "source", workspaceCount: 1, completed: true,
    accountSource: { sourceClientId: "old", apiKey: "fixture-key", serverWs: "wss://example.test/ws/client" } }));
  await fs.writeFile(path.join(f.dataDir, "config.json"), JSON.stringify({ clientId: "local_fixture" }));
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-account.json"), JSON.stringify({ schemaVersion: 1,
    targetClientId: "local_fixture", migrationId: f.identity.deviceId, nonce: f.identity.deviceId, cancelled: false, delivered: false }));
  const cancel = (migrationModule as Record<string, unknown>).cancelLegacyMigrationAccountForUninstall;
  assert.equal(typeof cancel, "function");
  (cancel as (dataDir: string) => void)(f.dataDir);
  let attempts = 0;
  const owner = createLegacyClientMigration({ ...f, restoreAccount: async () => { attempts++; throw new Error("unexpected account restore"); } });
  await owner.prepare(); await owner.runtimeReady();
  assert.equal(owner.snapshot().status, "ready"); assert.equal(owner.snapshot().account.status, "cancelled");
  assert.equal(attempts, 0);
});

test("卸载取消记录写入失败显式失败并保留原选择", async t => {
  const f = await fixture(t, async () => ({ candidateId: null, workspaceCount: 0 }));
  const file = path.join(f.dataDir, "legacy-client-migration-account.json");
  const before = JSON.stringify({ schemaVersion: 1, targetClientId: "local_fixture", migrationId: f.identity.deviceId,
    nonce: f.identity.deviceId, cancelled: false, delivered: false });
  await fs.writeFile(file, before);
  const nativeFs = await import("node:fs"), failure = new Error("controlled account rename failure");
  t.mock.method(nativeFs.default, "renameSync", () => { throw failure; });
  const cancel = (migrationModule as Record<string, unknown>).cancelLegacyMigrationAccountForUninstall as (dataDir: string) => void;
  assert.throws(() => cancel(f.dataDir), error => error === failure);
  assert.equal(await fs.readFile(file, "utf8"), before);
  assert.equal((await fs.readdir(f.dataDir)).some(name => name.endsWith(".tmp")), false);
});

test("Windows卸载取消迁移账号沿系统路径大小写规则", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t, async () => ({ candidateId: null, workspaceCount: 0 }));
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-journal.json"), "{}");
  migrationModule.cancelLegacyMigrationAccountForUninstall(f.dataDir.toUpperCase());
  assert.equal(JSON.parse(await fs.readFile(path.join(f.dataDir, "legacy-client-migration-account.json"), "utf8")).cancelled, true);
});

for (const name of ["legacy-client-migration-account.json", "legacy-client-migration-journal.json"])
test(`卸载读取${name}权限失败不得当作没有迁移记录`, async t => {
  const f = await fixture(t, async () => ({ candidateId: null, workspaceCount: 0 }));
  const nativeFs = await import("node:fs"), original = nativeFs.default.lstatSync;
  const failure = Object.assign(new Error("controlled migration record access failure"), { code: "EACCES" });
  t.mock.method(nativeFs.default, "lstatSync", (...args: Parameters<typeof original>) => {
    if (args[0] === path.join(f.dataDir, name)) throw failure;
    return original(...args);
  });
  assert.throws(() => migrationModule.cancelLegacyMigrationAccountForUninstall(f.dataDir), error => error === failure);
  assert.equal((await fs.readdir(f.dataDir)).includes("legacy-client-migration-account.json"), false);
});

test("旧整组包未声明迁移能力时保持可启动，已有迁移记录不得绕过", async t => {
  const f = await fixture(t, async () => ({ candidateId: null, workspaceCount: 0 }));
  assert.equal(resolveLegacyClientMigrationWorker(path.join(f.dataDir, "release"), f.dataDir), null);
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-journal.json"), "{}", "utf8");
  assert.throws(() => resolveLegacyClientMigrationWorker(path.join(f.dataDir, "release"), f.dataDir), /MIGRATION_RELEASE_UNSUPPORTED/u);
});

test("只读发现等待明确选择，稍后不会执行迁移", async t => {
  const calls: string[] = [];
  const f = await fixture(t, async request => {
    calls.push(request.action);
    return { candidateId: "source-1", workspaceCount: 2 };
  });
  const migration = createLegacyClientMigration(f);
  let released = false;
  const waiting = migration.prepare().then(() => { released = true; });
  await migration.whenDiscovered();
  assert.equal(migration.snapshot().status, "available");
  assert.equal(released, false);
  assert.deepEqual(calls, ["discover"]);
  await migration.defer();
  await waiting;
  assert.deepEqual(calls, ["discover"]);
});

test("不再提醒跨启动跳过发现和账号恢复，设置恢复后重新发现", async t => {
  const calls: string[] = [];
  const f = await fixture(t, async request => {
    calls.push(request.action);
    return { candidateId: "source-1", workspaceCount: 1 };
  });
  const first = createLegacyClientMigration(f);
  const initial = first.prepare();
  await first.whenDiscovered();
  await first.defer(true);
  await initial;
  const second = createLegacyClientMigration(f);
  await second.prepare();
  await second.runtimeReady();
  assert.deepEqual(calls, ["discover"]);
  assert.equal(second.snapshot().remindersSuppressed, true);
  assert.equal(await second.takeAccount(), null);
  second.enableMigrationReminder();
  assert.equal(second.snapshot().remindersSuppressed, false);
  const third = createLegacyClientMigration(f);
  const reopening = third.prepare();
  await third.whenDiscovered();
  assert.deepEqual(calls, ["discover", "discover"]);
  await third.defer();
  await reopening;
});

/** 构造已完成发布的磁盘记录，测试只替换 Worker 和账号网络边界。 */
function completedJournal(dataDir: string, targetDeviceId: string) {
  return {
    schemaVersion: 1, stage: "completed", completed: true, migrationId: randomUUID(),
    targetClientId: "local_11111111-1111-4111-8111-111111111111",
    targetDeviceId, snapshotsReady: true, converted: true, snapshotGeneration: randomUUID(),
    source: { workspaces: [] }, snapshotHashes: [{ name: "source-application.db", sha256: "a".repeat(64) }],
    files: ["config.json", "codeflowai.db.meta.json", "codeflowai.db"].map(name => ({
      target: path.join(dataDir, name), published: true,
    })),
  };
}

/** 写入启动预检所需的目标文件和已完成日志。 */
async function writeCompletedJournal(dataDir: string, deviceId: string) {
  const journal = completedJournal(dataDir, deviceId);
  await fs.writeFile(path.join(dataDir, "config.json"), JSON.stringify({ clientId: journal.targetClientId }));
  await fs.writeFile(path.join(dataDir, "codeflowai.db"), "fixture");
  await fs.writeFile(path.join(dataDir, "codeflowai.db.meta.json"), "{}");
  await fs.writeFile(path.join(dataDir, "legacy-client-migration-journal.json"), JSON.stringify(journal));
  return journal;
}

test("有效已完成journal跳过启动发现与旧账号恢复", async t => {
  const calls: string[] = [];
  const f = await fixture(t, async request => {
    calls.push(request.action);
    return { candidateId: "source-1", workspaceCount: 1 };
  });
  await writeCompletedJournal(f.dataDir, f.identity.deviceId);
  let restores = 0;
  const owner = createLegacyClientMigration({ ...f, restoreAccount: async () => { restores++; throw new Error("unexpected restore"); } });
  const preparing = owner.prepare();
  t.after(async () => { await owner.stop(); await preparing.catch(() => {}); });
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().status, "running");
  await preparing;
  await owner.runtimeReady();
  assert.equal(owner.snapshot().status, "ready");
  assert.equal(owner.snapshot().account.status, "not_requested");
  assert.deepEqual(calls, []);
  assert.equal(restores, 0);
});

for (const change of ["配置身份变化", "主库缺失", "主库为空", "主库元数据缺失"] as const) test(`已完成日志遇到${change}时由 Worker 诊断`, async t => {
  const calls: string[] = [];
  const f = await fixture(t, async request => {
    calls.push(request.action);
    throw Object.assign(new Error("目标库发布记录与磁盘状态不一致"), { code: "TARGET_CONFLICT" });
  });
  const journal = await writeCompletedJournal(f.dataDir, f.identity.deviceId);
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-account.json"), JSON.stringify({
    schemaVersion: 1, targetClientId: journal.targetClientId, migrationId: journal.migrationId,
    nonce: randomUUID(), cancelled: false, delivered: false,
  }));
  if (change === "配置身份变化") {
    await fs.writeFile(path.join(f.dataDir, "config.json"), JSON.stringify({ clientId: `local_${randomUUID()}` }));
  } else if (change === "主库为空") {
    await fs.truncate(path.join(f.dataDir, "codeflowai.db"), 0);
  } else {
    await fs.unlink(path.join(f.dataDir, change === "主库缺失" ? "codeflowai.db" : "codeflowai.db.meta.json"));
  }
  const owner = createLegacyClientMigration(f);
  const outcome = owner.prepare().then(() => null, error => error);
  try {
    await owner.whenDiscovered();
    assert.deepEqual(calls, ["discover"]);
    assert.equal(owner.snapshot().errorCode, "TARGET_CONFLICT");
  } finally {
    await owner.stop();
  }
  assert.match(String(await outcome), /MIGRATION_STOPPED/u);
});

for (const stopAt of ["准备前", "发布启动状态时"] as const) test(`${stopAt}停止会取消完成态启动`, async t => {
  const f = await fixture(t, async () => {
    assert.fail("停止中的完成态启动不应启动 Worker");
  });
  await writeCompletedJournal(f.dataDir, f.identity.deviceId);
  const owner = createLegacyClientMigration(f);
  let stopping: Promise<void> | undefined;
  if (stopAt === "准备前") await owner.stop();
  else owner.subscribe(state => {
    if (state.stage === "runtime_starting") stopping ??= owner.stop();
  });
  await assert.rejects(owner.prepare(), { code: "MIGRATION_STOPPED" });
  await owner.whenDiscovered();
  await stopping;
});

for (const fields of [
  { stage: "convert", completed: false },
  { targetClientId: "other-client" },
  { migrationId: "------------------------------------" },
  { schemaVersion: 2 },
  { deferred: "false" },
  { source: undefined },
  { files: [] },
  { converted: false },
]) test(`未完成、归属不符或发布记录无效时调用 Worker（${Object.keys(fields).join(",")}）`, async t => {
  const calls: string[] = [];
  const f = await fixture(t, async request => {
    calls.push(request.action);
    return { candidateId: null, workspaceCount: 0 };
  });
  const journal = await writeCompletedJournal(f.dataDir, f.identity.deviceId);
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-journal.json"), JSON.stringify({ ...journal, ...fields }));
  const owner = createLegacyClientMigration(f);
  await owner.prepare();
  await owner.whenDiscovered();
  assert.deepEqual(calls, ["discover"]);
  assert.equal(owner.snapshot().status, "running");
});

test("记录了不再提醒后，新出现的迁移日志仍交 Worker 核验", async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return { candidateId: "source-1", workspaceCount: 1 }; });
  const first = createLegacyClientMigration(f);
  const initial = first.prepare();
  await first.whenDiscovered();
  await first.defer(true);
  await initial;
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-journal.json"), "{}");
  const second = createLegacyClientMigration(f);
  const reopened = second.prepare();
  await second.whenDiscovered();
  assert.equal(calls, 2);
  await second.stop();
  await assert.rejects(reopened, /MIGRATION_STOPPED/);
});

for (const scenario of ["verified", "changed", "missing", "old-worker"] as const) test(`有迁移日志时按 Worker 的证据保存偏好 scenario=${scenario}`, async t => {
  const calls: string[] = [];
  const migrationId = randomUUID();
  const f = await fixture(t, async request => {
    calls.push(request.action);
    if (request.action === "discover") return { candidateId: "source-1", workspaceCount: 1, migrationId, resume: true, canDefer: true,
      ...(scenario === "old-worker" ? {} : { canBindDeferredJournal: true }) };
    if (request.action === "migrate") throw new Error("fixture conversion failed before publication");
    const verified = JSON.stringify({ schemaVersion: 2, deferred: true, migrationId, targetDeviceId: f.identity.deviceId });
    await fs.writeFile(journalPath, scenario === "changed" ? verified + "\n" : verified);
    return { candidateId: null, workspaceCount: 0, migrationId, deferred: true,
      deferredJournalHash: createHash("sha256").update(verified).digest("hex") };
  });
  const journalPath = path.join(f.dataDir, "legacy-client-migration-journal.json");
  await fs.writeFile(journalPath, "{}");
  const owner = createLegacyClientMigration(f);
  const waiting = owner.prepare();
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().canDefer, true);
  if (scenario === "old-worker") {
    assert.equal(owner.snapshot().canSuppressReminder, false);
    await assert.rejects(owner.defer(true), /MIGRATION_DECISION_INVALID/);
    assert.ok(!calls.includes("defer"));
    await owner.defer();
    await waiting;
    return;
  }
  assert.equal(owner.snapshot().canSuppressReminder, true);
  if (scenario === "changed") {
    await assert.rejects(owner.defer(true), /MIGRATION_DEFER_NOT_CONFIRMED/);
    assert.equal(owner.snapshot().remindersSuppressed, false);
    assert.equal(owner.snapshot().canDefer, true);
    await owner.stop();
    await assert.rejects(waiting, /MIGRATION_STOPPED/);
    return;
  }
  await owner.defer(true);
  await waiting;
  const before = [...calls];
  assert.equal(before.at(-1), "defer");
  if (scenario === "missing") await fs.unlink(journalPath);
  const reopened = createLegacyClientMigration(f);
  const reopenedStartup = reopened.prepare();
  await reopened.whenDiscovered();
  if (scenario === "missing") {
    assert.ok(calls.length > before.length);
    await reopened.stop();
    await assert.rejects(reopenedStartup, /MIGRATION_STOPPED/);
    return;
  }
  await reopenedStartup;
  await reopened.runtimeReady();
  assert.deepEqual(calls, before);
  assert.equal(reopened.snapshot().remindersSuppressed, true);
});

test("旧账号Server不可达时自动保留旧文件并放行新桌面，不恢复账号且下次重新检测", async t => {
  const calls: string[] = [];
  const f = await fixture(t, async request => {
    calls.push(request.action);
    throw Object.assign(new Error("source server unavailable"), { code: "SOURCE_ACCOUNT_UNRESOLVED" });
  });
  const oldDirectory = path.join(f.dataDir, "legacy-fixture");
  await fs.mkdir(oldDirectory);
  const oldConfig = Buffer.from(JSON.stringify({ serverWs: "ws://127.0.0.1:39280/ws/client", apiKey: "fixture-only" }));
  const oldDatabase = Buffer.from("fixture old database remains untouched");
  await fs.writeFile(path.join(oldDirectory, "config.json"), oldConfig);
  await fs.writeFile(path.join(oldDirectory, "codeflowai.db"), oldDatabase);
  let restores = 0;
  const owner = createLegacyClientMigration({ ...f, restoreAccount: async () => { restores++; throw new Error("unexpected restore"); } });
  let released = false;
  const waiting = owner.prepare().then(() => { released = true; });
  await owner.whenDiscovered();
  t.after(async () => { await owner.stop(); await waiting; });
  assert.equal(owner.snapshot().status, "running");
  assert.equal(owner.snapshot().canDefer, false);
  assert.equal(owner.snapshot().message, "旧 Client 所属 Server 暂不可用，旧数据已保留；未迁移旧数据，新桌面将继续启动。");
  await waiting; assert.equal(released, true);
  await owner.runtimeReady();
  assert.equal(owner.snapshot().status, "ready");
  assert.equal(owner.snapshot().errorCode, "SOURCE_ACCOUNT_UNRESOLVED");
  assert.ok(owner.snapshot().message);
  assert.equal(await owner.takeAccount(), null);
  assert.equal(restores, 0);
  assert.deepEqual(calls, ["discover"]);
  assert.deepEqual(await fs.readFile(path.join(oldDirectory, "config.json")), oldConfig);
  assert.deepEqual(await fs.readFile(path.join(oldDirectory, "codeflowai.db")), oldDatabase);
  for (const name of ["legacy-client-migration-account.json", "legacy-client-migration-journal.json"])
    await assert.rejects(fs.stat(path.join(f.dataDir, name)), { code: "ENOENT" });
  await assert.rejects(owner.defer(), /MIGRATION_DECISION_INVALID/u);
  const reopened = createLegacyClientMigration(f);
  const next = reopened.prepare();
  await reopened.whenDiscovered();
  assert.equal(reopened.snapshot().status, "running");
  assert.ok(reopened.snapshot().message);
  await next; await reopened.runtimeReady();
  assert.deepEqual(calls, ["discover", "discover"]);
  await reopened.stop();
});

test("检测成功选择稍后也不恢复旧账号或交付旧登录", async t => {
  let restores = 0;
  const f = await fixture(t, async () => ({ candidateId: "source-1", workspaceCount: 1,
    accountSource: { sourceClientId: "old", apiKey: "fixture-only", serverWs: "ws://old.test/ws/client" } }));
  const owner = createLegacyClientMigration({ ...f, restoreAccount: async () => { restores++; throw new Error("unexpected restore"); } });
  const waiting = owner.prepare(); await owner.whenDiscovered();
  await owner.defer(); await waiting; await owner.runtimeReady();
  assert.equal(restores, 0);
  assert.equal(await owner.takeAccount(), null);
  assert.equal(owner.snapshot().account.status, "not_requested");
  assert.equal(owner.snapshot().candidateId, null);
  assert.equal(owner.snapshot().workspaceCount, 0);
});

test("存在迁移日志时不能绕过待恢复的数据", async t => {
  const f = await fixture(t, async () => {
    throw Object.assign(new Error("fixture failure"), { code: "SOURCE_ACCOUNT_UNRESOLVED" });
  });
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-journal.json"), "{}");
  const owner = createLegacyClientMigration(f);
  const waiting = assert.rejects(owner.prepare(), /MIGRATION_STOPPED/u);
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().canDefer, false);
  await assert.rejects(owner.defer(), /MIGRATION_DECISION_INVALID/u);
  await owner.stop(); await waiting;
});

for (const failure of ["worker", "record", "confirmation", "none"] as const)
test(`有journal暂缓必须确认Worker和选择落盘后才开放桌面：${failure}`, async t => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture(t, async request => {
    if (request.action === "discover") return request.migrationId
      ? { candidateId: "source-1", workspaceCount: 1, migrationId: request.migrationId, resume: true, canDefer: true }
      : { candidateId: "source-1", workspaceCount: 1 };
    if (request.action === "migrate") {
      await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-journal.json"), "fixture prepublication journal");
      throw Object.assign(new Error("fixture interruption"), { code: "FIXTURE_INTERRUPTED" });
    }
    await pending;
    if (failure === "worker") throw Object.assign(new Error("fixture defer failure"), { code: "FIXTURE_DEFER_FAILED" });
    return { candidateId: null, workspaceCount: 0, migrationId: request.migrationId, deferred: failure !== "confirmation" };
  });
  let restored = false, released = false;
  const owner = createLegacyClientMigration({ ...f, restoreAccount: async () => { restored = true; throw new Error("unexpected restore"); } });
  const waiting = owner.prepare().then(() => { released = true; });
  t.after(async () => { await owner.stop(); if (failure === "none") await waiting; else await assert.rejects(waiting, /MIGRATION_STOPPED/u); });
  await owner.whenDiscovered(); await assert.rejects(owner.start("source-1"), /fixture interruption/u);
  assert.equal(owner.snapshot().canDefer, true);
  if (failure === "record") {
    const nativeFs = await import("node:fs");
    t.mock.method(nativeFs.default, "renameSync", () => { throw new Error("fixture account write failure"); });
  }
  const deferring = owner.defer();
  // 立即绑定失败断言，避免异步完成时产生未处理拒绝。
  const completed = failure === "none" ? deferring : assert.rejects(deferring, /fixture defer failure|fixture account write failure|MIGRATION_DEFER_NOT_CONFIRMED/u);
  assert.equal(owner.snapshot().status, "running"); assert.equal(released, false);
  await assert.rejects(owner.defer(), /MIGRATION_DECISION_INVALID/u);
  finish(); await completed;
  if (failure === "none") {
    await waiting; await owner.runtimeReady();
    assert.equal(released, true); assert.equal(restored, false); assert.equal(owner.snapshot().account.status, "not_requested");
  } else {
    assert.equal(released, false); assert.equal(owner.snapshot().status, "failed");
    assert.ok(owner.snapshot().errorCode); assert.equal(restored, false);
  }
});

test("目标已有数据导致迁移失败后仍可进入桌面，不修改现有数据或恢复旧账号", async t => {
  const f = await fixture(t, async request => {
    if (request.action === "discover") return { candidateId: "source-1", workspaceCount: 1 };
    throw Object.assign(new Error("target already used"), { code: "TARGET_CONFLICT" });
  });
  const configPath = path.join(f.dataDir, "config.json"), databasePath = path.join(f.dataDir, "codeflowai.db");
  const config = JSON.stringify({ clientId: "local_existing", serverWs: "wss://test.example/ws/client" });
  const database = Buffer.from("existing desktop account data");
  await fs.writeFile(configPath, config);
  await fs.writeFile(databasePath, database);
  let restores = 0;
  const owner = createLegacyClientMigration({ ...f, restoreAccount: async () => { restores++; throw new Error("unexpected restore"); } });
  const waiting = owner.prepare();
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  await assert.rejects(owner.start("source-1"), /target already used/u);
  assert.equal(owner.snapshot().status, "failed");
  assert.equal(owner.snapshot().canDefer, true);
  await owner.defer();
  await waiting;
  await owner.runtimeReady();
  assert.equal(owner.snapshot().status, "ready");
  assert.equal(owner.snapshot().migrationId, null);
  assert.equal(owner.snapshot().account.status, "not_requested");
  assert.equal(await owner.takeAccount(), null);
  assert.equal(restores, 0);
  assert.equal(await fs.readFile(configPath, "utf8"), config);
  assert.deepEqual(await fs.readFile(databasePath), database);
  const record = JSON.parse(await fs.readFile(path.join(f.dataDir, "legacy-client-migration-account.json"), "utf8"));
  assert.equal(record.migrationId, null);
});

test("目标已使用时自动放行并只提示一次，不恢复旧账号", async t => {
  const f = await fixture(t, async request => {
    if (request.action === "discover") return { candidateId: null, workspaceCount: 0,
      targetInUse: { reason: "business_data", table: "engine_keys" } };
    throw new Error("unexpected migration request");
  });
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-account.json"), JSON.stringify({
    schemaVersion: 1, targetClientId: "local_fixture", migrationId: f.identity.deviceId, nonce: f.identity.deviceId, cancelled: false, delivered: false }));
  let restores = 0;
  const owner = createLegacyClientMigration({ ...f, restoreAccount: async () => { restores++; throw new Error("unexpected restore"); } });
  const waiting = owner.prepare();
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().status, "running");
  assert.equal(owner.snapshot().errorCode, "TARGET_IN_USE");
  assert.ok(owner.snapshot().message);
  assert.equal(owner.snapshot().migrationId, null);
  assert.equal(owner.snapshot().canDefer, false);
  await waiting; await owner.runtimeReady();
  assert.equal(owner.snapshot().status, "ready");
  assert.equal(owner.snapshot().errorCode, "TARGET_IN_USE");
  assert.equal(restores, 0); assert.equal(await owner.takeAccount(), null);
  const record = JSON.parse(await fs.readFile(path.join(f.dataDir, "legacy-client-migration-account.json"), "utf8"));
  assert.equal(record.migrationId, null);
  const log = await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8");
  assert.ok(log.includes('"errorCode":"TARGET_IN_USE"'));
  assert.ok(log.includes('"outcome":"not_applicable"'));
});

test("发现后目标被使用时迁移也自动放行", async t => {
  const f = await fixture(t, async request => {
    if (request.action === "discover") return { candidateId: "source-1", workspaceCount: 1 };
    throw Object.assign(new Error("TARGET_IN_USE"), { code: "TARGET_IN_USE",
      context: { reason: "business_data", table: "engine_keys" } });
  });
  const owner = createLegacyClientMigration(f), waiting = owner.prepare();
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().status, "available");
  await owner.start("source-1");
  await waiting; await owner.runtimeReady();
  assert.equal(owner.snapshot().status, "ready");
  assert.equal(owner.snapshot().errorCode, "TARGET_IN_USE");
  assert.equal(owner.snapshot().migrationId, null);
  const log = await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8");
  assert.ok(log.includes('"errorCode":"TARGET_IN_USE"'));
});

test("不适用标记命中的无候选结果不显示提示", async t => {
  const f = await fixture(t, async () => ({ candidateId: null, workspaceCount: 0 }));
  const owner = createLegacyClientMigration(f), waiting = owner.prepare();
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().status, "running");
  assert.equal(owner.snapshot().errorCode, null);
  await waiting; await owner.runtimeReady();
  assert.equal(owner.snapshot().status, "ready");
  assert.equal(owner.snapshot().errorCode, null);
  assert.equal(owner.snapshot().message, null);
});

test("迁移结果允许旧壳忽略的新字段，但拒绝与候选互斥的不适用结果", async t => {
  const compatible = await fixture(t, async () => {
    const result = { candidateId: null, workspaceCount: 0, targetInUse: { reason: "business_data" }, futureField: true };
    return result;
  });
  const owner = createLegacyClientMigration(compatible), waiting = owner.prepare();
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().errorCode, "TARGET_IN_USE");
  await waiting; await owner.stop();

  const invalid = await fixture(t, async () => ({ candidateId: "source-1", workspaceCount: 1,
    targetInUse: { reason: "business_data" } }));
  const rejected = createLegacyClientMigration(invalid), pending = rejected.prepare();
  t.after(async () => { await rejected.stop(); await pending.catch(() => {}); });
  await rejected.whenDiscovered();
  assert.equal(rejected.snapshot().status, "failed");
  assert.equal(rejected.snapshot().errorCode, "MIGRATION_DISCOVERY_FAILED");
});

test("重启后只有迁移编号没有提交日志时仍可稍后进入，不再锁死", async t => {
  const f = await fixture(t, async () => ({ candidateId: "source-1", workspaceCount: 1 }));
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-account.json"), JSON.stringify({
    schemaVersion: 1, targetClientId: "local_fixture", migrationId: f.identity.deviceId, nonce: f.identity.deviceId, cancelled: false, delivered: false }));
  const owner = createLegacyClientMigration(f), waiting = owner.prepare();
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().status, "available");
  assert.equal(owner.snapshot().canDefer, true);
  await owner.defer(); await waiting; await owner.runtimeReady();
  assert.equal(owner.snapshot().status, "ready");
  assert.equal(owner.snapshot().account.status, "not_requested");
});

test("旧数据检测失败但没有迁移提交记录时可保留旧数据进入桌面", async t => {
  const f = await fixture(t, async () => { throw Object.assign(new Error("old data unavailable"), { code: "SOURCE_PATH_UNSAFE" }); });
  const owner = createLegacyClientMigration(f), waiting = owner.prepare();
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().canDefer, true);
  await owner.defer(); await waiting; await owner.runtimeReady();
  assert.equal(owner.snapshot().status, "ready");
});

test("放弃未提交迁移的选择写入失败时不释放门禁，修复存储后可重试", async t => {
  const f = await fixture(t, async () => ({ candidateId: "source-1", workspaceCount: 1 }));
  const file = path.join(f.dataDir, "legacy-client-migration-account.json");
  const original = JSON.stringify({ schemaVersion: 1, targetClientId: "local_fixture", migrationId: f.identity.deviceId,
    nonce: f.identity.deviceId, cancelled: false, delivered: false });
  await fs.writeFile(file, original);
  const owner = createLegacyClientMigration(f);
  let released = false;
  const waiting = owner.prepare().then(() => { released = true; });
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  const nativeFs = await import("node:fs"), failure = new Error("migration record write failed");
  const rename = t.mock.method(nativeFs.default, "renameSync", () => { throw failure; });
  await assert.rejects(owner.defer(), error => error === failure);
  assert.equal(released, false);
  assert.equal(owner.snapshot().status, "available");
  assert.equal(owner.snapshot().migrationId, f.identity.deviceId);
  assert.equal(await fs.readFile(file, "utf8"), original);
  rename.mock.restore();
  await owner.defer(); await waiting;
  assert.equal(released, true);
});

test("暂缓执行前重新检查磁盘迁移记录，拒绝检测后出现的日志", async t => {
  const f = await fixture(t, async () => ({ candidateId: "source-1", workspaceCount: 1 }));
  const owner = createLegacyClientMigration(f), waiting = owner.prepare();
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().status, "available");
  assert.equal(owner.snapshot().canDefer, true);
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-journal.json"), "{}");
  assert.equal(owner.snapshot().canDefer, false);
  await assert.rejects(owner.defer(), /MIGRATION_DECISION_INVALID/u);
  await owner.stop(); await assert.rejects(waiting, /MIGRATION_STOPPED/u);
});

test("最终复核：迁移未绑定的历史取消记录沿正常Client配置身份恢复", async t => {
  const ids: string[] = [];
  const f = await fixture(t, async request => {
    ids.push(request.targetClientId);
    return { candidateId: "source-1", workspaceCount: 1 };
  });
  const owner = createLegacyClientMigration(f), waiting = owner.prepare();
  await owner.whenDiscovered(); await owner.defer(); await waiting;
  await owner.cancelAccount(); await owner.stop();
  await fs.writeFile(path.join(f.dataDir, "config.json"), JSON.stringify({ clientId: "local_normal_client" }), "utf8");
  const restored = createLegacyClientMigration(f), next = restored.prepare();
  await restored.whenDiscovered();
  assert.equal(ids[1], "local_normal_client");
  assert.notEqual(ids[0], ids[1]);
  assert.equal(restored.snapshot().account.status, "cancelled");
  await restored.defer(); await next; await restored.stop();
});

test("最终复核：迁移已开始后，即使配置身份变化也不得重新绑定", async t => {
  const ids: string[] = [];
  const f = await fixture(t, async request => {
    ids.push(request.targetClientId);
    if (request.action === "migrate") throw new Error("fixture migration interrupted");
    return { candidateId: "source-1", workspaceCount: 1 };
  });
  const owner = createLegacyClientMigration(f);
  const waiting = assert.rejects(owner.prepare(), /MIGRATION_STOPPED/u);
  await owner.whenDiscovered();
  await assert.rejects(owner.start("source-1"), /fixture migration interrupted/u);
  await owner.stop(); await waiting;
  await fs.writeFile(path.join(f.dataDir, "config.json"), JSON.stringify({ clientId: "different_client" }), "utf8");
  const restored = createLegacyClientMigration(f);
  const next = assert.rejects(restored.prepare(), /MIGRATION_STOPPED/u);
  await restored.whenDiscovered();
  assert.equal(ids[2], ids[0]);
  assert.notEqual(ids[2], "different_client");
  await restored.stop(); await next;
});

test("重复点击复用同一迁移，数据完成前不放行，登录失败明确开放本地", async t => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const calls: string[] = [];
  const f = await fixture(t, async (request, progress) => {
    calls.push(request.action);
    if (request.action === "discover") return { candidateId: "source-1", workspaceCount: 2 };
    progress({ stage: "snapshot", completed: 1, total: 2 });
    await gate;
    return { candidateId: "source-1", workspaceCount: 2, migrationId: request.migrationId!, completed: true,
      accountSource: { sourceClientId: "old-client", apiKey: "fixture-key", serverWs: "wss://example.test/ws/client" } };
  });
  const migration = createLegacyClientMigration({ ...f, restoreAccount: async () => { throw Object.assign(new Error("offline"), { code: "MIGRATION_ACCOUNT_OFFLINE" }); } });
  const waiting = migration.prepare();
  await migration.whenDiscovered();
  const first = migration.start("source-1"), second = migration.start("source-1");
  assert.equal(migration.snapshot().status, "running");
  await assert.rejects(migration.defer(), /MIGRATION_DECISION_INVALID/u);
  finish();
  await Promise.all([first, second, waiting]);
  assert.equal(calls.filter(action => action === "migrate").length, 1);
  assert.equal(migration.snapshot().status, "running");
  await migration.runtimeReady();
  assert.equal(migration.snapshot().status, "ready");
  assert.equal(migration.snapshot().account.status, "failed");
  assert.equal(migration.snapshot().account.errorCode, "MIGRATION_ACCOUNT_OFFLINE");
  assert.match(await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8"), /MIGRATION_ACCOUNT_OFFLINE/u);
  assert.doesNotMatch(await fs.readFile(path.join(f.dataDir, "legacy-client-migration-account.json"), "utf8"), /fixture-key/u);
});

test("迁移失败保留屏障，错误状态可见，同任务重试不生成新身份", async t => {
  let runs = 0;
  const ids: string[] = [];
  const f = await fixture(t, async request => {
    if (request.action === "discover") return { candidateId: "source-1", workspaceCount: 1 };
    ids.push(request.migrationId!);
    if (++runs === 1) throw Object.assign(new Error("disk full"), { code: "MIGRATION_DISK_FULL" });
    return { candidateId: "source-1", workspaceCount: 1, migrationId: request.migrationId!, completed: true };
  });
  const migration = createLegacyClientMigration(f);
  let released = false;
  const waiting = migration.prepare().then(() => { released = true; });
  await migration.whenDiscovered();
  await assert.rejects(migration.start("source-1"), /disk full/u);
  assert.equal(released, false);
  assert.equal(migration.snapshot().status, "failed");
  await assert.rejects(migration.start("another-source"), /MIGRATION_CANDIDATE_CHANGED/u);
  await migration.start("source-1");
  await waiting;
  assert.equal(ids[0], ids[1]);
});

test("续迁检查失败时，最终错误状态同时保留两次失败的错误码和根因请求编号", async t => {
  let discoveries = 0;
  const f = await fixture(t, async request => {
    if (request.action === "discover") {
      if (++discoveries === 1) return { candidateId: "source-1", workspaceCount: 1 };
      throw Object.assign(new Error("账号服务不可用"), { code: "SOURCE_ACCOUNT_UNRESOLVED", context: {
        requestId: "retry-discovery-request", phase: "account_context",
      } });
    }
    throw Object.assign(new Error("产物引用损坏"), { code: "SOURCE_ARTIFACT_INVALID", context: {
      phase: "artifacts", recordId: "artifact-file-9",
    } });
  });
  await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-journal.json"), "{}");
  const migration = createLegacyClientMigration(f), preparing = migration.prepare();
  await migration.whenDiscovered();
  await assert.rejects(migration.start("source-1"));
  const state = migration.snapshot();
  assert.equal(state.errorCode, "MIGRATION_DEFER_CHECK_FAILED");
  assert.equal(state.errorDetails?.primaryErrorCode, "SOURCE_ARTIFACT_INVALID");
  assert.equal(state.errorDetails?.secondaryErrorCode, "SOURCE_ACCOUNT_UNRESOLVED");
  assert.equal(state.errorDetails?.secondary_requestId, "retry-discovery-request");
  assert.match(state.message ?? "", /续迁检查错误码：SOURCE_ACCOUNT_UNRESOLVED/u);
  await migration.stop();
  await assert.rejects(preparing, /MIGRATION_STOPPED/u);
});

test("迁移失败状态和诊断日志显示安全错误原因与记录上下文", async t => {
  const f = await fixture(t, async request => {
    if (request.action === "discover") return { candidateId: "source-1", workspaceCount: 4 };
    throw Object.assign(new Error("旧 Client 数据迁移失败，原数据保留。"), {
      code: "SOURCE_ARTIFACT_INVALID", context: {
        rootCauseCode: "ENOENT", phase: "artifacts", workspaceId: "old-client:one", table: "orch_artifact_files",
        recordId: "artifact-file-7", reason: "missing_file", expectedSize: 512, actualSize: 0,
        rootCauseType: "D:/private/secret.md", apiKey: "must-not-leak", sourcePath: "D:/private/secret.md",
      },
    });
  });
  const migration = createLegacyClientMigration(f), waiting = migration.prepare();
  await migration.whenDiscovered();
  await assert.rejects(migration.start("source-1"));
  const state = migration.snapshot();
  assert.equal(state.status, "failed");
  assert.equal(state.errorCode, "SOURCE_ARTIFACT_INVALID");
  assert.match(state.message ?? "", /产物文件缺失/u);
  assert.deepEqual(state.errorDetails, { rootCauseCode: "ENOENT", rootCauseType: "Error", phase: "artifacts", workspaceId: "old-client:one",
    table: "orch_artifact_files", recordId: "artifact-file-7", reason: "missing_file", expectedSize: 512, actualSize: 0 });
  const log = (await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8")).trim()
    .split("\n").map(line => JSON.parse(line)).find(entry => entry.errorCode === "SOURCE_ARTIFACT_INVALID");
  assert.equal(log.rootCauseCode, "ENOENT");
  assert.equal(log.context.recordId, "artifact-file-7");
  assert.doesNotMatch(JSON.stringify({ state, log }), /must-not-leak|D:\/private/u);
  await migration.defer();
  await waiting;
});

test("迁移进度保留表名和工作量，相同位置只记录一次日志", async t => {
  const detail = { phase: "presentation", table: "conversation_events", workspaceIndex: 1,
    threadIndex: 4, threadCount: 37, processed: 1_024, elapsedMs: 14_000 };
  let snapshot: ReturnType<ReturnType<typeof createLegacyClientMigration>["snapshot"]> | undefined;
  const f = await fixture(t, async (request, onProgress) => {
    if (request.action === "discover") return { candidateId: "source-1", workspaceCount: 2 };
    onProgress({ stage: "convert", completed: 0, total: 2, ...detail });
    onProgress({ stage: "convert", completed: 0, total: 2, ...detail, elapsedMs: 14_001 });
    snapshot = migration.snapshot();
    return { candidateId: "source-1", workspaceCount: 2, migrationId: request.migrationId!, completed: true };
  });
  const migration = createLegacyClientMigration(f), waiting = migration.prepare();
  await migration.whenDiscovered(); await migration.start("source-1"); await waiting;
  assert.deepEqual(snapshot?.progress, { ...detail, elapsedMs: 14_001 });
  const logs = (await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line)).filter(value => value.event?.outcome === "progress");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].table, "conversation_events");
  assert.equal(logs[0].processed, 1_024);
  assert.equal(logs[0].migrationId, migration.snapshot().migrationId);
});

test("HTTP 网络诊断白名单穿过宿主 Worker IPC，记录 Server request ID 且丢弃正文", async t => {
  const f = await fixture(t, async () => { assert.fail("use the real Worker owner"); });
  const context = { requestId: "client-http-request", serverRequestId: "server-http-request", phase: "account_auth", method: "POST",
    endpoint: "/api/account/auth/client-migration", status: 503, retryAfter: "5", rootCauseCode: "ETIMEDOUT", rootCauseType: "Error",
    remoteCode: "CLIENT_MIGRATION_UNAVAILABLE", transportCode: "DESKTOP_UPDATE_HTTP_FAILED" };
  const spawnWorker = () => {
    const worker = Object.assign(new EventEmitter(), {
      /** 按 IPC 的真实消息顺序交付 discover 和账号阶段失败。 */
      send(request: { action: string }, done: (error: null) => void) {
        done(null);
        setImmediate(() => {
          if (request.action === "discover") worker.emit("message", { type: "result", result: { candidateId: "source-1", workspaceCount: 1 } });
          else {
            worker.emit("message", { type: "progress", progress: { stage: "verify", completed: 1, total: 2 } });
            worker.emit("message", { type: "error", error: { code: "CLIENT_MIGRATION_UNAVAILABLE", message: "request failed",
              context: { ...context, responseBody: "PRIVATE_RESPONSE_BODY", apiKey: "PRIVATE_API_KEY" } } });
          }
          worker.emit("close", request.action === "discover" ? 0 : 1, null);
        });
      },
    });
    return worker;
  };
  const require = createRequire(import.meta.url);
  const source = ts.transpileModule(readFileSync(new URL("../src/legacyClientMigration.ts", import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} as typeof import("../src/legacyClientMigration.js") };
  const load = (id: string): unknown => id === "node:child_process" ? { spawn: spawnWorker }
    : id.startsWith("./") ? require("../src/" + id.slice(2)) : require(id);
  new Function("require", "module", "exports", source)(load, module, module.exports);
  const owner = module.exports.createLegacyClientMigration({ dataDir: f.dataDir, identity: f.identity, workerEntry: f.workerEntry });
  const waiting = assert.rejects(owner.prepare(), /MIGRATION_STOPPED/u);
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  await assert.rejects(owner.start("source-1"), (error: any) => {
    assert.equal(error.code, "CLIENT_MIGRATION_UNAVAILABLE"); assert.deepEqual(error.context, context); return true;
  });
  assert.equal(owner.snapshot().errorDetails?.rootCauseCode, "ETIMEDOUT");
  assert.equal(owner.snapshot().stage, "verify");
  const logText = await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8");
  const log = logText.trim().split("\n").map(line => JSON.parse(line)).find(value => value.errorCode === "CLIENT_MIGRATION_UNAVAILABLE");
  assert.deepEqual(log.context, context);
  assert.ok(log.requestId); assert.equal(log.migrationId, owner.snapshot().migrationId);
  assert.doesNotMatch(logText, /PRIVATE_RESPONSE_BODY|PRIVATE_API_KEY/u);
  await owner.stop(); await waiting;
});

test("账号恢复网络失败日志保留 HTTP 阶段与状态，不记录响应正文", async t => {
  const f = await fixture(t, async request => request.action === "discover"
    ? { candidateId: "source-1", workspaceCount: 1 }
    : { candidateId: "source-1", workspaceCount: 1, migrationId: request.migrationId!, completed: true,
      accountSource: { sourceClientId: "old", apiKey: "fixture-key", serverWs: "wss://example.test/ws/client" } });
  const failure = Object.assign(new Error("DESKTOP_UPDATE_HTTP_FAILED"), { code: "DESKTOP_UPDATE_HTTP_FAILED", context: {
    requestId: "registration-request-1", phase: "device_registration", method: "POST",
    endpoint: "/api/software/desktop/devices/register", status: 503, retryAfter: "5", remoteCode: "DESKTOP_UPDATE_UNAVAILABLE",
    responseBody: "PRIVATE_RESPONSE_BODY", apiKey: "PRIVATE_API_KEY",
  } });
  const migration = createLegacyClientMigration({ ...f, restoreAccount: async () => { throw failure; } });
  const waiting = migration.prepare();
  await migration.whenDiscovered();
  await migration.start("source-1"); await waiting;
  await migration.runtimeReady();
  assert.equal(migration.snapshot().status, "ready");
  assert.equal(migration.snapshot().account.errorCode, "DESKTOP_UPDATE_HTTP_FAILED");
  const log = (await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line)).find(value => value.errorCode === "DESKTOP_UPDATE_HTTP_FAILED");
  assert.equal(log.requestId, "registration-request-1");
  assert.deepEqual(log.context, { requestId: "registration-request-1", phase: "device_registration", method: "POST",
    endpoint: "/api/software/desktop/devices/register", status: 503, retryAfter: "5", remoteCode: "DESKTOP_UPDATE_UNAVAILABLE",
    rootCauseCode: "DESKTOP_UPDATE_HTTP_FAILED", rootCauseType: "Error" });
  assert.doesNotMatch(JSON.stringify(log), /PRIVATE_RESPONSE_BODY|PRIVATE_API_KEY|fixture-key/u);
});

test("主动退出账号后，即使重启也不再自动恢复旧账号", async t => {
  let attempts = 0;
  let migrated = false;
  const f = await fixture(t, async request => request.action === "discover"
    ? { candidateId: "source-1", workspaceCount: 1, completed: migrated }
    : (migrated = true, { candidateId: "source-1", workspaceCount: 1, migrationId: request.migrationId!, completed: true,
      accountSource: { sourceClientId: "old", apiKey: "fixture-key", serverWs: "wss://example.test/ws/client" } }));
  const restoreAccount = async (): Promise<never> => { attempts++; throw new Error("offline"); };
  const migration = createLegacyClientMigration({ ...f, restoreAccount });
  const waiting = migration.prepare();
  await migration.whenDiscovered();
  await migration.start("source-1");
  await waiting;
  await migration.runtimeReady();
  await migration.cancelAccount();
  await assert.rejects(migration.retryAccount(), /MIGRATION_ACCOUNT_CANCELLED/u);
  assert.equal(attempts, 1);
  const restored = createLegacyClientMigration({ ...f, restoreAccount });
  const next = restored.prepare();
  await restored.whenDiscovered();
  await next;
  await restored.runtimeReady();
  assert.equal(attempts, 1);
});

test("账号恢复向原Server登记安装并发送绑定Key的签名，重试只轮换账号", async t => {
  const requests: Array<{ path: string; body: Record<string, unknown>; authorization?: string }> = [];
  let failRegistration = true;
  let failAccountBusiness = false;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    requests.push({ path: req.url!, body, authorization: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/software/desktop/devices/register") {
      if (failRegistration) { res.writeHead(503, { "retry-after": "5", "x-request-id": "server-registration-503" }); res.end(JSON.stringify({ ok: false, code: "DESKTOP_UPDATE_UNAVAILABLE" })); return; }
      const { desktopDevicePublicKeySha256 } = await import("@codeflowai/shared/desktop-device-auth");
      res.end(JSON.stringify({ ok: true, deviceId: body.deviceId, publicKeySha256: desktopDevicePublicKeySha256(body.publicKeyBase64) }));
    } else if (failAccountBusiness) {
      failAccountBusiness = false;
      res.end(JSON.stringify({ ok: false, code: "MIGRATION_ACCOUNT_REJECTED" }));
    } else if (requests.filter(request => request.path === req.url).length === 1) {
      res.writeHead(503, { "x-request-id": "server-account-503" }); res.end(JSON.stringify({ ok: false, code: "CLIENT_MIGRATION_UNAVAILABLE" }));
    } else res.end(JSON.stringify({ ok: true, sessionToken: "sess_real_fixture", sessionExpiresAt: Date.now() + 60_000,
      userSummary: { userId: "account-1" }, accountRole: "personal", accessContext: {} }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let imports = 0;
  const f = await fixture(t, async request => request.action === "discover" ? { candidateId: "source-1", workspaceCount: 1 }
    : (imports++, { candidateId: "source-1", workspaceCount: 1, migrationId: request.migrationId!, completed: true,
      accountSource: { sourceClientId: "old", apiKey: "fixture-key", serverWs: origin.replace("http:", "ws:") + "/ws/client" } }));
  const migration = createLegacyClientMigration(f);
  const waiting = migration.prepare(); await migration.whenDiscovered(); await migration.start("source-1"); await waiting;
  await migration.runtimeReady();
  assert.equal(migration.snapshot().account.status, "failed");
  const registrationLog = (await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line)).find(value => value.context?.phase === "device_registration");
  assert.equal(registrationLog.errorCode, "DESKTOP_UPDATE_UNAVAILABLE");
  assert.equal(registrationLog.context.endpoint, "/api/software/desktop/devices/register");
  assert.equal(registrationLog.context.status, 503); assert.equal(registrationLog.context.remoteCode, "DESKTOP_UPDATE_UNAVAILABLE");
  assert.equal(registrationLog.context.serverRequestId, "server-registration-503");
  assert.equal(registrationLog.context.retryAfter, "5"); assert.ok(registrationLog.context.requestId);
  assert.doesNotMatch(JSON.stringify(registrationLog), /fixture-key|signature|sessionToken/u);
  failRegistration = false;
  await migration.retryAccount();
  assert.equal(migration.snapshot().account.status, "failed");
  const accountLog = (await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line)).find(value => value.context?.phase === "account_auth");
  assert.equal(accountLog.context.endpoint, "/api/account/auth/client-migration");
  assert.equal(accountLog.context.status, 503); assert.equal(accountLog.context.remoteCode, "CLIENT_MIGRATION_UNAVAILABLE");
  assert.equal(accountLog.context.serverRequestId, "server-account-503");
  assert.ok(accountLog.context.requestId); assert.equal(accountLog.migrationId, migration.snapshot().migrationId);
  assert.doesNotMatch(JSON.stringify(accountLog), /fixture-key|signature|sessionToken/u);
  failAccountBusiness = true;
  await migration.retryAccount();
  const businessLog = (await fs.readFile(path.join(f.dataDir, "logs", "legacy-client-migration.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line)).find(value => value.context?.remoteCode === "MIGRATION_ACCOUNT_REJECTED");
  assert.equal(businessLog.context.status, 200);
  assert.equal(businessLog.context.transportCode, undefined);
  assert.equal(businessLog.migrationId, migration.snapshot().migrationId);
  await migration.retryAccount();
  assert.equal(imports, 1);
  assert.equal(migration.snapshot().account.status, "restored");
  const auth = requests.filter(request => request.path === "/api/account/auth/client-migration");
  assert.equal(auth.length, 3);
  for (const request of auth) {
    assert.equal(request.authorization, "Bearer fixture-key");
    assert.equal(request.body.apiKey, undefined);
    verifyClientMigrationRequest(request.body, "fixture-key", Date.now());
  }
  assert.equal(auth[0]!.body.nonce, auth[2]!.body.nonce);
  assert.equal(auth[0]!.body.migrationId, auth[2]!.body.migrationId);
  const restored = await migration.takeAccount();
  assert.equal(restored?.serverOrigin, origin);
  assert.equal(restored?.session.sessionToken, "sess_real_fixture");
  assert.equal((await migration.takeAccount())?.session.sessionToken, "sess_real_fixture", "lost bridge response can be fetched again before store ACK");
  await migration.acknowledgeAccount();
  assert.equal(await migration.takeAccount(), null);
});

test("本地完成但来源认证离线时，账号重试只读已完成记录而不重新导入", async t => {
  const calls: string[] = [];
  let migrationId: string | undefined;
  const f = await fixture(t, async request => {
    calls.push(request.action);
    if (request.action === "migrate") { migrationId = request.migrationId; return { candidateId: "source", workspaceCount: 1, completed: true, migrationId }; }
    return migrationId ? { candidateId: "source", workspaceCount: 1, completed: true, migrationId,
      accountSource: { sourceClientId: "old", serverWs: "wss://source.test", apiKey: "fixture" } } : { candidateId: "source", workspaceCount: 1 };
  });
  const migration = createLegacyClientMigration({ ...f, restoreAccount: async () => ({ serverOrigin: "https://source.test", session: { sessionToken: "sess_fixture" } as never }) });
  const waiting = migration.prepare(); await migration.whenDiscovered(); await migration.start("source"); await waiting;
  await migration.runtimeReady();
  assert.equal(migration.snapshot().account.errorCode, "MIGRATION_ACCOUNT_SOURCE_MISSING");
  await migration.retryAccount();
  assert.equal(migration.snapshot().account.status, "restored");
  assert.deepEqual(calls, ["discover", "migrate", "discover"]);
});
