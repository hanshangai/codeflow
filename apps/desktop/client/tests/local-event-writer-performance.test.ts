import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openClientDb } from "../src/db/clientDb.js";
import { ClientDbWriterService } from "../src/db/clientDbWriterService.js";
import { createLocalEventPersistence, createLocalEventPipeline, type LocalEventInput } from "../src/runtime/localEventPersistence.js";
import { hasLocalEventOwnerEffects } from "../src/runtime/localEventIndex.js";

test("组批只计量新增事件，边界按实际 UTF-8 字节计算并隔离调用方修改", async () => {
  const workspaceId = "performance", submitted: LocalEventInput[][] = [];
  const writer: Parameters<typeof createLocalEventPipeline>[0]["writer"] = {
    async submit(batch) {
      submitted.push(batch.events);
      return { batchId: batch.batchId, digest: "test", messages: [], indexedCount: 0, indexedThroughSeq: 0 };
    },
    async completeIndexes() { return 0; },
    async withLegacyDatabase(_id, run) { return run(); },
    failIndexes() { assert.fail("unexpected index failure"); },
  };
  const pipeline = createLocalEventPipeline({ writer, apply() {}, publish() {}, onFailure(error) { throw error; } });
  const make = (data: string): LocalEventInput => ({ t: "raw.event", event: {
    workspaceId, threadId: "thread", clientTurnId: "turn", engine: "claude", ts: 1, source: "stdout",
    data: { text: data }, handled: true, action: "mapped", emittedTypes: [],
  } });
  const stringify = JSON.stringify;
  let serializedEventBytes = 0;
  JSON.stringify = (...args: Parameters<typeof JSON.stringify>) => {
    const json = stringify(...args);
    if (args[0]?.t === "raw.event" || args[0]?.events?.length) serializedEventBytes += Buffer.byteLength(json);
    return json;
  };
  try {
    const short = make("中".repeat(682));
    for (let i = 0; i < 64; i++) pipeline.enqueue(short, "turn", 1);
    (short.event as { data: { text: string } }).data.text = "changed after enqueue";
    pipeline.enqueue(make("中".repeat(50_000)), "turn", 1);
    pipeline.enqueue(make("中".repeat(50_000)), "turn", 1);
  } finally { JSON.stringify = stringify; }
  await pipeline.close();
  assert.deepEqual(submitted.map(events => events.length), [64, 1, 1]);
  assert.equal((submitted[0]![0]!.event as { data: { text: string } }).data.text, "中".repeat(682));
  const inputBytes = submitted.flat().reduce((sum, event) => sum + Buffer.byteLength(stringify(event)), 0);
  assert.equal(serializedEventBytes, inputBytes);
});

test("已确定超预算的正文和原始输出不复制载荷", async t => {
  const writer: Parameters<typeof createLocalEventPipeline>[0]["writer"] = {
    async submit() { return assert.fail("oversized events must not submit"); },
    async completeIndexes() { return 0; },
    async withLegacyDatabase(_id, run) { return run(); },
    failIndexes() { assert.fail("unexpected index failure"); },
  };
  const pipeline = createLocalEventPipeline({ writer, apply() {}, publish() {}, onFailure(error) { throw error; } });
  const text = "x".repeat(128 * 1024 * 1024);
  const common = { workspaceId: "performance", threadId: "thread", ts: 1, engine: "claude" as const };
  const clone = t.mock.method(globalThis, "structuredClone", () => assert.fail("oversized events must not clone"));
  const raw = { ...common, clientTurnId: "turn", source: "stdout", handled: false, action: "parseError" as const, emittedTypes: [] };
  for (const data of [text, { line: text }, { rawLine: text }]) {
    assert.throws(() => pipeline.enqueue({ t: "raw.event", event: { ...raw, data } }, "turn", 1), /LOCAL_EVENT_PIPELINE_CAPACITY_EXCEEDED/);
  }
  assert.throws(() => pipeline.enqueue({ t: "conversation.event", event: {
    ...common, type: "item.agentMessage.delta", payload: { itemId: "answer", delta: text },
  } }, "turn", 1), /LOCAL_EVENT_PIPELINE_CAPACITY_EXCEEDED/);
  assert.equal(clone.mock.callCount(), 0);
  await pipeline.close();
});

test("快照发布等待覆盖自己的已提交事件，无需等待或启动后续批次", async () => {
  const workspaceId = "performance", threadId = "thread";
  const submitted: number[] = [];
  let release!: () => void, releaseLater!: () => void, entered!: () => void;
  const publishing = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const laterBlocked = new Promise<void>(resolve => { releaseLater = resolve; });
  const writer: Parameters<typeof createLocalEventPipeline>[0]["writer"] = {
    async submit(batch) {
      const messages = batch.events.map(message => {
        assert.equal(message.t, "conversation.event");
        return { t: message.t, event: { ...message.event, schema: 1 as const, seq: message.event.ts } };
      });
      submitted.push(...messages.map(message => message.event.seq));
      return { batchId: batch.batchId, digest: "test", messages, indexedCount: 0, indexedThroughSeq: 0 };
    },
    async completeIndexes() { return 0; },
    async withLegacyDatabase(_id, run) { return run(); },
    failIndexes() { assert.fail("unexpected index failure"); },
  };
  const pipeline = createLocalEventPipeline({ writer, apply() {}, publish() {}, onFailure(error) { throw error; },
    async publishBatch(messages) {
      if (messages[0]?.event.seq === 11) { entered(); await blocked; }
      if (messages[0]?.event.seq === 12) await laterBlocked;
    },
  });
  const enqueue = (seq: number): void => {
    pipeline.enqueue({ t: "conversation.event", event: { workspaceId, threadId, engine: "codex", ts: seq,
      type: "item.agentMessage.delta", payload: { itemId: "answer", delta: String(seq) } } }, "turn", 1);
  };
  try {
    enqueue(11);
    await publishing;
    enqueue(12);
    let coveringReady = false;
    const covering = pipeline.flush(workspaceId, threadId, 11).then(() => { coveringReady = true; });
    const older = pipeline.flush(workspaceId, threadId, 10).then(() => "older");
    assert.deepEqual(submitted, [11]);
    assert.equal(await Promise.race([older, new Promise(resolve => setImmediate(() => resolve("waiting")))]), "older");
    assert.equal(coveringReady, false);
    release();
    assert.equal(await Promise.race([covering.then(() => "covered"), new Promise(resolve => setImmediate(() => resolve("waiting")))]), "covered");
  } finally { release(); releaseLater(); await pipeline.close(); }
});

test("原始事件交错时 Writer 仍合批更新正文投影，原事件与回执顺序完整", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cf-writer-projection-batch-"));
  const db = openClientDb({ dbPath: path.join(root, "app.db"), localCanonicalEvents: true });
  const workspaceId = "performance", threadId = "thread", turnId = "turn", itemId = "assistant";
  try {
    db.workspaces.upsert({ id: workspaceId, title: "批次", path: root });
    const workspace = db.forWorkspace(workspaceId);
    workspace.threads.create({ id: threadId, workspaceId, title: "批次", engine: "claude" });
    workspace.db.exec(`CREATE TABLE test_projection_updates (item_id TEXT);
      CREATE TRIGGER test_projection_update AFTER UPDATE OF item_json ON conversation_presentation_items
      BEGIN INSERT INTO test_projection_updates VALUES (NEW.item_id); END;`);
    const persistence = createLocalEventPersistence({ db, applyConversation() {}, applyRaw() {} });
    const common = { workspaceId, threadId, engine: "claude" as const };
    const events: LocalEventInput[] = [];
    for (let i = 0; i < 8; i++) {
      events.push({ t: "raw.event", event: { ...common, ts: i, clientTurnId: turnId, source: "stdout", data: { text: String(i) },
        handled: true, action: "mapped", emittedTypes: ["item.agentMessage.delta"] } });
      events.push({ t: "conversation.event", event: { ...common, ts: i, type: "item.agentMessage.delta",
        payload: { turnId, itemId, delta: String(i) } } });
    }
    const batch = { workspaceId, batchId: "alternating", ownerGeneration: 1, turnId, events };
    const receipt = persistence.commitBatch(batch);
    assert.deepEqual(receipt.messages.map(({ t }) => t), events.map(({ t }) => t));
    const firstSeq = receipt.messages[0]!.event.seq;
    assert.deepEqual(receipt.messages.map(({ event }) => event.seq), Array.from({ length: 16 }, (_, index) => firstSeq + index));
    assert.deepEqual(persistence.commitBatch(batch), receipt);
    const rendered = workspace.conversationEvents.readPresentation(threadId).items.find(item => item.id === itemId);
    assert.equal(rendered?.kind === "message" && rendered.text, "01234567");
    const writes = workspace.db.prepare("SELECT COUNT(*) AS count FROM test_projection_updates WHERE item_id=?").get(itemId) as { count: number };
    assert.equal(writes.count, 1);
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

/**
 * 真实 SQLite 与生产组批/索引路径的多会话并发重放。
 * 会话数、每秒事件数与突发量由用例显式给出；长测通过环境变量延长并保留 600000ms 上限。
 */
function writerReplay({ lanes, eventsPerSecond, burstSize }: { lanes: number; eventsPerSecond: number; burstSize: number }) {
  return async (t: test.TestContext) => {
    const durationMs = Number(process.env.CODEFLOWAI_WRITER_PERF_DURATION_MS ?? 1500);
    assert.ok(Number.isSafeInteger(durationMs) && durationMs >= 1000 && durationMs <= 600_000);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cf-writer-performance-"));
    const dbPath = path.join(root, "app.db"), workspaceId = "performance";
    const db = openClientDb({ dbPath, localCanonicalEvents: true });
    db.workspaces.upsert({ id: workspaceId, title: "压测", path: root });
    for (let i = 0; i < lanes; i++) db.forWorkspace(workspaceId).threads.create({ id: `thread-${i}`, workspaceId, title: "压测", engine: "claude" });
    const latencies: number[] = [], ordinaryLatencies: number[] = [], controls: number[] = [], heartbeat: number[] = [];
    const admitted = new Map<number, { at: number; burst: boolean }>();
    let accepted = 0, published = 0, peakBacklog = 0, peakRss = process.memoryUsage().rss, burst = false;
    const failures: unknown[] = [];
    const stages: Record<string, number[]> = {};
    /** 测量既有阶段耗时，定位连接、提交与主线程索引的实际成本。 */
    const measure = async <T>(stage: string, run: () => Promise<T>): Promise<T> => {
      const at = performance.now();
      try { return await run(); } finally { (stages[stage] ??= []).push(performance.now() - at); }
    };
    const writer = new ClientDbWriterService({ dbPath, db, clientId: "performance", onFatalError(error) { failures.push(error); } });
    const persistence = createLocalEventPersistence({ db, applyConversation() {}, applyRaw() {} });
    const pipeline = createLocalEventPipeline({ writer: {
      createBatchIdentity: id => writer.createBatchIdentity(id),
      confirmBatch: (id, batchId) => measure("confirmed", () => writer.confirmBatch(id, batchId)),
      submit: batch => measure("commit", () => writer.submit(batch)),
      indexDatabase: (id, batchId) => measure("databaseIndex", () => writer.indexDatabase(id, batchId)),
      completeIndexes: (id, batchId, count) => measure("complete", () => writer.completeIndexes(id, batchId, count)),
      withLegacyDatabase: (id, run) => writer.withLegacyDatabase(id, run),
      failIndexes: (id, batchId, error) => writer.failIndexes(id, batchId, error),
    }, apply() {}, publish() {},
      applyBatch: async (receipt, id) => {
        assert.ok(receipt.localThreadIds);
        if (receipt.messages.some(hasLocalEventOwnerEffects)) await writer.withLegacyDatabase(`perf-effects:${receipt.batchId}`, () => persistence.applyBatchEffects(id, receipt.batchId, () => {}));
      },
      publishBatch: async messages => {
        for (const message of messages) {
          const state = admitted.get(message.event.ts);
          assert.ok(state, "每个准入事件必须只发布一次");
          const elapsed = performance.now() - state.at;
          latencies.push(elapsed); if (!state.burst) ordinaryLatencies.push(elapsed);
          admitted.delete(message.event.ts); published++;
        }
      },
      onFailure(error) { failures.push(error); t.diagnostic(error instanceof Error ? error.stack! : String(error)); },
    });
    t.after(async () => {
      const cleanupFailures: unknown[] = [];
      for (const cleanup of [() => pipeline.close(), () => writer.close()]) {
        try { await cleanup(); } catch (error) { cleanupFailures.push(error); }
      }
      db.close(); fs.rmSync(root, { recursive: true, force: true });
      if (cleanupFailures.length) throw new AggregateError(cleanupFailures, "PERFORMANCE_CLEANUP_FAILED");
    });
    await writer.ready();
    /** 同一回合raw/canonical交替，正文与展示投影都使用真实仓储；按轮次而非全局奇偶分配，保证每个会话都产生投影。 */
    const enqueue = (index: number): void => {
      const lane = index % lanes, ts = ++accepted;
      const round = Math.floor(index / lanes);
      const event = { workspaceId, threadId: `thread-${lane}`, engine: "claude" as const, ts };
      const message: LocalEventInput = round % 2 ? { t: "raw.event", event: { ...event, clientTurnId: `turn-${lane}`, source: "stdout", data: { text: "synthetic output" }, handled: true, action: "mapped", emittedTypes: [] } }
        : { t: "conversation.event", event: { ...event, type: "item.agentMessage.delta", payload: { turnId: `turn-${lane}`, itemId: `item-${lane}`, engineMessageId: `provider-${lane}`, delta: "输出" } } };
      admitted.set(ts, { at: performance.now(), burst });
      pipeline.enqueue(message, `turn-${lane}`, 1);
      peakBacklog = Math.max(peakBacklog, accepted - published);
    };
    const start = performance.now(); let nextHeartbeat = start + 20;
    const timer = setInterval(() => {
      const now = performance.now(); heartbeat.push(Math.max(0, now - nextHeartbeat)); nextHeartbeat = now + 20;
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }, 20);
    t.after(() => clearInterval(timer));
    let injected = false, lastControl = start;
    while (performance.now() - start < durationMs) {
      const target = Math.floor(Math.min(durationMs, performance.now() - start) * eventsPerSecond / 1000);
      while (accepted - (injected ? burstSize : 0) < target) enqueue(accepted);
      if (!injected && performance.now() - start >= durationMs / 2) {
        burst = true; for (let i = 0; i < burstSize; i++) enqueue(accepted); burst = false; injected = true;
      }
      if (performance.now() - lastControl >= 100) {
        const requested = performance.now();
        await new Promise<void>(resolve => setImmediate(() => { controls.push(performance.now() - requested); resolve(); }));
        lastControl = performance.now();
      }
      await delay(5);
    }
    const stopAt = performance.now();
    await pipeline.flush();
    const drainMs = performance.now() - stopAt;
    assert.equal(failures.length, 0, String(failures[0]));
    assert.equal(published, accepted); assert.equal(admitted.size, 0);
    const counts = await writer.withLegacyDatabase("perf-count", () => db.withWorkspaceCoreRepos(workspaceId, () => ({
      raw: (db.forWorkspace(workspaceId).db.prepare("SELECT COUNT(*) AS n FROM raw_engine_events").get() as { n: number }).n,
      canonical: (db.forWorkspace(workspaceId).db.prepare("SELECT COUNT(*) AS n FROM conversation_events").get() as { n: number }).n,
      threads: (db.forWorkspace(workspaceId).db.prepare("SELECT COUNT(DISTINCT thread_id) AS n FROM conversation_events").get() as { n: number }).n,
    })));
    assert.equal(counts.raw + counts.canonical, accepted);
    // 每个会话都必须真实产生投影事件，避免只压到少数 lane。
    assert.equal(counts.threads, lanes, `只有 ${counts.threads} 个会话产生投影，期望 ${lanes}`);
    /** 分位数只报告实际测量；setImmediate控制派发不冒充真实provider停止确认。 */
    const quantiles = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return Object.fromEntries([50, 95, 99].map(q => [`p${q}`, Math.round((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q / 100))] ?? 0) * 100) / 100]));
    };
    t.diagnostic(JSON.stringify({ lanes, eventsPerSecond, burstSize, durationMs, actualMs: Math.round(performance.now() - start), accepted, published, counts,
      peakBacklog, endBacklog: admitted.size, drainMs: Math.round(drainMs), peakRssMiB: Math.round(peakRss / 1024 / 1024),
      enqueueToPublishMs: quantiles(latencies), ordinaryEnqueueToPublishMs: quantiles(ordinaryLatencies),
      eventLoopLagMs: quantiles(heartbeat), controlDispatchMs: quantiles(controls),
      stages: Object.fromEntries(Object.entries(stages).map(([name, values]) => [name, { count: values.length, ...quantiles(values) }])),
      limitation: "生产Worker/SQLite组批索引路径；未包含浏览器渲染与真实provider停止" }));
  };
}

/** 固定真实SQLite与生产组批/索引路径；长测显式设置600000ms，不连接业务库。 */
test("五回合持续200事件每秒与2000条突发的Writer重放", { timeout: 900_000 },
  writerReplay({ lanes: 5, eventsPerSecond: 200, burstSize: 2000 }));

/** 20 个会话同时产生事件，验证并发准入、组批与投影不丢事件、不串会话。 */
test("20个会话并发持续事件与2000条突发不丢失且逐会话投影完整", { timeout: 900_000 },
  writerReplay({ lanes: 20, eventsPerSecond: 400, burstSize: 2000 }));
