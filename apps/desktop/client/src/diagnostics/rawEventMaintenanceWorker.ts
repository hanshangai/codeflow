import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { openSqliteDb } from "../db/sqliteDb.js";
import { LOCAL_EVENT_PENDING_BATCH_KEY, LOCAL_EVENT_RECEIPT_PREFIX } from "../runtime/localEventReceiptKeys.js";
import type { RawEventBatchCommand, RawEventBatchResponse, RawEventBatchResult } from "./rawEventMaintenanceProcess.js";

const MAX_ROWS = 100;
const WRITE_BUDGET_MS = 25;

/** 主库必须与 Client 已确认的实体一致，SQLite 旁文件只允许普通、单链接文件。 */
function verify(command: RawEventBatchCommand): void {
  const main = fs.lstatSync(command.dbPath, { bigint: true });
  if (!main.isFile() || main.nlink !== 1n || String(main.dev) !== command.dev || String(main.ino) !== command.ino) {
    throw new Error("RAW_RETENTION_DATABASE_REPLACED");
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const file = fs.lstatSync(command.dbPath + suffix, { bigint: true, throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1n || suffix === "-journal")) throw new Error("RAW_RETENTION_SIDECAR_INVALID");
  }
}

/** 每次准入只做一笔短事务，检查恢复回执后只按原始事件主键范围删除。 */
function run(command: RawEventBatchCommand): RawEventBatchResult {
  if (!command || typeof command.dbPath !== "string" || typeof command.workspaceId !== "string" ||
    !Number.isSafeInteger(command.cutoff) || command.cutoff <= 0 ||
    !Number.isSafeInteger(command.limit) || command.limit < 1 || command.limit > MAX_ROWS) {
    throw new Error("RAW_RETENTION_BATCH_INVALID");
  }
  const afterSeq = command.afterSeq ?? 0;
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq >= command.cutoff) throw new Error("RAW_RETENTION_CURSOR_INVALID");
  const started = performance.now();
  verify(command);
  const db = openSqliteDb(command.dbPath, { fileMustExist: true, busyTimeoutMs: 0, statementCacheSize: 4 });
  let entered = false, failure: { error: unknown } | undefined;
  try {
    verify(command);
    if (db.pragma("journal_mode", { simple: true }) !== "wal" || db.pragma("application_id", { simple: true }) !== 0x43465753) {
      throw new Error("RAW_RETENTION_WORKSPACE_DATABASE_INVALID");
    }
    db.pragma("wal_autocheckpoint = 0");
    db.pragma("synchronous = FULL");
    if (command.checkpoint) {
      const progress = db.pragma("wal_checkpoint(PASSIVE)") as Array<{ busy: number }>;
      if (progress.length !== 1 || (progress[0]?.busy !== 0 && progress[0]?.busy !== 1)) throw new Error("RAW_RETENTION_CHECKPOINT_INVALID");
      return { status: progress[0].busy ? "busy" : "checkpoint", pid: process.pid, elapsedMs: performance.now() - started };
    }
    if (!db.prepare("SELECT 1 FROM raw_engine_events WHERE seq > ? AND seq < ? LIMIT 1").get(afterSeq, command.cutoff)) {
      return { status: "deleted", deleted: 0, nextSeq: afterSeq, exhausted: true, pid: process.pid, elapsedMs: performance.now() - started };
    }
    const result = db.transaction(() => {
      entered = true;
      const transactionStarted = performance.now();
      if (db.prepare("SELECT 1 FROM meta WHERE key=?").get(LOCAL_EVENT_PENDING_BATCH_KEY) ||
        db.prepare("SELECT 1 FROM meta WHERE key >= ? AND key < ? AND json_extract(value, '$.confirmed')=0 LIMIT 1")
          .get(LOCAL_EVENT_RECEIPT_PREFIX, "local_event_batch;")) return { status: "recovery" as const };
      const rows = db.prepare("SELECT seq, ts FROM raw_engine_events WHERE seq > ? AND seq < ? ORDER BY seq LIMIT ?")
        .all(afterSeq, command.cutoff, command.limit) as { seq: number; ts: number }[];
      const remove = db.prepare("DELETE FROM raw_engine_events WHERE seq = ?");
      let deleted = 0, visited = 0, nextSeq = afterSeq;
      for (const row of rows) {
        if (!Number.isSafeInteger(row.ts) || row.ts < 0) throw new Error("RAW_RETENTION_EVENT_TIMESTAMP_INVALID");
        if (row.ts < command.cutoff) {
          remove.run(row.seq);
          deleted++;
        }
        nextSeq = row.seq;
        visited++;
        if (performance.now() - transactionStarted >= WRITE_BUDGET_MS) break;
      }
      return { status: "deleted" as const, deleted, nextSeq, exhausted: visited === rows.length && rows.length < command.limit };
    }, { mode: "immediate", requireOutermost: true })();
    return { ...result, pid: process.pid, elapsedMs: performance.now() - started };
  } catch (error) {
    const sqliteCode = (error as { errcode?: number } | null)?.errcode;
    if (!entered && typeof sqliteCode === "number" && (sqliteCode & 255) === 5) {
      return { status: "busy", pid: process.pid, elapsedMs: performance.now() - started };
    }
    failure = { error };
    throw error;
  } finally {
    try { db.close(); }
    catch (error) {
      if (failure) throw new AggregateError([failure.error, error], "RAW_RETENTION_DATABASE_CLOSE_FAILED", { cause: failure.error });
      throw error;
    }
  }
}

if (!process.send || !process.connected) throw new Error("RAW_RETENTION_IPC_REQUIRED");
// SQLite 批次同步执行，IPC 断开回调只能在连接收尾完成后进入。
process.once("disconnect", () => process.exit(process.exitCode ?? 0));
process.on("message", (command: RawEventBatchCommand | { stop: true }) => {
  if (command && "stop" in command && command.stop === true) { process.exit(0); }
  let response: RawEventBatchResponse;
  try { response = { result: run(command as RawEventBatchCommand) }; }
  catch (error) {
    const value = error as { code?: string; errcode?: number; message?: string; cause?: { errcode?: number } } | null;
    const code = value?.code ?? value?.message ?? "";
    response = { error: { code: /^[A-Z0-9_]{1,80}$/u.test(code) ? code : "RAW_RETENTION_BATCH_FAILED",
      sqliteCode: value?.errcode ?? value?.cause?.errcode } };
  }
  send(response);
});
send({ ready: true });

/** 父进程已断开时停止接收命令，发送出错用退出状态显式报告。 */
function send(message: RawEventBatchResponse | { ready: true }): void {
  process.send!(message, error => { if (error) { process.exitCode = 1; if (process.connected) process.disconnect?.(); } });
}
