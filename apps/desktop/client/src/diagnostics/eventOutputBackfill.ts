import type { ConversationEventEnvelope, RawEngineEventEnvelope } from "@codeflowai/shared";
import { randomUUID } from "node:crypto";

import type { ClientDb } from "../db/clientDb.js";
import { engineDiagnosticCause, engineDiagnosticField } from "../engines/threadSession.js";
import { sanitizeConversationEvent, sanitizeRawEvent } from "./eventOutputPolicy.js";

const EVENT_OUTPUT_BACKFILL_META_KEY = "event_output_backfill_v2_tool_only";
const EVENT_OUTPUT_BACKFILL_PROGRESS_KEY = `${EVENT_OUTPUT_BACKFILL_META_KEY}_progress`;
const BACKFILL_BATCH_SIZE = 200;
const PROGRESS_REPORT_INTERVAL_MS = 2_000;
const RAW_SOURCE_CODEX = "codex.app-server.msg";
const RAW_SOURCE_CLAUDE = "claude.stream-json.stdout";

export type EventOutputBackfillSummary = {
  applied: boolean;
  skippedReason?: "already_done" | "debug_full_output";
  conversation: { scanned: number; updated: number };
  raw: { scanned: number; updated: number };
};
type BackfillPhase = "conversation" | "raw";
type BackfillCursor = { cursor: number; scanned: number; updated: number };
type BackfillProgress = { phase: BackfillPhase; conversation: BackfillCursor; raw: BackfillCursor };
type BackfillCompletion = { conversation?: { cursor?: number }; raw?: { cursor?: number } };
type BackfillOptions = { keepFullOutput?: boolean; onProgress?: (progress: { phase: BackfillPhase; cursor: number }) => void | Promise<void> };

/** 根入口逐W保留原批次事务和各自完成标记；任一失败即停止后续W。 */
export async function backfillEventOutputOnce(
  db: ClientDb,
  opts?: BackfillOptions,
): Promise<EventOutputBackfillSummary> {
  if (opts?.keepFullOutput) {
    return {
      applied: false,
      skippedReason: "debug_full_output",
      conversation: { scanned: 0, updated: 0 },
      raw: { scanned: 0, updated: 0 },
    };
  }

  if (db.forWorkspace && !db.workspaceId) {
    const summary: EventOutputBackfillSummary = { applied: false, conversation: { scanned: 0, updated: 0 }, raw: { scanned: 0, updated: 0 } };
    for (const workspace of db.workspaces.list()) {
      const result = await backfillEventOutputOnce(db.forWorkspace(workspace.id), opts);
      summary.applied ||= result.applied;
      summary.conversation.scanned += result.conversation.scanned;
      summary.conversation.updated += result.conversation.updated;
      summary.raw.scanned += result.raw.scanned;
      summary.raw.updated += result.raw.updated;
    }
    if (!summary.applied) summary.skippedReason = "already_done";
    return summary;
  }

  const startedAt = Date.now();
  const requestId = `event-output-backfill:${process.pid}:${randomUUID()}`;
  let progress: BackfillProgress;
  let alreadyDone = false;
  try {
    const savedProgress = getMetaValue(db, EVENT_OUTPUT_BACKFILL_PROGRESS_KEY);
    progress = savedProgress ? readProgress(db) : emptyProgress();
    if (!savedProgress) {
      const completionValue = getMetaValue(db, EVENT_OUTPUT_BACKFILL_META_KEY);
      if (completionValue) {
        let completion: BackfillCompletion;
        try { completion = JSON.parse(completionValue) as BackfillCompletion; }
        catch (cause) { throw new Error("EVENT_OUTPUT_BACKFILL_COMPLETION_INVALID", { cause }); }
        const conversationCursor = completion?.conversation?.cursor;
        const rawCursor = completion?.raw?.cursor;
        if (conversationCursor !== undefined || rawCursor !== undefined) {
          if (!validCount(conversationCursor) || !validCount(rawCursor)) {
            throw new Error("EVENT_OUTPUT_BACKFILL_COMPLETION_INVALID");
          }
          progress.conversation.cursor = conversationCursor;
          progress.raw.cursor = rawCursor;
          alreadyDone = !hasEventTail(db, progress);
        }
        if (!alreadyDone) {
          db.db.transaction(() => {
            setProgress(db, progress);
            db.db.prepare("DELETE FROM meta WHERE key = ?").run(EVENT_OUTPUT_BACKFILL_META_KEY);
          })();
        }
      }
    }
  }
  catch (cause) { logBackfillFailure(db, requestId, cause); throw cause; }
  if (alreadyDone) {
    return {
      applied: false,
      skippedReason: "already_done",
      conversation: { scanned: 0, updated: 0 },
      raw: { scanned: 0, updated: 0 },
    };
  }

  if (db.workspaceId === null) throw new Error("EVENT_OUTPUT_BACKFILL_WORKSPACE_REQUIRED");
  const workspaceId = db.workspaceId;
  db.writeWorkspaceLog(workspaceId, {
    level: "info", tag: "event-output-backfill", message: "startup backfill started", data: {
      code: "EVENT_OUTPUT_BACKFILL_STARTED", requestId, workspaceId,
      metaKey: EVENT_OUTPUT_BACKFILL_META_KEY, batchSize: BACKFILL_BATCH_SIZE,
    },
  });

  let summary: EventOutputBackfillSummary;
  try {
    let lastReportAt = 0;
    const report = async (phase: BackfillPhase, cursor: number): Promise<void> => {
      if (!opts?.onProgress || Date.now() - lastReportAt < PROGRESS_REPORT_INTERVAL_MS) return;
      await opts.onProgress({ phase, cursor });
      lastReportAt = Date.now();
    };
    await report(progress.phase, progress[progress.phase].cursor);
    // 旧 Client 可能在两次启动之间追加会话事件；即使原始事件阶段已开始，也要补扫会话尾部。
    const conversation = await backfillConversationEvents(db, progress, report);
    if (progress.phase === "conversation") {
      progress.phase = "raw";
      setProgress(db, progress);
    }
    const raw = await backfillRawEvents(db, progress, report);

    summary = { applied: true, conversation, raw };
    db.db.transaction(() => {
      setMetaValue(db, EVENT_OUTPUT_BACKFILL_META_KEY, JSON.stringify({
        completedAt: new Date().toISOString(), conversation: progress.conversation, raw: progress.raw,
      }));
      db.db.prepare("DELETE FROM meta WHERE key = ?").run(EVENT_OUTPUT_BACKFILL_PROGRESS_KEY);
    })();
  } catch (cause) {
    logBackfillFailure(db, requestId, cause);
    throw cause;
  }
  // 完成标记已提交；诊断失败直接拒绝，不伪装成业务回滚或自动重跑。
  db.writeWorkspaceLog(workspaceId, {
    level: "info", tag: "event-output-backfill", message: "startup backfill finished", data: {
      code: "EVENT_OUTPUT_BACKFILL_FINISHED", requestId, workspaceId, metaKey: EVENT_OUTPUT_BACKFILL_META_KEY,
      durationMs: Date.now() - startedAt, conversation: summary.conversation, raw: summary.raw,
    },
  });
  return summary;
}

/** 只描述自有字段；诊断与固定写同处保因边界，绝不输出历史事件正文。 */
function logBackfillFailure(db: ClientDb, requestId: string, cause: unknown): void {
  if (db.workspaceId === null) throw new Error("EVENT_OUTPUT_BACKFILL_WORKSPACE_REQUIRED", { cause });
  const entry = (() => {
    const code = engineDiagnosticField(cause, "code");
    const table = engineDiagnosticField(cause, "table");
    const seq = engineDiagnosticField(cause, "seq");
    const rootCause = engineDiagnosticField(cause, "cause");
    return { level: "error" as const, tag: "event-output-backfill", message: "startup backfill failed", data: {
      code: typeof code === "string" ? code : "EVENT_OUTPUT_BACKFILL_FAILED", requestId, workspaceId: db.workspaceId,
      table: typeof table === "string" ? table : null, seq: typeof seq === "number" ? seq : null,
      rootCause: engineDiagnosticCause(cause), persistedEventCause: engineDiagnosticCause(rootCause),
    } };
  })();
  try { db.writeWorkspaceLog(db.workspaceId, entry); }
  catch (logError) { throw new AggregateError([cause, logError], "EVENT_OUTPUT_BACKFILL_LOG_FAILED", { cause }); }
}

/** 保留原有有界分页和每批原子更新，解析失败不得标记整库完成。 */
async function backfillConversationEvents(db: ClientDb, progress: BackfillProgress,
  report: (phase: BackfillPhase, cursor: number) => Promise<void>): Promise<{ scanned: number; updated: number }> {
  const selectStmt = db.db.prepare(
    [
      "SELECT seq, event_json",
      "FROM conversation_events",
      "WHERE seq > ?",
      "  AND type IN ('item.tool.outputDelta', 'item.tool.completed', 'item.subagent.childEvent')",
      "ORDER BY seq ASC",
      "LIMIT ?",
    ].join("\n"),
  );
  const updateStmt = db.db.prepare("UPDATE conversation_events SET event_json = ? WHERE seq = ?");
  const updateManyTx = db.db.transaction((rows: Array<{ seq: number; eventJson: string }>) => {
    for (const row of rows) {
      updateStmt.run(row.eventJson, row.seq);
    }
    setProgress(db, progress);
  });

  let { scanned, updated, cursor } = progress.conversation;
  while (true) {
    const rows = selectStmt.all(cursor, BACKFILL_BATCH_SIZE) as Array<{ seq: number; event_json: string }>;
    if (!rows.length) break;

    const changed: Array<{ seq: number; eventJson: string }> = [];
    for (const row of rows) {
      cursor = Math.max(cursor, Number(row.seq ?? 0));
      scanned += 1;
      const next = sanitizeConversationRow(row.event_json, Number(row.seq));
      if (next !== row.event_json) {
        changed.push({ seq: Number(row.seq), eventJson: next });
      }
    }

    updated += changed.length;
    progress.conversation = { cursor, scanned, updated };
    updateManyTx(changed);
    await report("conversation", cursor);
    await new Promise<void>(resolve => setImmediate(resolve));
  }

  return { scanned, updated };
}

/** 原始trace沿同一W分页，任意损坏行显式中止本轮。 */
async function backfillRawEvents(db: ClientDb, progress: BackfillProgress,
  report: (phase: BackfillPhase, cursor: number) => Promise<void>): Promise<{ scanned: number; updated: number }> {
  const selectStmt = db.db.prepare(
    [
      "SELECT seq, event_json",
      "FROM raw_engine_events",
      "WHERE seq > ?",
      "  AND source IN (?, ?)",
      "ORDER BY seq ASC",
      "LIMIT ?",
    ].join("\n"),
  );
  const updateStmt = db.db.prepare("UPDATE raw_engine_events SET event_json = ? WHERE seq = ?");
  const updateManyTx = db.db.transaction((rows: Array<{ seq: number; eventJson: string }>) => {
    for (const row of rows) {
      updateStmt.run(row.eventJson, row.seq);
    }
    setProgress(db, progress);
  });

  let { scanned, updated, cursor } = progress.raw;
  while (true) {
    const rows = selectStmt.all(cursor, RAW_SOURCE_CODEX, RAW_SOURCE_CLAUDE, BACKFILL_BATCH_SIZE) as Array<{ seq: number; event_json: string }>;
    if (!rows.length) break;

    const changed: Array<{ seq: number; eventJson: string }> = [];
    for (const row of rows) {
      cursor = Math.max(cursor, Number(row.seq ?? 0));
      scanned += 1;
      const next = sanitizeRawRow(row.event_json, Number(row.seq));
      if (next !== row.event_json) {
        changed.push({ seq: Number(row.seq), eventJson: next });
      }
    }

    updated += changed.length;
    progress.raw = { cursor, scanned, updated };
    updateManyTx(changed);
    await report("raw", cursor);
    await new Promise<void>(resolve => setImmediate(resolve));
  }

  return { scanned, updated };
}

/** 持久事件损坏时保留主键和cause，禁止跳过后写入成功标记。 */
function sanitizeConversationRow(eventJson: string, seq: number): string {
  try {
    const envelope = JSON.parse(String(eventJson ?? "")) as ConversationEventEnvelope;
    const sanitized = sanitizeConversationEvent(envelope as any) as unknown as ConversationEventEnvelope;
    return JSON.stringify(sanitized);
  } catch (cause) {
    throw Object.assign(new Error("EVENT_OUTPUT_BACKFILL_ROW_INVALID", { cause }), {
      code: "EVENT_OUTPUT_BACKFILL_ROW_INVALID", table: "conversation_events", seq,
    });
  }
}

/** 原始事件损坏遵循同一失败边界，诊断不包含正文。 */
function sanitizeRawRow(eventJson: string, seq: number): string {
  try {
    const envelope = JSON.parse(String(eventJson ?? "")) as RawEngineEventEnvelope;
    const sanitized = sanitizeRawEvent(envelope as any) as unknown as RawEngineEventEnvelope;
    return JSON.stringify(sanitized);
  } catch (cause) {
    throw Object.assign(new Error("EVENT_OUTPUT_BACKFILL_ROW_INVALID", { cause }), {
      code: "EVENT_OUTPUT_BACKFILL_ROW_INVALID", table: "raw_engine_events", seq,
    });
  }
}

/** 仅从当前物理W读取一次性整理标记，缺失表示尚未执行。 */
function getMetaValue(db: ClientDb, key: string): string | null {
  const row = db.db.prepare("SELECT value FROM meta WHERE key = ?").get(String(key)) as { value?: string | null } | undefined;
  if (!row) return null;
  const value = String(row.value ?? "").trim();
  return value || null;
}

function readProgress(db: ClientDb): BackfillProgress {
  const value = getMetaValue(db, EVENT_OUTPUT_BACKFILL_PROGRESS_KEY);
  if (!value) return emptyProgress();
  let progress: BackfillProgress;
  try { progress = JSON.parse(value) as BackfillProgress; }
  catch (cause) { throw new Error("EVENT_OUTPUT_BACKFILL_PROGRESS_INVALID", { cause }); }
  if (!progress || !["conversation", "raw"].includes(progress.phase)
    || !validCount(progress.conversation?.cursor) || !validCount(progress.conversation?.scanned) || !validCount(progress.conversation?.updated)
    || !validCount(progress.raw?.cursor) || !validCount(progress.raw?.scanned) || !validCount(progress.raw?.updated)
    || progress.conversation.updated > progress.conversation.scanned || progress.raw.updated > progress.raw.scanned) {
    throw new Error("EVENT_OUTPUT_BACKFILL_PROGRESS_INVALID");
  }
  return progress;
}

function emptyProgress(): BackfillProgress {
  return { phase: "conversation", conversation: { cursor: 0, scanned: 0, updated: 0 }, raw: { cursor: 0, scanned: 0, updated: 0 } };
}

function validCount(count: unknown): count is number {
  return Number.isSafeInteger(count) && Number(count) >= 0;
}

function hasEventTail(db: ClientDb, progress: BackfillProgress): boolean {
  const conversation = db.db.prepare(
    "SELECT 1 FROM conversation_events WHERE seq > ? AND type IN ('item.tool.outputDelta', 'item.tool.completed', 'item.subagent.childEvent') LIMIT 1",
  ).get(progress.conversation.cursor);
  const raw = db.db.prepare(
    "SELECT 1 FROM raw_engine_events WHERE seq > ? AND source IN (?, ?) LIMIT 1",
  ).get(progress.raw.cursor, RAW_SOURCE_CODEX, RAW_SOURCE_CLAUDE);
  return !!(conversation || raw);
}

function setProgress(db: ClientDb, progress: BackfillProgress): void {
  setMetaValue(db, EVENT_OUTPUT_BACKFILL_PROGRESS_KEY, JSON.stringify(progress));
}

/** 全部批次成功后才持久标记，不提前宣布完成。 */
function setMetaValue(db: ClientDb, key: string, value: string): void {
  db.db
    .prepare(
      [
        "INSERT INTO meta(key, value) VALUES (?, ?)",
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ].join("\n"),
    )
    .run(String(key), String(value));
}

