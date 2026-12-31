import { getCurrentScope, onScopeDispose, watch } from "vue";
import type { ApiRequestContext } from "../../../api/request";

import { getSoftwareUpdateStatus, npmInstall } from "../../../api/software";
import { useApiContext } from "../../../composables/useApiContext";
import { useConfigStore } from "../../../store/config";
import { isSharedWorkspaceSelectionId } from "../../../utils/workspaceId";
import { isCliAutoUpdateEnabled, subscribeCliAutoUpdate } from "../cliAutoUpdate";
import { isPrivateInstallMode } from "../softwareInstallPresentation";
import { resolveSoftwareUpdateWorkspaceId } from "../softwareUpdateScope";
import { isDesktopWorkspace } from "../../../services/desktop";
import { invalidateSoftwareUpdateSnapshot } from "../components/softwareUpdateCache";

/** 启动后延迟执行一次；应用持续运行时按固定间隔再次检查并更新。 */
export const CLI_AUTO_UPDATE_STARTUP_DELAY_MS = 1_500;
export const CLI_AUTO_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CLI_BUSY_RETRY_MS = 60_000;

let autoUpdateRunning = false;

/** 每个安装入口前复查调度授权；已派发的安装由 Client 完整收尾。 */
async function updateInstalledClis(ctx: ApiRequestContext, workspaceId: string, canContinue: () => boolean): Promise<boolean> {
  if (autoUpdateRunning) return true;
  autoUpdateRunning = true;
  let attempted = false;
  try {
    const status = await getSoftwareUpdateStatus(ctx, { forceRefresh: true }, workspaceId);
    if (!canContinue()) return false;
    if (!status.ok) {
      if (status.code === "CLI_UPDATE_BUSY") return true;
      console.error("[CLI_AUTO_UPDATE_STATUS_FAILED]", { code: "CLI_AUTO_UPDATE_STATUS_FAILED", workspaceId, rootCause: status.message });
      return false;
    }
    if (!isPrivateInstallMode(status.environment)) return false;
    for (const item of status.items) {
      if (!canContinue()) break;
      if (!item.installed || !item.updateAvailable) continue;
      attempted = true;
      const result = await npmInstall(ctx, { npmPackage: item.npmPackage, network: { mode: "auto", proxyUrl: null }, trigger: "automatic" }, workspaceId);
      if (!result.ok) {
        const code = (result as { code?: unknown }).code;
        if (code === "CLI_UPDATE_BUSY" || code === "CONFLICT") {
          console.warn("[CLI_AUTO_UPDATE_SKIPPED]", { code: "CLI_AUTO_UPDATE_BUSY", workspaceId, npmPackage: item.npmPackage, rootCause: result.message });
          return true;
        }
        console.error("[CLI_AUTO_UPDATE_FAILED]", { code: "CLI_AUTO_UPDATE_FAILED", workspaceId, npmPackage: item.npmPackage, rootCause: result.message });
        break;
      }
      if (!result.success) {
        console.error("[CLI_AUTO_UPDATE_FAILED]", { code: "CLI_AUTO_UPDATE_FAILED", workspaceId,
          npmPackage: item.npmPackage, rootCause: result.message ?? result.error ?? "unknown" });
        break;
      }
    }
  } catch (error) {
    console.error("[CLI_AUTO_UPDATE_FAILED]", { code: "CLI_AUTO_UPDATE_FAILED", workspaceId,
      rootCause: error instanceof Error ? error.message : String(error) });
  } finally {
    autoUpdateRunning = false;
    if (attempted) invalidateSoftwareUpdateSnapshot(workspaceId);
  }
  return false;
}

/** 桌面本地运行就绪后启动自动更新调度：启动一次、运行期间定时检查、开启开关立即尝试。 */
export function useAutoUpdateCli(): void {
  const config = useConfigStore();
  const { ctx } = useApiContext();
  let started = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let generation = 0;

  /** 仅在桌面本机就绪且允许自动更新时返回目标工作区；空字符串代表本机全局范围。 */
  const resolveTargetWorkspaceId = (): string | null => {
    const workspaceId = String(config.workspaceId ?? "").trim();
    if (disposed || !config.isDesktop || !config.localRuntimeReady || isSharedWorkspaceSelectionId(workspaceId)
      || !isCliAutoUpdateEnabled()) return null;
    const targetWorkspaceId = resolveSoftwareUpdateWorkspaceId({
      connected: config.connected, isDesktop: config.isDesktop, localRuntimeReady: config.localRuntimeReady, workspaceId,
      workspaceIsLocal: config.isDesktop && isDesktopWorkspace(config, workspaceId),
    });
    if (config.connected && !targetWorkspaceId) return null;
    return targetWorkspaceId;
  };

  /** 繁忙时延后检查，届时重新校验本机可用性和开关。 */
  const runNow = (): void => {
    const targetWorkspaceId = resolveTargetWorkspaceId();
    if (targetWorkspaceId === null) return;
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
    const currentGeneration = generation;
    const canContinue = () => generation === currentGeneration && resolveTargetWorkspaceId() === targetWorkspaceId;
    void updateInstalledClis(ctx.value, targetWorkspaceId, canContinue).then(retry => {
      if (retry && canContinue() && retryTimer === null) retryTimer = setTimeout(runNow, CLI_BUSY_RETRY_MS);
    });
  };

  const clearTimers = (): void => {
    generation++;
    if (startupTimer !== null) { clearTimeout(startupTimer); startupTimer = null; }
    if (intervalTimer !== null) { clearInterval(intervalTimer); intervalTimer = null; }
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
    started = false;
  };

  const startInterval = (): void => {
    if (!started) {
      started = true;
      intervalTimer = setInterval(runNow, CLI_AUTO_UPDATE_INTERVAL_MS);
    }
  };

  const syncSchedule = (): void => {
    if (resolveTargetWorkspaceId() === null) {
      clearTimers();
      return;
    }
    if (started) return;
    started = true;
    startupTimer = setTimeout(() => {
      startupTimer = null;
      runNow();
    }, CLI_AUTO_UPDATE_STARTUP_DELAY_MS);
    intervalTimer = setInterval(runNow, CLI_AUTO_UPDATE_INTERVAL_MS);
  };

  watch(
    () => [config.isDesktop, config.localRuntimeReady, config.connected, config.workspaceId] as const,
    syncSchedule,
    { immediate: true },
  );

  const unsubscribe = subscribeCliAutoUpdate((enabled) => {
    if (!enabled) {
      clearTimers();
      return;
    }
    if (resolveTargetWorkspaceId() === null) return;
    if (startupTimer !== null) { clearTimeout(startupTimer); startupTimer = null; }
    startInterval();
    runNow();
  });

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true;
      unsubscribe();
      clearTimers();
    });
  }
}
