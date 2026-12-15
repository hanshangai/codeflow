import type { DesktopWebErrorReport } from "@codeflowai/shared";

const REPORT_WINDOW_MS = 60_000;
const MAX_REPORTS_PER_WINDOW = 30;
const reported = new Map<string, number>();
let reporting = false;

type WebErrorKind = DesktopWebErrorReport["kind"];

/** 将 Web 全局错误/未处理拒绝/Vue 组件异常上报桌面壳；浏览器环境或旧壳直接跳过。 */
export function reportWebError(kind: WebErrorKind, error: unknown, info?: string,
  location?: { line?: number; column?: number }): void {
  if (reporting) return;
  const bridge = typeof window !== "undefined" ? window.codeflowDesktop : undefined;
  if (typeof bridge?.reportWebError !== "function") return;
  const payload = buildWebErrorReport(kind, error, info, location);
  if (!payload || !shouldReport(payload)) return;
  reporting = true;
  const fail = (cause: unknown): void => {
    console.error("[web_error_report_failed]", {
      code: kind === "rejection" ? "WEB_UNHANDLED_REJECTION" : kind === "vue" ? "WEB_RENDER_ERROR" : "WEB_UNCAUGHT_ERROR",
      rootCause: cause instanceof Error ? cause.message : String(cause),
    });
  };
  try {
    const result = bridge.reportWebError(payload);
    if (result && typeof result.then === "function") {
      void result.catch(fail).finally(() => { reporting = false; });
    } else {
      reporting = false;
    }
  } catch (cause) {
    reporting = false;
    fail(cause);
  }
}

/** 安装浏览器级错误监听；返回清理函数供测试或宿主卸载。 */
export function installWebErrorReporting(): () => void {
  if (typeof window === "undefined") return () => {};
  const onError = (event: ErrorEvent): void => {
    reportWebError("error", event.error ?? event.message, event.filename, { line: event.lineno, column: event.colno });
  };
  const onRejection = (event: PromiseRejectionEvent): void => { reportWebError("rejection", event.reason); };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}

/** 组装脱敏上报；源码只保留资源文件名，消息不离开页面。 */
function buildWebErrorReport(kind: WebErrorKind, error: unknown, info?: string,
  location?: { line?: number; column?: number }): DesktopWebErrorReport | null {
  const fallback = typeof error === "string" ? error : "";
  const message = truncate(readMessage(error) || fallback, 1000);
  if (!message) return null;
  const stack = truncate(readStack(error), 16_000);
  const source = sanitizeSource(readSource(error, info));
  const position = readPosition(error);
  if (position.line === undefined && location?.line !== undefined && Number.isSafeInteger(location.line) && location.line >= 0) position.line = location.line;
  if (position.column === undefined && location?.column !== undefined && Number.isSafeInteger(location.column) && location.column >= 0) position.column = location.column;
  return {
    kind, message,
    ...(stack ? { stack } : {}),
    ...(source ? { source } : {}),
    ...(position.line !== undefined ? { line: position.line } : {}),
    ...(position.column !== undefined ? { column: position.column } : {}),
  };
}

/** 同签名错误按固定窗口去重并限总次数，避免渲染循环刷爆本地证据。 */
function shouldReport(payload: DesktopWebErrorReport): boolean {
  const now = Date.now();
  for (const [key, at] of reported) if (now - at > REPORT_WINDOW_MS) reported.delete(key);
  if (reported.size >= MAX_REPORTS_PER_WINDOW) return false;
  const frame = payload.stack?.split("\n")[0] ?? "";
  const key = `${payload.kind}|${payload.source ?? ""}|${payload.line ?? ""}|${payload.message.slice(0, 80)}|${frame.slice(0, 120)}`;
  if (reported.has(key)) return false;
  reported.set(key, now);
  return true;
}

function readMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return typeof error === "string" ? error : "";
}

function readStack(error: unknown): string {
  return error instanceof Error && typeof error.stack === "string" ? error.stack : "";
}

function readSource(error: unknown, info?: string): string | null {
  if (error && typeof error === "object" && "source" in error) {
    const source = (error as { source?: unknown }).source;
    if (typeof source === "string") return source;
  }
  return info ?? null;
}

function readPosition(error: unknown): { line?: number; column?: number } {
  const line = error && typeof error === "object" ? (error as { line?: unknown }).line : undefined;
  const column = error && typeof error === "object" ? (error as { column?: unknown }).column : undefined;
  return {
    ...(typeof line === "number" && Number.isSafeInteger(line) && line >= 0 ? { line } : {}),
    ...(typeof column === "number" && Number.isSafeInteger(column) && column >= 0 ? { column } : {}),
  };
}

function sanitizeSource(value: string | null): string | undefined {
  if (!value) return undefined;
  const clean = value.split(/[?#]/u)[0] ?? "";
  const name = clean.split(/[/\\]/u).pop() ?? "";
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name) ? name : undefined;
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}
