<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { message } from "ant-design-vue";
import { ArrowRightOutlined, CheckCircleFilled, CloseCircleFilled, DownloadOutlined, ExportOutlined, InfoCircleOutlined } from "@ant-design/icons-vue";
import { describeUserFacingError, type DesktopUpdateDetails, type DesktopUpdateNotice, type DesktopUpdateProgress, type DesktopUpdateState } from "@codeflowai/shared";

import {
  checkDesktopForUpdates, DesktopUpdateServiceError, getDesktopUpdateCapabilities, getDesktopUpdateDetails,
  getDesktopUpdateState, reportDesktopUpdateError, restartDesktopForUpdate, subscribeDesktopUpdateCheckRequested, subscribeDesktopUpdateProgress,
  takeDesktopUpdateCheckRequest,
} from "../../../services/desktop";
import { formatDesktopCurrentVersion, isDesktopManualUpdate, resolveDesktopUpdateOutcome, type DesktopUpdateOutcome } from "../desktopUpdateLabels";
import { openDesktopDownloadPage } from "../../desktop/desktopDownloadEntry";
import { desktopUpdateCheckRequestTick } from "../desktopUpdateCheckRequest";
import { activeDesktopUpdateNotice, dismissDesktopUpdateNoticeLater, hideDesktopUpdateNotice } from "../desktopUpdateNoticeState";
import { openUpgradeNotes } from "../../../utils/upgradeNotes";
import { formatFileSizeLabel } from "../../../utils/fileMetaPresentation";
import { trackProductEvent } from "../../../analytics/analytics";

defineOptions({ name: "DesktopUpdateCheckModal" });
const router = useRouter();
/** 关闭更新弹窗后打开更新日志；桌面端交给系统浏览器。 */
function openNotes(): void { close(); openUpgradeNotes(router); }

const capabilities = getDesktopUpdateCapabilities();
const open = ref(false);
const checking = ref(false);
const restarting = ref(false);
const restartDelayed = ref(false);
const downloadingInstaller = ref(false);
const installerError = ref("");
const canClose = computed(() => !restarting.value || restartDelayed.value);
const state = ref<DesktopUpdateState | null>(null);
const details = ref<DesktopUpdateDetails | null>(null);
const error = ref("");
const snapshotError = ref("");
const updateProgress = ref<DesktopUpdateProgress>(null);
let unsubscribe: (() => void) | null = null;
let unsubscribeProgress: (() => void) | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollBusy = false;
let run = 0;
let snapshotRead = 0;
let disposed = false;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
/** 记录本次检查的入口，托盘与顶栏共用同一弹框但来源不同。 */
let checkSource: "tray" | "topbar" | "manual" = "manual";

/** 首次快照返回前展示读取占位，避免打开检查弹框时版本区整体缺失。 */
const currentVersion = computed(() => details.value ? formatDesktopCurrentVersion(details.value.current) : "读取中…");
const currentRows = computed(() => [{ label: "当前版本", value: currentVersion.value }]);
/** 只有检测到有效目标后才展示新版本；检查中不显示占位提示，历史失败目标不参与。 */
const targetRows = computed(() => {
  const value = details.value;
  if (!value) return [];
  if (value.combined) return [{ label: "新版本", value: formatDesktopCurrentVersion({ ...value.current,
    shellVersion: value.combined.shellVersion, bundle: value.combined.resource }) }];
  // same/failure/restored 时宿主仍保留目标快照，不能当成待安装的新版本展示。
  const active = (result: string | null | undefined) => result === "prepared" || result === "unknown" && updateInProgress.value;
  const bundle = active(value.bundle.result) ? value.bundle.target : null;
  const shell = active(value.shell.result) ? value.shell.target : null;
  if (!bundle && !shell) return [];
  return [{ label: "新版本", value: formatDesktopCurrentVersion({ ...value.current,
    shellVersion: shell?.version ?? value.current.shellVersion, bundle: bundle ?? value.current.bundle,
  }) }];
});
const versionRows = computed(() => [...currentRows.value, ...targetRows.value]);
const prepared = computed(() => details.value?.combined ? ["prepared", "opened"].includes(details.value.combined.result)
  : details.value?.bundle.result === "prepared" && !!details.value.bundle.target
  || details.value?.shell.result === "prepared" && !!details.value.shell.target);
const updateInProgress = computed(() => checking.value || state.value?.checking || state.value?.operation === "checking"
  || state.value?.operation === "downloading" || state.value?.operation === "updating");
const restartDisabled = computed(() => !prepared.value || !capabilities.restart || updateInProgress.value || restarting.value || !!snapshotError.value
  || !state.value || state.value.stoppingUpdates || state.value.shellOwned || state.value.operation === "exiting");

/** 下载阶段字节百分比；宿主未推送或已离开下载阶段时隐藏。 */
const downloadPercent = computed<number | null>(() => {
  const progress = updateProgress.value;
  if (!updateInProgress.value || !progress || outcome.value.title !== "正在下载更新") return null;
  return Math.min(100, Math.max(0, Math.floor(progress.received * 100 / progress.total)));
});
const downloadSize = computed(() => downloadPercent.value !== null && updateProgress.value
  ? `${formatFileSizeLabel(updateProgress.value.received)} / ${formatFileSizeLabel(updateProgress.value.total)}` : "");

/** macOS 桌面壳不参与自动更新，manual_required 是人工安装提示，不是失败。 */
const isMacDesktop = typeof window !== "undefined" && window.codeflowDesktop?.platform === "darwin";
/** 资源已准备时先重启应用资源，壳的手动安装等重启后再提示。 */
const manualUpdate = computed(() => isDesktopManualUpdate(details.value, isMacDesktop));

/** 读取及操作错误优先，其余展示结论与设置页共用。 */
const outcome = computed<DesktopUpdateOutcome>(() => {
  if (error.value) return { tone: "error", title: "更新未完成", detail: error.value };
  if (snapshotError.value) return { tone: "error", title: "更新状态读取失败", detail: snapshotError.value };
  if (!details.value) {
    if (!updateInProgress.value && !capabilities.details) {
      return { tone: "error", title: "更新结果无法读取", detail: "当前桌面程序不支持读取更新详情，请使用完整安装包更新。" };
    }
  }
  return resolveDesktopUpdateOutcome({ details: details.value, state: state.value, isMacDesktop, checking: checking.value });
});

/** 无更新时在摘要中显示本机版本，更新状态仍来自宿主快照。 */
const presentation = computed<DesktopUpdateOutcome>(() => {
  if (error.value || snapshotError.value) return outcome.value!;
  if (restarting.value && restartDelayed.value) return { tone: "warning", title: "重启更新尚未完成",
    detail: "暂未确认应用已重启。可以关闭此提示，原更新请求仍在处理中，请勿重复启动更新。" };
  if (restarting.value && details.value?.combined) return { tone: "info", title: "正在退出并打开安装包",
    detail: "正在停止后台任务并启动安装程序，应用即将关闭，请稍候。" };
  if (restarting.value) return { tone: "info", title: "正在重启更新", detail: "应用将关闭并重新启动，请稍候。" };
  const result = outcome.value;
  return result.title === "当前已是最新版本" ? { ...result, detail: `当前版本 ${currentVersion.value}` } : result;
});

/** 每种结果只突出一个下一步；准备完成前不提供重启操作。 */
const primaryAction = computed(() => {
  if (restarting.value && restartDelayed.value) return { kind: "close" as const, label: "关闭提示", disabled: false };
  if (restarting.value) return { kind: "restart" as const,
    label: details.value?.combined ? "正在退出…" : "正在重启…", disabled: true };
  if (error.value || snapshotError.value) {
    if (!snapshotError.value && prepared.value && capabilities.restart) return { kind: "restart" as const,
      label: details.value?.combined ? "打开安装包" : "重启并更新", disabled: restartDisabled.value };
    return { kind: "check" as const, label: "重试", disabled: !capabilities.check || checking.value };
  }
  if (updateInProgress.value) return { kind: "close" as const, label: "后台继续", disabled: false };
  if (prepared.value && capabilities.restart) return { kind: "restart" as const,
    label: details.value?.combined?.result === "opened" ? "重新打开安装包" : details.value?.combined ? "打开安装包" : "重启并更新",
    disabled: restartDisabled.value };
  if (manualUpdate.value) return { kind: "download" as const,
    label: downloadingInstaller.value ? "正在下载安装包…" : "下载安装包", disabled: downloadingInstaller.value };
  if (presentation.value.tone === "error") return { kind: "check" as const, label: "重试", disabled: !capabilities.check };
  if (presentation.value.tone === "success" || prepared.value) return { kind: "close" as const, label: "完成", disabled: false };
  return { kind: "check" as const, label: "重新检查", disabled: !capabilities.check };
});

/** 主操作复用现有检查、重启、下载和关闭入口，禁用时不派发。 */
async function performPrimaryAction(): Promise<void> {
  if (primaryAction.value.disabled) return;
  if (primaryAction.value.kind === "restart") await restart();
  else if (primaryAction.value.kind === "check") { checkSource = "manual"; await startCheck(); }
  else if (primaryAction.value.kind === "download") await downloadInstaller();
  else close();
}

/** 桌面壳按当前芯片下载安装包并在完成后打开；旧壳或网页回落到下载页。 */
async function downloadInstaller(): Promise<void> {
  installerError.value = "";
  const bridge = typeof window === "undefined" ? undefined : window.codeflowDesktop;
  if (typeof bridge?.downloadMacInstaller !== "function") {
    close();
    openDesktopDownloadPage();
    return;
  }
  downloadingInstaller.value = true;
  try {
    await bridge.downloadMacInstaller();
    message.success("安装包已下载并打开");
    close();
  } catch (cause) {
    installerError.value = describeUserFacingError(cause, "下载安装包失败，请检查网络后重试。");
    message.error(installerError.value);
    console.error("[desktop_update_installer_download_failed]", {
      code: (cause as { code?: unknown } | null)?.code ?? "DESKTOP_INSTALLER_DOWNLOAD_FAILED",
      rootCause: cause instanceof Error ? cause.message : String(cause),
    });
  } finally {
    downloadingInstaller.value = false;
  }
}

/** 将桥错误映射为可读结论；原始异常正文只进日志，不直接展示 IPC 包装文本。 */
function failureText(cause: unknown): string {
  return describeUserFacingError(cause, "检查更新失败，请稍后重试。");
}

function stopPolling(): void {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

/** 同轮旧读取不停止新轮询；失败或已观察到结束才收口。 */
async function poll(owner: number): Promise<void> {
  if (pollBusy) return;
  pollBusy = true;
  try {
    const loaded = await refreshSnapshots(owner);
    if (owner === run && (snapshotError.value || loaded && !updateInProgress.value)) stopPolling();
  }
  finally { pollBusy = false; }
}

function startPolling(owner: number): void {
  stopPolling();
  pollTimer = setInterval(() => { void poll(owner); }, 800);
}

/** 按轮次与读取序号接收快照；慢轮询不覆盖最终读取，失败只作用于仍有效的读取。 */
async function refreshSnapshots(owner: number): Promise<boolean> {
  if (disposed || owner !== run) return false;
  const read = ++snapshotRead;
  try {
    const [nextState, nextDetails] = await Promise.all([
      capabilities.state ? getDesktopUpdateState() : Promise.resolve(null),
      capabilities.details ? getDesktopUpdateDetails() : Promise.resolve(null),
    ]);
    if (disposed || owner !== run || read !== snapshotRead) return false;
    if (nextState) state.value = nextState;
    if (nextDetails) details.value = nextDetails;
    snapshotError.value = "";
    return true;
  } catch (cause) {
    if (disposed || owner !== run || read !== snapshotRead) return false;
    snapshotError.value = failureText(cause);
    console.error("[desktop_update_check_snapshot_failed]", {
      code: cause instanceof DesktopUpdateServiceError ? cause.code : "DESKTOP_UPDATE_CHECK_SNAPSHOT_FAILED",
      requestId: (cause as { requestId?: unknown } | null)?.requestId ?? null,
      rootCause: cause instanceof Error ? cause.message : String(cause),
    });
    void reportDesktopUpdateError({ phase: "discovery", code: "DESKTOP_UPDATE_CHECK_SNAPSHOT_FAILED",
      message: (cause instanceof Error ? cause.message : String(cause)).slice(0, 1000) });
    return false;
  }
}

/** 从首次快照起防重复；快照失败不派发检查，宿主受理后再补查最终结果。 */
async function startCheck(): Promise<void> {
  if (checking.value || restarting.value || disposed) return;
  const owner = ++run;
  open.value = true;
  error.value = "";
  installerError.value = "";
  updateProgress.value = null;
  checking.value = true;
  trackProductEvent("update_check_start", { entry_source: checkSource });
  let requested = false;
  try {
    if (!await refreshSnapshots(owner)) return;
    if (disposed || owner !== run) return;
    if (!capabilities.check) { error.value = "当前桌面壳不支持检查并准备更新。"; return; }
    if (state.value?.transportConfigured === false) { error.value = "更新源尚未配置，当前无法检查并准备更新。"; return; }
    if (state.value?.stoppingUpdates || state.value?.shellOwned || state.value?.operation === "exiting") {
      error.value = "桌面应用正在停止或交接更新，请稍后重试。";
      return;
    }
    startPolling(owner);
    requested = true;
    await checkDesktopForUpdates();
  } catch (cause) {
    if (!disposed && owner === run) {
      error.value = failureText(cause);
      console.error("[desktop_update_check_failed]", {
        code: cause instanceof DesktopUpdateServiceError ? cause.code : "DESKTOP_UPDATE_CHECK_FAILED",
        requestId: (cause as { requestId?: unknown } | null)?.requestId ?? null,
        rootCause: cause instanceof Error ? cause.message : String(cause),
      });
      // 宿主已用真实 requestId 与阶段记录本次检查失败，页面不重复上报。
    }
  } finally {
    if (!disposed && owner === run) {
      checking.value = false;
      stopPolling();
      if (requested) await refreshSnapshots(owner);
      if (owner === run && open.value && updateInProgress.value && !snapshotError.value) startPolling(owner);
      const failed = Boolean(error.value || snapshotError.value);
      trackProductEvent("update_check_result", {
        entry_source: checkSource,
        status: failed ? "failed" : prepared.value ? "prepared" : "none",
        ...(failed ? { error_code_group: "update_check_failed" } : {}),
      });
    }
  }
}

/** 等待过久只解锁提示，不取消宿主事务；失败后复查状态再允许重试。 */
async function restart(): Promise<void> {
  if (disposed || restartDisabled.value) return;
  const owner = run;
  restarting.value = true;
  restartDelayed.value = false;
  restartTimer = setTimeout(() => { if (!disposed && owner === run) restartDelayed.value = true; }, 60_000);
  error.value = "";
  const combined = Boolean(details.value?.combined);
  try {
    await restartDesktopForUpdate();
    if (combined) await refreshSnapshots(owner);
  }
  catch (cause) {
    if (!disposed && owner === run) {
      if (combined) open.value = true;
      error.value = failureText(cause);
      console.error("[desktop_update_restart_failed]", { code: cause instanceof DesktopUpdateServiceError ? cause.code : "DESKTOP_UPDATE_RESTART_FAILED",
        requestId: details.value?.bundle.result === "prepared" ? details.value.bundle.requestId : details.value?.shell.requestId ?? null, deviceId: state.value?.deviceId ?? null,
        rootCause: cause instanceof DesktopUpdateServiceError ? cause.code : "DESKTOP_HOST_RESTART_FAILED" });
      const message = (cause instanceof Error ? cause.message : String(cause)).slice(0, 1000);
      const shellTarget = details.value?.shell.result === "prepared" ? details.value.shell.target : null;
      const bundleTarget = details.value?.bundle.result === "prepared" ? details.value.bundle.target : null;
      void reportDesktopUpdateError(shellTarget && !bundleTarget
        ? { phase: details.value?.shell.phase ?? "handoff", target: "shell", shellId: shellTarget.shellId,
            code: "DESKTOP_UPDATE_RESTART_FAILED", requestId: details.value?.shell.requestId ?? null, message }
        : { phase: "restart-client", target: "bundle", code: "DESKTOP_UPDATE_RESTART_FAILED",
            requestId: details.value?.bundle.requestId ?? null, releaseId: bundleTarget?.releaseId ?? null, message });
      await refreshSnapshots(owner);
    }
  } finally {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = null;
    restarting.value = false;
    restartDelayed.value = false;
  }
}

function close(): void {
  open.value = false;
  ++run;
  stopPolling();
  checking.value = false;
  updateProgress.value = null;
  installerError.value = "";
}

/** 消费失败必须显示失败并停止，不能继续准备更新。 */
async function consumeCheckRequest(fromEvent = false, source?: "tray" | "topbar" | "manual"): Promise<void> {
  try {
    const pending = await takeDesktopUpdateCheckRequest();
    if ((pending || fromEvent) && !disposed) {
      if (source) checkSource = source;
      await startCheck();
    }
  } catch (cause) {
    if (disposed) return;
    open.value = true;
    error.value = failureText(cause);
    console.error("[desktop_update_check_take_failed]", { code: "DESKTOP_UPDATE_CHECK_TAKE_FAILED", requestId: null,
      rootCause: "DESKTOP_HOST_CHECK_TAKE_FAILED" });
    void reportDesktopUpdateError({ phase: "discovery", code: "DESKTOP_UPDATE_CHECK_TAKE_FAILED",
      message: (cause instanceof Error ? cause.message : String(cause)).slice(0, 1000) });
  }
}

/** 顶栏「应用更新」与托盘检查更新共用同一弹框和检查链路。 */
watch(desktopUpdateCheckRequestTick, () => {
  if (disposed) return;
  checkSource = "topbar";
  void startCheck();
});

/** 打开检查弹框先隐藏提醒避免模态叠加，检查确认已准备后才持久关闭。 */
const pendingNotice = ref<DesktopUpdateNotice | null>(null);
watch(open, value => {
  if (!value) return;
  const notice = activeDesktopUpdateNotice.value;
  hideDesktopUpdateNotice();
  if (!notice) return;
  // 打开时已确认准备完成（上次检查结果）则立即关闭，否则等待本轮检查结果。
  if (prepared.value) dismissDesktopUpdateNoticeLater(notice);
  else pendingNotice.value = notice;
});
watch(prepared, value => {
  if (!value || !pendingNotice.value) return;
  const notice = pendingNotice.value;
  pendingNotice.value = null;
  dismissDesktopUpdateNoticeLater(notice);
});

onMounted(() => {
  unsubscribe = subscribeDesktopUpdateCheckRequested(() => { void consumeCheckRequest(true, "tray"); });
  unsubscribeProgress = subscribeDesktopUpdateProgress(progress => { updateProgress.value = progress; });
  // 托盘可能在渲染器加载前就发出检查请求，启动时按托盘来源消费一次。
  void consumeCheckRequest(false, "tray");
});

onBeforeUnmount(() => {
  disposed = true;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
  ++run;
  stopPolling();
  unsubscribe?.();
  unsubscribe = null;
  unsubscribeProgress?.();
  unsubscribeProgress = null;
});
</script>

<template>
  <a-modal :open="open" title="软件更新" :footer="null" :width="520" centered
    :closable="canClose" :keyboard="canClose" :mask-closable="false"
    :body-style="{ maxHeight: 'calc(100dvh - 160px)', overflowY: 'auto' }" @cancel="close">
    <div class="update-check">
      <section class="update-check__summary" :class="`update-check__summary--${presentation.tone}`" role="status" aria-live="polite">
        <div class="update-check__symbol" aria-hidden="true">
          <a-spin v-if="updateInProgress || restarting" />
          <CheckCircleFilled v-else-if="presentation.tone === 'success'" />
          <CloseCircleFilled v-else-if="presentation.tone === 'error'" />
          <InfoCircleOutlined v-else-if="presentation.tone === 'warning'" />
          <DownloadOutlined v-else />
        </div>
        <div class="update-check__copy">
          <h2>{{ presentation.title }}</h2>
          <p v-if="presentation.detail">{{ presentation.detail }}</p>
        </div>
      </section>
      <section v-if="versionRows.length > 0" class="update-check__versions" aria-label="版本">
        <template v-for="(row, index) in versionRows" :key="row.label">
          <ArrowRightOutlined v-if="index > 0" class="update-check__version-arrow" aria-hidden="true" />
          <div class="update-check__version" :class="{ 'update-check__version--target': index > 0 }">
            <span>{{ row.label }}</span>
            <strong :title="row.value">{{ row.value }}</strong>
          </div>
        </template>
      </section>
      <section v-if="downloadPercent !== null" class="update-check__download" aria-label="下载进度">
        <div class="update-check__download-meta">
          <span>已下载 {{ downloadSize }}</span>
          <strong>{{ downloadPercent }}%</strong>
        </div>
        <a-progress :percent="downloadPercent" :show-info="false" status="active" size="small"
          :stroke-color="'var(--app-accent)'" :trail-color="'var(--app-border)'" />
      </section>
      <p v-if="prepared && !capabilities.restart" class="update-check__hint">当前版本不支持直接重启更新，请退出并重新启动应用。</p>
      <p v-if="installerError" class="update-check__hint update-check__hint--error" role="alert">{{ installerError }}</p>
      <div class="update-check__actions">
        <a-button type="link" :disabled="!canClose" @click="openNotes" data-analytics-event="desktop_update_check_modal_open_notes">
          <template #icon><ExportOutlined /></template>
          更新日志
        </a-button>
        <div class="update-check__action-buttons">
          <a-button v-if="primaryAction.kind !== 'close'" :disabled="!canClose" @click="close" data-analytics-event="desktop_update_check_modal_close">{{ prepared ? '稍后' : '关闭' }}</a-button>
          <a-button v-else-if="!updateInProgress && !restarting && capabilities.check" type="text" @click="startCheck" data-analytics-event="desktop_update_check_modal_start_check">重新检查</a-button>
          <a-button :type="updateInProgress ? 'default' : 'primary'" :loading="(restarting && !restartDelayed) || downloadingInstaller" :disabled="primaryAction.disabled" @click="performPrimaryAction" data-analytics-event="desktop_update_check_modal_perform_primary_action">
            {{ primaryAction.label }}
          </a-button>
        </div>
      </div>
    </div>
  </a-modal>
</template>

<style scoped>
.update-check { display: grid; gap: 24px; padding-top: 12px; color: var(--app-text); }
.update-check__summary { display: flex; align-items: flex-start; gap: 16px; }
.update-check__symbol { display: grid; place-items: center; flex: 0 0 44px; height: 44px; border-radius: 14px; background: color-mix(in srgb, var(--app-accent) 10%, transparent); color: var(--app-accent); font-size: 23px; }
.update-check__summary--success .update-check__symbol { color: var(--app-success); background: color-mix(in srgb, var(--app-success) 10%, transparent); }
.update-check__summary--error .update-check__symbol { color: var(--app-danger); background: color-mix(in srgb, var(--app-danger) 10%, transparent); }
.update-check__summary--warning .update-check__symbol { color: var(--app-warning); background: color-mix(in srgb, var(--app-warning) 10%, transparent); }
.update-check__copy { min-width: 0; }
.update-check__copy h2 { margin: 0 0 8px; color: var(--app-text); font-size: 20px; font-weight: 600; line-height: 1.4; }
.update-check__copy p, .update-check__hint { margin: 0; color: var(--app-muted); font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; }
.update-check__hint--error { color: var(--app-danger); }
.update-check__versions { display: flex; align-items: center; gap: 20px; padding: 18px 20px; border: 1px solid var(--app-border); border-radius: 12px; background: var(--app-bg); }
.update-check__version { display: grid; flex: 1; gap: 6px; min-width: 0; }
.update-check__version span { color: var(--app-muted); font-size: 12px; }
.update-check__version strong { color: var(--app-text); font-size: 18px; font-weight: 500; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.update-check__version--target strong { color: var(--app-accent); font-weight: 600; }
.update-check__version-arrow { flex: 0 0 auto; color: var(--app-muted); font-size: 16px; }
.update-check__download { display: grid; gap: 4px; }
.update-check__download-meta { display: flex; justify-content: space-between; gap: 12px; color: var(--app-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.update-check__download-meta strong { color: var(--app-accent); font-weight: 600; }
.update-check__actions { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 18px; border-top: 1px solid var(--app-border); }
.update-check__action-buttons { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
@media (max-width: 480px) {
  .update-check__versions { gap: 12px; padding: 16px; }
  .update-check__version strong { font-size: 16px; }
  .update-check__actions { align-items: flex-start; gap: 8px; }
}
</style>
