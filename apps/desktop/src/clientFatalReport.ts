import fs from "node:fs";
import path from "node:path";
import { DESKTOP_CRASH_STACK_MAX_FRAMES, DESKTOP_CRASH_STACK_MAX_LENGTH } from "@codeflowai/shared/desktop-crash-report";

const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/;
const MAX_RECORD_BYTES = 32 * 1024;
const EXIT_WINDOW_MS = 60_000;

export type ClientFatalRecord = {
  at: string;
  pid: number | null;
  requestId: string | null;
  errorCode: string;
  stack: string | null;
};

/** 读取 Client 退出前留下的致命摘要；文件损坏显式标记，不当作“没有崩溃信息”。 */
export function readClientFatalRecord(dataDir: string, now: number, pid?: number | null, sessionStartedAt?: string | null):
  { record: ClientFatalRecord | null; failed: boolean } {
  const filePath = path.join(path.resolve(dataDir), "logs", "client-fatal.json");
  let stat: fs.Stats;
  try { stat = fs.lstatSync(filePath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { record: null, failed: false };
    return { record: null, failed: true };
  }
  if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return { record: null, failed: true };
  let value: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(filePath)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { record: null, failed: true };
    value = parsed as Record<string, unknown>;
  } catch { return { record: null, failed: true }; }
  const at = typeof value.at === "string" && Number.isFinite(Date.parse(value.at)) && new Date(value.at).toISOString() === value.at ? value.at : null;
  const atMs = at ? Date.parse(at) : NaN;
  const pidValue = typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 0 ? value.pid : null;
  const errorCode = typeof value.errorCode === "string" && ERROR_CODE.test(value.errorCode) ? value.errorCode : null;
  const sessionStart = sessionStartedAt && Number.isFinite(Date.parse(sessionStartedAt)) ? Date.parse(sessionStartedAt) : 0;
  if (!at || !Number.isFinite(atMs) || !errorCode) return { record: null, failed: true };
  // 很久以前或不属于本次会话的合法摘要只是过期证据，不能把普通退出标成采集失败。
  if (atMs < sessionStart || atMs > now + 5_000 || now - atMs > EXIT_WINDOW_MS) return { record: null, failed: false };
  if (pid != null && pidValue != null && pidValue !== pid) return { record: null, failed: false };
  const requestId = typeof value.requestId === "string" && REQUEST_ID.test(value.requestId) ? value.requestId : null;
  return { record: { at, pid: pidValue, requestId, errorCode, stack: sanitizeClientStack(value.stack) }, failed: false };
}

/** Client 只写调用帧；这里再次裁切并脱敏路径，避免本机目录进入报告。 */
export function sanitizeClientStack(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const frames = value
    .filter((line): line is string => typeof line === "string")
    .map(line => line.trim())
    .filter(line => line.startsWith("at "))
    .slice(0, DESKTOP_CRASH_STACK_MAX_FRAMES)
    .map(redactFrame);
  const stack = frames.join("\n").slice(0, DESKTOP_CRASH_STACK_MAX_LENGTH);
  return stack || null;
}

/** 对 Windows、UNC、POSIX 和 file URL 的调用位置只保留文件名及行列。 */
export function redactFrame(frame: string): string {
  const match = /(?:file:\/\/|[A-Za-z]:[/\\]|\\\\|\/)/u.exec(frame);
  if (!match) return frame;
  const location = /([^/\\():\s]+:\d+:\d+)(\)?)\s*$/u.exec(frame);
  return frame.slice(0, match.index) + (location ? `<local>/${location[1]}${location[2]}` : "<local>");
}
