import type { ManagedServiceSnapshot } from "@codeflowai/shared";

type ManagedServicePresentationInput = Pick<ManagedServiceSnapshot,
  "status" | "readySummary" | "exitCode" | "exitSignal" | "startupFailure" | "progress" | "stopDispatched">;

/** 根据启动、监测或退出结果识别进程失败。 */
export function isManagedServiceFailure(item: ManagedServicePresentationInput): boolean {
  if (item.startupFailure) return true;
  if (item.status === "stopped") return false;
  if (item.progress?.outcome === "failed") return true;
  return item.status === "exited" && (item.exitCode !== 0 || Boolean(item.exitSignal));
}

/** 将非零退出和退出信号标为任务失败，正常退出及停止沿用原状态。 */
export function managedServiceStatusLabel(item: ManagedServicePresentationInput): string {
  if (isManagedServiceFailure(item)) return item.startupFailure ? "启动失败" : "运行失败";
  if (item.stopDispatched) return "已请求停止";

  switch (item.status) {
    case "starting":
      return "启动中";
    case "ready":
      return "运行中";
    case "exited":
      return "已退出";
    case "stopped":
      return "已停止";
    default:
      return item.status;
  }
}

/** 显示失败退出码或信号，并保留启动失败和就绪状态说明。 */
export function managedServiceStateDescription(item: ManagedServicePresentationInput | null): string {
  if (!item) return "-";
  if (item.stopDispatched && !isManagedServiceFailure(item)) return "已发送强制停止请求";

  const readySummary = String(item.readySummary ?? "").trim();
  if (isManagedServiceFailure(item)) {
    const exitDetail = item.status === "stopped" ? null : describeFailedExit(item);
    if (item.startupFailure) {
      const startupSummary = readySummary || `启动失败（${item.startupFailure.code}）`;
      return [startupSummary, exitDetail, item.startupFailure.requestId && `请求编号 ${item.startupFailure.requestId}`].filter(Boolean).join(" · ");
    }
    if (exitDetail) return exitDetail;
    if (item.status !== "exited") return "任务失败，退出状态未确认";
    if (item.progress?.outcome === "failed" && item.exitCode === 0) return "任务失败";
    return "退出状态未知";
  }

  if (readySummary) {
    const normalized = readySummary.toLowerCase();
    if (normalized === "starting") return "等待就绪中";
    if (normalized === "ready") return "已可用";
    if (normalized === "stopped") return "已停止";
    if (normalized === "exited" || normalized.startsWith("exited:")) return "已退出";
    return readySummary;
  }

  if (item.status === "starting") return "等待就绪中";
  if (item.status === "ready") return "已可用";
  if (item.status === "exited") return "进程已退出";
  return "进程已停止";
}

type ManagedServiceDurationInput = Pick<ManagedServiceSnapshot, "status" | "startedAt" | "exitedAt">;

/** 计算进程执行耗时；运行中按当前时间，终态缺少退出时间时返回 null。 */
export function managedServiceDurationMs(item: ManagedServiceDurationInput, now = Date.now()): number | null {
  const startedAt = Number(item.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
  const terminal = item.status === "exited" || item.status === "stopped";
  const endedAt = terminal ? Number(item.exitedAt) : now;
  if (!Number.isFinite(endedAt) || endedAt <= 0) return null;
  return Math.max(0, endedAt - startedAt);
}

/** 将毫秒耗时格式化为中文可读时长，最多保留两级单位。 */
export function formatManagedServiceDuration(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  if (totalSeconds < 1) return "不到 1 秒";
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  if (minutes > 0) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
  return `${seconds} 秒`;
}

/** 面板文案：运行中显示“已运行”，终态显示“耗时”；无法计算时返回 null。 */
export function managedServiceDurationLabel(item: ManagedServiceDurationInput, now = Date.now()): string | null {
  const ms = managedServiceDurationMs(item, now);
  if (ms === null) return null;
  const text = formatManagedServiceDuration(ms);
  const prefix = item.status === "exited" || item.status === "stopped" ? "耗时" : "已运行";
  return `${prefix}${text.startsWith("不到") ? "" : " "}${text}`;
}

/** 只格式化已知的异常退出信号或退出码。 */
function describeFailedExit(item: ManagedServicePresentationInput): string | null {
  if (item.exitSignal) return `退出信号 ${item.exitSignal}`;
  if (typeof item.exitCode === "number" && item.exitCode !== 0) return `退出码 ${item.exitCode}`;
  return null;
}

/** 刷新时沿用详情打开时的同一次运行，启动失败归档后按请求编号查找。 */
export function findManagedServiceAttempt(items: readonly ManagedServiceSnapshot[], selected: ManagedServiceSnapshot): ManagedServiceSnapshot | null {
  const requestId = selected.startupFailure?.requestId;
  if (requestId) return items.find(item => item.startupFailure?.requestId === requestId) ?? null;
  return items.find(item => item.serviceId === selected.serviceId && item.startedAt === selected.startedAt)
    ?? items.find(item => item.startupFailure && item.displayName === selected.serviceId && item.startedAt === selected.startedAt)
    ?? null;
}

/** 从同一快照计算进程栏计数，只有已退出或已停止的记录计入历史。 */
export function summarizeManagedServices(items: readonly ManagedServicePresentationInput[]) {
  const counts = { ready: 0, starting: 0, history: 0, failed: 0 };
  for (const item of items) {
    if (item.status === "exited" || item.status === "stopped") counts.history++;
    if (isManagedServiceFailure(item)) counts.failed++;
    else if (item.status === "ready") counts.ready++;
    else if (item.status === "starting") counts.starting++;
  }
  return counts;
}
