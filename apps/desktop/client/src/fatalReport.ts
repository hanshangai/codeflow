import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/;
const MAX_FRAMES = 40;

const FALLBACK_CODES = {
  rejection: "CLIENT_UNHANDLED_REJECTION",
  exception: "CLIENT_UNCAUGHT_EXCEPTION",
  startup: "CLIENT_STARTUP_FATAL",
} as const;

/** 桌面模式下在日志目录留下致命错误摘要，供壳在 Client 退出时关联到崩溃报告。 */
export function writeClientFatalRecord(kind: keyof typeof FALLBACK_CODES, error: unknown, requestId?: string | null): boolean {
  if (!process.env.CODEFLOWAI_DESKTOP_REQUEST_ID && !process.env.CODEFLOWAI_CLIENT_LOG_DIR) return false;
  const logDir = process.env.CODEFLOWAI_CLIENT_LOG_DIR?.trim() || path.join(os.homedir(), ".codeflowai", "logs");
  const code = readErrorCode(error) ?? FALLBACK_CODES[kind];
  const rid = requestId && REQUEST_ID.test(requestId) ? requestId
    : process.env.CODEFLOWAI_DESKTOP_REQUEST_ID && REQUEST_ID.test(process.env.CODEFLOWAI_DESKTOP_REQUEST_ID)
      ? process.env.CODEFLOWAI_DESKTOP_REQUEST_ID : null;
  const record = {
    schemaVersion: 1, kind, at: new Date().toISOString(), pid: process.pid,
    requestId: rid, errorCode: code, stack: readStackFrames(error),
  };
  fs.mkdirSync(logDir, { recursive: true });
  const target = path.join(logDir, "client-fatal.json");
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "CLIENT_FATAL_REPORT_CLEANUP_FAILED"); }
    throw error;
  }
  return true;
}

/** 仅取公开错误码；异常文本不进入跨进程摘要。 */
function readErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && ERROR_CODE.test(code) ? code : null;
}

/** 只保留 at 调用帧，路径脱敏由壳完成；最多 40 帧。 */
function readStackFrames(error: unknown): string[] {
  const stack = error instanceof Error ? error.stack : typeof error === "string" ? error : undefined;
  if (typeof stack !== "string") return [];
  return stack.split("\n").map(line => line.trim()).filter(line => line.startsWith("at ")).slice(0, MAX_FRAMES);
}
