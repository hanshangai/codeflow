import fs from "node:fs";
import path from "node:path";

import { isDesktopLogLevelEnabled, type DesktopLogLevel } from "./desktopLogLevel.js";

/** 单份桌面诊断日志上限；超出后滚动到 .1、.2 等旧文件。 */
export const DESKTOP_DIAGNOSTIC_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** 保留当前文件及 5 份滚动文件，避免诊断日志无限增长。 */
export const DESKTOP_DIAGNOSTIC_LOG_MAX_FILES = 5;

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
  rotateIfNeeded(filePath, Buffer.byteLength(line, "utf8"));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
  return true;
}

/** 在按路径安全校验后的启动诊断写入前调用；返回 null 表示当前级别不写入。 */
export function prepareDesktopDiagnosticLine(filePath: string, line: string, fallback: DesktopLogLevel = "info",
  options: { bypassLevel?: boolean } = {}): string | null {
  const normalized = normalizeDesktopDiagnosticLine(line, fallback, options.bypassLevel === true);
  if (!normalized) return null;
  rotateIfNeeded(filePath, Buffer.byteLength(normalized, "utf8"));
  return normalized;
}

/** 仅按单文件大小滚动；旧文件保留固定份数，最新内容永远是基础文件名。 */
function rotateIfNeeded(filePath: string, incomingBytes: number): void {
  let size: number;
  try { size = fs.statSync(filePath).size; }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  if (size + incomingBytes <= DESKTOP_DIAGNOSTIC_LOG_MAX_BYTES) return;
  // 诊断日志轮转失败不能阻断错误记录；持有文件句柄或权限不足时保留原文件继续追加。
  try { fs.unlinkSync(`${filePath}.${DESKTOP_DIAGNOSTIC_LOG_MAX_FILES}`); }
  catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return; }
  for (let index = DESKTOP_DIAGNOSTIC_LOG_MAX_FILES - 1; index >= 1; index -= 1) {
    const from = `${filePath}.${index}`, to = `${filePath}.${index + 1}`;
    try { fs.renameSync(from, to); }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return; }
  }
  try { fs.renameSync(filePath, `${filePath}.1`); }
  catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return; }
}
