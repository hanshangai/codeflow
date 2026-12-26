import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { openClientDb } from "../src/db/clientDb.js";
import { openSqliteDb } from "../src/db/sqliteDb.js";
import { createRawEventMaintenanceProcess } from "../src/diagnostics/rawEventMaintenanceProcess.js";
import { createRawEventRetentionSchedule } from "../src/diagnostics/rawEventRetentionSchedule.js";
import type { ThreadId, WorkspaceId } from "@codeflowai/shared";

/** 执行 index 中原清理入口；环境仅替换时钟、Writer 和维护子进程。 */
function retentionOptions(env: object): Parameters<typeof createRawEventRetentionSchedule>[0] {
  const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const tree = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
  let options: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === "rawRetentionSchedule"
      && node.initializer && ts.isCallExpression(node.initializer)) options = node.initializer.arguments[0];
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.ok(options);
  const script = ts.transpileModule(`(${options.getText(tree)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return new Function("env", `with(env) { return ${script}; }`)(env);
}

for (const reason of ["writer_busy", "sqlite_busy", "sqlite_recovery", "event_loop_lag"]) {
  test(`清理无进展时明确失败并记录 ${reason}，不消耗真实等待时间`, async () => {
    const workspaceId = "client:workspace" as WorkspaceId, records: Array<Record<string, unknown>> = [];
    let elapsed = 0;
    const options = retentionOptions({
      databaseWriter: {
        /** 一次推迟后推进时钟，验证原 60 秒无进展边界。 */
        async runIdleWorkspaceMaintenance(_id: WorkspaceId, operation: (
          prepare: <T>(read: () => T) => T, keep: () => Promise<boolean>,
        ) => Promise<unknown>) {
          const result = reason === "writer_busy" ? null : await operation(read => read(), async () => true);
          elapsed = 60_001;
          return result;
        },
      },
      rawRetentionFailedWorkspaces: new Set(), workspaces: new Map([[workspaceId, "fixture"]]),
      crypto: { randomUUID: () => "diagnostic-test" }, performance: { now: () => elapsed },
      rawEventMaintenance: { async prepare() {}, async deleteBatch() { return { status: reason === "sqlite_busy" ? "busy" : "recovery" }; } },
      getRuntimePressure: () => ({ reasons: reason === "event_loop_lag" ? [reason] : [] }),
      shutdownRequested: false, dbCleanup: undefined, desktopLifecycle: undefined,
      workspaceOperationGate: { getMigrationOperationId: () => null }, assertWorkspacePersistenceAvailable() {},
      db: { acquireWorkspaceReaderSource: () => ({ source: { workspaceId }, verify() {}, release() {} }) },
      logger: { info() {}, error(_tag: string, _message: string, data: Record<string, unknown>) { records.push(data); } },
      describeWorkspaceApiFailure: (error: Error) => ({ rootCause: error.cause }),
    });
    await assert.rejects(options.run({ sources: ["night"], cutoff: Date.now(), signal: new AbortController().signal }), error => {
      const failure = error as Error & { requestId: string; workspaceId: WorkspaceId; deferredReasons: Record<string, number> };
      assert.equal(failure.message, "RAW_EVENT_RETENTION_FAILED");
      assert.equal((failure.cause as Error).message, "RAW_RETENTION_NO_PROGRESS");
      assert.equal(failure.requestId, "raw-retention:diagnostic-test");
      assert.equal(failure.workspaceId, workspaceId);
      assert.deepEqual(failure.deferredReasons, { [reason]: 1 });
      options.onFailure(failure);
      return true;
    });
    assert.deepEqual(records[0]!.deferredReasons, { [reason]: 1 });
  });
}

test("首次启动与凌晨检查独立，重复启动去重，休眠唤醒合并错过的夜间检查", async () => {
  let now = new Date(2026, 11, 5, 2);
  let persisted = {};
  const runs: unknown[] = [];
  const options = {
    now: () => new Date(now), read: async () => persisted,
    write: async (value: object) => { persisted = value; },
    run: async (value: { sources: string[] }) => { runs.push(value.sources); },
    onFailure(error: unknown) { throw error; },
  };
  let schedule = createRawEventRetentionSchedule(options);
  await schedule.check();
  await schedule.close();
  schedule = createRawEventRetentionSchedule(options);
  await schedule.check();
  assert.deepEqual(runs, [["startup"]]);
  now = new Date(2026, 11, 5, 3);
  await schedule.check();
  await schedule.check();
  assert.deepEqual(runs, [["startup"], ["night"]]);
  now = new Date(2026, 11, 7, 8);
  await schedule.check();
  assert.deepEqual(runs, [["startup"], ["night"], ["night"]]);
  await schedule.close();
});

test("跨过凌晨的启动清理不会替尚未执行的夜间检查记完成", async () => {
  let now = new Date(2026, 11, 5, 2, 59);
  let persisted = {};
  const runs: Array<{ sources: string[]; cutoff: number }> = [];
  const schedule = createRawEventRetentionSchedule({
    now: () => now, read: async () => persisted,
    write: async value => { persisted = value; },
    async run({ sources, cutoff }) { runs.push({ sources, cutoff }); now = new Date(2026, 11, 5, 3, 1); },
    onFailure(error) { throw error; },
  });
  await schedule.check();
  await schedule.check();
  assert.deepEqual(runs.map(run => run.sources), [["startup"], ["night"]]);
  assert.equal(runs[1]!.cutoff - runs[0]!.cutoff, 120_000);
  await schedule.close();
});

test("凌晨轮次中断后同日重启仍续查，已完成的启动检查不重复", async () => {
  let now = new Date(2026, 11, 5, 2);
  let persisted = {};
  const runs: string[][] = [];
  let activeSchedule: ReturnType<typeof createRawEventRetentionSchedule>;
  let interrupt = true;
  const options = {
    now: () => now, read: async () => persisted, write: async (value: object) => { persisted = value; },
    async run({ sources }: { sources: string[] }) {
      runs.push(sources);
      if (sources.includes("night") && interrupt) activeSchedule.stop();
    },
    onFailure(error: unknown) { throw error; },
  };
  activeSchedule = createRawEventRetentionSchedule(options);
  await activeSchedule.check();
  now = new Date(2026, 11, 5, 3, 5);
  await activeSchedule.check();
  await activeSchedule.close();
  now = new Date(2026, 11, 5, 3, 15);
  interrupt = false;
  activeSchedule = createRawEventRetentionSchedule(options);
  await activeSchedule.check();
  await activeSchedule.check();
  await activeSchedule.close();
  assert.deepEqual(runs, [["startup"], ["night"], ["night"]]);
});

test("损坏的本地日期标记不能静默阻止后续检查", async () => {
  const schedule = createRawEventRetentionSchedule({
    read: async () => ({ startup: "9999-99-99" }), write: async () => assert.fail(),
    run: async () => assert.fail(), onFailure(error) { throw error; },
  });
  await assert.rejects(schedule.check(), /RAW_RETENTION_SCHEDULE_STATE_INVALID/);
  await schedule.close();
});

test("停机拒绝新派发，已开始的检查结束前不标记日期完成", async () => {
  let enter!: () => void, release!: () => void, writes = 0, calls = 0;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const batch = new Promise<void>(resolve => { release = resolve; });
  const schedule = createRawEventRetentionSchedule({
    read: async () => ({}), write: async () => { writes++; },
    async run({ signal }) { calls++; enter(); await batch; assert.equal(signal.aborted, true); },
    onFailure(error) { throw error; },
  });
  const active = schedule.check();
  await entered;
  let closed = false;
  const closing = schedule.close().then(() => { closed = true; });
  await schedule.check();
  assert.equal(closed, false);
  release();
  await Promise.all([active, closing]);
  assert.equal(calls, 1);
  assert.equal(writes, 0);
});

test("真实子进程只限量删除超期 raw，锁忙和未恢复回执均暂缓", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-raw-maintenance-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const db = openClientDb({ dbPath: path.join(root, "app.db") });
  const workspaceId = "client:workspace" as WorkspaceId, threadId = "thread" as ThreadId;
  const worker = createRawEventMaintenanceProcess();
  t.after(async () => { await worker.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  db.workspaces.upsert({ id: workspaceId, title: "fixture", path: workspace });
  const scoped = db.forWorkspace(workspaceId);
  scoped.threads.create({ id: threadId, workspaceId, title: "fixture", engine: "codex" });
  for (const [seq, ts] of [[5, 31], [10, 10], [20, 20], [30, 30]]) scoped.rawEvents.appendEnvelope({
    schema: 1, seq: seq!, ts: ts!, workspaceId, threadId, engine: "codex", source: "codex.app-server.msg",
    data: { method: "turn/started" }, handled: true, action: "mapped", emittedTypes: [],
  });
  scoped.conversationEvents.appendEnvelope({ schema: 1, seq: 11, ts: 11, workspaceId, threadId, engine: "codex", type: "thread.started", payload: {} });
  const lease = db.acquireWorkspaceReaderSource(workspaceId)!;
  const command = { ...lease.source, cutoff: 30, limit: 1 };
  try {
    await assert.rejects(worker.deleteBatch({ ...command, ino: "-1" }), /RAW_RETENTION_DATABASE_REPLACED/);
    const lock = openSqliteDb(lease.source.dbPath);
    try {
      lock.exec("BEGIN IMMEDIATE");
      assert.equal((await worker.deleteBatch(command)).status, "busy");
      lock.exec("ROLLBACK");
      lock.exec("INSERT INTO meta (key,value) VALUES ('local_event_batch_pending','fixture')");
      assert.equal((await worker.deleteBatch(command)).status, "recovery");
      lock.exec("DELETE FROM meta WHERE key='local_event_batch_pending'");
      lock.exec(`INSERT INTO meta (key,value) VALUES ('local_event_batch:fixture','{"confirmed":false}')`);
      assert.equal((await worker.deleteBatch(command)).status, "recovery");
      lock.exec("DELETE FROM meta WHERE key='local_event_batch:fixture'");
      lock.exec("PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE); CREATE TABLE checkpoint_fixture(value BLOB); INSERT INTO checkpoint_fixture VALUES (zeroblob(5500000))");
      const beforeCheckpoint = fs.statSync(lease.source.dbPath).size;
      assert.ok(fs.statSync(lease.source.dbPath + "-wal").size > 4 * 1024 * 1024);
      const first = await worker.deleteBatch({ ...command, limit: 2 });
      assert.equal(first.status, "deleted");
      if (first.status === "deleted") {
        assert.equal(first.deleted, 1);
        assert.notEqual(first.pid, process.pid);
        assert.equal(first.exhausted, false);
      }
      assert.equal(fs.statSync(lease.source.dbPath).size, beforeCheckpoint);
      assert.equal((await worker.deleteBatch({ ...command, checkpoint: true })).status, "checkpoint");
      assert.ok(fs.statSync(lease.source.dbPath).size > beforeCheckpoint);
    } finally { lock.close(); }
    const last = await worker.deleteBatch({ ...command, limit: 10, afterSeq: 10 });
    assert.equal(last.status, "deleted");
    if (last.status === "deleted") {
      assert.equal(last.deleted, 1);
      assert.equal(last.nextSeq, 20);
      assert.equal(last.exhausted, true);
    }
    assert.deepEqual(scoped.rawEvents.pageByThread(threadId, { limit: 10 }).events.map(event => event.seq), [30, 5]);
    assert.equal(scoped.conversationEvents.getLatestSeq(), 11);
  } finally { lease.release(); }
});


test("旧库按需补建组合索引，只返回本轮之前的同会话用户原话", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-acceptance-history-"));
  const workspaceId = "client:workspace" as WorkspaceId, threadId = "thread" as ThreadId;
  const db = openClientDb({ dbPath: path.join(root, "app.db") });
  const worker = createRawEventMaintenanceProcess();
  t.after(async () => { try { await worker.close(); } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); } });
  db.workspaces.upsert({ id: workspaceId, title: "fixture", path: root });
  const scoped = db.forWorkspace(workspaceId);
  scoped.threads.create({ id: threadId, workspaceId, title: "fixture", engine: "codex" });
  const index = "idx_conversation_events_thread_type_seq";
  const indexRow = () => scoped.db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name=?").get(index);
  assert.ok(indexRow());
  scoped.db.exec(`DROP INDEX ${index}`);
  scoped.db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<350000)
    INSERT INTO conversation_events(seq,thread_id,workspace_id,engine,type,event_json,ts)
    SELECT n,'thread','client:workspace','codex', CASE WHEN n IN (3, 350000) THEN 'item.userMessage.created' ELSE 'item.agentMessage.completed' END,
      json_object('payload',json_object('text',CASE WHEN n=3 THEN '旧要求' WHEN n=350000 THEN '当前及后续消息' ELSE '过程事件' END)),n FROM seq`);
  scoped.turns.insertStarted({ workspaceId, threadId, engine: "codex", turnId: "current", startedAt: 350000, startEventSeq: 350000 });
  db.closeWorkspaceConnections(workspaceId);
  assert.equal(indexRow(), undefined, "打开旧库不补建索引");
  const lease = db.acquireWorkspaceReaderSource(workspaceId)!;
  try {
    await assert.rejects(worker.readAcceptanceHistory(lease.source, { threadId: "another-thread", turnId: "current" }), /HISTORY_BOUNDARY_UNAVAILABLE/);
    assert.equal(indexRow(), undefined);
    const started = performance.now();
    assert.deepEqual(await worker.readAcceptanceHistory(lease.source, { threadId, turnId: "current" }), ["旧要求"]);
    const coldMs = performance.now() - started;
    const repeat = performance.now();
    assert.deepEqual(await worker.readAcceptanceHistory(lease.source, { threadId, turnId: "current" }), ["旧要求"]);
    t.diagnostic(`35 万事件：首次补建和读取 ${Math.round(coldMs)}ms；重复读取 ${Math.round(performance.now() - repeat)}ms`);
    assert.ok(indexRow());
    const plan = scoped.db.prepare(`EXPLAIN QUERY PLAN SELECT json_extract(event_json, '$.payload.text') FROM conversation_events
      WHERE thread_id=? AND type='item.userMessage.created' AND seq<? AND workspace_id=? ORDER BY seq DESC LIMIT 100`)
      .all(threadId, 350000, workspaceId) as { detail: string }[];
    assert.ok(plan.some(row => row.detail.includes(index)), JSON.stringify(plan));
  } finally { lease.release(); }
});
