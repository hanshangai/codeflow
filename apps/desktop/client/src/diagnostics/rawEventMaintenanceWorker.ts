import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { openSqliteDb } from "../db/sqliteDb.js";
import { LOCAL_EVENT_PENDING_BATCH_KEY, LOCAL_EVENT_RECEIPT_PREFIX } from "../runtime/localEventReceiptKeys.js";
import { readAcceptanceUserHistory } from "../db/repos/eventRepo.js";
import type { WorkspaceMaintenanceCommand, WorkspaceMaintenanceResponse } from "./rawEventMaintenanceProcess.js";

const MAX_ROWS = 100;
const WRITE_BUDGET_MS = 25;

/** 主库必须与 Client 已确认的实体一致，SQLite 旁文件只允许普通、单链接文件。 */
function verify(command: WorkspaceMaintenanceCommand): void {
  const main = fs.lstatSync(command.dbPath, { bigint: true });
  if (!main.isFile() || main.nlink !== 1n || String(main.dev) !== command.dev || String(main.ino) !== command.ino) {
    throw new Error("RAW_RETENTION_DATABASE_REPLACED");
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const file = fs.lstatSync(command.dbPath + suffix, { bigint: true, throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1n || suffix === "-journal")) throw new Error("RAW_RETENTION_SIDECAR_INVALID");
  }
}

/** 验证库身份后执行一批维护；组合索引在 SQLite 单个写事务内创建。 */
function run(command: WorkspaceMaintenanceCommand): Exclude<WorkspaceMaintenanceResponse, { error: unknown }>["result"] {
  if (!command || typeof command.dbPath !== "string" || typeof command.workspaceId !== "string") throw new Error("WORKSPACE_MAINTENANCE_INPUT_INVALID");
  if ("kind" in command) {
    if (command.kind !== "acceptanceHistory" || typeof command.threadId !== "string" || !command.threadId
      || typeof command.turnId !== "string" || !command.turnId) throw new Error("KNOWLEDGE_ACCEPTANCE_HISTORY_INPUT_INVALID");
  } else if (!Number.isSafeInteger(command.cutoff) || command.cutoff <= 0
    || !Number.isSafeInteger(command.limit) || command.limit < 1 || command.limit > MAX_ROWS) {
    throw new Error("RAW_RETENTION_BATCH_INVALID");
  }
  const started = performance.now();
  verify(command);
  const readonly = "kind" in command && !command.allowIndexBuild;
  const db = openSqliteDb(command.dbPath, { readonly, fileMustExist: true, busyTimeoutMs: 0, statementCacheSize: 4 });
  let entered = false, failure: { error: unknown } | undefined;
  try {
    verify(command);
    if (db.pragma("journal_mode", { simple: true }) !== "wal" || db.pragma("application_id", { simple: true }) !== 0x43465753) {
      throw new Error("RAW_RETENTION_WORKSPACE_DATABASE_INVALID");
    }
    if (!readonly) {
      db.pragma("wal_autocheckpoint = 0");
      db.pragma("synchronous = FULL");
    }
    if ("kind" in command) {
      const texts = readAcceptanceUserHistory(db, command);
      return { status: "history", texts, pid: process.pid, elapsedMs: performance.now() - started };
    }
    const afterSeq = command.afterSeq ?? 0;
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq >= command.cutoff) throw new Error("RAW_RETENTION_CURSOR_INVALID");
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
    if (!("kind" in command) && !entered && typeof sqliteCode === "number" && (sqliteCode & 255) === 5) {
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
process.on("message", (command: WorkspaceMaintenanceCommand | { stop: true }) => {
  if (command && "stop" in command && command.stop === true) { process.exit(0); }
  let response: WorkspaceMaintenanceResponse;
  try { response = { result: run(command as WorkspaceMaintenanceCommand) }; }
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
function send(message: WorkspaceMaintenanceResponse | { ready: true }): void {
  process.send!(message, error => { if (error) { process.exitCode = 1; if (process.connected) process.disconnect?.(); } });
}
