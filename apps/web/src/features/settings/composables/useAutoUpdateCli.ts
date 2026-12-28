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

let autoUpdateRunning = false;

/** 桌面启动后按设置后台检查并更新已安装 CLI；失败保留日志并等待下次检查重试。 */
async function updateInstalledClis(ctx: ApiRequestContext, workspaceId: string): Promise<void> {
  if (autoUpdateRunning) return;
  autoUpdateRunning = true;
  let attempted = false;
  try {
    const status = await getSoftwareUpdateStatus(ctx, { forceRefresh: true }, workspaceId);
    if (!status.ok) {
      console.error("[CLI_AUTO_UPDATE_STATUS_FAILED]", { code: "CLI_AUTO_UPDATE_STATUS_FAILED", workspaceId, rootCause: status.message });
      return;
    }
    if (!isPrivateInstallMode(status.environment) && status.environment.npmGlobalInstallWritable === false) {
      console.warn("[CLI_AUTO_UPDATE_SKIPPED]", { code: "CLI_AUTO_UPDATE_PRIVILEGE_REQUIRED", workspaceId });
      return;
    }
    for (const item of status.items) {
      if (!item.installed || !item.updateAvailable) continue;
      attempted = true;
      const result = await npmInstall(ctx, { npmPackage: item.npmPackage, network: { mode: "auto", proxyUrl: null } }, workspaceId);
      if (!result.ok) {
        const code = (result as { code?: unknown }).code;
        if (code === "CONFLICT") {
          console.warn("[CLI_AUTO_UPDATE_SKIPPED]", { code: "CLI_AUTO_UPDATE_BUSY", workspaceId, npmPackage: item.npmPackage, rootCause: result.message });
          break;
        }
        console.error("[CLI_AUTO_UPDATE_FAILED]", { code: "CLI_AUTO_UPDATE_FAILED", workspaceId, npmPackage: item.npmPackage, rootCause: result.message });
        continue;
      }
      if (!result.success) {
        console.error("[CLI_AUTO_UPDATE_FAILED]", { code: "CLI_AUTO_UPDATE_FAILED", workspaceId,
          npmPackage: item.npmPackage, rootCause: result.message ?? result.error ?? "unknown" });
      }
    }
  } catch (error) {
    console.error("[CLI_AUTO_UPDATE_FAILED]", { code: "CLI_AUTO_UPDATE_FAILED", workspaceId,
      rootCause: error instanceof Error ? error.message : String(error) });
  } finally {
    autoUpdateRunning = false;
    if (attempted) invalidateSoftwareUpdateSnapshot(workspaceId);
  }
}

/** 桌面本地运行就绪后启动自动更新调度：启动一次、运行期间定时检查、开启开关立即尝试。 */
export function useAutoUpdateCli(): void {
  const config = useConfigStore();
  const { ctx } = useApiContext();
  let started = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;

  /** 仅在桌面本机就绪且允许自动更新时返回目标工作区；空字符串代表本机全局范围。 */
  const resolveTargetWorkspaceId = (): string | null => {
    const workspaceId = String(config.workspaceId ?? "").trim();
    if (!config.isDesktop || !config.localRuntimeReady || isSharedWorkspaceSelectionId(workspaceId)
      || !isCliAutoUpdateEnabled()) return null;
    const targetWorkspaceId = resolveSoftwareUpdateWorkspaceId({
      connected: config.connected, isDesktop: config.isDesktop, localRuntimeReady: config.localRuntimeReady, workspaceId,
      workspaceIsLocal: config.isDesktop && isDesktopWorkspace(config, workspaceId),
    });
    if (config.connected && !targetWorkspaceId) return null;
    return targetWorkspaceId;
  };

  const runNow = (): void => {
    const targetWorkspaceId = resolveTargetWorkspaceId();
    if (targetWorkspaceId === null) return;
    void updateInstalledClis(ctx.value, targetWorkspaceId);
  };

  const clearTimers = (): void => {
    if (startupTimer !== null) { clearTimeout(startupTimer); startupTimer = null; }
    if (intervalTimer !== null) { clearInterval(intervalTimer); intervalTimer = null; }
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
      unsubscribe();
      clearTimers();
    });
  }
}
