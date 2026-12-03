/** 桌面壳统一日志级别；与服务端、Client 共用 CODEFLOWAI_LOG_LEVEL，避免多个入口口径分叉。 */
export type DesktopLogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

const LEVEL_ORDER: readonly DesktopLogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];

/** 解析单一日志级别；缺省或非法值回退 info，日志配置错误不阻断桌面启动。 */
export function resolveDesktopLogLevel(): DesktopLogLevel {
  const raw = String(process.env.CODEFLOWAI_LOG_LEVEL ?? "").trim().toLowerCase();
  return (LEVEL_ORDER as readonly string[]).includes(raw) ? raw as DesktopLogLevel : "info";
}

/** 返回当前级别是否允许写入给定严重度。 */
export function isDesktopLogLevelEnabled(level: DesktopLogLevel): boolean {
  return LEVEL_ORDER.indexOf(level) >= LEVEL_ORDER.indexOf(resolveDesktopLogLevel());
}
