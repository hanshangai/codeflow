import fs from "node:fs";
import path from "node:path";

import { isDesktopLogLevelEnabled, type DesktopLogLevel } from "./desktopLogLevel.js";

/** 单份桌面诊断日志上限；超出后滚动到 .1、.2 等旧文件。 */
export const DESKTOP_DIAGNOSTIC_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** 保留当前文件及 5 份滚动文件，避免诊断日志无限增长。 */
export const DESKTOP_DIAGNOSTIC_LOG_MAX_FILES = 5;

export const THREAD_LIST_REFRESH_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const CHAT_HISTORY_LOAD_LINE = /^\[chat-history\.load\] ([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}) (request|skip|loaded|anchor|scroll) (-|[A-Za-z0-9_:.-]{1,128}) ([a-z0-9-]{1,40}) (-|\d{1,10}) (-|\d{1,10}) ([01]) ([01]) ([01]) (\d{1,10}) (\d{1,10}) (\d{1,10}) (\d{1,10}) (-|[A-Za-z0-9_:.-]{1,128}) (-|\d{1,10})$/u;

/** 只持久化可信页面发出的历史分页诊断字段，缺省 INFO 级别即可收集。 */
export function appendChatHistoryLoadDiagnostic(filePath: string, message: string): boolean {
  const fields = CHAT_HISTORY_LOAD_LINE.exec(message);
  if (!fields || fields[0] !== message) return false;
  const [, traceId, phase, threadId, reason, beforePosition, oldestPosition, hasMore, loadingMore, blocking,
    scrollTop, scrollHeight, clientHeight, displayCount, firstId, elapsedMs] = fields;
  return appendDesktopDiagnosticRecord(filePath, "info", {
    at: new Date().toISOString(), event: "chat_history_load", traceId, phase,
    threadId: threadId === "-" ? null : threadId, reason,
    beforePosition: beforePosition === "-" ? null : Number(beforePosition),
    oldestPosition: oldestPosition === "-" ? null : Number(oldestPosition),
    hasMore: hasMore === "1", loadingMore: loadingMore === "1", blocking: blocking === "1",
    scrollTop: Number(scrollTop), scrollHeight: Number(scrollHeight), clientHeight: Number(clientHeight),
    displayCount: Number(displayCount), firstId: firstId === "-" ? null : firstId,
    elapsedMs: elapsedMs === "-" ? null : Number(elapsedMs),
  });
}

/** 只持久化可信页面发出的固定会话刷新字段，其他控制台内容走原入口。 */
export function appendThreadListRefreshDiagnostic(filePath: string, message: string): boolean {
  if (!isDesktopLogLevelEnabled("debug")) return false;
  const fields = /^\[thread-list\.refresh\] ([0-9a-f-]{36}) (all|current|archived|orchestration|knowledge) (threads|groups|threads-after-group-change|instances|requests|feedback|render|total) (\d{1,10}) (success|failure|finished)$/u.exec(message);
  if (!fields || fields[0] !== message) return false;
  const [, requestId, tab, phase, elapsedMs, outcome] = fields;
  if (!THREAD_LIST_REFRESH_REQUEST_ID.test(requestId!)) return false;
  return appendDesktopDiagnosticRecord(filePath, "debug", {
    at: new Date().toISOString(), event: "thread_list_refresh", requestId, tab, phase, elapsedMs: Number(elapsedMs), outcome,
  });
}

/** 从原始 JSONL 行提取级别；坏行按 info 处理，调用方仍可显式覆盖。 */
export function normalizeDesktopDiagnosticLine(line: string, fallback: DesktopLogLevel = "info", bypassLevel = false): string | null {
  let value: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed as Record<string, unknown>;
  } catch { /* 无法解析的旧诊断行按普通文本保留。 */ }
  const event = String(value?.event ?? ""), outcome = String(value?.outcome ?? "");
  const inferred = value?.errorCode || outcome === "failure"
    || event === "desktop_web_renderer" && outcome === "gone"
    || event === "desktop_web_console_error" || event === "desktop_web_console_error_limit"
    ? "error" : fallback;
  const raw = String(value?.level ?? inferred).trim().toLowerCase();
  const level = (["trace", "debug", "info", "warn", "error", "fatal"] as const).find(candidate => candidate === raw) ?? fallback;
  if (!bypassLevel && !isDesktopLogLevelEnabled(level)) return null;
  // 旧启动诊断可能是普通文本；保留原字节，只有结构化记录补级别字段。
  if (!value) return line.endsWith("\n") ? line : `${line}\n`;
  return `${JSON.stringify({ ...value, level })}\n`;
}

/** 追加一条带级别的诊断日志；证据日志可跳过级别闸门，低于当前级别时直接跳过。 */
export function appendDesktopDiagnosticRecord(filePath: string, level: DesktopLogLevel, record: Record<string, unknown>,
  options: { bypassLevel?: boolean } = {}): boolean {
  if (!options.bypassLevel && !isDesktopLogLevelEnabled(level)) return false;
  const line = `${JSON.stringify({ ...record, level })}\n`;
  const rotationFailure = rotateIfNeeded(filePath, Buffer.byteLength(line, "utf8"));
  if (rotationFailure) recordRotationFailure(filePath, rotationFailure);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
  return true;
}

/** 在按路径安全校验后的启动诊断写入前调用；返回 null 表示当前级别不写入。 */
export function prepareDesktopDiagnosticLine(filePath: string, line: string, fallback: DesktopLogLevel = "info",
  options: { bypassLevel?: boolean } = {}): string | null {
  const normalized = normalizeDesktopDiagnosticLine(line, fallback, options.bypassLevel === true);
  if (!normalized) return null;
  const rotationFailure = rotateIfNeeded(filePath, Buffer.byteLength(normalized, "utf8"));
  if (rotationFailure) recordRotationFailure(filePath, rotationFailure);
  return normalized;
}

type RotationFailure = { errorCode: string; step: "unlink" | "rename" | "rotate" };

/** 仅按单文件大小滚动；失败返回原因码，由调用方写入可检索的遥测错误记录。 */
function rotateIfNeeded(filePath: string, incomingBytes: number): RotationFailure | null {
  let size: number;
  try { size = fs.statSync(filePath).size; }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
  if (size + incomingBytes <= DESKTOP_DIAGNOSTIC_LOG_MAX_BYTES) return null;
  try { fs.unlinkSync(`${filePath}.${DESKTOP_DIAGNOSTIC_LOG_MAX_FILES}`); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") return { errorCode: errorCodeOf(code), step: "unlink" };
  }
  for (let index = DESKTOP_DIAGNOSTIC_LOG_MAX_FILES - 1; index >= 1; index -= 1) {
    const from = `${filePath}.${index}`, to = `${filePath}.${index + 1}`;
    try { fs.renameSync(from, to); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") return { errorCode: errorCodeOf(code), step: "rename" };
    }
  }
  try { fs.renameSync(filePath, `${filePath}.1`); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") return { errorCode: errorCodeOf(code), step: "rotate" };
  }
  return null;
}

/** 轮转失败不阻断原错误写入，在当前诊断日志（不可写时退回 stderr）留下结构化失败事实。 */
function recordRotationFailure(filePath: string, failure: RotationFailure): void {
  const record = {
    at: new Date().toISOString(), level: "error", errorCode: "DESKTOP_DIAGNOSTIC_LOG_ROTATE_FAILED",
    requestId: null, channel: "desktop-log", method: null, phase: failure.step, rootCause: failure.errorCode,
    sourceFile: path.basename(filePath),
  };
  try {
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    try { process.stderr.write(`${JSON.stringify({ ...record, code: "DESKTOP_DIAGNOSTIC_LOG_ROTATE_TELEMETRY_FAILED",
      causeCode: errorCodeOf((error as NodeJS.ErrnoException | null)?.code) })}\n`); }
    catch { /* stderr 不可用时不能阻断原日志追加 */ }
  }
}

function errorCodeOf(code: string | undefined): string {
  return code && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : "DESKTOP_DIAGNOSTIC_LOG_ROTATE_FAILED";
}
