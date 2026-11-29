import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openClientDb } from "../../apps/desktop/client/src/db/clientDb.ts";
import { backfillEventOutputOnce } from "../../apps/desktop/client/src/diagnostics/eventOutputBackfill.ts";

test("startup event-output backfill sanitizes stored tool output once and keeps AI reasoning", async () => {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "codeflowai-event-output-backfill-"));
  const db = openClientDb({ dbPath: path.join(workspacePath, "client.db") });
  try {
    const workspaceId = "ws-backfill" as any;
    const threadId = "thread-backfill" as any;
    db.workspaces.upsert({ id: workspaceId, title: "tmp", path: workspacePath });
    const workspaceDb = db.forWorkspace(workspaceId);
    workspaceDb.threads.create({ id: threadId, workspaceId, engine: "codex", title: "tmp" });

    workspaceDb.conversationEvents.appendEnvelopes([
      {
        schema: 1,
        seq: 1,
        ts: 1,
        workspaceId,
        threadId,
        engine: "codex",
        type: "item.reasoning.delta",
        payload: {
          itemId: "reasoning-1" as any,
          delta: "keep reasoning",
        },
      },
      {
        schema: 1,
        seq: 2,
        ts: 2,
        workspaceId,
        threadId,
        engine: "codex",
        type: "item.tool.outputDelta",
        payload: {
          itemId: "tool-1" as any,
          toolName: "commandExecution",
          delta: "huge tool output",
        },
      },
      {
        schema: 1,
        seq: 3,
        ts: 3,
        workspaceId,
        threadId,
        engine: "claude",
        type: "item.subagent.childEvent",
        payload: {
          itemId: "subagent-1" as any,
          taskId: "task-1",
          innerEventType: "item.tool.completed",
          innerPayload: {
            itemId: "tool-2" as any,
            toolName: "Bash",
            output: { stdout: "nested tool output" },
            status: "completed",
          },
        },
      },
    ]);

    workspaceDb.rawEvents.appendEnvelopes([
      {
        schema: 1,
        seq: 1,
        ts: 1,
        workspaceId,
        threadId,
        engine: "claude",
        source: "claude.stream-json.stdout",
        data: {
          type: "assistant",
          message: {
            id: "assistant-1",
            content: [
              { type: "text", text: "assistant body" },
              { type: "thinking", thinking: "keep thinking" },
              { type: "tool_result", content: "tool output" },
            ],
          },
        },
        handled: true,
        action: "mapped",
        emittedTypes: ["item.agentMessage.completed"],
      },
      {
        schema: 1,
        seq: 2,
        ts: 2,
        workspaceId,
        threadId,
        engine: "codex",
        source: "codex.app-server.msg",
        data: {
          method: "item/reasoning/textDelta",
          params: { itemId: "reasoning-1", delta: "keep codex reasoning" },
        },
        handled: true,
        action: "mapped",
        emittedTypes: ["item.reasoning.delta"],
      },
    ]);

    const summary = await backfillEventOutputOnce(workspaceDb);
    assert.equal(summary.applied, true);
    assert.equal(summary.conversation.updated, 2);
    assert.equal(summary.raw.updated, 1);

    const conversation = workspaceDb.conversationEvents.listByThread(threadId, { limit: 10 });
    assert.equal((conversation[0] as any).payload.delta, "keep reasoning");
    assert.equal((conversation[1] as any).payload.delta, "[工具输出已省略，非 DEBUG 模式不保留全文]");
    assert.deepEqual(((conversation[2] as any).payload.innerPayload as any).output, {
      omitted: true,
      reason: "non-assistant-output",
      originalType: "object",
      originalBytes: Buffer.byteLength(JSON.stringify({ stdout: "nested tool output" }), "utf8"),
      preview: "nested tool output",
    });

    const raw = workspaceDb.rawEvents.listByThreadFromSeq(threadId, { fromSeqInclusive: 1, limit: 10 });
    assert.equal((raw[0] as any).data.message.content[0].text, "assistant body");
    assert.equal((raw[0] as any).data.message.content[1].thinking, "keep thinking");
    assert.deepEqual((raw[0] as any).data.message.content[2].content, {
      omitted: true,
      reason: "non-assistant-output",
      originalType: "string",
      originalBytes: Buffer.byteLength("tool output", "utf8"),
      preview: "tool output",
    });
    assert.equal((raw[1] as any).data.params.delta, "keep codex reasoning");

    const metaRow = workspaceDb.db.prepare("SELECT value FROM meta WHERE key = ?").get("event_output_backfill_v2_tool_only") as { value?: string } | undefined;
    assert.ok(metaRow?.value);

    const second = await backfillEventOutputOnce(workspaceDb);
    assert.equal(second.applied, false);
    assert.equal(second.skippedReason, "already_done");

    workspaceDb.conversationEvents.appendEnvelopes([{ schema: 1, seq: 4, ts: 4, workspaceId, threadId,
      engine: "codex", type: "item.tool.outputDelta", payload: { itemId: "tool-late", delta: "late old output" } }]);
    workspaceDb.rawEvents.appendEnvelopes([{ schema: 1, seq: 3, ts: 3, workspaceId, threadId,
      engine: "codex", source: "codex.app-server.msg",
      data: { method: "item/commandExecution/outputDelta", params: { itemId: "tool-late", delta: "late raw output" } },
      handled: true, action: "mapped", emittedTypes: ["item.tool.outputDelta"] }]);
    const tail = await backfillEventOutputOnce(workspaceDb);
    assert.equal(tail.conversation.updated, 1);
    assert.equal(tail.raw.updated, 1);
    assert.equal((workspaceDb.conversationEvents.listByThread(threadId, { limit: 10 })[3] as any).payload.delta,
      "[工具输出已省略，非 DEBUG 模式不保留全文]");
    assert.notEqual((workspaceDb.rawEvents.listByThreadFromSeq(threadId, { fromSeqInclusive: 3, limit: 1 })[0] as any).data.params.delta,
      "late raw output");

    workspaceDb.db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(
      JSON.stringify({ completedAt: new Date().toISOString(), conversation: { scanned: 2, updated: 2 }, raw: { scanned: 2, updated: 1 } }),
      "event_output_backfill_v2_tool_only",
    );
    const legacy = await backfillEventOutputOnce(workspaceDb);
    assert.equal(legacy.conversation.scanned, 3);
    assert.equal(legacy.raw.scanned, 3);
    const upgraded = workspaceDb.db.prepare("SELECT value FROM meta WHERE key = ?").get("event_output_backfill_v2_tool_only") as { value: string };
    assert.equal(JSON.parse(upgraded.value).conversation.cursor, 4);
    assert.equal(JSON.parse(upgraded.value).raw.cursor, 3);
  } finally {
    db.close();
    fs.rmSync(workspacePath, { recursive: true, force: true });
  }
});

test("startup event-output backfill skips when debug full output is enabled", async () => {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "codeflowai-event-output-backfill-debug-"));
  const db = openClientDb({ dbPath: path.join(workspacePath, "client.db") });
  try {
    const result = await backfillEventOutputOnce(db, { keepFullOutput: true });
    assert.equal(result.applied, false);
    assert.equal(result.skippedReason, "debug_full_output");
    const metaRow = db.db.prepare("SELECT value FROM meta WHERE key = ?").get("event_output_backfill_v2_tool_only") as { value?: string } | undefined;
    assert.equal(metaRow, undefined);
  } finally {
    db.close();
    fs.rmSync(workspacePath, { recursive: true, force: true });
  }
});

test("event-output backfill resumes from the committed batch after interruption", async t => {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "codeflowai-event-output-resume-"));
  const db = openClientDb({ dbPath: path.join(workspacePath, "client.db") });
  t.after(() => { db.close(); fs.rmSync(workspacePath, { recursive: true, force: true }); });
  const workspaceId = "ws-resume" as any, threadId = "thread-resume" as any;
  db.workspaces.upsert({ id: workspaceId, title: "tmp", path: workspacePath });
  const view = db.forWorkspace(workspaceId);
  view.threads.create({ id: threadId, workspaceId, engine: "codex", title: "tmp" });
  view.rawEvents.appendEnvelopes(Array.from({ length: 425 }, (_, index) => ({
    schema: 1 as const, seq: index + 1, ts: index + 1, workspaceId, threadId, engine: "codex" as const,
    source: "codex.app-server.msg" as const,
    data: { method: "item/commandExecution/outputDelta", params: { itemId: "tool-1", delta: "old tool output" } },
    handled: true, action: "mapped", emittedTypes: ["item.tool.outputDelta"],
  })));
  view.db.exec("CREATE TRIGGER interrupt_backfill BEFORE UPDATE ON raw_engine_events WHEN OLD.seq > 200 BEGIN SELECT RAISE(ABORT, 'INJECTED_BACKFILL_INTERRUPTION'); END");
  await assert.rejects(backfillEventOutputOnce(view), /INJECTED_BACKFILL_INTERRUPTION/);
  view.db.exec("DROP TRIGGER interrupt_backfill");
  const checkpoint = view.db.prepare("SELECT value FROM meta WHERE key = ?")
    .get("event_output_backfill_v2_tool_only_progress") as { value: string };
  assert.deepEqual(JSON.parse(checkpoint.value), {
    phase: "raw", conversation: { cursor: 0, scanned: 0, updated: 0 }, raw: { cursor: 200, scanned: 200, updated: 200 },
  });
  view.conversationEvents.appendEnvelopes([{ schema: 1, seq: 1, ts: 1, workspaceId, threadId,
    engine: "codex", type: "item.tool.outputDelta", payload: { itemId: "tool-2", delta: "late old output" } }]);
  const progress: Array<{ phase: string; cursor: number }> = [];
  const result = await backfillEventOutputOnce(view, { onProgress: value => { progress.push(value); } });
  assert.deepEqual(progress[0], { phase: "raw", cursor: 200 });
  assert.equal(result.conversation.scanned, 1);
  assert.equal((view.conversationEvents.listByThread(threadId, { limit: 10 })[0] as any).payload.delta,
    "[工具输出已省略，非 DEBUG 模式不保留全文]");
  assert.equal(result.raw.scanned, 425);
  assert.equal(view.db.prepare("SELECT value FROM meta WHERE key = ?").get("event_output_backfill_v2_tool_only_progress"), undefined);
  assert.ok(view.db.prepare("SELECT value FROM meta WHERE key = ?").get("event_output_backfill_v2_tool_only"));
});

