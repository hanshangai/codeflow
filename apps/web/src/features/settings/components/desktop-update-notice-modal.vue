<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { message } from "ant-design-vue";
import { describeUserFacingError, type DesktopUpdateNotice } from "@codeflowai/shared";

import {
  DesktopUpdateServiceError,
  dismissDesktopUpdateNotice,
  getDesktopUpdateCapabilities,
  getDesktopUpdateNotice,
  reportDesktopUpdateError,
  restartDesktopForUpdate,
  subscribeDesktopUpdateNotice,
} from "../../../services/desktop";
import { openDesktopDownloadPage } from "../../desktop/desktopDownloadEntry";
import { trackProductEvent } from "../../../analytics/analytics";
import { activeDesktopUpdateNotice, hideDesktopUpdateNotice, showDesktopUpdateNotice } from "../desktopUpdateNoticeState";

defineOptions({ name: "DesktopUpdateNoticeModal" });

const capabilities = getDesktopUpdateCapabilities();
const notice = activeDesktopUpdateNotice;
const suppressSession = ref(false);
const restarting = ref(false);
const restartDelayed = ref(false);
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribe: (() => void) | null = null;
let disposed = false;

const open = computed(() => notice.value !== null);

/** 提醒相关失败保留固定代码、版本与真实原因，便于客户端日志检索。 */
function report(action: string, error: unknown, releaseId: string | null, shellOnly = false): void {
  const code = error instanceof DesktopUpdateServiceError ? error.code : "DESKTOP_UPDATE_NOTICE_FAILED";
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  console.error(`[desktop_update_notice_${action}]`, { code, releaseId, message });
  const shellRestart = action === "restart_failed" && shellOnly;
  void reportDesktopUpdateError({
    phase: shellRestart ? "handoff" : action === "restart_failed" ? "restart-client" : "discovery",
    code, message, ...(shellRestart ? { target: "shell" as const } : { releaseId }),
  });
}

/** 按提醒类型区分安装包、壳与资源候选，不上报版本号。 */
function noticeKind(value: DesktopUpdateNotice): string {
  return value.shellOnly ? "shell" : value.combinedInstaller ? "combined" : "resource";
}

/** 推送与补查共用同一状态；只有版本变化才重置“本次不再提醒”，外部隐藏也不影响。 */
let lastNoticeReleaseId: string | null = null;
function applyNotice(value: DesktopUpdateNotice): void {
  if (disposed) return;
  const isNewNotice = lastNoticeReleaseId !== value.releaseId;
  if (lastNoticeReleaseId !== null && isNewNotice) suppressSession.value = false;
  lastNoticeReleaseId = value.releaseId;
  showDesktopUpdateNotice(value);
  if (isNewNotice) trackProductEvent("update_notice_shown", { kind: noticeKind(value) });
}

/** 勾选复选框时，稍后与关闭都按本次运行抑制处理；退出进行中且未超时不允许关闭。 */
async function close(action: "later" | "session"): Promise<void> {
  if (restarting.value && !restartDelayed.value) return;
  const current = notice.value;
  const effective = action === "session" || suppressSession.value ? "session" : "later";
  if (current) trackProductEvent("update_notice_action", { action: effective === "session" ? "later_session" : "later" });
  suppressSession.value = false;
  hideDesktopUpdateNotice();
  if (!current) return;
  try { await dismissDesktopUpdateNotice(effective); }
  catch (error) {
    report("dismiss_failed", error, current.releaseId);
    message.error("提醒状态保存失败，下次启动可能再次提示。");
  }
}

/** 用户确认后打开已校验的完整包，独立更新沿用重启入口。 */
async function updateNow(): Promise<void> {
  if (!notice.value || restarting.value) return;
  const current = notice.value;
  const combined = current.combinedInstaller === true;
  const action = combined ? "open_installer" : "restart";
  trackProductEvent("update_notice_action", { action, status: "start" });
  // 组合包打开前要停止会话并等待 Client 退出；保持弹框可见，避免主窗口长时间无反馈。
  restarting.value = true;
  restartDelayed.value = false;
  restartTimer = setTimeout(() => { restartTimer = null; restartDelayed.value = true; }, 60_000);
  try {
    await restartDesktopForUpdate();
    if (combined) hideDesktopUpdateNotice();
    trackProductEvent("update_notice_action", { action, status: "success" });
  }
  catch (error) {
    if (combined && !disposed && (!notice.value || notice.value === current)) {
      // Electron 通过错误消息传递机器码；已失效的包回到检查更新入口。
      const reason = error instanceof Error ? error.message : typeof error === "string" ? error : "";
      if (/\b(?:DESKTOP_INSTALLER_VERIFY_FAILED|DESKTOP_COMBINED_INSTALLER_CHANGED|DESKTOP_UPDATE_NOT_PREPARED)\b/u.test(reason)) hideDesktopUpdateNotice();
      else showDesktopUpdateNotice(current);
    }
    report("restart_failed", error, current.releaseId, current.shellOnly === true);
    message.error(describeUserFacingError(error, combined ? "打开安装包失败，请重新检查更新。" : "重启更新失败，请稍后重试。"));
    trackProductEvent("update_notice_action", { action, status: "failed", error_code_group: "update_failed" });
  } finally {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    restartDelayed.value = false;
    restarting.value = false;
  }
}

/** macOS 壳按当前芯片下载安装包并打开；旧壳回落到下载页，勾选复选框同样生效。 */
async function downloadInstaller(): Promise<void> {
  const current = notice.value;
  const effective = suppressSession.value ? "session" : "later";
  suppressSession.value = false;
  hideDesktopUpdateNotice();
  if (!current) return;
  trackProductEvent("update_notice_action", { action: "download_installer", status: "start" });
  void dismissDesktopUpdateNotice(effective).catch(error => report("dismiss_failed", error, current.releaseId));
  const bridge = typeof window === "undefined" ? undefined : window.codeflowDesktop;
  if (typeof bridge?.downloadMacInstaller !== "function") {
    trackProductEvent("update_notice_action", { action: "download_installer", status: "fallback" });
    openDesktopDownloadPage();
    return;
  }
  message.loading({ content: "正在下载安装包，完成后会自动打开…", key: "mac-installer-download", duration: 0 });
  try {
    await bridge.downloadMacInstaller();
    message.success({ content: "安装包已下载并打开", key: "mac-installer-download", duration: 2 });
    trackProductEvent("update_notice_action", { action: "download_installer", status: "success" });
  } catch (error) {
    message.error({ content: describeUserFacingError(error, "下载安装包失败，请检查网络后重试。"), key: "mac-installer-download", duration: 4 });
    console.error("[desktop_update_notice_installer_failed]", {
      code: (error as { code?: unknown } | null)?.code ?? "DESKTOP_INSTALLER_DOWNLOAD_FAILED",
      rootCause: error instanceof Error ? error.message : String(error),
    });
    trackProductEvent("update_notice_action", { action: "download_installer", status: "failed", error_code_group: "download_failed" });
  }
}

onMounted(() => {
  if (!capabilities.notice) return;
  unsubscribe = subscribeDesktopUpdateNotice(applyNotice);
  void getDesktopUpdateNotice()
    .then(value => { if (value) applyNotice(value); })
    .catch(error => report("load_failed", error, activeDesktopUpdateNotice.value?.releaseId ?? null));
});

onBeforeUnmount(() => {
  disposed = true;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  unsubscribe?.();
  unsubscribe = null;
});
</script>

<template>
  <a-modal
    :open="open"
    :title="notice?.shellOnly ? '发现新版本（需手动安装）' : '发现新版本'"
    :footer="null"
    :width="440"
    centered
    :mask-closable="false"
    :closable="!restarting || restartDelayed"
    :keyboard="!restarting || restartDelayed"
    @cancel="close('later')"
  >
    <div class="update-notice">
      <p class="update-notice__lead">
        新版本 <strong>{{ notice?.version }}</strong>
        {{ notice?.combinedInstaller ? "的完整安装包已下载，打开后按提示完成更新。" : notice?.shellOnly ? "已下载完成，请下载安装包手动安装。" : "已下载完成，重启应用后生效。" }}
      </p>
      <p v-if="notice?.currentVersion" class="update-notice__meta">当前版本 <strong>{{ notice.currentVersion }}</strong></p>
      <p v-if="restartDelayed" class="update-notice__status update-notice__status--warning" role="status" aria-live="polite">
        退出尚未完成。可以关闭此提示，更新请求仍在处理中，请勿重复启动更新。
      </p>
      <a-checkbox v-if="!restarting" v-model:checked="suppressSession">本次不再提醒</a-checkbox>
      <div class="update-notice__actions">
        <a-button :disabled="restarting && !restartDelayed" @click="close('later')" data-analytics-event="desktop_update_notice_modal_close_later">稍后提醒</a-button>
        <a-button v-if="notice?.shellOnly" type="primary" @click="downloadInstaller" data-analytics-event="desktop_update_notice_modal_download_installer">下载安装包</a-button>
        <a-button v-else type="primary" :loading="restarting" @click="updateNow" data-analytics-event="desktop_update_notice_modal_update_now">{{ restarting ? (notice?.combinedInstaller ? '正在退出…' : '正在应用更新…') : notice?.combinedInstaller ? '打开安装包' : '立即更新' }}</a-button>
      </div>
    </div>
  </a-modal>
</template>

<style scoped>
.update-notice { display: grid; gap: 12px; }
.update-notice__lead { margin: 0; color: var(--app-text, #1f2937); font-size: 14px; line-height: 1.6; }
.update-notice__meta { margin: 0; color: var(--app-muted, #8b95a7); font-size: 12px; }
.update-notice__status { margin: 0; color: var(--app-accent, #1677ff); font-size: 13px; line-height: 1.6; }
.update-notice__status--warning { color: var(--app-warning, #d48806); }
.update-notice__actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
