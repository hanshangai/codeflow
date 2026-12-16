import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ThreadId, WorkspaceId } from "@codeflowai/shared";
import { openClientDb } from "../src/db/clientDb.js";
import { KnowledgeAssetStore } from "../src/knowledge/knowledgeAssetStore.js";
import { createKnowledgeThreadRetentionSchedule } from "../src/diagnostics/knowledgeThreadRetentionSchedule.js";

test("自动候选仅含过期、未置顶、未激活的本地知识会话", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-thread-retention-db-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openClientDb({ dbPath: path.join(root, "app.db") });
  const workspaceId = "workspace" as WorkspaceId, cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  db.workspaces.upsert({ id: workspaceId, title: "知识会话", path: root });
  const scoped = db.forWorkspace(workspaceId), threads = scoped.threads;
  for (const [id, subtype] of [
    ["old-conversation", "knowledge-conversation"], ["old-assets", "knowledge-assets"], ["old-review", "knowledge-review"],
    ["recent", "knowledge-assets"], ["pinned", "knowledge-assets"], ["shared", "knowledge-assets"],
    ["active", "knowledge-conversation"], ["missing-conversation-owner", "knowledge-conversation"],
  ] as const) {
    threads.create({ id: id as ThreadId, workspaceId, engine: "codex", title: id,
      threadType: subtype === "knowledge-conversation" ? "chat" : "orchestration", threadSubtype: subtype });
    scoped.db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(id === "recent" ? Date.now() : cutoff - 1, id);
  }
  scoped.db.prepare("INSERT INTO knowledge_conversations (thread_id, node_id, created_by_user_id, active) VALUES ('old-conversation', NULL, 'user', 0)").run();
  threads.setPinned("pinned" as ThreadId, true);
  scoped.db.prepare("UPDATE threads SET shared_workspace_id = 'shared' WHERE id = 'shared'").run();
  scoped.db.prepare("INSERT INTO knowledge_conversations (thread_id, node_id, created_by_user_id, active) VALUES ('active', NULL, 'user', 1)").run();

  assert.deepEqual(threads.listExpiredKnowledgeThreadIds(workspaceId, cutoff), ["old-assets", "old-review", "old-conversation"].sort());
  assert.deepEqual(threads.listByWorkspace(workspaceId, { scope: "knowledge", limit: 20 }).threads.map(thread => thread.id)
    .filter(id => ["old-conversation", "old-assets", "old-review", "recent", "pinned", "active"].includes(id))
    .sort(), ["active", "old-assets", "old-conversation", "old-review", "pinned", "recent"]);
  db.close();
});

test("单轮扫描一次收集未完成和活动任务的全部线程归属", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-thread-retention-run-")), store = new KnowledgeAssetStore(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = { schemaVersion: 1, id: "run_unfinished_reference", createdAt: new Date().toISOString(), mode: "batch", nodeId: null,
    prompt: "", engine: "codex", ownerThreadId: "thread-old", model: null, effort: null, treeHash: null, proposedTree: null,
    rationale: "", gaps: [], items: [], phase: "interrupted", error: null } as any;
  store.saveRun(run);
  assert.equal(store.unfinishedRunThreadIds().has("thread-old"), true);
  assert.equal(store.unfinishedRunThreadIds().has("other-thread"), false);
  run.phase = "completed";
  store.saveRun(run);
  assert.equal(store.unfinishedRunThreadIds().has("thread-old"), false);
  const release = store.claimRunExecution(run.id);
  try {
    assert.equal(store.hasActiveRunReferencingThread("thread-old"), true);
    assert.equal(store.unfinishedRunThreadIds().has("thread-old"), true);
  }
  finally { release(); }
  assert.equal(store.unfinishedRunThreadIds().has("thread-old"), false);
});

test("删除会话解除所有知识任务线程引用，并保留任务结果", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-thread-retention-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new KnowledgeAssetStore(root);
  const run = { schemaVersion: 1, id: "run_reference_cleanup", createdAt: new Date().toISOString(), mode: "batch", nodeId: null,
    prompt: "", engine: "codex", threadId: "thread-old", ownerThreadId: "thread-old", planningThreadId: "thread-old",
    model: null, effort: null, treeHash: null, proposedTree: null, rationale: "保留", gaps: ["保留"],
    items: [{ id: "item", nodeId: "node", title: "节点", instructions: "", executionThreadId: "thread-old", status: "completed",
      revisionId: "revision", error: null, review: { status: "completed", executionThreadId: "thread-old", parentThreadId: "thread-old",
        round: 1, maxRounds: 1, reportId: "report", error: null } }], phase: "completed", error: null } as any;
  store.saveRun(run);

  assert.equal(store.detachThreadReferences(["thread-old"]), 1);
  const saved = store.readRun(run.id);
  assert.equal(saved.threadId, null);
  assert.equal(saved.ownerThreadId, undefined);
  assert.equal(saved.planningThreadId, null);
  assert.equal(saved.items[0]?.executionThreadId, null);
  assert.equal(saved.items[0]?.review?.executionThreadId, null);
  assert.equal(saved.items[0]?.review?.parentThreadId, null);
  assert.equal(saved.items[0]?.revisionId, "revision");
  assert.deepEqual(saved.gaps, ["保留"]);
});

test("清理任务按七日截止线单飞，并收口时等待已派发工作", async () => {
  const now = new Date(2026, 11, 15, 4).getTime();
  let release!: () => void;
  let calls = 0;
  let receivedCutoff = 0;
  const schedule = createKnowledgeThreadRetentionSchedule({
    now: () => now,
    run: async ({ cutoff }) => { calls++; receivedCutoff = cutoff; await new Promise<void>(resolve => { release = resolve; }); },
    onFailure(error) { throw error; },
  });
  const first = schedule.check();
  const concurrent = schedule.check();
  assert.equal(first, concurrent);
  assert.equal(calls, 1);
  assert.equal(receivedCutoff, now - 7 * 24 * 60 * 60 * 1000);
  let closed = false;
  const closing = schedule.close().then(() => { closed = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  release();
  await Promise.all([first, closing]);
  await assert.doesNotReject(schedule.check());
  assert.equal(calls, 1);
});

test("启动扫描与当天本地03点清理合并为一轮", async () => {
  let current = new Date(2026, 11, 15, 2, 59).getTime();
  const sources: string[][] = [];
  const schedule = createKnowledgeThreadRetentionSchedule({
    now: () => current,
    async run(input) { sources.push(input.sources); },
    onFailure(error) { throw error; },
  });
  schedule.start(60_000);
  current = new Date(2026, 11, 15, 3, 1).getTime();
  await schedule.check();
  assert.deepEqual(sources, [["startup", "daily"]]);
  await schedule.close();
});
