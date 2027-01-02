<script setup lang="ts">
import { computed, inject, ref, watch } from "vue";
import { message } from "ant-design-vue";
import { getActiveEngineModelProviders, type EngineType, type ThreadGroupId, type WorkspaceId } from "@codeflowai/shared";

import { getSoftwareUpdateStatus, installAntigravityCli, installDshCli, npmInstall } from "../../../api/software";
import { isApiResultError, isCancelledRequestError } from "../../../api/request";
import { useApiContext } from "../../../composables/useApiContext";
import { isDesktopWorkspace } from "../../../services/desktop";
import { useConfigStore } from "../../../store/config";
import { useEngineStore } from "../../../store/engine";
import { useWorkspacesStore } from "../../../store/workspaces";
import { ENGINE_LABELS, isEngineCliConfirmedMissing } from "../../../utils/engineAvailability";
import { isSharedWorkspaceSelectionId } from "../../../utils/workspaceId";
import { APP_MODALS_KEY } from "../../../services/appModals";
import { setCliAutoUpdateEnabled } from "../../settings/cliAutoUpdate";
import { invalidateSoftwareUpdateSnapshot } from "../../settings/components/softwareUpdateCache";
import { canLoadSoftwareUpdateStatus, resolveSoftwareUpdateWorkspaceId } from "../../settings/softwareUpdateScope";

defineOptions({ name: "CreateThreadModal" });

const UNGROUPED_GROUP_VALUE = "__ungrouped";

type ThreadGroupOption = {
  label: string;
  value: string;
};

type Props = {
  open: boolean;
  creating: boolean;
  defaultEngine?: EngineType;
  defaultGroupId?: ThreadGroupId | null;
  groupOptions?: ThreadGroupOption[];
  showGroupSelect?: boolean;
  modalTitle?: string;
  titleLabel?: string;
  titlePlaceholder?: string;
  disabledEngines?: Partial<Record<EngineType, string>>;
  /** 非阻断提示（如缺少可用 Key/未登录），保留选择并引导去模型配置，完成配置前仍禁用创建。 */
  engineHints?: Partial<Record<EngineType, string>>;
  surface?: "default" | "h5";
};

const props = withDefaults(defineProps<Props>(), {
  surface: "default",
});
const emit = defineEmits<{
  (e: "update:open", v: boolean): void;
  (e: "confirm", payload: { engine: EngineType; title: string; groupId?: ThreadGroupId | null }): void;
}>();

const ENGINE_CREATE_ORDER: EngineType[] = ["claude", "codex", "antigravity", "dsh"];

const { ctx } = useApiContext();
const appModals = inject(APP_MODALS_KEY, null);
const config = useConfigStore();
const engines = useEngineStore();
const workspaces = useWorkspacesStore();
const engine = ref<EngineType>("claude");
const title = ref("");
const selectedGroupValue = ref<string>(UNGROUPED_GROUP_VALUE);
const engineTouched = ref(false);
const groupTouched = ref(false);
const installingEngineCli = ref(false);
const engineCliInstallError = ref<string | null>(null);
const selectedEngineDisabledReason = computed(() => getEngineDisabledReason(engine.value));
const selectedEngineHint = computed(() => props.engineHints?.[engine.value] ?? null);
const workspaceId = computed(() => String(config.workspaceId ?? "").trim());
const isSharedWorkspace = computed(() => isSharedWorkspaceSelectionId(workspaceId.value));
const selectedEngineLabel = computed(() => ENGINE_LABELS[engine.value]);
const selectedEngineStatus = computed(() => engines.byTypeForWorkspace(workspaceId.value).get(engine.value) ?? null);
const selectedEngineCliMissing = computed(() => isEngineCliConfirmedMissing(selectedEngineStatus.value));
/** 仅在提示确为 Key/原生登录未配置时展示模型配置入口，避免误导到中转凭据或状态读取错误。 */
const KEY_CONFIG_HINT_PATTERN = /未检测到已启用的|原生登录不可用|已维护 Key 但未启用|未启用.*(?:模型配置|模型设置)|(?:模型配置|模型设置).*Key/u;
/** 原生登录读取/解析失败属于诊断异常，保留原始原因而不是简化为“未登录”。 */
const KEY_CONFIG_HINT_DIAGNOSTIC_PATTERN = /读取.*失败|不是有效\s*JSON|顶层不是对象|Keychain.*失败|ETIMEDOUT|spawnSync/u;
const canOpenModelSettings = computed(() => {
  if (!isSharedWorkspace.value) return true;
  const workspace = workspaces.byId.get(workspaceId.value as WorkspaceId) ?? null;
  return workspace?.shared?.isHostOwner === true && workspace?.capabilities?.canMaintainAssets === true;
});
const selectedEngineKeyMissing = computed(() => {
  if (selectedEngineDisabledReason.value) return false;
  const reason = selectedEngineHint.value ?? "";
  return Boolean(selectedEngineStatus.value?.installed && !selectedEngineCliMissing.value && reason
    && KEY_CONFIG_HINT_PATTERN.test(reason) && !KEY_CONFIG_HINT_DIAGNOSTIC_PATTERN.test(reason));
});
const selectedEngineWarning = computed(() => selectedEngineDisabledReason.value ?? selectedEngineHint.value ?? null);
/** 凭据缺失时用简短文案提示，避免在弹窗内重复展示后端诊断原文。 */
const selectedEngineWarningMessage = computed(() => {
  if (selectedEngineDisabledReason.value) return selectedEngineDisabledReason.value;
  const hint = selectedEngineHint.value;
  if (!hint) return null;
  if (!selectedEngineKeyMissing.value) return hint;
  if (/已维护 Key 但未启用/u.test(hint)) return `${selectedEngineLabel.value} Key 已添加但尚未启用`;
  if (engine.value === "antigravity") return "尚未登录 Google 账号，也未启用 Gemini Key";
  if (engine.value === "codex") return "尚未登录 ChatGPT 账号，也未启用 OpenAI Key";
  if (engine.value === "dsh") return "尚未启用 DeepSeek Key 或内置中转";
  return "尚未登录 Claude 账号，也未启用 Anthropic Key";
});
const softwareUpdateScope = computed(() => {
  const id = workspaceId.value;
  return {
    connected: config.connected,
    isDesktop: config.isDesktop,
    localRuntimeReady: config.localRuntimeReady,
    workspaceId: id,
    workspaceIsLocal: isDesktopWorkspace(config, id),
  };
});
const canInstallEngineCli = computed(() =>
  !isSharedWorkspace.value && canLoadSoftwareUpdateStatus(softwareUpdateScope.value));
const engineCliInstallUnavailableText = computed(() =>
  isSharedWorkspace.value ? "请联系 Host 管理员安装" : "本机 Client 未就绪，暂无法安装");
/** 供应商展示名保持简短；新增供应商回退到目录中的正式名称。 */
const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  anthropic: "Anthropic Claude",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  zai: "GLM",
  openai: "OpenAI GPT",
  gemini: "Google Gemini",
};
const ENGINE_PROVIDER_ORDER = ["anthropic", "deepseek", "zai", "qwen", "openai", "gemini"];
const engineProviderLabels = computed<string[]>(() =>
  getActiveEngineModelProviders(engine.value)
    .sort((left, right) => {
      const leftIndex = ENGINE_PROVIDER_ORDER.indexOf(left.providerId);
      const rightIndex = ENGINE_PROVIDER_ORDER.indexOf(right.providerId);
      return (leftIndex === -1 ? ENGINE_PROVIDER_ORDER.length : leftIndex)
        - (rightIndex === -1 ? ENGINE_PROVIDER_ORDER.length : rightIndex);
    })
    .map(provider => PROVIDER_DISPLAY_NAMES[provider.providerId] ?? provider.providerLabel),
);
const groupSelectOptions = computed<ThreadGroupOption[]>(() => {
  return props.groupOptions?.length ? props.groupOptions : [{ label: "未分组", value: UNGROUPED_GROUP_VALUE }];
});

watch(
  () => props.open,
  (v) => {
    if (!v) return;
    engine.value = resolveInitialEngine(props.defaultEngine ?? "claude");
    engineTouched.value = false;
    selectedGroupValue.value = resolveInitialGroupValue(props.defaultGroupId ?? null);
    groupTouched.value = false;
    title.value = "";
    engineCliInstallError.value = null;
  },
  { immediate: true },
);

watch(engine, () => {
  engineCliInstallError.value = null;
});

watch(
  () => [props.defaultEngine, props.disabledEngines, props.engineHints] as const,
  () => {
    if (!props.open || engineTouched.value || !selectedEngineWarning.value) return;
    engine.value = resolveInitialEngine(engine.value);
  },
  { deep: true },
);

watch(
  () => [props.defaultGroupId, props.groupOptions, props.showGroupSelect] as const,
  () => {
    if (!props.open || !props.showGroupSelect || groupTouched.value) return;
    selectedGroupValue.value = resolveInitialGroupValue(props.defaultGroupId ?? null);
  },
  { deep: true },
);

/** 校验标题后提交创建参数，保持不同入口可复用同一个弹框。 */
const onOk = () => {
  if (props.creating || installingEngineCli.value) return;
  if (selectedEngineWarning.value) {
    message.warning(selectedEngineWarningMessage.value ?? selectedEngineWarning.value);
    return;
  }
  const trimmed = title.value.trim();
  if (!trimmed) {
    message.error(`请输入${props.titleLabel || "会话名称"}`);
    return;
  }
  const payload: { engine: EngineType; title: string; groupId?: ThreadGroupId | null } = { engine: engine.value, title: trimmed };
  if (props.showGroupSelect) payload.groupId = selectedGroupValue.value === UNGROUPED_GROUP_VALUE ? null : (selectedGroupValue.value as ThreadGroupId);
  emit("confirm", payload);
};
/** 创建中不允许关闭，避免失败后丢失用户已输入的标题和引擎选择。 */
const onCancel = () => {
  if (props.creating) return;
  emit("update:open", false);
};

/** 关闭新建弹窗并打开模型配置，方便用户补充或启用引擎 Key。 */
function openModelSettings(): void {
  if (props.creating || !appModals || !canOpenModelSettings.value) return;
  emit("update:open", false);
  appModals.openSettings("engine-keys");
}

/** 用户手动选择引擎后不再被异步凭据刷新自动切走。 */
function markEngineTouched(): void {
  engineTouched.value = true;
}

/** 读取指定引擎禁用原因；空值表示可选。 */
function getEngineDisabledReason(value: EngineType): string | null {
  return props.disabledEngines?.[value] ?? null;
}

/** 读取指定引擎对初始选择的阻断原因：硬禁用或凭据/登录提示都优先避开。 */
function getEngineUnavailableReason(value: EngineType): string | null {
  return getEngineDisabledReason(value) ?? props.engineHints?.[value] ?? null;
}

/** 弹框打开时优先选择可用引擎，避免默认值落在禁用或缺少凭据的引擎上。 */
function resolveInitialEngine(preferred: EngineType): EngineType {
  if (!getEngineUnavailableReason(preferred)) return preferred;
  return ENGINE_CREATE_ORDER.find((item) => !getEngineUnavailableReason(item)) ?? preferred;
}

/** 弹框打开时按调用方默认分组落位；选项异步加载时仍保留默认值。 */
function resolveInitialGroupValue(defaultGroupId: ThreadGroupId | null): string {
  const value = String(defaultGroupId ?? "").trim();
  if (value) return value;
  return UNGROUPED_GROUP_VALUE;
}

/** 标记用户已手动选择分组，避免后续异步刷新覆盖选择。 */
function markGroupTouched(): void {
  groupTouched.value = true;
}

/** 在新建会话前安装所选引擎 CLI；成功后刷新引擎状态并确保后台自动更新保持开启。 */
async function installSelectedEngineCli(): Promise<void> {
  const engineId = engine.value;
  if (installingEngineCli.value) return;
  if (isSharedWorkspace.value) {
    message.warning("共享工作区不支持本机 CLI 安装，请联系 Host 管理员处理");
    return;
  }
  const scope = softwareUpdateScope.value;
  if (!canLoadSoftwareUpdateStatus(scope)) {
    message.warning("本机 Client 未就绪，暂时无法安装 CLI");
    return;
  }
  const requestWorkspaceId = workspaceId.value;
  const targetWorkspaceId = resolveSoftwareUpdateWorkspaceId(scope);
  const label = ENGINE_LABELS[engineId];
  const requestCtx = { ...ctx.value };
  const network = { mode: "auto" as const, proxyUrl: null };
  installingEngineCli.value = true;
  engineCliInstallError.value = null;
  try {
    let installMessage: string;
    if (engineId === "antigravity") {
      const result = await installAntigravityCli(requestCtx, { network, trigger: "conversation" }, targetWorkspaceId);
      if (!result.ok) throw new Error(result.message || "Antigravity CLI 安装失败");
      if (!result.success) throw new Error(result.error || "Antigravity CLI 安装失败");
      invalidateSoftwareUpdateSnapshot(targetWorkspaceId);
      installMessage = result.noUpgradeNeeded
        ? (result.message ?? "Antigravity CLI 已安装，无需重复安装")
        : (result.message ?? "Antigravity CLI 安装完成");
    } else if (engineId === "dsh") {
      const result = await installDshCli(requestCtx, { network, trigger: "conversation" }, targetWorkspaceId);
      if (!result.ok) throw new Error(result.message || "DSH CLI 安装失败");
      if (!result.success) throw new Error(result.error || "DSH CLI 安装失败");
      invalidateSoftwareUpdateSnapshot(targetWorkspaceId);
      installMessage = result.noUpgradeNeeded
        ? (result.message ?? "DSH CLI 已安装，无需重复安装")
        : (result.message ?? "DSH CLI 安装完成");
    } else {
      const status = await getSoftwareUpdateStatus(requestCtx, { network, forceRefresh: true }, targetWorkspaceId);
      if (!status.ok) throw new Error(status.message || `无法读取 ${label} CLI 状态`);
      const item = status.items.find(entry => entry.engineType === engineId);
      if (!item) throw new Error(status.updatingEngineTypes?.includes(engineId)
        ? `${label} CLI 正在安装或更新，请完成后重试`
        : `未找到 ${label} CLI 安装信息`);
      const result = await npmInstall(requestCtx, { npmPackage: item.npmPackage, network, trigger: "conversation" }, targetWorkspaceId);
      if (!result.ok) throw new Error(result.message || `${label} CLI 安装失败`);
      if (!result.success) {
        if (result.requiresPrivilege) {
          engineCliInstallError.value = `${label} CLI 需要管理员权限，请在终端执行 sudo npm install -g ${item.npmPackage} --include=optional --no-audit --no-fund 后重试`;
          return;
        }
        throw new Error(`${label} CLI 安装失败：${result.error || "未知错误"}`);
      }
      setCliAutoUpdateEnabled(true);
      invalidateSoftwareUpdateSnapshot(targetWorkspaceId);
      installMessage = result.noUpgradeNeeded
        ? (result.message ?? `${label} CLI 已安装，无需重复安装`)
        : `${label} CLI 安装完成，后续将自动更新`;
    }
    message.success(installMessage);
    if (workspaceId.value !== requestWorkspaceId) return;
    try {
      await engines.refresh(requestCtx, requestWorkspaceId || targetWorkspaceId);
    } catch (refreshError) {
      if (isCancelledRequestError(refreshError)) return;
      const details = isApiResultError(refreshError) ? refreshError.details as { requestId?: unknown } | undefined : undefined;
      console.error("[create-thread-modal.cli-install.refresh.failed]", {
        code: "ENGINE_STATUS_REFRESH_FAILED",
        requestId: typeof details?.requestId === "string" ? details.requestId : null,
        workspaceId: requestWorkspaceId,
        engineType: engineId,
        rootCause: refreshError instanceof Error ? refreshError.message : String(refreshError),
      });
      message.warning(`${label} CLI 已安装，但引擎状态刷新失败，请稍后重试`);
    }
  } catch (error) {
    if (isCancelledRequestError(error)) return;
    const details = isApiResultError(error) ? error.details as { requestId?: unknown } | undefined : undefined;
    console.error("[create-thread-modal.cli-install.failed]", {
      code: "ENGINE_CLI_INSTALL_FAILED",
      requestId: typeof details?.requestId === "string" ? details.requestId : null,
      workspaceId: requestWorkspaceId,
      engineType: engineId,
      rootCause: error instanceof Error ? error.message : String(error),
    });
    message.error(error instanceof Error ? error.message : "CLI 安装失败，请重试");
  } finally {
    installingEngineCli.value = false;
  }
}
</script>

<template>
  <a-modal
    :open="open"
    :title="modalTitle || '新建会话'"
    :wrap-class-name="props.surface === 'h5' ? 'create-thread-modal create-thread-modal--h5' : 'create-thread-modal'"
    :width="props.surface === 'h5' ? '100%' : undefined"
    :footer="props.surface === 'h5' ? null : undefined"
    :confirm-loading="creating"
    :closable="!creating"
    :keyboard="!creating"
    :mask-closable="false"
    :cancel-button-props="{ disabled: creating }"
    :ok-button-props="{ disabled: creating || Boolean(selectedEngineWarning) || installingEngineCli }"
    ok-text="确定"
    cancel-text="取消"
    @ok="onOk"
    @cancel="onCancel"
  >
    <div v-if="props.surface === 'h5'" class="create-thread-modal__intro">选择运行引擎并为会话命名</div>
    <a-form layout="vertical" autocomplete="off" :class="{ 'create-thread-modal__form--h5': props.surface === 'h5' }">
      <div class="create-thread-modal__engine-field">
        <div class="create-thread-modal__engine-row">
          <span class="create-thread-modal__engine-label">模型引擎</span>
          <a-radio-group v-model:value="engine" aria-label="模型引擎" :disabled="installingEngineCli" @change="markEngineTouched">
            <a-radio value="claude" :disabled="Boolean(getEngineDisabledReason('claude'))">Claude</a-radio>
            <a-radio value="codex" :disabled="Boolean(getEngineDisabledReason('codex'))">Codex</a-radio>
            <a-radio value="antigravity" :disabled="Boolean(getEngineDisabledReason('antigravity'))">Antigravity</a-radio>
            <a-radio value="dsh" :disabled="Boolean(getEngineDisabledReason('dsh'))">DSH</a-radio>
          </a-radio-group>
        </div>
        <div class="create-thread-modal__engine-help">
          <div class="create-thread-modal__engine-help-copy">
            <div class="create-thread-modal__engine-providers">支持模型：{{ engineProviderLabels.join("、") }}</div>
          </div>
        </div>
        <a-alert
          v-if="selectedEngineCliMissing"
          class="create-thread-modal__engine-install-alert"
          type="warning"
          show-icon
        >
          <template #message>
            <span class="create-thread-modal__engine-install-status">{{ selectedEngineLabel }} CLI 未安装</span>
          </template>
          <template #action>
            <a-button
              v-if="canInstallEngineCli"
              size="small"
              type="primary"
              :loading="installingEngineCli"
              :disabled="creating"
              data-analytics-event="create_thread_modal_install_engine_cli"
              @click="installSelectedEngineCli"
            >
              {{ installingEngineCli ? "安装中" : "安装" }}
            </a-button>
            <span v-else class="create-thread-modal__engine-install-note">{{ engineCliInstallUnavailableText }}</span>
          </template>
        </a-alert>
        <a-alert
          v-if="selectedEngineWarningMessage"
          class="create-thread-modal__engine-warning"
          type="warning"
          show-icon
          :message="selectedEngineWarningMessage"
        >
          <template v-if="selectedEngineKeyMissing && canOpenModelSettings && appModals" #action>
            <a-button
              size="small"
              data-analytics-event="create_thread_modal_open_model_settings"
              @click="openModelSettings"
            >
              去模型配置
            </a-button>
          </template>
        </a-alert>
        <a-alert
          v-if="engineCliInstallError"
          type="warning"
          show-icon
          :message="engineCliInstallError"
        />
      </div>
      <a-form-item :label="titleLabel || '会话名称'">
        <a-input
          v-model:value="title"
          name="codeflow-thread-title"
          autocomplete="new-password"
          :placeholder="titlePlaceholder || '请输入会话名称'"
        />
      </a-form-item>
      <a-form-item v-if="showGroupSelect" label="会话分组">
        <a-select
          v-model:value="selectedGroupValue"
          :options="groupSelectOptions"
          :disabled="creating"
          placeholder="请选择分组"
          @change="markGroupTouched"
        />
      </a-form-item>
    </a-form>
    <div v-if="props.surface === 'h5'" class="create-thread-modal__actions">
      <button type="button" :disabled="creating" @click="onCancel" data-analytics-event="create_thread_modal_on_cancel">取消</button>
      <button type="button" class="primary" :disabled="creating || Boolean(selectedEngineWarning) || installingEngineCli" @click="onOk" data-analytics-event="create_thread_modal_on_ok">
        {{ creating ? "创建中" : "创建会话" }}
      </button>
    </div>
  </a-modal>
</template>

<style>
/* 引擎 label 与单选项同排展示，保持其余字段的纵向标签布局不变。 */
.create-thread-modal__engine-field {
  display: grid;
  gap: 8px;
  margin-bottom: 24px;
}

.create-thread-modal__engine-row {
  display: flex;
  align-items: center;
  gap: 16px;
  min-height: 22px;
}

.create-thread-modal__engine-label {
  flex: 0 0 auto;
  color: var(--app-text);
  font-size: 14px;
}

.create-thread-modal__engine-help {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--app-bg);
  color: var(--app-muted);
  font-size: 12px;
  line-height: 1.6;
}

.create-thread-modal__engine-help-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.create-thread-modal__engine-providers {
  color: var(--app-text);
}

.create-thread-modal__engine-install-status {
  color: color-mix(in srgb, var(--app-warning) 55%, var(--app-text));
  font-weight: 600;
}

.create-thread-modal__engine-install-note {
  color: var(--app-muted);
  font-size: 11px;
}

.create-thread-modal__engine-warning .ant-alert-message {
  overflow-wrap: anywhere;
}

@media (max-width: 640px) {
  .create-thread-modal__engine-help {
    flex-wrap: wrap;
  }
}

.create-thread-modal__form--h5 .create-thread-modal__engine-field {
  margin-bottom: 16px;
}

.create-thread-modal--h5 {
  display: flex;
  align-items: flex-end;
  overflow: hidden;
}

.create-thread-modal--h5 .ant-modal {
  top: 0;
  width: 100% !important;
  max-width: 100%;
  margin: 0;
  padding: 0;
}

.create-thread-modal--h5 .ant-modal-content {
  max-height: min(72dvh, 620px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 0;
  border-radius: 24px 24px 0 0;
  background: color-mix(in srgb, var(--app-panel-bg) 96%, transparent);
  box-shadow: 0 -18px 48px rgba(20, 28, 26, 0.16);
  backdrop-filter: blur(28px) saturate(1.28);
}

.create-thread-modal--h5 .ant-modal-header {
  margin: 0;
  padding: 20px 20px 4px;
  background: transparent;
}

.create-thread-modal--h5 .ant-modal-title {
  font-size: 19px;
  font-weight: 720;
  letter-spacing: 0;
}

.create-thread-modal--h5 .ant-modal-close {
  top: 10px;
  right: 10px;
  width: 44px;
  height: 44px;
}

.create-thread-modal--h5 .ant-modal-body {
  min-height: 0;
  overflow-y: auto;
  padding: 0 16px max(12px, min(env(safe-area-inset-bottom, 0px), 8px));
}

.create-thread-modal__intro {
  margin: 0 4px 14px;
  color: var(--app-muted);
  font-size: 12px;
}

.create-thread-modal__form--h5 .ant-form-item {
  margin-bottom: 16px;
}

.create-thread-modal__form--h5 .ant-form-item-label > label {
  color: var(--app-text);
  font-size: 13px;
  font-weight: 650;
}

.create-thread-modal__form--h5 .ant-radio-group {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.create-thread-modal__form--h5 .ant-radio-wrapper {
  min-height: 48px;
  margin: 0;
  padding: 0 13px;
  border: 1px solid var(--app-border);
  border-radius: 14px;
  background: color-mix(in srgb, var(--app-bg-secondary) 80%, var(--app-panel-bg));
}

.create-thread-modal__form--h5 .ant-input,
.create-thread-modal__form--h5 .ant-select-selector {
  min-height: 48px !important;
  border-radius: 14px !important;
}

.create-thread-modal__actions {
  display: grid;
  grid-template-columns: minmax(0, 0.72fr) minmax(0, 1.28fr);
  gap: 10px;
  padding-top: 4px;
}

.create-thread-modal__actions button {
  min-height: 50px;
  border: 1px solid var(--app-border);
  border-radius: 15px;
  color: var(--app-text);
  background: var(--app-bg-secondary);
  font-size: 15px;
  font-weight: 680;
}

.create-thread-modal__actions button.primary {
  border-color: #16825d;
  color: #fff;
  background: #16825d;
}

.create-thread-modal__actions button:disabled {
  opacity: 0.5;
}
</style>

