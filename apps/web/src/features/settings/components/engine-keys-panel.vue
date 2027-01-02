<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { message, Modal } from "ant-design-vue";
import { CheckCircleFilled, DeleteOutlined, EditOutlined, PlusOutlined, SyncOutlined, ThunderboltOutlined } from "@ant-design/icons-vue";
import {
  CODEX_KEY_SWITCH_CONFLICT_REASONS,
  ENGINE_MODEL_PROVIDERS,
  ENGINE_PROVIDER_BASE_URLS,
  getDefaultEngineProviderId,
  getActiveEngineModelProviders,
  type AntigravityAuthStatus,
  type ClaudeAuthStatus,
  type CodexSubscriptionStatus,
  type EngineKeyEntry,
  type EngineModelProviderId,
  type EngineType,
  type UpsertEngineKeyRequestBody,
} from "@codeflowai/shared";

import { useApiContext } from "../../../composables/useApiContext";
import { createCancelledRequestError, isApiResultError, isCancelledRequestError, type ApiRequestContext } from "../../../api/request";
import {
  cancelAntigravityLogin,
  cancelClaudeLogin,
  cancelCodexSubscriptionLogin,
  getAntigravityAuthStatus,
  getClaudeAuthStatus,
  getCodexSubscriptionStatus,
  logoutAntigravityAuth,
  logoutClaudeAuth,
  logoutCodexSubscription,
  selectCodexSubscription,
  startAntigravityLogin,
  startClaudeLogin,
  startCodexSubscriptionLogin,
  submitClaudeLoginCode,
} from "../../../api/engines";
import { isDesktopWorkspace } from "../../../services/desktop";
import { useConfigStore } from "../../../store/config";
import { isUsableActiveEngineKey, useEngineKeysStore } from "../../../store/engineKeys";
import { useEngineStore } from "../../../store/engine";
import { usePresenceStore } from "../../../store/presence";
import { useWorkspacesStore } from "../../../store/workspaces";
import {
  resolveBuiltInRelayAutoEnableScopeKey,
  useBuiltInRelayAutoEnableStore,
} from "../../../store/builtInRelayAutoEnable";
import { upsertEngineKey, deleteEngineKey, activateEngineKey, deactivateEngineKey, testEngineKey } from "../../../api/engineKeys";
import { sendMyRelayKeyToEmail } from "../../../api/account";
import { isSharedWorkspaceSelectionId } from "../../../utils/workspaceId";
import { trackProductEvent } from "../../../analytics/analytics";
import EngineCustomModelsPanel from "./EngineCustomModelsPanel.vue";
import {
  ANTHROPIC_RELAY_TARGET,
  CODEX_RELAY_TARGET,
  DEEPSEEK_RELAY_TARGET,
  DSH_DEEPSEEK_RELAY_TARGET,
  GEMINI_RELAY_TARGET,
  QWEN_RELAY_TARGET,
  ZAI_RELAY_TARGET,
  displayBuiltInRelayKeyLabel,
  type BuiltInRelayAvailability,
  type BuiltInRelayTarget,
  useBuiltInRelayKey,
} from "../composables/useBuiltInRelayKey";

defineOptions({ name: "EngineKeysPanel" });

const props = withDefaults(defineProps<{
  active?: boolean;
  surface?: "default" | "h5";
  engineScope?: EngineType | null;
  providerScope?: EngineModelProviderId | null;
  workspaceId?: string;
  /** 整页设置使用固定外框，内容交由内部列表滚动。 */
  fillHeight?: boolean;
  /** 外层页面已展示禁用原因时，隐藏面板内重复提示。 */
  hideDisabledReasonAlert?: boolean;
}>(), {
  active: true,
  surface: "default",
  engineScope: null,
  providerScope: null,
  hideDisabledReasonAlert: false,
});

const { ctx } = useApiContext();
const config = useConfigStore();
const engineKeys = useEngineKeysStore();
const engineStore = useEngineStore();
const presence = usePresenceStore();
const workspaces = useWorkspacesStore();
const builtInRelay = useBuiltInRelayKey();
const autoEnable = useBuiltInRelayAutoEnableStore();

const effectiveWorkspaceId = computed(() => String(props.workspaceId ?? config.workspaceId ?? "").trim());
const scopeSnapshot = computed(() => engineKeys.scopeSnapshotForWorkspace(effectiveWorkspaceId.value));
const loading = computed(() => scopeSnapshot.value.phase === "loading");
const keys = computed(() => scopeSnapshot.value.keys);
const submitting = ref(false);
const customModelsInitialLoading = ref(false);
const mobileSection = ref<"keys" | "models">("keys");
/** 聚合 Key 与自定义模型首次请求，避免页面提前显示空状态。 */
const initialLoading = computed(() => (loading.value && !keys.value.length && scopeSnapshot.value.lastUpdatedAt == null)
  || ((props.surface !== "h5" || mobileSection.value === "models") && customModelsInitialLoading.value));
const switchingId = ref<string | null>(null);
const deactivatingId = ref<string | null>(null);
const deletingId = ref<string | null>(null);
const sendingRelayKeyId = ref<string | null>(null);
const relaySyncingProvider = ref<EngineModelProviderId | null>(null);
const codexSubscription = ref<CodexSubscriptionStatus | null>(null);
const codexSubscriptionLoading = ref(false);
const codexSubscriptionError = ref<string | null>(null);
const codexSubscriptionBusy = ref<"login" | "cancel" | "select" | "logout" | null>(null);
let codexSubscriptionPollTimer: ReturnType<typeof setTimeout> | null = null;
let codexSubscriptionRequestSeq = 0;
const antigravityAuth = ref<AntigravityAuthStatus | null>(null);
const antigravityAuthLoading = ref(false);
const antigravityAuthError = ref<string | null>(null);
const antigravityAuthBusy = ref<"login" | "cancel" | "logout" | null>(null);
let antigravityAuthPollTimer: ReturnType<typeof setTimeout> | null = null;
let antigravityAuthRequestSeq = 0;
const claudeAuth = ref<ClaudeAuthStatus | null>(null);
const claudeAuthLoading = ref(false);
const claudeAuthError = ref<string | null>(null);
const claudeAuthBusy = ref<"login" | "submit" | "cancel" | "logout" | null>(null);
const claudeLoginCode = ref("");
let claudeAuthPollTimer: ReturnType<typeof setTimeout> | null = null;
let claudeAuthRequestSeq = 0;
const cachedRelayAvailability = builtInRelay.getCachedBuiltInRelayAvailability();
const relayAvailabilityLoading = ref<boolean>(false);
const relayAvailabilityLoaded = ref<boolean>(Boolean(cachedRelayAvailability));
const relayAvailability = ref<BuiltInRelayAvailability>(cachedRelayAvailability ?? { available: false, message: "", publicBaseUrl: "" });
let relayAvailabilityRequestSeq = 0;
const currentWorkspace = computed(() => effectiveWorkspaceId.value
  ? workspaces.byId.get(effectiveWorkspaceId.value as any) ?? null
  : null);
const isSharedWorkspace = computed(() =>
  Boolean(currentWorkspace.value?.kind === "shared" || isSharedWorkspaceSelectionId(effectiveWorkspaceId.value)),
);
const effectiveWorkspaceRuntimeState = computed(() => presence.runtimeStateForWorkspace(effectiveWorkspaceId.value));
const isEffectiveWorkspaceClientOnline = computed(() =>
  effectiveWorkspaceRuntimeState.value.kind === "local" && effectiveWorkspaceRuntimeState.value.status === "online",
);
const canMaintainSharedHostKeys = computed(() =>
  Boolean(
    isSharedWorkspace.value
    && currentWorkspace.value?.shared?.isHostOwner === true
    && currentWorkspace.value?.capabilities?.canMaintainAssets === true,
  ),
);
/** 自动启用内置中转的结果提示：与向导模型步骤共用同一份作用域状态。 */
const autoEnableNotice = computed(() => autoEnable.noticeForWorkspace(effectiveWorkspaceId.value));
/** 仅在当前账号仍有待验证默认 Key 时显示重验指引。 */
const desktopAutoKeyFailed = computed(() => {
  if (!isDesktopWorkspace(config, effectiveWorkspaceId.value) || !config.desktopCloudAccountLinked) return false;
  const code = config.desktopCloudAccount?.builtInRelayErrorCode;
  return code === "BUILT_IN_RELAY_REVALIDATION_FAILED"
    ? keys.value.some((key) => needsBuiltInRelayRevalidation(key) && getKeyRelayTarget(key))
    : Boolean(code);
});
const desktopAutoKeyFailureMessage = computed(() => config.desktopCloudAccount?.builtInRelayErrorCode === "DESKTOP_BUILTIN_AUTO_ENABLE_MARKER_FAILED"
  ? "账号已关联，自动启用记录写入失败，本次未自动签发 Key；请检查本地存储后重连。手动启用结果独立展示。"
  : config.desktopCloudAccount?.builtInRelayErrorCode === "BUILT_IN_RELAY_REVALIDATION_FAILED"
    ? "内置中转自动重验失败，请对待验证的 Key 点击「重新验证」。"
    : "账号已关联，内置 Key 自动启用失败；请手动启用内置中转或添加自配 Key。");
function dismissAutoEnableNotice(): void {
  const scopeKey = resolveBuiltInRelayAutoEnableScopeKey({
    serverWsOrigin: config.serverWsOrigin,
    userId: config.userSummary?.userId,
    workspaceId: effectiveWorkspaceId.value,
  });
  if (scopeKey) autoEnable.dismissNotice(scopeKey);
}
const canUseEngineKeyRoute = computed(() =>
  Boolean(effectiveWorkspaceId.value)
  && (isDesktopWorkspace(config, effectiveWorkspaceId.value) || config.connected)
  && (isSharedWorkspace.value ? canMaintainSharedHostKeys.value : isEffectiveWorkspaceClientOnline.value),
);
const disabledReason = computed(() => {
  if (!effectiveWorkspaceId.value) return "请先选择工作区后再管理大模型 Key。";
  if (!isDesktopWorkspace(config, effectiveWorkspaceId.value) && !config.connected) return "请先连接 Server 后再管理大模型 Key。";
  if (isSharedWorkspace.value && !canMaintainSharedHostKeys.value) return "共享工作区成员不可维护大模型 Key，请由共享工作区 Host 处理。";
  if (!isSharedWorkspace.value && !isEffectiveWorkspaceClientOnline.value) return "请先启动当前工作区的 Client，Key 配置保存在本地 Client。";
  return "";
});

/* 表单：弹框 + 编辑模式 */
const modalVisible = ref(false);
const editingId = ref<string | null>(null);
const formEngine = ref<EngineType>("claude");
const formProviderId = ref<EngineModelProviderId>("anthropic");
const formLabel = ref("");
const formApiKey = ref("");
const formBaseUrl = ref("");
const labelInputReadonly = ref(true);
const apiKeyInputReadonly = ref(true);
const testingKey = ref(false);
const testingKeyId = ref<string | null>(null);
const testResult = ref<{ ok: boolean; message: string } | null>(null);
const operating = computed(() => submitting.value || testingKey.value || !!testingKeyId.value || !!switchingId.value || !!deactivatingId.value || !!deletingId.value || !!sendingRelayKeyId.value || !!relaySyncingProvider.value
  || codexSubscriptionBusy.value !== null
  || (showCodexSubscriptionCard.value
    && (codexSubscription.value?.login?.status === "starting"
      || codexSubscription.value?.login?.status === "pending"))
  || antigravityAuthBusy.value !== null
  || (showAntigravityAuthCard.value
    && (antigravityAuth.value?.login?.status === "starting"
      || antigravityAuth.value?.login?.status === "pending"))
  || claudeAuthBusy.value !== null
  || (showClaudeAuthCard.value
    && (claudeAuth.value?.login?.status === "starting"
      || claudeAuth.value?.login?.status === "pending"
      || claudeAuth.value?.login?.status === "verifying")));
const actionsDisabled = computed(() => operating.value || !canUseEngineKeyRoute.value);
const canUseBuiltInRelay = computed(() => relayAvailability.value.available);
const builtInRelayDisabled = computed(() => actionsDisabled.value || relayAvailabilityLoading.value || !config.isAccountSession
  || (config.isDesktop && !config.desktopCloudAccountLinked) || !canUseBuiltInRelay.value);

/** 固定本轮账号、Server、会话与关联代际，禁止迟到结果覆盖另一登录态。 */
function captureRelayScope(): () => boolean {
  const scope = [config.serverWsOrigin, config.sessionToken, config.userSummary?.userId, config.desktopCloudAccount?.generation, effectiveWorkspaceId.value];
  return () => !config.logoutInProgress && scope.every((value, index) => value === [config.serverWsOrigin, config.sessionToken, config.userSummary?.userId, config.desktopCloudAccount?.generation, effectiveWorkspaceId.value][index]);
}

/** 冻结原凭据，并在鉴权和 401 清理边界拒绝旧账号继续操作。 */
function captureKeyRequestContext(shouldApply: () => boolean): ApiRequestContext {
  const context = { ...ctx.value };
  return { ...context, ensureSession: async signal => {
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    await context.ensureSession?.(signal);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    return context.sessionToken ?? "";
  }, clearSession: () => {
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    context.clearSession?.();
  } };
}
const LEGACY_BUILT_IN_RELAY_PATH_MARKER = ["/api/", "sub2", "api"].join("");
const RELAY_IMPLEMENTATION_NAME_PATTERN = new RegExp(["sub2", "api"].join(""), "gi");

/** 判断 Key 是否落在当前页面限定的引擎与供应商范围内。 */
function isKeyInScope(key: EngineKeyEntry): boolean {
  if (props.engineScope && key.engine !== props.engineScope) return false;
  if (props.providerScope && key.providerId !== props.providerScope) return false;
  return true;
}

/** 按当前作用域选择新增 Key 的默认供应商。 */
function resolveDefaultProviderId(engine: EngineType): EngineModelProviderId {
  if (props.providerScope && ENGINE_MODEL_PROVIDERS[props.providerScope]?.engines.includes(engine)) {
    return props.providerScope;
  }
  return getDefaultEngineProviderId(engine);
}

/** 同供应商内按 createdAt 升序，避免激活后行跳到顶部造成误触。 */
function byCreated(a: EngineKeyEntry, b: EngineKeyEntry): number {
  return a.createdAt - b.createdAt;
}
const scopedKeys = computed(() => keys.value.filter(isKeyInScope));

/** 左侧 provider 导航项静态描述：每个 (engine, providerId) 对应一个 sidebar 入口及对应的内置中转目标。 */
type ProviderDescriptor = {
  engine: EngineType;
  providerId: EngineModelProviderId;
  label: string;
  engineLabel: string;
  builtInTarget: BuiltInRelayTarget | null;
};

const PROVIDER_DESCRIPTORS: ProviderDescriptor[] = [
  { engine: "codex", providerId: "openai", label: "OpenAI Codex", engineLabel: "Codex 引擎", builtInTarget: CODEX_RELAY_TARGET },
  { engine: "claude", providerId: "anthropic", label: "Anthropic Claude", engineLabel: "Claude 引擎", builtInTarget: ANTHROPIC_RELAY_TARGET },
  { engine: "claude", providerId: "deepseek", label: "DeepSeek", engineLabel: "DeepSeek 兼容引擎", builtInTarget: DEEPSEEK_RELAY_TARGET },
  { engine: "claude", providerId: "zai", label: "Z.AI / 智谱", engineLabel: "Z.AI 兼容引擎", builtInTarget: ZAI_RELAY_TARGET },
  { engine: "claude", providerId: "qwen", label: "Qwen Cloud", engineLabel: "Qwen 兼容引擎", builtInTarget: QWEN_RELAY_TARGET },
  { engine: "antigravity", providerId: "gemini", label: "Google Gemini", engineLabel: "Antigravity 引擎", builtInTarget: GEMINI_RELAY_TARGET },
  { engine: "dsh", providerId: "deepseek", label: "DeepSeek", engineLabel: "DSH 引擎", builtInTarget: DSH_DEEPSEEK_RELAY_TARGET },
];

/** 侧栏项以 engine:providerId 唯一标识，避免同供应商出现在多个引擎时相互覆盖。 */
function providerDescriptorKey(p: ProviderDescriptor): string {
  return `${p.engine}:${p.providerId}`;
}

/** 按 props 上的 scope 过滤左侧 sidebar 中可见的 provider 集合。 */
const sidebarProviders = computed<ProviderDescriptor[]>(() =>
  PROVIDER_DESCRIPTORS
    .filter((p) => !props.engineScope || p.engine === props.engineScope)
    .filter((p) => !props.providerScope || p.providerId === props.providerScope),
);

const selectedProviderKey = ref<string | null>(sidebarProviders.value[0] ? providerDescriptorKey(sidebarProviders.value[0]) : null);
const selectedProvider = computed<ProviderDescriptor | null>(
  () => sidebarProviders.value.find((p) => providerDescriptorKey(p) === selectedProviderKey.value) ?? null,
);
/** sidebar 只有 1 项时（admin 单 tab 场景）隐藏导航列，detail 全宽。 */
const showSidebar = computed<boolean>(() => sidebarProviders.value.length > 1);

/** 当前选中 provider 下的 Key 列表（含可能的内置中转 Key），按 createdAt 升序。 */
const selectedKeys = computed<EngineKeyEntry[]>(() => {
  const p = selectedProvider.value;
  if (!p) return [];
  return scopedKeys.value
    .filter((k) => k.engine === p.engine && k.providerId === p.providerId)
    .slice()
    .sort(byCreated);
});

/** sidebar 项的 key 计数。 */
function providerKeyCount(p: ProviderDescriptor): number {
  return scopedKeys.value.filter((k) => k.engine === p.engine && k.providerId === p.providerId).length;
}

/** sidebar 项是否存在可用的默认 Key 或选中的本机 ChatGPT 订阅。 */
function providerHasActive(p: ProviderDescriptor): boolean {
  if (p.engine === "codex" && p.providerId === "openai" && codexSubscriptionSelected.value) return true;
  if (p.engine === "claude" && p.providerId === "anthropic" && claudeSignedIn.value) return true;
  if (p.engine === "antigravity" && p.providerId === "gemini" && antigravitySignedIn.value) return true;
  return scopedKeys.value.some((k) => k.engine === p.engine && k.providerId === p.providerId && isUsableActiveEngineKey(k));
}

/** 已启用任意 Key 后，自动启用内置中转的失败提示已过时，不再打扰。 */
const hasActiveEngineKey = computed(() => scopedKeys.value.some(isUsableActiveEngineKey));
watch(
  () => [hasActiveEngineKey.value, effectiveWorkspaceId.value, autoEnableNotice.value?.kind] as const,
  () => {
    if (autoEnableNotice.value?.kind === "failure" && hasActiveEngineKey.value) dismissAutoEnableNotice();
  },
  { immediate: true },
);

/** 当前选中 provider 静态支持的内置中转 target，用于识别历史本地 Key。 */
const selectedRelayTarget = computed<BuiltInRelayTarget | null>(() => selectedProvider.value?.builtInTarget ?? null);

/** 判断 provider 是否具备可操作的内置中转分组配置。 */
function canOperateBuiltInRelayTarget(target: BuiltInRelayTarget | null): boolean {
  return Boolean(
    target
    && canUseBuiltInRelay.value
    && relayAvailability.value.providerGroupsConfigured?.[target.providerId],
  );
}

/** 当前选中 provider 可操作的内置中转 target，必须以后端动态配置和 provider 分组为准。 */
const currentRelayTarget = computed<BuiltInRelayTarget | null>(() =>
  canOperateBuiltInRelayTarget(selectedRelayTarget.value) ? selectedRelayTarget.value : null,
);

/** 当前 provider 空列表时展示的提示，区分普通无 Key 和中转未配置。 */
const emptyStateHint = computed<string>(() => {
  if (antigravityCapabilityMessage.value) return antigravityCapabilityMessage.value;
  const target = selectedRelayTarget.value;
  if (!target) return "密钥仅用于当前 Client 的模型连接。";
  if (!config.isAccountSession) return "登录账号后，也可使用内置中转服务。";
  if (relayAvailabilityLoading.value) return "正在读取内置中转配置。";
  if (!relayAvailability.value.available) return relayAvailability.value.message || "内置中转未启用。";
  if (!relayAvailability.value.providerGroupsConfigured?.[target.providerId]) return "该供应商暂未提供内置中转，可使用自配密钥连接。";
  return "密钥仅用于当前 Client 的模型连接。";
});

/** 右侧模型面板仅在支持展示时占用网格列。 */
const showCustomModelsPanel = computed(() => (
  (selectedProvider.value?.engine !== "antigravity" || isDesktopWorkspace(config, effectiveWorkspaceId.value))
  && (props.surface !== "h5" || mobileSection.value === "models")
));

/** 判断一把 Key 是否为内置中转生成（用于在卡片上加 badge 区分）。 */
function isKeyBuiltInRelay(k: EngineKeyEntry): boolean {
  const target = PROVIDER_DESCRIPTORS.find((p) => p.engine === k.engine && p.providerId === k.providerId)?.builtInTarget;
  if (!target) return false;
  return builtInRelay.isBuiltInRelayKey(k, target);
}

/** 返回当前 Key 对应的内置中转目标，普通 Key 返回 null。 */
function getKeyRelayTarget(k: EngineKeyEntry): BuiltInRelayTarget | null {
  const target = PROVIDER_DESCRIPTORS.find((p) => p.engine === k.engine && p.providerId === k.providerId)?.builtInTarget ?? null;
  return target && builtInRelay.isBuiltInRelayKey(k, target) ? target : null;
}

/** 为密钥卡片和悬浮标题使用同一个显示名称。 */
function displayKeyLabel(key: EngineKeyEntry): string {
  return displayBuiltInRelayKeyLabel(key, getKeyRelayTarget(key));
}

/** 判断已存在的本地内置中转 Key 是否仍允许 Token 充值。 */
function canOperateBuiltInRelayKey(k: EngineKeyEntry): boolean {
  return canOperateBuiltInRelayTarget(getKeyRelayTarget(k));
}

/** 判断本地内置中转 Key 是否落后于当前公开中转地址。 */
function isBuiltInRelayKeyOutdated(k: EngineKeyEntry): boolean {
  const target = getKeyRelayTarget(k);
  if (!target || !relayAvailability.value.available) return false;
  const publicBaseUrl = String(relayAvailability.value.publicBaseUrl ?? "").trim();
  if (!publicBaseUrl) return false;
  return String(k.baseUrl ?? "").trim() !== builtInRelay.resolveBuiltInRelayBaseUrl(target.engine, publicBaseUrl);
}

/** 桌面明确反馈不可用时，保留当前默认选择并提示重新验证。 */
function needsBuiltInRelayRevalidation(k: EngineKeyEntry): boolean {
  return k.source === "builtin" && k.isActive && k.runtimeAvailable === false;
}

/** 本机保留已选中的内置条目供停用；其他列表遵循中转可用性。 */
function shouldDisplayEngineKey(k: EngineKeyEntry): boolean {
  const target = getKeyRelayTarget(k);
  if (config.isDesktop && k.source === "builtin" && !target) return false;
  if (!target || (k.isActive && isDesktopWorkspace(config, effectiveWorkspaceId.value))) return true;
  if (!relayAvailabilityLoaded.value) return true;
  return canOperateBuiltInRelayTarget(target);
}

/** 历史内置中转 Key 可能还保存旧代理路径，页面不再展示实现名。 */
function displayBaseUrl(k: EngineKeyEntry): string {
  const value = String(k.baseUrl ?? "").trim();
  if (!value) return "";
  if (getKeyRelayTarget(k) && value.toLowerCase().includes(LEGACY_BUILT_IN_RELAY_PATH_MARKER)) {
    return "旧内置中转地址，需要修复内置中转";
  }
  return value;
}

/** 规整内置中转错误文案，避免实现名透出到设置页。 */
function toBuiltInRelayDisplayText(value: unknown): string {
  return String(value ?? "")
    .replace(RELAY_IMPLEMENTATION_NAME_PATTERN, "内置中转")
    .replace(/Relay|RELAY|relay/g, "内置中转");
}

watch(sidebarProviders, (list) => {
  if (!list.some((p) => providerDescriptorKey(p) === selectedProviderKey.value)) {
    selectedProviderKey.value = list[0] ? providerDescriptorKey(list[0]) : null;
  }
}, { immediate: true });

const providerOptions = computed(() =>
  getActiveEngineModelProviders(formEngine.value)
    .filter((provider) => !props.providerScope || provider.providerId === props.providerScope)
    .map((provider) => ({ value: provider.providerId, label: provider.providerLabel })),
);

/** Claude 兼容第三方 provider 必须填写 Base URL。 */
function requiresClaudeCompatibleBaseUrl(engine: EngineType, providerId: EngineModelProviderId): boolean {
  return engine === "claude" && providerId !== "anthropic";
}

/** 当前 provider 的展示名，未知时保留原始 id 便于排障。 */
function getProviderDisplayLabel(providerId: EngineModelProviderId): string {
  return ENGINE_MODEL_PROVIDERS[providerId]?.providerLabel ?? providerId;
}

/** API Key 占位提示按 provider 类型收窄，避免误导 Anthropic key 格式。 */
function getApiKeyPlaceholder(): string {
  if (formEngine.value === "antigravity") return "AIza...";
  return formEngine.value === "claude" && formProviderId.value === "anthropic" ? "sk-ant-xxx" : "sk-xxx";
}

/** Base URL 标签展示必填状态。 */
function getBaseUrlLabel(): string {
  const label = getProviderDisplayLabel(formProviderId.value);
  return requiresClaudeCompatibleBaseUrl(formEngine.value, formProviderId.value)
    ? `Base URL（${label} 必填）`
    : "Base URL（可选）";
}

/** 供应商的官方默认 Base URL：Claude 引擎按供应商取值，Codex 引擎使用 OpenAI 端点。 */
function resolveDefaultBaseUrl(engine: EngineType, providerId: EngineModelProviderId | undefined): string {
  const targetProvider = providerId ?? getDefaultEngineProviderId(engine);
  return ENGINE_PROVIDER_BASE_URLS[targetProvider] ?? ENGINE_PROVIDER_BASE_URLS[engine === "claude" ? "anthropic" : "openai"];
}

/** Base URL 输入框清空后的兜底提示复用同一默认值。 */
function getBaseUrlPlaceholder(): string {
  return resolveDefaultBaseUrl(formEngine.value, formProviderId.value);
}

/** 当前选中 provider 的内置中转 Key 实体（若已在本地同步过）。 */
const currentRelayKey = computed<EngineKeyEntry | null>(() => {
  const target = selectedRelayTarget.value;
  return target ? builtInRelay.findBuiltInRelayKey(target, effectiveWorkspaceId.value) : null;
});

/** 当前选中 provider 的内置中转是否正在同步中。 */
const currentRelaySyncing = computed<boolean>(() =>
  Boolean(selectedRelayTarget.value && relaySyncingProvider.value === selectedRelayTarget.value.providerId),
);

/** 用于渲染的 Key 列表：内置中转 Key 置顶，其它按 createdAt 升序。 */
const displayedKeys = computed<EngineKeyEntry[]>(() => {
  const relay = currentRelayKey.value && shouldDisplayEngineKey(currentRelayKey.value)
    ? currentRelayKey.value
    : null;
  const rest = selectedKeys.value.filter((k) => (!relay || k.id !== relay.id) && shouldDisplayEngineKey(k));
  return relay ? [relay, ...rest] : rest;
});

/** 读取网页端中转配置运行态；未启用时用户侧不展示内置中转入口。 */
async function loadBuiltInRelayAvailability(options: { refresh?: boolean; notifyOnError?: boolean } = {}): Promise<void> {
  const requestSeq = ++relayAvailabilityRequestSeq;
  const isCurrent = captureRelayScope();
  if (!(config.isDesktop ? config.desktopCloudAccountLinked : config.connected) || !config.isAccountSession) {
    relayAvailabilityLoading.value = false;
    relayAvailabilityLoaded.value = false;
    relayAvailability.value = { available: false, message: "", publicBaseUrl: "" };
    return;
  }
  const cached = builtInRelay.getCachedBuiltInRelayAvailability();
  if (cached && !relayAvailabilityLoaded.value) {
    relayAvailability.value = cached;
    relayAvailabilityLoaded.value = true;
  }
  relayAvailabilityLoading.value = true;
  try {
    const availability = await builtInRelay.getBuiltInRelayAvailability({ refresh: options.refresh });
    if (requestSeq !== relayAvailabilityRequestSeq || !isCurrent()) return;
    relayAvailability.value = availability;
    relayAvailabilityLoaded.value = true;
  } catch (error) {
    if (requestSeq !== relayAvailabilityRequestSeq || !isCurrent() || isCancelledRequestError(error)) return;
    const text = toBuiltInRelayDisplayText(error instanceof Error ? error.message : String(error)) || "内置中转状态读取失败";
    relayAvailability.value = relayAvailabilityLoaded.value
      ? { ...relayAvailability.value, available: false, message: text }
      : { available: false, message: text, publicBaseUrl: "" };
    if (options.notifyOnError) message.warning(text);
  } finally {
    if (requestSeq === relayAvailabilityRequestSeq) {
      relayAvailabilityLoading.value = false;
    }
  }
}

/** 仅识别 Server 登记的普通 Codex running-turn 确认冲突，禁止按文案模糊匹配。 */
function readRunningCodexTurnConflict(failure: unknown): { message: string; runningCount: number } | null {
  if (!failure || typeof failure !== "object" || Array.isArray(failure)) return null;
  const record = failure as { code?: unknown; message?: unknown; details?: unknown };
  if (record.code !== "CONFLICT" || !record.details || typeof record.details !== "object" || Array.isArray(record.details)) {
    return null;
  }
  const details = record.details as Record<string, unknown>;
  if (details.reason !== CODEX_KEY_SWITCH_CONFLICT_REASONS.runningTurnsConfirmRequired) return null;
  const runningCount = Number(details.runningCount);
  return {
    message: String(record.message ?? "").trim() || "当前有回合运行中",
    runningCount: Number.isSafeInteger(runningCount) && runningCount > 0 ? runningCount : 0,
  };
}

/** 等待用户确认正式停止普通回合；取消时不发起第二次切换请求。 */
function confirmRunningCodexTurnStop(
  conflict: { message: string; runningCount: number },
  options: { title?: string; actionLabel?: string } = {},
): Promise<boolean> {
  const actionLabel = options.actionLabel ?? "切换";
  return new Promise((resolve) => {
    Modal.confirm({
      title: options.title ?? "停止运行中的回合并切换凭据？",
      content: `${conflict.message}\n停止后普通回合会以手动中断结束，编排节点会进入待反馈。`,
      okText: conflict.runningCount > 0 ? `停止 ${conflict.runningCount} 个回合并${actionLabel}` : `停止并${actionLabel}`,
      cancelText: "取消",
      okType: "danger",
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

/* Codex 本机 ChatGPT 官方订阅（Codex CLI OAuth）：仅本机工作区可用，不因切换供应商丢弃订阅状态。 */
const canLoadCodexSubscription = computed(() => Boolean(
  effectiveWorkspaceId.value
  && !isSharedWorkspace.value
  && isDesktopWorkspace(config, effectiveWorkspaceId.value),
));
const showCodexSubscriptionCard = computed(() =>
  selectedProvider.value?.engine === "codex"
  && selectedProvider.value.providerId === "openai"
  && canLoadCodexSubscription.value,
);
const codexSubscriptionLoggedIn = computed(() =>
  codexSubscription.value?.authAvailable === true && codexSubscription.value.authSource === "local_oauth",
);
const codexSubscriptionSelected = computed(() => codexSubscriptionLoggedIn.value && codexSubscription.value?.selected === true);
const codexSubscriptionLoginFlow = computed(() => codexSubscription.value?.login ?? null);
const codexSubscriptionLoginPending = computed(() => {
  const status = codexSubscriptionLoginFlow.value?.status;
  return status === "starting" || status === "pending";
});
const codexSubscriptionActionDisabled = computed(() =>
  !canUseEngineKeyRoute.value
  || codexSubscriptionBusy.value !== null
  || (codexSubscriptionLoading.value && !codexSubscription.value));
const codexSubscriptionStatusText = computed(() => {
  if (codexSubscriptionError.value) return codexSubscriptionError.value;
  const status = codexSubscription.value;
  if (!status) return "";
  const flow = status.login;
  if (flow && (flow.status === "starting" || flow.status === "pending")) {
    return flow.status === "starting" ? "正在请求一次性登录代码..." : "等待在浏览器中完成 ChatGPT 登录，登录完成后自动更新状态。";
  }
  if (codexSubscriptionLoggedIn.value || flow?.status === "success") return "";
  if (flow?.status === "failed" || flow?.status === "expired") return flow.message || "登录失败，请重试";
  if (flow?.status === "cancelled") return flow.message || "已取消登录";
  if (status.selected) {
    if (status.authIssue && !/尚未登录|not signed in/iu.test(status.authIssue)) {
      return `已选择本机 ChatGPT 账号，但登录态不可用：${status.authIssue}`;
    }
    return "";
  }
  if (!status.installed) return "未检测到本机 Codex CLI，请先安装 Codex CLI 后再登录。";
  if (status.authSource === "local_api_key") {
    return keys.value.some((key) => key.engine === "codex" && key.isActive)
      ? "当前 Codex 正在使用 Key 登录；如需改用 ChatGPT 账号，请登录 ChatGPT 后设为当前凭据。"
      : "检测到本机 Codex CLI 使用 API Key 登录（非 ChatGPT 账号），如需使用账号请重新登录 ChatGPT。";
  }
  if (status.authIssue) {
    return /尚未登录|not signed in/iu.test(status.authIssue)
      ? ""
      : `本机 Codex CLI 登录态不可用：${status.authIssue}`;
  }
  return "";
});
const codexSubscriptionSelectedKeysCount = computed(() => keys.value.filter((key) => key.engine === "codex" && key.isActive).length);

/** 格式化设备登录一次性代码的本地过期时间。 */
function formatCodexSubscriptionExpiry(expiresAt: number): string {
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

/** 清空轮询定时器；隐藏卡片或组件卸载时调用。 */
function clearCodexSubscriptionPoll(): void {
  if (codexSubscriptionPollTimer) {
    clearTimeout(codexSubscriptionPollTimer);
    codexSubscriptionPollTimer = null;
  }
}

/** 登录流程未结束时定时刷新状态；每次刷新后由状态决定是否继续轮询。 */
function scheduleCodexSubscriptionPoll(): void {
  clearCodexSubscriptionPoll();
  const flow = codexSubscriptionLoginFlow.value;
  if (!flow || (flow.status !== "starting" && flow.status !== "pending")) return;
  const workspaceId = effectiveWorkspaceId.value;
  codexSubscriptionPollTimer = setTimeout(() => {
    codexSubscriptionPollTimer = null;
    if (!props.active || !canLoadCodexSubscription.value || effectiveWorkspaceId.value !== workspaceId) return;
    void refreshCodexSubscription({ silent: true });
  }, 1500);
}

/** 读取本机订阅状态；仅当前作用域与账号代次有效结果可提交。 */
async function refreshCodexSubscription(options: { silent?: boolean } = {}): Promise<void> {
  if (!canLoadCodexSubscription.value) {
    clearCodexSubscriptionPoll();
    codexSubscriptionRequestSeq += 1;
    codexSubscription.value = null;
    codexSubscriptionLoading.value = false;
    codexSubscriptionError.value = null;
    return;
  }
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const requestSeq = ++codexSubscriptionRequestSeq;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  if (!options.silent || !codexSubscription.value) codexSubscriptionLoading.value = Boolean(props.active);
  try {
    const res = await getCodexSubscriptionStatus(requestContext, workspaceId);
    if (requestSeq !== codexSubscriptionRequestSeq || !shouldApply()) return;
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "读取 ChatGPT 订阅状态失败");
    codexSubscription.value = res.subscription;
    codexSubscriptionError.value = null;
    scheduleCodexSubscriptionPoll();
  } catch (error) {
    if (requestSeq !== codexSubscriptionRequestSeq || !shouldApply() || isCancelledRequestError(error)) return;
    const text = error instanceof Error ? error.message : String(error);
    codexSubscriptionError.value = text;
    if (!options.silent) message.error(text);
    // 瞬时失败后按最后已知的进行中状态继续轮询，恢复后自动清除错误。
    scheduleCodexSubscriptionPoll();
  } finally {
    if (requestSeq === codexSubscriptionRequestSeq) codexSubscriptionLoading.value = false;
  }
}

/** 切换/退出订阅前确认将停用现有 Codex Key 的影响。 */
function confirmCodexSubscriptionKeyDeactivate(): Promise<boolean> {
  if (codexSubscriptionSelectedKeysCount.value === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    Modal.confirm({
      title: "切换到 ChatGPT 官方订阅？",
      content: "切换后将停用当前已启用的 Codex Key，后续 Codex 会话改用本机 ChatGPT 订阅凭据。",
      okText: "切换",
      cancelText: "取消",
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

/** 开始设备码登录，展示链接/一次性代码并轮询直到成功、失败或过期。 */
async function doCodexSubscriptionLoginStart(): Promise<void> {
  if (!canUseEngineKeyRoute.value || codexSubscriptionBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  clearCodexSubscriptionPoll();
  invalidateCodexSubscriptionRequests();
  codexSubscriptionBusy.value = "login";
  codexSubscriptionError.value = null;
  try {
    const res = await startCodexSubscriptionLogin(requestContext, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "启动 ChatGPT 登录失败");
    codexSubscription.value = res.subscription;
    scheduleCodexSubscriptionPoll();
    const flow = res.subscription.login;
    if (flow?.status === "failed" || flow?.status === "expired") {
      message.error(flow.message ?? "启动 ChatGPT 登录失败");
      trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: "codex_subscription_login", source: "settings", error_code_group: "request_rejected" });
    } else {
      message.info("请打开登录链接并输入一次性代码完成 ChatGPT 登录");
      trackProductEvent("settings_save_success", { settings_panel: "engine_keys", settings_action: "codex_subscription_login", source: "settings" });
    }
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    codexSubscriptionError.value = text;
    message.error(text);
    scheduleCodexSubscriptionPoll();
    trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: "codex_subscription_login", source: "settings", error_code_group: "request_error" });
  } finally {
    codexSubscriptionBusy.value = null;
  }
}

/** 取消进行中的设备码登录。 */
async function doCodexSubscriptionLoginCancel(): Promise<void> {
  if (codexSubscriptionBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  clearCodexSubscriptionPoll();
  invalidateCodexSubscriptionRequests();
  codexSubscriptionBusy.value = "cancel";
  try {
    const res = await cancelCodexSubscriptionLogin(requestContext, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "取消 ChatGPT 登录失败");
    codexSubscription.value = res.subscription;
    clearCodexSubscriptionPoll();
    message.info("已取消 ChatGPT 登录");
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    codexSubscriptionError.value = text;
    message.error(text);
    scheduleCodexSubscriptionPoll();
  } finally {
    codexSubscriptionBusy.value = null;
  }
}

/** 将订阅设为 Codex 当前凭据；运行中回合按既有确认链安全停止后重试。 */
async function doCodexSubscriptionSelect(): Promise<void> {
  if (!canUseEngineKeyRoute.value || codexSubscriptionBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  if (!await confirmCodexSubscriptionKeyDeactivate()) return;
  if (!shouldApply() || effectiveWorkspaceId.value !== workspaceId) return;
  const requestContext = captureKeyRequestContext(shouldApply);
  clearCodexSubscriptionPoll();
  invalidateCodexSubscriptionRequests();
  codexSubscriptionBusy.value = "select";
  try {
    let res = await selectCodexSubscription(requestContext, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    const conflict = !res.ok ? readRunningCodexTurnConflict(res) : null;
    if (conflict) {
      const confirmed = await confirmRunningCodexTurnStop(conflict);
      if (!confirmed) return;
      if (!shouldApply()) throw createCancelledRequestError("scope-change");
      res = await selectCodexSubscription(requestContext, workspaceId, { stopRunningTurns: true });
    }
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "切换到 ChatGPT 订阅失败");
    codexSubscription.value = res.subscription;
    codexSubscriptionError.value = null;
    message.success("已切换到 ChatGPT 官方订阅");
    trackProductEvent("settings_save_success", { settings_panel: "engine_keys", settings_action: "activate_codex_subscription", source: "settings" });
    await refresh(workspaceId);
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    codexSubscriptionError.value = text;
    message.error(text);
    scheduleCodexSubscriptionPoll();
    trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: "activate_codex_subscription", source: "settings", error_code_group: "request_error" });
  } finally {
    codexSubscriptionBusy.value = null;
  }
}

/** 退出本机 ChatGPT 登录；如正在使用订阅则先按冲突确认停止运行中的 Codex 回合。 */
async function doCodexSubscriptionLogout(): Promise<void> {
  if (!canUseEngineKeyRoute.value || codexSubscriptionBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  clearCodexSubscriptionPoll();
  invalidateCodexSubscriptionRequests();
  codexSubscriptionBusy.value = "logout";
  try {
    let res = await logoutCodexSubscription(requestContext, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    const conflict = !res.ok ? readRunningCodexTurnConflict(res) : null;
    if (conflict) {
      const confirmed = await confirmRunningCodexTurnStop(conflict);
      if (!confirmed) return;
      if (!shouldApply()) throw createCancelledRequestError("scope-change");
      res = await logoutCodexSubscription(requestContext, workspaceId, { stopRunningTurns: true });
    }
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "退出 ChatGPT 登录失败");
    codexSubscription.value = res.subscription;
    codexSubscriptionError.value = null;
    clearCodexSubscriptionPoll();
    message.success("已退出 ChatGPT 登录");
    trackProductEvent("settings_save_success", { settings_panel: "engine_keys", settings_action: "logout_codex_subscription", source: "settings" });
    await refresh(workspaceId);
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    codexSubscriptionError.value = text;
    message.error(text);
    scheduleCodexSubscriptionPoll();
    trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: "logout_codex_subscription", source: "settings", error_code_group: "request_error" });
  } finally {
    codexSubscriptionBusy.value = null;
  }
}

watch(showCodexSubscriptionCard, (show) => {
  // 切换供应商时保留订阅状态供 sidebar 活跃标记使用，并让进行中的登录轮询继续更新。
  if (show && props.active) void refreshCodexSubscription();
});

/** 工作区/视图失效时递增请求序号，丢弃迟到订阅状态响应并结束旧加载态。 */
function invalidateCodexSubscriptionRequests(): void {
  codexSubscriptionRequestSeq += 1;
  codexSubscriptionLoading.value = false;
}

/* Antigravity 本机 Google 登录：仅个人本机工作区显示，共享工作区不开放。 */
const canLoadAntigravityAuth = computed(() => Boolean(
  effectiveWorkspaceId.value
  && !isSharedWorkspace.value
  && isDesktopWorkspace(config, effectiveWorkspaceId.value),
));
const showAntigravityAuthCard = computed(() =>
  selectedProvider.value?.engine === "antigravity"
  && selectedProvider.value.providerId === "gemini"
  && canLoadAntigravityAuth.value,
);
/** 非本机个人工作区无法读取 Antigravity CLI 登录态和内置模型，按工作区类型给出原因。 */
const antigravityCapabilityMessage = computed(() => {
  if (
    !effectiveWorkspaceId.value
    || selectedProvider.value?.engine !== "antigravity"
    || selectedProvider.value.providerId !== "gemini"
    || canLoadAntigravityAuth.value
  ) return "";
  const prefix = isSharedWorkspace.value
    ? "共享工作区不支持本机 Google 账号登录和内置 Gemini 模型"
    : "当前为远程登录工作区，Google 账号登录和内置 Gemini 模型仅支持桌面端本地工作区";
  return canUseEngineKeyRoute.value ? `${prefix}；可添加自配 API Key 使用。` : `${prefix}。`;
});
const antigravitySignedIn = computed(() => antigravityAuth.value?.signedIn === true);
const antigravityLoginFlow = computed(() => antigravityAuth.value?.login ?? null);
const antigravityLoginPending = computed(() => {
  const status = antigravityLoginFlow.value?.status;
  return status === "starting" || status === "pending";
});
const antigravityActionDisabled = computed(() =>
  !canUseEngineKeyRoute.value
  || antigravityAuthBusy.value !== null
  || (antigravityAuthLoading.value && !antigravityAuth.value));
const antigravityStatusText = computed(() => {
  if (antigravityAuthError.value) return antigravityAuthError.value;
  const status = antigravityAuth.value;
  if (!status) return "";
  const flow = status.login;
  if (flow && (flow.status === "starting" || flow.status === "pending")) {
    return flow.message || "等待在浏览器中完成 Google 登录，登录完成后自动更新状态。";
  }
  if (antigravitySignedIn.value || flow?.status === "success") return "";
  if (flow?.status === "failed") return flow.message || "登录失败，请重试";
  if (flow?.status === "cancelled") return flow.message || "已取消登录";
  if (!status.installed) return "未检测到本机 Antigravity CLI（agy），请先安装后再登录。";
  if (status.authSource === "local_api_key") return "检测到 GEMINI_API_KEY 环境变量；登录 Google 账号后可改用 OAuth。";
  if (status.authIssue) {
    return /尚未登录|not signed in/iu.test(status.authIssue)
      ? ""
      : `本机 Antigravity CLI 登录态不可用：${status.authIssue}`;
  }
  return "";
});

function clearAntigravityAuthPoll(): void {
  if (antigravityAuthPollTimer) {
    clearTimeout(antigravityAuthPollTimer);
    antigravityAuthPollTimer = null;
  }
}

function scheduleAntigravityAuthPoll(): void {
  clearAntigravityAuthPoll();
  const flow = antigravityLoginFlow.value;
  if (!flow || (flow.status !== "starting" && flow.status !== "pending")) return;
  const workspaceId = effectiveWorkspaceId.value;
  antigravityAuthPollTimer = setTimeout(() => {
    antigravityAuthPollTimer = null;
    if (!props.active || !canLoadAntigravityAuth.value || effectiveWorkspaceId.value !== workspaceId) return;
    void refreshAntigravityAuth({ silent: true });
  }, 1500);
}

/** Google 登录态变化后同步刷新引擎状态，确保现有会话输入区立即解除/恢复禁用。 */
function refreshEngineStatusAfterAntigravityAuth(workspaceId: string, requestContext: ApiRequestContext, shouldApply: () => boolean): void {
  void engineStore.refresh(requestContext, workspaceId, { shouldApply }).catch((error) => {
    if (isCancelledRequestError(error) || !shouldApply()) return;
    const details = isApiResultError(error) ? error.details as { requestId?: unknown } | undefined : undefined;
    console.error("[engine-keys.antigravity-auth.engine-refresh.failed]", {
      code: "ENGINE_STATUS_REFRESH_FAILED",
      requestId: typeof details?.requestId === "string" ? details.requestId : null,
      workspaceId,
      rootCause: error instanceof Error ? error.message : String(error),
    });
    message.warning("Antigravity 登录状态已更新，但引擎状态刷新失败，请稍后重试");
  });
}

async function refreshAntigravityAuth(options: { silent?: boolean } = {}): Promise<void> {
  if (!canLoadAntigravityAuth.value) {
    clearAntigravityAuthPoll();
    antigravityAuthRequestSeq += 1;
    antigravityAuth.value = null;
    antigravityAuthLoading.value = false;
    antigravityAuthError.value = null;
    return;
  }
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const requestSeq = ++antigravityAuthRequestSeq;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  if (!options.silent || !antigravityAuth.value) antigravityAuthLoading.value = Boolean(props.active);
  try {
    const wasSignedIn = antigravityAuth.value?.signedIn === true;
    const previousLoginStatus = antigravityAuth.value?.login?.status;
    const res = await getAntigravityAuthStatus(requestContext, workspaceId);
    if (requestSeq !== antigravityAuthRequestSeq || !shouldApply()) return;
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "读取 Antigravity 登录状态失败");
    antigravityAuth.value = res.auth;
    antigravityAuthError.value = null;
    if ((res.auth.signedIn && !wasSignedIn)
      || (res.auth.login?.status === "success" && previousLoginStatus !== "success")) {
      refreshEngineStatusAfterAntigravityAuth(workspaceId, requestContext, shouldApply);
    }
    scheduleAntigravityAuthPoll();
  } catch (error) {
    if (requestSeq !== antigravityAuthRequestSeq || !shouldApply() || isCancelledRequestError(error)) return;
    const text = error instanceof Error ? error.message : String(error);
    antigravityAuthError.value = text;
    if (!options.silent) message.error(text);
    scheduleAntigravityAuthPoll();
  } finally {
    if (requestSeq === antigravityAuthRequestSeq) antigravityAuthLoading.value = false;
  }
}

async function doAntigravityLoginStart(): Promise<void> {
  if (!canUseEngineKeyRoute.value || antigravityAuthBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  clearAntigravityAuthPoll();
  antigravityAuthRequestSeq += 1;
  antigravityAuthBusy.value = "login";
  antigravityAuthError.value = null;
  try {
    const res = await startAntigravityLogin(requestContext, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "启动 Antigravity 登录失败");
    antigravityAuth.value = res.auth;
    scheduleAntigravityAuthPoll();
    const flow = res.auth.login;
    if (flow && (flow.status === "starting" || flow.status === "pending")) {
      message.info("请在弹出的浏览器中完成 Google 登录");
    } else if (flow?.status === "failed") {
      message.error(flow.message || "启动 Antigravity 登录失败");
    }
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    antigravityAuthError.value = text;
    message.error(text);
  } finally {
    antigravityAuthBusy.value = null;
  }
}

async function doAntigravityLoginCancel(): Promise<void> {
  if (antigravityAuthBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  clearAntigravityAuthPoll();
  antigravityAuthRequestSeq += 1;
  antigravityAuthBusy.value = "cancel";
  try {
    const res = await cancelAntigravityLogin(requestContext, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "取消 Antigravity 登录失败");
    antigravityAuth.value = res.auth;
    message.info("已取消 Antigravity 登录");
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    antigravityAuthError.value = text;
    message.error(text);
    scheduleAntigravityAuthPoll();
  } finally {
    antigravityAuthBusy.value = null;
  }
}

async function doAntigravityLogout(): Promise<void> {
  if (!canUseEngineKeyRoute.value || antigravityAuthBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  clearAntigravityAuthPoll();
  antigravityAuthRequestSeq += 1;
  antigravityAuthBusy.value = "logout";
  try {
    let res = await logoutAntigravityAuth(requestContext, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    const conflict = !res.ok ? readRunningCodexTurnConflict(res) : null;
    if (conflict) {
      const confirmed = await new Promise<boolean>((resolve) => {
        Modal.confirm({
          title: "停止运行中的 Antigravity 回合并退出登录？",
          content: `${conflict.message}\n停止后普通回合会以手动中断结束。`,
          okText: "停止并退出登录",
          cancelText: "取消",
          okType: "danger",
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!confirmed) return;
      if (!shouldApply()) throw createCancelledRequestError("scope-change");
      res = await logoutAntigravityAuth(requestContext, workspaceId, { stopRunningTurns: true });
    }
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "退出 Antigravity 登录失败");
    antigravityAuth.value = res.auth;
    antigravityAuthError.value = null;
    message.success("已退出 Google 登录");
    await refresh(workspaceId);
    if (shouldApply()) refreshEngineStatusAfterAntigravityAuth(workspaceId, requestContext, shouldApply);
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    antigravityAuthError.value = text;
    message.error(text);
    scheduleAntigravityAuthPoll();
  } finally {
    antigravityAuthBusy.value = null;
  }
}

watch(showAntigravityAuthCard, (show) => {
  // 不在切换供应商时清空登录态：sidebar 的 Gemini 活跃标记依赖该状态，进行中的登录轮询也继续更新。
  if (!show) return;
  if (props.active) void refreshAntigravityAuth();
});

/* Claude 本机账号登录：仅个人本机工作区可用，不因切换供应商中断登录状态读取。 */
const canLoadClaudeAuth = computed(() => Boolean(
  effectiveWorkspaceId.value
  && !isSharedWorkspace.value
  && isDesktopWorkspace(config, effectiveWorkspaceId.value),
));
const showClaudeAuthCard = computed(() =>
  selectedProvider.value?.engine === "claude"
  && selectedProvider.value.providerId === "anthropic"
  && canLoadClaudeAuth.value,
);
const claudeSignedIn = computed(() => claudeAuth.value?.signedIn === true);
const claudeLoginFlow = computed(() => claudeAuth.value?.login ?? null);
const claudeLoginPending = computed(() => {
  const status = claudeLoginFlow.value?.status;
  return status === "starting" || status === "pending" || status === "verifying";
});
const claudeLoginCodeStage = computed(() =>
  claudeLoginFlow.value?.status === "pending");
const claudeAuthActionDisabled = computed(() =>
  !canUseEngineKeyRoute.value
  || claudeAuthBusy.value !== null
  || (claudeAuthLoading.value && !claudeAuth.value));
const claudeLoginSubmitDisabled = computed(() =>
  claudeAuthActionDisabled.value || !claudeLoginCode.value.trim());
const claudeAuthStatusText = computed(() => {
  if (claudeAuthError.value) return claudeAuthError.value;
  const status = claudeAuth.value;
  if (!status) return "";
  const flow = status.login;
  if (flow?.status === "starting") return flow.message || "正在启动 Claude 登录...";
  if (flow?.status === "pending") return flow.message || "请在浏览器中登录 Claude 账号，然后粘贴授权码。";
  if (flow?.status === "verifying") return flow.message || "正在验证授权码...";
  if (claudeSignedIn.value || flow?.status === "success") return "";
  if (flow?.status === "failed") return flow.message || "登录失败，请重试";
  if (flow?.status === "cancelled") return flow.message || "已取消登录";
  if (!status.installed) return "未检测到本机 Claude CLI，请先安装 Claude CLI 后再登录。";
  if (status.authSource === "local_api_key") return "检测到本机 Claude API Key；登录 Claude 账号后可改用 OAuth。";
  if (status.authIssue) {
    return /尚未登录|not signed in|缺少\s*refreshToken/iu.test(status.authIssue)
      ? ""
      : `本机 Claude CLI 登录态不可用：${status.authIssue}`;
  }
  return "";
});

function clearClaudeAuthPoll(): void {
  if (claudeAuthPollTimer) {
    clearTimeout(claudeAuthPollTimer);
    claudeAuthPollTimer = null;
  }
}

function scheduleClaudeAuthPoll(): void {
  clearClaudeAuthPoll();
  const flow = claudeLoginFlow.value;
  if (!flow || (flow.status !== "starting" && flow.status !== "pending" && flow.status !== "verifying")) return;
  const workspaceId = effectiveWorkspaceId.value;
  claudeAuthPollTimer = setTimeout(() => {
    claudeAuthPollTimer = null;
    if (!props.active || !canLoadClaudeAuth.value || effectiveWorkspaceId.value !== workspaceId) return;
    void refreshClaudeAuth({ silent: true });
  }, 1500);
}

/** Claude 登录态变化后同步刷新引擎状态，确保现有会话输入区立即解除/恢复禁用。 */
function refreshEngineStatusAfterClaudeAuth(workspaceId: string, requestContext: ApiRequestContext, shouldApply: () => boolean): void {
  void engineStore.refresh(requestContext, workspaceId, { shouldApply }).catch((error) => {
    if (isCancelledRequestError(error) || !shouldApply()) return;
    const details = isApiResultError(error) ? error.details as { requestId?: unknown } | undefined : undefined;
    console.error("[engine-keys.claude-auth.engine-refresh.failed]", {
      code: "ENGINE_STATUS_REFRESH_FAILED",
      requestId: typeof details?.requestId === "string" ? details.requestId : null,
      workspaceId,
      rootCause: error instanceof Error ? error.message : String(error),
    });
    message.warning("Claude 登录状态已更新，但引擎状态刷新失败，请稍后重试");
  });
}

async function refreshClaudeAuth(options: { silent?: boolean } = {}): Promise<void> {
  if (!canLoadClaudeAuth.value) {
    clearClaudeAuthPoll();
    claudeAuthRequestSeq += 1;
    claudeAuth.value = null;
    claudeAuthLoading.value = false;
    claudeAuthError.value = null;
    return;
  }
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const requestSeq = ++claudeAuthRequestSeq;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  if (!options.silent || !claudeAuth.value) claudeAuthLoading.value = Boolean(props.active);
  try {
    const wasSignedIn = claudeAuth.value?.signedIn === true;
    const previousLoginStatus = claudeAuth.value?.login?.status;
    const res = await getClaudeAuthStatus(requestContext, workspaceId);
    if (requestSeq !== claudeAuthRequestSeq || !shouldApply()) return;
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "读取 Claude 登录状态失败");
    claudeAuth.value = res.auth;
    claudeAuthError.value = null;
    if ((res.auth.signedIn && !wasSignedIn)
      || (res.auth.login?.status === "success" && previousLoginStatus !== "success")) {
      refreshEngineStatusAfterClaudeAuth(workspaceId, requestContext, shouldApply);
    }
    scheduleClaudeAuthPoll();
  } catch (error) {
    if (requestSeq !== claudeAuthRequestSeq || !shouldApply() || isCancelledRequestError(error)) return;
    const text = error instanceof Error ? error.message : String(error);
    claudeAuthError.value = text;
    if (!options.silent) message.error(text);
    scheduleClaudeAuthPoll();
  } finally {
    if (requestSeq === claudeAuthRequestSeq) claudeAuthLoading.value = false;
  }
}

async function doClaudeLoginStart(): Promise<void> {
  if (!canUseEngineKeyRoute.value || claudeAuthBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  clearClaudeAuthPoll();
  claudeAuthRequestSeq += 1;
  claudeAuthBusy.value = "login";
  claudeAuthError.value = null;
  claudeLoginCode.value = "";
  try {
    const res = await startClaudeLogin(requestContext, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "启动 Claude 登录失败");
    claudeAuth.value = res.auth;
    scheduleClaudeAuthPoll();
    const flow = res.auth.login;
    if (flow && (flow.status === "starting" || flow.status === "pending")) {
      message.info("请在弹出的浏览器中登录 Claude 账号，然后粘贴页面显示的授权码");
    } else if (flow?.status === "failed") {
      message.error(flow.message || "启动 Claude 登录失败");
    }
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    claudeAuthError.value = text;
    message.error(text);
    if (shouldApply()) void refreshClaudeAuth({ silent: true });
  } finally {
    claudeAuthBusy.value = null;
  }
}

async function doClaudeLoginSubmit(): Promise<void> {
  if (!canUseEngineKeyRoute.value || claudeAuthBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  const code = claudeLoginCode.value.trim();
  if (!workspaceId) return;
  if (!code) {
    message.warning("请粘贴浏览器显示的完整授权码");
    return;
  }
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  clearClaudeAuthPoll();
  claudeAuthRequestSeq += 1;
  claudeAuthBusy.value = "submit";
  claudeAuthError.value = null;
  const wasSignedIn = claudeAuth.value?.signedIn === true;
  const previousLoginStatus = claudeAuth.value?.login?.status;
  try {
    const res = await submitClaudeLoginCode(requestContext, workspaceId, { code });
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "提交 Claude 授权码失败");
    claudeAuth.value = res.auth;
    claudeLoginCode.value = "";
    if ((res.auth.signedIn && !wasSignedIn)
      || (res.auth.login?.status === "success" && previousLoginStatus !== "success")) {
      refreshEngineStatusAfterClaudeAuth(workspaceId, requestContext, shouldApply);
    }
    scheduleClaudeAuthPoll();
    const flowStatus = res.auth.login?.status;
    if (flowStatus === "success") {
      message.success("Claude 账号登录成功");
    } else if (flowStatus === "failed") {
      message.error(res.auth.login?.message || "Claude 授权码验证失败");
    } else {
      message.info("已提交授权码，正在验证 Claude 登录");
    }
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    claudeAuthError.value = text;
    message.error(text);
    scheduleClaudeAuthPoll();
  } finally {
    claudeAuthBusy.value = null;
  }
}

async function doClaudeLoginCancel(): Promise<void> {
  if (!canUseEngineKeyRoute.value || claudeAuthBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  clearClaudeAuthPoll();
  claudeAuthRequestSeq += 1;
  claudeAuthBusy.value = "cancel";
  try {
    const res = await cancelClaudeLogin(requestContext, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "取消 Claude 登录失败");
    claudeAuth.value = res.auth;
    claudeAuthError.value = null;
    claudeLoginCode.value = "";
    message.info("已取消 Claude 登录");
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    claudeAuthError.value = text;
    message.error(text);
    scheduleClaudeAuthPoll();
  } finally {
    claudeAuthBusy.value = null;
  }
}

async function doClaudeLogout(): Promise<void> {
  if (!canUseEngineKeyRoute.value || claudeAuthBusy.value) return;
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  clearClaudeAuthPoll();
  claudeAuthRequestSeq += 1;
  claudeAuthBusy.value = "logout";
  try {
    let res = await logoutClaudeAuth(requestContext, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    const conflict = !res.ok ? readRunningCodexTurnConflict(res) : null;
    if (conflict) {
      const confirmed = await new Promise<boolean>((resolve) => {
        Modal.confirm({
          title: "停止运行中的 Claude 回合并退出登录？",
          content: `${conflict.message}\n停止后普通回合会以手动中断结束。`,
          okText: "停止并退出登录",
          cancelText: "取消",
          okType: "danger",
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!confirmed) return;
      if (!shouldApply()) throw createCancelledRequestError("scope-change");
      res = await logoutClaudeAuth(requestContext, workspaceId, { stopRunningTurns: true });
    }
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "退出 Claude 登录失败");
    claudeAuth.value = res.auth;
    claudeAuthError.value = null;
    claudeLoginCode.value = "";
    message.success("已退出 Claude 登录");
    await refresh(workspaceId);
    if (shouldApply()) refreshEngineStatusAfterClaudeAuth(workspaceId, requestContext, shouldApply);
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    claudeAuthError.value = text;
    message.error(text);
    scheduleClaudeAuthPoll();
  } finally {
    claudeAuthBusy.value = null;
  }
}

watch(showClaudeAuthCard, (show) => {
  if (!show || !props.active) return;
  void refreshClaudeAuth();
});

watch(() => scopeSnapshot.value.lastUpdatedAt, (updatedAt, previous) => {
  if (updatedAt == null || updatedAt === previous) return;
  if (props.active && showCodexSubscriptionCard.value) void refreshCodexSubscription({ silent: true });
});

onBeforeUnmount(() => {
  clearCodexSubscriptionPoll();
  codexSubscriptionRequestSeq += 1;
  clearAntigravityAuthPoll();
  antigravityAuthRequestSeq += 1;
  clearClaudeAuthPoll();
  claudeAuthRequestSeq += 1;
  claudeLoginCode.value = "";
});

/** 启用当前供应商的内置 Key，或重验当前记录并保留默认选择。 */
async function syncBuiltInRelay(target: BuiltInRelayTarget, revalidateKeyId?: string): Promise<void> {
  const workspaceId = effectiveWorkspaceId.value;
  const shouldApply = captureRelayScope();
  if (!canUseEngineKeyRoute.value || !workspaceId) {
    message.info(disabledReason.value || "当前工作区暂不能维护大模型 Key");
    return;
  }
  if (!config.isAccountSession) {
    message.info("请先登录账号后再启用内置中转");
    return;
  }
  if (!revalidateKeyId && !canOperateBuiltInRelayTarget(target)) {
    await loadBuiltInRelayAvailability({ refresh: true, notifyOnError: true });
    if (!shouldApply()) return;
    if (!canOperateBuiltInRelayTarget(target)) {
      if (effectiveWorkspaceId.value === workspaceId) {
        message.info(relayAvailability.value.message || "当前供应商未配置内置中转分组");
      }
      return;
    }
  }
  relaySyncingProvider.value = target.providerId;
  try {
    try {
      await builtInRelay.syncBuiltInRelayKey(target, workspaceId, shouldApply, { revalidateKeyId });
    } catch (error) {
      if (revalidateKeyId) throw error;
      const conflict = readRunningCodexTurnConflict(error);
      if (!conflict) throw error;
      if (!shouldApply()) return;
      const confirmed = await confirmRunningCodexTurnStop(conflict);
      if (!confirmed || !shouldApply()) return;
      await builtInRelay.syncBuiltInRelayKey(target, workspaceId, shouldApply, { stopRunningTurns: true });
    }
    if (shouldApply()) message.success(revalidateKeyId ? "内置中转 Key 已验证" : "内置中转 Key 已启用");
  } catch (error) {
    if (shouldApply() && !isCancelledRequestError(error)) {
      message.error(toBuiltInRelayDisplayText(error instanceof Error ? error.message : String(error)));
    }
  } finally {
    relaySyncingProvider.value = null;
  }
}

/** 聚焦后解除标签只读，避免浏览器把站点登录账号自动填入。 */
function enableLabelInput() {
  labelInputReadonly.value = false;
}

/** 聚焦后解除 API Key 只读，避免密码管理器把站点登录密码自动填入。 */
function enableApiKeyInput() {
  apiKeyInputReadonly.value = false;
}

/** 重置表单，并按当前作用域预选引擎与供应商。 */
function resetForm() {
  editingId.value = null;
  formEngine.value = props.engineScope ?? "claude";
  formProviderId.value = resolveDefaultProviderId(formEngine.value);
  formLabel.value = "";
  formApiKey.value = "";
  formBaseUrl.value = "";
  labelInputReadonly.value = true;
  apiKeyInputReadonly.value = true;
  testingKey.value = false;
  testResult.value = null;
}

/** 打开新增弹框：可指定预选引擎与供应商（用于 sidebar 当前 provider 的「添加 Key」按钮）。 */
function openAddModal(engine?: EngineType, providerId?: EngineModelProviderId) {
  resetForm();
  if (engine) {
    formEngine.value = engine;
    formProviderId.value = providerId ?? resolveDefaultProviderId(engine);
  }
  // 新建时按当前供应商预填默认 Base URL，用户可直接采用或覆盖。
  formBaseUrl.value = resolveDefaultBaseUrl(formEngine.value, formProviderId.value);
  modalVisible.value = true;
}

/** 打开编辑弹框；来源不明的历史项必须重新录入秘密。 */
function startEdit(k: EngineKeyEntry) {
  resetForm();
  editingId.value = k.id;
  formEngine.value = k.engine;
  formProviderId.value = k.providerId;
  formLabel.value = k.label;
  formApiKey.value = k.source === "unknown" ? "" : k.apiKey;
  formBaseUrl.value = k.baseUrl ?? "";
  modalVisible.value = true;
}

/** 关闭弹框（取消或保存成功后调用）。 */
function closeModal() {
  modalVisible.value = false;
  resetForm();
}

/** 刷新仅提交当前账号所有者的列表，旧 owner 的迟到结果按作用域取消。 */
async function refresh(workspaceId: string = effectiveWorkspaceId.value) {
  if (!props.active || !workspaceId || workspaceId !== effectiveWorkspaceId.value) return;
  if (!canUseEngineKeyRoute.value) return;
  const shouldApply = captureRelayScope();
  try {
    await engineKeys.refresh(captureKeyRequestContext(shouldApply), workspaceId, shouldApply);
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    if (effectiveWorkspaceId.value === workspaceId) {
      message.error(failure instanceof Error ? failure.message : String(failure));
    }
  }
}

/** 保存 Key；确认重试与后续提示始终绑定发起时的账号所有者。 */
async function doSubmit() {
  if (!canUseEngineKeyRoute.value) {
    message.info(disabledReason.value || "当前工作区暂不能维护大模型 Key");
    return;
  }
  const isEdit = !!editingId.value;
  const label = formLabel.value.trim();
  const apiKey = formApiKey.value.trim();
  const baseUrl = formBaseUrl.value.trim() || null;
  if (!label) { message.warning("请输入标签"); return; }
  if (!apiKey) { message.warning("请输入 API Key"); return; }
  if (props.engineScope && formEngine.value !== props.engineScope) { message.warning("当前页签不支持该引擎"); return; }
  if (props.providerScope && formProviderId.value !== props.providerScope) { message.warning("当前页签不支持该供应商"); return; }
  if (requiresClaudeCompatibleBaseUrl(formEngine.value, formProviderId.value) && !baseUrl) {
    message.warning(`${getProviderDisplayLabel(formProviderId.value)} 供应商需要填写 Base URL`);
    return;
  }
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  submitting.value = true;
  try {
    const payload: UpsertEngineKeyRequestBody = { label, engine: formEngine.value, providerId: formProviderId.value, apiKey, baseUrl };
    if (editingId.value) payload.id = editingId.value;
    let res = await upsertEngineKey(requestContext, payload, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    const conflict = !res.ok ? readRunningCodexTurnConflict(res) : null;
    if (conflict) {
      const confirmed = await confirmRunningCodexTurnStop(conflict);
      if (!confirmed) return;
      if (!shouldApply()) throw createCancelledRequestError("scope-change");
      res = await upsertEngineKey(requestContext, { ...payload, stopRunningTurns: true }, workspaceId);
    }
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (res.ok) {
      message.success(isEdit ? "Key 已更新" : "Key 已添加");
      trackProductEvent("settings_save_success", { settings_panel: "engine_keys", settings_action: isEdit ? "update_key" : "add_key", source: "settings" });
      closeModal();
      await refresh(workspaceId);
    } else {
      trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: isEdit ? "update_key" : "add_key", source: "settings", error_code_group: "request_rejected" });
      message.error((res as any).message ?? (isEdit ? "更新失败" : "添加失败"));
    }
  } catch (e) {
    const failure = shouldApply() ? e : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: isEdit ? "update_key" : "add_key", source: "settings", error_code_group: "request_error" });
    message.error(failure instanceof Error ? failure.message : String(failure));
  } finally {
    submitting.value = false;
  }
}

/** 当前待测配置签名；请求返回时用它拒绝已过期表单的结果。 */
function currentTestSignature(): string {
  return JSON.stringify([formEngine.value, formProviderId.value, formApiKey.value.trim(), formBaseUrl.value.trim()]);
}

/** 测试弹框内未保存的 Key 配置；结果保留在弹框内，失败不改变表单。 */
async function doTestKey() {
  if (testingKey.value || testingKeyId.value || submitting.value) return;
  if (!canUseEngineKeyRoute.value) {
    message.info(disabledReason.value || "当前工作区暂不能维护大模型 Key");
    return;
  }
  const apiKey = formApiKey.value.trim();
  const baseUrl = formBaseUrl.value.trim() || null;
  if (!apiKey) { message.warning("请输入 API Key"); return; }
  if (requiresClaudeCompatibleBaseUrl(formEngine.value, formProviderId.value) && !baseUrl) {
    message.warning(`${getProviderDisplayLabel(formProviderId.value)} 供应商需要填写 Base URL`);
    return;
  }
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  const signature = currentTestSignature();
  testingKey.value = true;
  testResult.value = null;
  try {
    const res = await testEngineKey(requestContext, {
      engine: formEngine.value,
      providerId: formProviderId.value,
      apiKey,
      baseUrl,
    }, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (signature !== currentTestSignature()) {
      testResult.value = { ok: false, message: "测试期间配置已变更，请重新测试。" };
      return;
    }
    if (res.ok) {
      const detail = [res.model, res.latencyMs != null ? `${res.latencyMs}ms` : ""].filter(Boolean).join(" · ");
      testResult.value = { ok: true, message: detail || "供应商已接受测试请求" };
    } else {
      testResult.value = { ok: false, message: res.message ?? "连接失败，请检查 Key 和 Base URL" };
    }
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    testResult.value = signature !== currentTestSignature()
      ? { ok: false, message: "测试期间配置已变更，请重新测试。" }
      : { ok: false, message: failure instanceof Error ? failure.message : String(failure) };
  } finally {
    testingKey.value = false;
  }
}

/** 测试已保存 Key；结果只提示，不修改表单与当前默认 Key。 */
async function doTestSavedKey(k: EngineKeyEntry) {
  if (testingKeyId.value || testingKey.value || submitting.value) return;
  if (!canUseEngineKeyRoute.value) {
    message.info(disabledReason.value || "当前工作区暂不能维护大模型 Key");
    return;
  }
  const apiKey = k.apiKey.trim();
  if (!apiKey) { message.warning("请先编辑并重新录入 API Key，再测试连接。"); return; }
  const baseUrl = (k.baseUrl ?? "").trim() || null;
  if (requiresClaudeCompatibleBaseUrl(k.engine, k.providerId) && !baseUrl) {
    message.warning(`${getProviderDisplayLabel(k.providerId)} 供应商需要填写 Base URL`);
    return;
  }
  const workspaceId = effectiveWorkspaceId.value;
  if (!workspaceId) return;
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  const signature = JSON.stringify([k.id, k.engine, k.providerId, apiKey, baseUrl]);
  const currentSignature = (): string | null => {
    const current = keys.value.find(item => item.id === k.id);
    return current ? JSON.stringify([current.id, current.engine, current.providerId, current.apiKey.trim(), (current.baseUrl ?? "").trim() || null]) : null;
  };
  testingKeyId.value = k.id;
  try {
    const res = await testEngineKey(requestContext, {
      engine: k.engine,
      providerId: k.providerId,
      apiKey,
      baseUrl,
    }, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (currentSignature() !== signature) { message.warning("测试期间配置已变更，请重新测试。"); return; }
    if (res.ok) {
      const detail = [res.model, res.latencyMs != null ? `${res.latencyMs}ms` : ""].filter(Boolean).join(" · ");
      message.success(detail ? `连接成功 · ${detail}` : "连接成功");
    } else {
      message.error(res.message ?? "连接失败，请检查 Key 和 Base URL");
    }
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    if (currentSignature() !== signature) { message.warning("测试期间配置已变更，请重新测试。"); return; }
    message.error(failure instanceof Error ? failure.message : String(failure));
  } finally {
    if (testingKeyId.value === k.id) testingKeyId.value = null;
  }
}

/** 空自配 Key 先要求重录；跨账号的旧确认不得停止新账号的 Codex 回合。 */
async function doActivate(id: string) {
  const workspaceId = effectiveWorkspaceId.value;
  if (!canUseEngineKeyRoute.value || !workspaceId) {
    message.info(disabledReason.value || "当前工作区暂不能维护大模型 Key");
    return;
  }
  const key = keys.value.find((item) => item.id === id) ?? null;
  const target = key ? getKeyRelayTarget(key) : null;
  if (target) {
    await syncBuiltInRelay(target, key && needsBuiltInRelayRevalidation(key) ? key.id : undefined);
    return;
  }
  if (key && key.source !== "builtin" && !key.apiKey.trim()) {
    message.warning("请先编辑并重新录入 API Key，再启用。");
    return;
  }
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  switchingId.value = id;
  try {
    let res = await activateEngineKey(requestContext, { id }, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    const conflict = !res.ok ? readRunningCodexTurnConflict(res) : null;
    if (conflict) {
      const confirmed = await confirmRunningCodexTurnStop(conflict);
      if (!confirmed) return;
      if (!shouldApply()) throw createCancelledRequestError("scope-change");
      res = await activateEngineKey(requestContext, { id, stopRunningTurns: true }, workspaceId);
    }
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (res.ok) {
      message.success("已启用");
      trackProductEvent("settings_save_success", { settings_panel: "engine_keys", settings_action: "activate_key", source: "settings" });
      await refresh(workspaceId);
    } else {
      trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: "activate_key", source: "settings", error_code_group: "request_rejected" });
      message.error((res as any).message ?? "切换失败");
    }
  } catch (e) {
    const failure = shouldApply() ? e : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: "activate_key", source: "settings", error_code_group: "request_error" });
    message.error(failure instanceof Error ? failure.message : String(failure));
  } finally {
    switchingId.value = null;
  }
}

/** 取消启用当前 Key；迟到响应只影响发起时的账号所有者。 */
/** 将内置中转 Key 发送到当前账号注册邮箱，不在界面暴露明文。 */
async function sendBuiltInRelayKeyToEmail(k: EngineKeyEntry): Promise<void> {
  const target = getKeyRelayTarget(k);
  if (!target || sendingRelayKeyId.value) return;
  if (!canUseEngineKeyRoute.value || !config.isAccountSession) {
    message.info(disabledReason.value || "请先登录账号后再发送内置中转 Key");
    return;
  }
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  sendingRelayKeyId.value = k.id;
  try {
    const res = await sendMyRelayKeyToEmail(requestContext, { providerId: target.providerId });
    if (!shouldApply()) return;
    if (!res.ok) throw new Error((res as { message?: string }).message ?? "发送内置中转 Key 失败");
    message.success(`已将 ${target.label} 内置中转 Key 发送至注册邮箱${res.recipient ? ` ${res.recipient}` : ""}`);
  } catch (error) {
    const failure = shouldApply() ? error : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    const text = failure instanceof Error ? failure.message : String(failure);
    console.error("[engine-keys.relay-key-send.failed]", {
      code: "RELAY_KEY_SEND_FAILED",
      requestId: isApiResultError(failure) && typeof (failure.details as { requestId?: unknown } | undefined)?.requestId === "string"
        ? (failure.details as { requestId: string }).requestId : null,
      workspaceId: effectiveWorkspaceId.value,
      keyId: k.id,
      providerId: target.providerId,
      rootCause: text,
    });
    message.error(text);
  } finally {
    sendingRelayKeyId.value = null;
  }
}

async function doDeactivate(id: string) {
  const workspaceId = effectiveWorkspaceId.value;
  if (!canUseEngineKeyRoute.value || !workspaceId) {
    message.info(disabledReason.value || "当前工作区暂不能维护大模型 Key");
    return;
  }
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  deactivatingId.value = id;
  try {
    let res = await deactivateEngineKey(requestContext, { id }, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    const conflict = !res.ok ? readRunningCodexTurnConflict(res) : null;
    if (conflict) {
      const confirmed = await confirmRunningCodexTurnStop(conflict, { title: "停止运行中的回合并停用 Key？", actionLabel: "停用" });
      if (!confirmed) return;
      if (!shouldApply()) throw createCancelledRequestError("scope-change");
      res = await deactivateEngineKey(requestContext, { id, stopRunningTurns: true }, workspaceId);
    }
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (res.ok) {
      message.success("已取消启用");
      trackProductEvent("settings_save_success", { settings_panel: "engine_keys", settings_action: "deactivate_key", source: "settings" });
      await refresh(workspaceId);
    } else {
      trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: "deactivate_key", source: "settings", error_code_group: "request_rejected" });
      message.error((res as any).message ?? "取消启用失败");
    }
  } catch (e) {
    const failure = shouldApply() ? e : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: "deactivate_key", source: "settings", error_code_group: "request_error" });
    message.error(failure instanceof Error ? failure.message : String(failure));
  } finally {
    deactivatingId.value = null;
  }
}

/** 删除指定 Key；仅向仍有效的账号所有者提示并刷新列表。 */
async function doDelete(id: string) {
  const workspaceId = effectiveWorkspaceId.value;
  if (!canUseEngineKeyRoute.value || !workspaceId) {
    message.info(disabledReason.value || "当前工作区暂不能维护大模型 Key");
    return;
  }
  const shouldApply = captureRelayScope();
  const requestContext = captureKeyRequestContext(shouldApply);
  deletingId.value = id;
  try {
    let res = await deleteEngineKey(requestContext, { id }, workspaceId);
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    const conflict = !res.ok ? readRunningCodexTurnConflict(res) : null;
    if (conflict) {
      const confirmed = await confirmRunningCodexTurnStop(conflict, { title: "停止运行中的回合并删除 Key？", actionLabel: "删除" });
      if (!confirmed) return;
      if (!shouldApply()) throw createCancelledRequestError("scope-change");
      res = await deleteEngineKey(requestContext, { id, stopRunningTurns: true }, workspaceId);
    }
    if (!shouldApply()) throw createCancelledRequestError("scope-change");
    if (res.ok) {
      message.success("已删除");
      trackProductEvent("settings_save_success", { settings_panel: "engine_keys", settings_action: "delete_key", source: "settings" });
      await refresh(workspaceId);
    } else {
      trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: "delete_key", source: "settings", error_code_group: "request_rejected" });
      message.error((res as any).message ?? "删除失败");
    }
  } catch (e) {
    const failure = shouldApply() ? e : createCancelledRequestError("scope-change");
    if (isCancelledRequestError(failure)) return;
    trackProductEvent("settings_save_failed", { settings_panel: "engine_keys", settings_action: "delete_key", source: "settings", error_code_group: "request_error" });
    message.error(failure instanceof Error ? failure.message : String(failure));
  } finally {
    deletingId.value = null;
  }
}

onMounted(() => {
  void refresh();
  if (props.active) {
    void refreshCodexSubscription();
    void refreshAntigravityAuth();
    void refreshClaudeAuth();
    void loadBuiltInRelayAvailability({ refresh: true });
  }
});

watch(() => [props.active, effectiveWorkspaceId.value] as const, ([active, workspaceId], previous) => {
  const [prevActive, prevWorkspaceId] = previous ?? [undefined, undefined];
  if (prevWorkspaceId !== undefined && prevWorkspaceId !== workspaceId) {
    invalidateCodexSubscriptionRequests();
    codexSubscription.value = null;
    codexSubscriptionError.value = null;
    antigravityAuthRequestSeq += 1;
    antigravityAuth.value = null;
    antigravityAuthError.value = null;
    antigravityAuthLoading.value = false;
    clearAntigravityAuthPoll();
    claudeAuthRequestSeq += 1;
    claudeAuth.value = null;
    claudeAuthError.value = null;
    claudeAuthLoading.value = false;
    clearClaudeAuthPoll();
    claudeLoginCode.value = "";
  }
  if (!active) {
    clearCodexSubscriptionPoll();
    invalidateCodexSubscriptionRequests();
    clearAntigravityAuthPoll();
    antigravityAuthRequestSeq += 1;
    clearClaudeAuthPoll();
    claudeAuthRequestSeq += 1;
    return;
  }
  if (prevActive === active && prevWorkspaceId === workspaceId) return;
  void refresh(workspaceId);
  if (canLoadCodexSubscription.value) void refreshCodexSubscription({ silent: true });
  if (canLoadAntigravityAuth.value) void refreshAntigravityAuth({ silent: true });
  if (canLoadClaudeAuth.value) void refreshClaudeAuth({ silent: true });
  void loadBuiltInRelayAvailability({ refresh: !prevActive });
});

watch([() => config.connected, () => config.isAccountSession, () => config.serverWsOrigin, () => config.sessionToken, () => config.userSummary?.userId, () => config.desktopCloudAccountLinked, () => config.desktopCloudAccount?.generation], () => {
  if (!props.active) return;
  void loadBuiltInRelayAvailability();
});

// 断线或换代会改变内置凭据的可用性，即使本地 Key 记录未改变。
watch([() => config.desktopCloudAccountLinked, () => config.desktopCloudAccount?.generation], () => {
  if (props.active && isDesktopWorkspace(config, effectiveWorkspaceId.value)) void refresh();
});

watch(isEffectiveWorkspaceClientOnline, (online) => {
  if (props.active && (online || isSharedWorkspace.value)) void refresh();
});

watch(() => canUseEngineKeyRoute.value, (ready, previous) => {
  if (props.active && ready && ready !== previous) void refresh();
});

watch(formEngine, (engine) => {
  const allowed = providerOptions.value.some((option) => option.value === formProviderId.value);
  if (!allowed) formProviderId.value = resolveDefaultProviderId(engine);
});

/** 切换供应商时跟随默认 Base URL；编辑既有 Key、或用户已自定义过（值不再是旧默认值）时保留原值。 */
watch(formProviderId, (providerId, previousProviderId) => {
  if (editingId.value) return;
  const current = formBaseUrl.value.trim();
  if (current && current !== resolveDefaultBaseUrl(formEngine.value, previousProviderId)) return;
  formBaseUrl.value = resolveDefaultBaseUrl(formEngine.value, providerId);
});
// 修改任一连接参数后旧测试结果不再可信，必须重新测试。
watch([formEngine, formProviderId, formApiKey, formBaseUrl], () => {
  testResult.value = null;
});
</script>

<template>
  <div class="ek-panel" :class="{ 'ek-panel--h5': props.surface === 'h5', 'ek-panel--fill': props.fillHeight }">
    <a-alert
      v-if="disabledReason && !props.hideDisabledReasonAlert"
      class="ek-panel__notice settings-inline-note"
      type="info"
      show-icon
      :message="disabledReason"
    />
    <a-alert
      v-else-if="isSharedWorkspace && canMaintainSharedHostKeys"
      class="ek-panel__notice"
      type="success"
      show-icon
      message="正在维护共享工作区 Host 的大模型 Key"
    />
    <a-alert
      v-if="desktopAutoKeyFailed"
      class="ek-panel__notice"
      type="error"
      show-icon
      :message="desktopAutoKeyFailureMessage"
    />
    <a-alert
      v-if="autoEnableNotice"
      class="ek-panel__notice"
      :type="autoEnableNotice.kind === 'success' ? 'success' : 'warning'"
      show-icon
      closable
      :message="autoEnableNotice.message"
      @close="dismissAutoEnableNotice"
    />
    <a-spin
      :spinning="initialLoading"
      wrapper-class-name="ek-panel__initial-loading"
    >
      <div class="ek-panel__body" :class="{ 'is-models-hidden': !showCustomModelsPanel }">
      <div class="ek-panel__layout" :class="{ 'is-single': !showSidebar, 'is-models': props.surface === 'h5' && mobileSection === 'models' }">
      <!-- 左侧 provider 列表（单 scope 场景下隐藏） -->
      <aside v-if="showSidebar" class="ek-panel__sidebar">
        <button
          v-for="p in sidebarProviders"
          :key="providerDescriptorKey(p)"
          type="button"
          class="ek-panel__sidebar-item"
          :class="{ 'is-selected': selectedProviderKey === providerDescriptorKey(p) }"
          @click="selectedProviderKey = providerDescriptorKey(p)"
         data-analytics-event="engine_keys_panel_selected_provider_id">
          <div class="ek-panel__sidebar-item-header">
            <span class="ek-panel__sidebar-item-dot" :class="{ 'is-active': providerHasActive(p) }" />
            <span class="ek-panel__sidebar-item-label">{{ p.label }}</span>
          </div>
          <div class="ek-panel__sidebar-item-meta">
            <span>{{ p.engineLabel }}</span>
            <span class="ek-panel__sidebar-item-count">{{ providerKeyCount(p) }} {{ props.surface === 'h5' ? '个密钥' : 'keys' }}</span>
          </div>
        </button>
      </aside>

      <div v-if="props.surface === 'h5'" class="ek-panel__mobile-tabs" role="tablist" aria-label="模型与密钥内容">
        <button type="button" role="tab" :aria-selected="mobileSection === 'keys'" @click="mobileSection = 'keys'" data-analytics-event="engine_keys_panel_mobile_section">密钥管理</button>
        <button type="button" role="tab" :aria-selected="mobileSection === 'models'" @click="mobileSection = 'models'" data-analytics-event="engine_keys_panel_mobile_section">{{ isDesktopWorkspace(config, effectiveWorkspaceId) ? "模型" : "自定义模型" }}</button>
      </div>

      <!-- 右侧 provider 详情 -->
      <section v-if="selectedProvider" v-show="props.surface !== 'h5' || mobileSection === 'keys'" class="ek-panel__detail">
        <header class="ek-panel__detail-header">
          <div class="ek-panel__detail-title-wrap">
            <div class="ek-panel__detail-title">连接密钥 <span v-if="displayedKeys.length" class="ek-panel__key-count">{{ displayedKeys.length }}</span></div>
            <div class="ek-panel__detail-subtitle">{{ selectedProvider.label }} · 管理访问凭证与服务地址</div>
          </div>
          <div v-if="canUseEngineKeyRoute" class="ek-panel__detail-actions">
            <a-button
              type="primary"
              :disabled="!canUseEngineKeyRoute"
              @click="openAddModal(selectedProvider.engine, selectedProvider.providerId)"
             data-analytics-event="engine_keys_panel_open_add_modal">
              <template #icon><PlusOutlined /></template>
              添加密钥
            </a-button>
          </div>
        </header>

        <div v-if="!currentRelayTarget && !displayedKeys.length && !showClaudeAuthCard && !showCodexSubscriptionCard && !showAntigravityAuthCard" class="ek-panel__empty">
          <a-button :disabled="!canUseEngineKeyRoute" @click="openAddModal(selectedProvider.engine, selectedProvider.providerId)" data-analytics-event="engine_keys_panel_open_add_modal">
            <template #icon><PlusOutlined /></template>
            添加密钥
          </a-button>
          <p class="ek-panel__empty-hint">{{ emptyStateHint }}</p>
        </div>

        <div v-else class="ek-panel__item-list">
          <!-- Claude 本机账号登录：仅个人本机工作区 Anthropic 供应商展示，使用 Claude CLI 本地 OAuth 登录态 -->
          <div
            v-if="showClaudeAuthCard"
            class="ek-panel__item"
            :class="{ 'ek-panel__item--active': claudeSignedIn }"
          >
            <div class="ek-panel__item-main">
              <div class="ek-panel__item-row ek-panel__item-title-row">
                <span class="ek-panel__item-label">Claude 账号</span>
                <span class="ek-panel__item-tag">本机 Claude CLI</span>
                <span v-if="claudeSignedIn" class="ek-panel__item-badge">
                  <CheckCircleFilled />已登录
                </span>
              </div>
              <div v-if="claudeAuthStatusText" class="ek-panel__item-row">
                <span class="ek-panel__item-hint">{{ claudeAuthStatusText }}</span>
              </div>
              <div v-if="claudeLoginPending && claudeLoginFlow?.verificationUrl" class="ek-panel__item-row">
                <span class="ek-panel__item-key-label">链接</span>
                <a
                  :href="claudeLoginFlow.verificationUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="ek-panel__item-url"
                >{{ claudeLoginFlow.verificationUrl }}</a>
              </div>
              <div v-if="claudeLoginCodeStage" class="ek-panel__item-row ek-panel__item-claude-code-row">
                <a-input-password
                  v-model:value="claudeLoginCode"
                  class="ek-panel__item-claude-code-input"
                  placeholder="粘贴浏览器显示的授权码（含 #）"
                  autocomplete="off"
                  :disabled="claudeAuthBusy !== null"
                  @pressEnter="doClaudeLoginSubmit"
                />
                <a-button
                  type="primary"
                  size="small"
                  :loading="claudeAuthBusy === 'submit'"
                  :disabled="claudeLoginSubmitDisabled"
                  data-analytics-event="engine_keys_panel_claude_login_submit"
                  @click="doClaudeLoginSubmit"
                >提交授权码</a-button>
              </div>
            </div>
            <div class="ek-panel__item-actions">
              <div class="ek-panel__item-actions-row">
                <a-button
                  v-if="!claudeLoginPending && !claudeSignedIn"
                  type="primary"
                  size="small"
                  :loading="claudeAuthBusy === 'login' || (claudeAuthLoading && !claudeAuth)"
                  :disabled="claudeAuthActionDisabled || claudeAuth?.installed === false"
                  data-analytics-event="engine_keys_panel_claude_login"
                  @click="doClaudeLoginStart"
                >登录 Claude</a-button>
                <a-button
                  v-if="claudeLoginPending"
                  size="small"
                  :loading="claudeAuthBusy === 'cancel'"
                  :disabled="!canUseEngineKeyRoute || (claudeAuthBusy !== null && claudeAuthBusy !== 'cancel')"
                  data-analytics-event="engine_keys_panel_claude_login_cancel"
                  @click="doClaudeLoginCancel"
                >取消登录</a-button>
                <a-button
                  v-if="!claudeLoginPending && claudeSignedIn"
                  size="small"
                  :loading="claudeAuthBusy === 'logout'"
                  :disabled="claudeAuthActionDisabled"
                  data-analytics-event="engine_keys_panel_claude_logout"
                  @click="doClaudeLogout"
                >退出登录</a-button>
              </div>
            </div>
          </div>

          <!-- Antigravity 本机 Google 登录：仅个人本机工作区展示，使用 Antigravity CLI 本地登录态 -->
          <div
            v-if="showAntigravityAuthCard"
            class="ek-panel__item"
            :class="{ 'ek-panel__item--active': antigravitySignedIn }"
          >
            <div class="ek-panel__item-main">
              <div class="ek-panel__item-row ek-panel__item-title-row">
                <span class="ek-panel__item-label">Google 账号</span>
                <span class="ek-panel__item-tag">本机 Antigravity CLI</span>
                <span v-if="antigravitySignedIn" class="ek-panel__item-badge">
                  <CheckCircleFilled />已登录
                </span>
              </div>
              <div v-if="antigravityStatusText" class="ek-panel__item-row">
                <span class="ek-panel__item-hint">{{ antigravityStatusText }}</span>
              </div>
              <div v-if="antigravityLoginPending && antigravityLoginFlow?.verificationUrl" class="ek-panel__item-row">
                <span class="ek-panel__item-key-label">链接</span>
                <a
                  :href="antigravityLoginFlow.verificationUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="ek-panel__item-url"
                >{{ antigravityLoginFlow.verificationUrl }}</a>
              </div>
            </div>
            <div class="ek-panel__item-actions">
              <div class="ek-panel__item-actions-row">
                <a-button
                  v-if="!antigravityLoginPending && !antigravitySignedIn"
                  type="primary"
                  size="small"
                  :loading="antigravityAuthBusy === 'login' || (antigravityAuthLoading && !antigravityAuth)"
                  :disabled="antigravityActionDisabled || antigravityAuth?.installed === false"
                  @click="doAntigravityLoginStart"
                >登录 Google</a-button>
                <a-button
                  v-if="antigravityLoginPending"
                  size="small"
                  :loading="antigravityAuthBusy === 'cancel'"
                  :disabled="antigravityAuthBusy !== null && antigravityAuthBusy !== 'cancel'"
                  @click="doAntigravityLoginCancel"
                >取消登录</a-button>
                <a-button
                  v-if="!antigravityLoginPending && antigravitySignedIn"
                  size="small"
                  :loading="antigravityAuthBusy === 'logout'"
                  :disabled="antigravityActionDisabled"
                  @click="doAntigravityLogout"
                >退出登录</a-button>
              </div>
            </div>
          </div>

          <!-- 本机 ChatGPT 官方订阅：仅个人本机工作区展示，使用 Codex CLI 本地 OAuth 登录态 -->
          <div
            v-if="showCodexSubscriptionCard"
            class="ek-panel__item"
            :class="{ 'ek-panel__item--active': codexSubscriptionSelected }"
          >
            <div class="ek-panel__item-main">
              <div class="ek-panel__item-row ek-panel__item-title-row">
                <span class="ek-panel__item-label">ChatGPT 账号</span>
                <span class="ek-panel__item-tag">本机 Codex CLI</span>
                <span v-if="codexSubscriptionLoggedIn" class="ek-panel__item-badge">
                  <CheckCircleFilled />已登录
                </span>
                <span v-if="codexSubscriptionSelected" class="ek-panel__item-badge">
                  <CheckCircleFilled />当前默认
                </span>
              </div>
              <div v-if="codexSubscriptionStatusText" class="ek-panel__item-row">
                <span class="ek-panel__item-hint">{{ codexSubscriptionStatusText }}</span>
              </div>
              <template v-if="codexSubscriptionLoginPending && codexSubscriptionLoginFlow">
                <div v-if="codexSubscriptionLoginFlow.verificationUrl" class="ek-panel__item-row">
                  <span class="ek-panel__item-key-label">链接</span>
                  <a
                    :href="codexSubscriptionLoginFlow.verificationUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="ek-panel__item-url"
                  >{{ codexSubscriptionLoginFlow.verificationUrl }}</a>
                </div>
                <div v-if="codexSubscriptionLoginFlow.userCode" class="ek-panel__item-row ek-panel__item-key-row">
                  <span class="ek-panel__item-key-label">代码</span>
                  <span class="ek-panel__item-key mono">{{ codexSubscriptionLoginFlow.userCode }}</span>
                </div>
                <div v-if="codexSubscriptionLoginFlow.expiresAt" class="ek-panel__item-row">
                  <span class="ek-panel__item-hint">一次性代码有效期至 {{ formatCodexSubscriptionExpiry(codexSubscriptionLoginFlow.expiresAt) }}</span>
                </div>
              </template>
            </div>
            <div class="ek-panel__item-actions">
              <div class="ek-panel__item-actions-row">
                <a-button
                  v-if="!codexSubscriptionLoginPending && codexSubscriptionLoggedIn && !codexSubscriptionSelected"
                  type="primary"
                  size="small"
                  :loading="codexSubscriptionBusy === 'select'"
                  :disabled="codexSubscriptionActionDisabled"
                  @click="doCodexSubscriptionSelect"
                  data-analytics-event="engine_keys_panel_codex_subscription_select"
                >设为当前凭据</a-button>
                <a-button
                  v-if="!codexSubscriptionLoginPending && !codexSubscriptionLoggedIn"
                  type="primary"
                  size="small"
                  :loading="codexSubscriptionBusy === 'login' || (codexSubscriptionLoading && !codexSubscription)"
                  :disabled="codexSubscriptionActionDisabled || codexSubscription?.installed === false"
                  @click="doCodexSubscriptionLoginStart"
                  data-analytics-event="engine_keys_panel_codex_subscription_login"
                >{{ codexSubscriptionLoginFlow?.status === 'failed' || codexSubscriptionLoginFlow?.status === 'expired' ? '重新登录' : '登录 ChatGPT' }}</a-button>
                <a-button
                  v-if="codexSubscriptionLoginPending"
                  size="small"
                  :loading="codexSubscriptionBusy === 'cancel'"
                  :disabled="codexSubscriptionBusy !== null && codexSubscriptionBusy !== 'cancel'"
                  @click="doCodexSubscriptionLoginCancel"
                  data-analytics-event="engine_keys_panel_codex_subscription_cancel"
                >取消登录</a-button>
                <a-button
                  v-if="!codexSubscriptionLoginPending && codexSubscriptionLoggedIn"
                  size="small"
                  :loading="codexSubscriptionBusy === 'logout'"
                  :disabled="codexSubscriptionActionDisabled"
                  @click="doCodexSubscriptionLogout"
                  data-analytics-event="engine_keys_panel_codex_subscription_logout"
                >退出登录</a-button>
              </div>
            </div>
          </div>

          <!-- 内置中转引导卡：仅当本地还未同步过该 provider 的内置中转 Key 时显示 -->
          <div
            v-if="currentRelayTarget && !currentRelayKey"
            class="ek-panel__item"
          >
            <div class="ek-panel__item-main">
              <div class="ek-panel__item-row">
                <span class="ek-panel__item-label">CodeFlow 内置中转</span>
                <span class="ek-panel__item-tag">内置中转</span>
              </div>
              <div class="ek-panel__item-row">
                <span class="ek-panel__item-hint">使用当前账号内置中转 Key，通过公开中转地址访问，无需自备凭证。</span>
              </div>
            </div>
            <div class="ek-panel__item-actions">
              <a-button
                type="primary"
                size="small"
                :loading="currentRelaySyncing"
                :disabled="builtInRelayDisabled && !currentRelaySyncing"
                @click="syncBuiltInRelay(currentRelayTarget)"
               data-analytics-event="engine_keys_panel_sync_built_in_relay">
                启用
              </a-button>
            </div>
          </div>

          <div
            v-for="k in displayedKeys"
            :key="k.id"
            class="ek-panel__item"
            :class="{ 'ek-panel__item--active': k.isActive }"
          >
            <div class="ek-panel__item-main">
              <div class="ek-panel__item-row ek-panel__item-title-row">
                <span class="ek-panel__item-label" :title="displayKeyLabel(k)">{{ displayKeyLabel(k) }}</span>
                <a-tag v-if="k.source === 'unknown'" color="warning">来源未确认</a-tag>
                <span v-else-if="isKeyBuiltInRelay(k)" class="ek-panel__item-tag">内置中转</span>
                <span v-if="k.isActive" class="ek-panel__item-badge">
                  <template v-if="k.source === 'unknown'">当前默认 · 不可用</template>
                  <template v-else-if="needsBuiltInRelayRevalidation(k)">当前默认 · 待验证</template>
                  <template v-else><CheckCircleFilled />当前默认</template>
                </span>
              </div>
              <div v-if="k.apiKey.trim() || k.source !== 'builtin'" class="ek-panel__item-row ek-panel__item-key-row">
                <span class="ek-panel__item-key-label">KEY</span>
                <span class="ek-panel__item-key mono">{{ k.apiKey.trim() ? k.apiKey : (k.source !== 'builtin' ? '需重新录入' : '') }}</span>
              </div>
              <div v-if="k.baseUrl" class="ek-panel__item-row ek-panel__item-url-row">
                <span class="ek-panel__item-url-label">URL</span>
                <span class="ek-panel__item-url">{{ displayBaseUrl(k) }}</span>
              </div>
            </div>
            <div class="ek-panel__item-actions">
              <div class="ek-panel__item-actions-row">
                <a-button
                  v-if="needsBuiltInRelayRevalidation(k) || isBuiltInRelayKeyOutdated(k)"
                  type="primary"
                  size="small"
                  :loading="currentRelaySyncing"
                  :disabled="(actionsDisabled || (config.isDesktop && !config.desktopCloudAccountLinked)) && !currentRelaySyncing"
                  @click="doActivate(k.id)"
                 data-analytics-event="engine_keys_panel_do_activate">
                  <template #icon><SyncOutlined /></template>
                  {{ needsBuiltInRelayRevalidation(k) ? "重新验证" : "启用" }}
                </a-button>
                <a-popconfirm
                  v-if="k.isActive"
                  title="取消后该供应商将没有已启用的 Key，是否继续？"
                  ok-text="取消启用"
                  cancel-text="保留"
                  @confirm="doDeactivate(k.id)"
                >
                  <a-button size="small" type="primary" ghost :loading="deactivatingId === k.id" :disabled="actionsDisabled" data-analytics-event="engine_keys_panel_do_deactivate">
                    <template v-if="k.source !== 'unknown' && !needsBuiltInRelayRevalidation(k)" #icon><CheckCircleFilled /></template>
                    {{ k.source === "unknown" || needsBuiltInRelayRevalidation(k) ? "取消启用" : "已启用" }}
                  </a-button>
                </a-popconfirm>
                <a-button
                  v-else-if="!isBuiltInRelayKeyOutdated(k)"
                  size="small"
                  :loading="switchingId === k.id"
                  :disabled="actionsDisabled || (k.source !== 'builtin' && !k.apiKey.trim())"
                  @click="doActivate(k.id)"
                 data-analytics-event="engine_keys_panel_do_activate">
                  启用
                </a-button>
                <a-button
                  v-if="isKeyBuiltInRelay(k)"
                  size="small"
                  :loading="sendingRelayKeyId === k.id"
                  :disabled="actionsDisabled || !config.isAccountSession"
                  @click="sendBuiltInRelayKeyToEmail(k)"
                  data-analytics-event="engine_keys_panel_send_built_in_key_email"
                >
                  发送到邮箱
                </a-button>
                <a-button
                  v-if="!isKeyBuiltInRelay(k)"
                  size="small"
                  :disabled="actionsDisabled"
                  @click="startEdit(k)"
                 data-analytics-event="engine_keys_panel_start_edit">
                  <template #icon><EditOutlined /></template>
                  {{ k.apiKey.trim() ? '编辑' : '重新录入' }}
                </a-button>
                <a-popconfirm
                  v-if="!isKeyBuiltInRelay(k)"
                  :title="k.source === 'unknown' ? '确认删除这条来源未确认的历史 Key？' : k.isActive ? '确认删除该供应商已启用的 Key？删除后会自动启用同供应商的其它 Key。' : '确认删除此 Key？'"
                  ok-text="删除"
                  cancel-text="取消"
                  @confirm="doDelete(k.id)"
                >
                  <a-button size="small" danger :loading="deletingId === k.id" :disabled="actionsDisabled" data-analytics-event="engine_keys_panel_do_delete">
                    <template #icon><DeleteOutlined /></template>
                    删除
                  </a-button>
                </a-popconfirm>
              </div>
              <a-button
                v-if="!isKeyBuiltInRelay(k)"
                class="ek-panel__test-key-btn"
                size="small"
                :loading="testingKeyId === k.id"
                :disabled="actionsDisabled || !k.apiKey.trim()"
                :title="!k.apiKey.trim() ? '请先编辑并重新录入 API Key' : '测试当前 Key 的连接'"
                @click="doTestSavedKey(k)"
               data-analytics-event="engine_keys_panel_do_test_saved_key">
                <template #icon><ThunderboltOutlined /></template>
                测试连接
              </a-button>
            </div>
          </div>
        </div>
      </section>
      </div>

      <EngineCustomModelsPanel
        class="ek-panel__custom-models"
        v-show="showCustomModelsPanel"
        :active="props.active && (props.surface !== 'h5' || mobileSection === 'models')"
        :surface="props.surface"
        :engine-scope="selectedProvider?.engine ?? props.engineScope"
        :provider-scope="selectedProvider?.providerId ?? props.providerScope"
        :workspace-id="effectiveWorkspaceId"
        :credential-revision="scopeSnapshot.lastUpdatedAt"
        hide-disabled-reason-alert
        external-initial-loading-indicator
        @initial-loading-change="customModelsInitialLoading = $event"
      />
      </div>
    </a-spin>


    <!-- 添加 / 编辑 弹框 -->
    <a-modal
      v-model:open="modalVisible"
      :title="editingId ? '编辑 Key' : '添加 Key'"
      :mask-closable="!operating"
      :keyboard="!operating"
      :closable="!operating"
      :wrap-class-name="props.surface === 'h5' ? 'h5-engine-key-modal' : undefined"
      :width="props.surface === 'h5' ? '100%' : 480"
      @cancel="closeModal"
    >
      <a-form layout="vertical" :colon="false" class="ek-panel__form" autocomplete="off">
        <a-form-item label="引擎">
          <a-select v-model:value="formEngine" :disabled="!!editingId || !!props.engineScope" style="width: 160px">
            <a-select-option value="claude">Claude</a-select-option>
            <a-select-option value="codex">Codex</a-select-option>
            <a-select-option value="antigravity">Antigravity</a-select-option>
            <a-select-option value="dsh">DSH</a-select-option>
          </a-select>
        </a-form-item>
        <a-form-item label="供应商">
          <a-select v-model:value="formProviderId" :options="providerOptions" :disabled="!!props.providerScope" style="width: 220px" />
        </a-form-item>
        <a-form-item label="标签">
          <a-input
            v-model:value="formLabel"
            name="codeflow-engine-key-label"
            autocomplete="off"
            :readonly="labelInputReadonly"
            placeholder="例如：生产 Key、测试 Key"
            @focus="enableLabelInput"
          />
        </a-form-item>
        <a-form-item label="API Key" :extra="editingId && keys.some(key => key.id === editingId && key.source === 'unknown') ? '历史 Key 来源未核验，请重新录入自配 API Key。' : undefined">
          <a-input-password
            v-model:value="formApiKey"
            name="codeflow-engine-api-key"
            autocomplete="new-password"
            :readonly="apiKeyInputReadonly"
            :placeholder="getApiKeyPlaceholder()"
            @focus="enableApiKeyInput"
          />
        </a-form-item>
        <a-form-item
          :label="getBaseUrlLabel()"
          style="margin-bottom: 0"
        >
          <a-input
            v-model:value="formBaseUrl"
            name="codeflow-engine-base-url"
            autocomplete="off"
            :placeholder="getBaseUrlPlaceholder()"
          />
        </a-form-item>
      </a-form>
      <a-alert
        v-if="testResult"
        class="ek-panel__test-result"
        :type="testResult.ok ? 'success' : 'error'"
        show-icon
        :message="testResult.ok ? '连接成功' : '连接失败'"
        :description="testResult.message"
      />
      <template #footer>
        <div class="ek-panel__modal-footer">
          <a-button :loading="testingKey" :disabled="submitting || !canUseEngineKeyRoute" @click="doTestKey" data-analytics-event="engine_keys_panel_do_test_key">
            <template #icon><ThunderboltOutlined /></template>
            测试连接
          </a-button>
          <div class="ek-panel__modal-footer-actions">
            <a-button :disabled="operating" @click="closeModal" data-analytics-event="engine_keys_panel_close_modal">取消</a-button>
            <a-button
              type="primary"
              :loading="submitting"
              :disabled="(operating && !submitting) || !canUseEngineKeyRoute"
              @click="doSubmit"
             data-analytics-event="engine_keys_panel_do_submit">
              {{ editingId ? '更新' : '添加' }}
            </a-button>
          </div>
        </div>
      </template>
    </a-modal>
  </div>
</template>

<style scoped>
.ek-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ek-panel__notice {
  align-self: flex-start;
  width: fit-content;
  max-width: min(100%, 560px);
  height: fit-content;
  padding: 8px 12px;
}

.ek-panel__notice :deep(.ant-alert-message) {
  line-height: 1.5;
}

.ek-panel__test-result {
  margin-top: 12px;
}

.ek-panel__modal-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.ek-panel__modal-footer-actions {
  display: flex;
  gap: 8px;
}

.ek-panel__initial-loading {
  width: 100%;
  min-height: 240px;
}

.ek-panel__initial-loading :deep(.ant-spin-container) {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-height: 240px;
}

.ek-panel__initial-loading :deep(.ant-spin-container.ant-spin-blur) {
  visibility: hidden;
}

.ek-panel--fill { display: flex; flex-direction: column; flex: 1 1 0; min-height: 0; height: 100%; overflow: hidden; }
.ek-panel--fill .ek-panel__initial-loading,
.ek-panel--fill .ek-panel__initial-loading :deep(.ant-spin-container) { display: flex; flex-direction: column; flex: 1 1 0; min-height: 0; overflow: hidden; }
.ek-panel__body { display: flex; flex-direction: column; gap: 20px; min-width: 0; min-height: 0; }
.ek-panel--fill .ek-panel__body { display: grid; grid-template-columns: minmax(0, 1fr) minmax(280px, 340px); grid-template-rows: minmax(0, 1fr); flex: 1 1 0; overflow: hidden; }
.ek-panel--fill .ek-panel__body.is-models-hidden { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto; align-content: start; }
.ek-panel--fill .ek-panel__body.is-models-hidden .ek-panel__layout { min-height: 320px; }
.ek-panel--fill .ek-panel__body.is-models-hidden .ek-panel__empty { flex: 0 1 auto; width: 100%; max-width: 560px; margin: auto; }
.ek-panel--fill .ek-panel__layout { min-height: 0; overflow: hidden; padding: 24px; border: 1px solid var(--app-border); border-radius: 16px; background: var(--app-panel-bg); align-items: stretch; }
.ek-panel--fill .ek-panel__detail { min-height: 0; overflow: hidden; }
.ek-panel--fill .ek-panel__item-list { flex: 1 1 0; min-height: 0; overflow-y: auto; padding: 2px; }
.ek-panel--fill .ek-panel__sidebar { min-height: 0; overflow-y: auto; }

@media (min-width: 768px) and (max-width: 1099px) {
  .ek-panel--fill .ek-panel__body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1.2fr) minmax(0, 1fr); gap: 16px; }
  .ek-panel--fill .ek-panel__layout { padding: 20px; }
}

/* master-detail 主体 */
.ek-panel__layout {
  display: grid;
  grid-template-columns: 220px 1fr;
  gap: 16px;
  width: 100%;
  align-items: stretch;
}

.ek-panel__layout.is-single {
  grid-template-columns: 1fr;
}

/* 左侧 provider 列表 */
.ek-panel__sidebar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.ek-panel__sidebar-item {
  text-align: left;
  background: transparent;
  border: 1px solid var(--app-border);
  border-radius: 10px;
  padding: 10px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: border-color 0.18s ease, background-color 0.18s ease;
  color: inherit;
  font: inherit;
}

.ek-panel__sidebar-item:hover {
  border-color: color-mix(in srgb, var(--app-accent) 45%, var(--app-border));
}

.ek-panel__sidebar-item.is-selected {
  border-color: var(--app-accent);
  background: color-mix(in srgb, var(--app-accent) 6%, transparent);
}

.ek-panel__sidebar-item-header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ek-panel__sidebar-item-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--app-border);
}

.ek-panel__sidebar-item-dot.is-active {
  background: #52c41a;
  box-shadow: 0 0 0 3px rgba(82, 196, 26, 0.18);
}

.ek-panel__sidebar-item-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--app-text);
}

.ek-panel__sidebar-item-meta {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--app-muted);
}

.ek-panel__sidebar-item-count {
  color: var(--app-muted);
}

/* 右侧详情 */
.ek-panel__detail {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.ek-panel__detail-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--app-divider);
}

.ek-panel__detail-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ek-panel__detail-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--app-text);
}
.ek-panel__key-count { margin-left: 6px; font-size: 12px; font-weight: 400; color: var(--app-muted); }

.ek-panel__detail-subtitle {
  font-size: 12px;
  color: var(--app-muted);
}

.ek-panel__detail-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.ek-panel__empty {
  font-size: 12px;
  color: var(--app-muted);
  padding: 28px 20px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
}
.ek-panel__empty p {
  margin: 0;
}

.ek-panel__empty-hint {
  margin-top: 6px !important;
  opacity: 0.85;
}

.ek-panel__item-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}

/* Key 行卡片 */
.ek-panel__item {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 12px;
  width: 100%;
  padding: 12px 14px;
  background: var(--app-panel-bg);
  border: 1px solid var(--app-border);
  border-radius: 10px;
  transition: border-color 0.18s ease, box-shadow 0.18s ease;
}

.ek-panel__item:hover {
  border-color: color-mix(in srgb, var(--app-accent) 35%, var(--app-border));
}

.ek-panel__item--active {
  border-color: color-mix(in srgb, var(--app-accent) 55%, var(--app-border));
  background: color-mix(in srgb, var(--app-accent) 2%, var(--app-panel-bg));
}

.ek-panel__item--active::before {
  content: "";
  position: absolute;
  left: -1px;
  top: -1px;
  bottom: -1px;
  width: 3px;
  border-top-left-radius: 10px;
  border-bottom-left-radius: 10px;
  background: var(--app-accent);
}

.ek-panel__item-hint {
  font-size: 12px;
  color: var(--app-muted);
  line-height: 1.5;
}

.ek-panel__item-main {
  /* 右侧动作行空间不足时整体换行，避免把标题行的「当前默认」压成竖排。 */
  flex: 1 1 220px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ek-panel__item-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.ek-panel__item-claude-code-row {
  flex-wrap: wrap;
}

.ek-panel__item-claude-code-input {
  flex: 1 1 200px;
  min-width: 180px;
}

.ek-panel__item-title-row {
  flex-wrap: wrap;
}

.ek-panel__item-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  font-size: 13px;
}

.ek-panel__item-tag {
  display: inline-flex;
  flex-shrink: 0;
  white-space: nowrap;
  align-items: center;
  font-size: 11px;
  color: #722ed1;
  font-weight: 600;
  border: 1px solid #722ed1;
  border-radius: 4px;
  padding: 0 6px;
  line-height: 1.7;
}

.ek-panel__item-badge {
  display: inline-flex;
  flex-shrink: 0;
  white-space: nowrap;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--app-accent);
  font-weight: 600;
  border: 1px solid color-mix(in srgb, var(--app-accent) 40%, var(--app-border));
  border-radius: 4px;
  padding: 0 6px;
  line-height: 1.7;
}

.ek-panel__item-key-row {
  align-items: baseline;
  gap: 6px;
}

.ek-panel__item-key {
  min-width: 0;
  font-size: 12px;
  color: var(--app-muted);
  line-height: 1.45;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.ek-panel__item-url-row {
  align-items: baseline;
  gap: 6px;
}

.ek-panel__item-key-label,
.ek-panel__item-url-label {
  font-size: 11px;
  color: var(--app-muted);
  flex-shrink: 0;
}

.ek-panel__item-url {
  font-size: 12px;
  color: var(--app-muted);
  opacity: 0.85;
  overflow-wrap: anywhere;
  min-width: 0;
}

.ek-panel__item-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  margin-left: auto;
  gap: 6px;
  flex-shrink: 0;
}

.ek-panel__item-actions-row {
  display: flex;
  gap: 6px;
  align-items: center;
  justify-content: flex-end;
}

/* Modal 内表单的紧凑微调 */
.ek-panel__form :deep(.ant-form-item) {
  margin-bottom: 14px;
}

/* 深色模式 */
:root[data-theme="dark"] .ek-panel__item-badge {
  color: #93c5fd;
  border-color: rgba(147, 197, 253, 0.4);
}

:root[data-theme="dark"] .ek-panel__item-tag {
  color: #d3adf7;
  border-color: rgba(211, 173, 247, 0.5);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme]) .ek-panel__item-badge {
    color: #93c5fd;
    border-color: rgba(147, 197, 253, 0.4);
  }
  :root:not([data-theme]) .ek-panel__item-tag {
    color: #d3adf7;
    border-color: rgba(211, 173, 247, 0.5);
  }
}

/* 移动端：sidebar 折成顶部横向滚动 chip 列表 */
@media (max-width: 720px) {
  .ek-panel__notice {
    width: 100%;
    max-width: 100%;
  }

  .ek-panel__layout {
    grid-template-columns: 1fr;
  }

  .ek-panel__sidebar {
    flex-direction: row;
    overflow-x: auto;
    padding-bottom: 4px;
  }

  .ek-panel__sidebar-item {
    flex-shrink: 0;
    min-width: 160px;
  }

  .ek-panel__item {
    flex-direction: column;
    align-items: stretch;
  }

  .ek-panel__item-actions {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-start;
  }

  .ek-panel__item-actions-row {
    display: contents;
  }

  .ek-panel__detail-header {
    flex-direction: column;
    align-items: stretch;
  }

  .ek-panel__detail-actions {
    justify-content: flex-start;
  }
}

/* H5 将 provider、Key 和自定义模型收敛为纵向卡片，保留原有 Store/API 动作。 */
.ek-panel--h5 {
  height: 100%;
  min-height: 0;
  gap: 10px;
  overflow-y: auto;
  padding: 2px 0 calc(18px + var(--safe-bottom, 0px));
  scrollbar-width: none;
  -ms-overflow-style: none;
}

.ek-panel--h5::-webkit-scrollbar {
  display: none;
  width: 0;
  height: 0;
}

.ek-panel--h5 > * { flex-shrink: 0; }
.ek-panel--h5 .ek-panel__initial-loading { display: flex; flex-direction: column; flex: 1 1 0; min-height: 0; overflow: hidden; }
.ek-panel__mobile-tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 4px; gap: 4px; border-radius: 14px; background: var(--app-bg-secondary); }
.ek-panel__mobile-tabs button { min-height: 42px; border: 0; border-radius: 10px; color: var(--app-muted); background: transparent; font-weight: 600; }
.ek-panel__mobile-tabs button[aria-selected="true"] { color: var(--app-accent); background: var(--app-panel-bg); box-shadow: var(--app-shadow-sm); }

.ek-panel--h5 .ek-panel__notice {
  width: 100%;
  max-width: none;
  margin: 0;
  border-radius: 14px;
}

.ek-panel--h5 .ek-panel__initial-loading :deep(.ant-spin-container) {
  gap: 12px;
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
}

/* 基础样式是 grid + align-items: stretch；改成 flex column 后该属性会转到水平轴，
   必须显式 stretch，否则 detail 会收缩到内容宽度（连带密钥卡片不铺满）。 */
.ek-panel--h5 .ek-panel__layout {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
}
.ek-panel--h5 .ek-panel__body { flex: 1 1 0; overflow: hidden; gap: 12px; }
.ek-panel--h5 .ek-panel__layout.is-models { flex: 0 0 auto; }
.ek-panel--h5 .ek-panel__detail { flex: 1 1 0; min-height: 0; }
.ek-panel--h5 .ek-panel__empty { flex-shrink: 0; }

.ek-panel--h5 .ek-panel__sidebar {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  overflow-x: auto;
  padding: 2px 1px 5px;
  scrollbar-width: none;
  -ms-overflow-style: none;
}

.ek-panel--h5 .ek-panel__sidebar::-webkit-scrollbar {
  display: none;
}

.ek-panel--h5 .ek-panel__sidebar-item {
  min-width: 0;
  flex: 0 0 auto;
  padding: 10px 11px;
  border-radius: 14px;
  background: color-mix(in srgb, var(--app-surface) 94%, transparent);
}

.ek-panel--h5 .ek-panel__sidebar-item.is-selected {
  border-color: color-mix(in srgb, var(--app-accent) 62%, var(--app-divider));
  background: color-mix(in srgb, var(--app-accent) 9%, var(--app-surface));
}

.ek-panel--h5 .ek-panel__detail {
  gap: 10px;
}

.ek-panel--h5 .ek-panel__detail-header {
  align-items: stretch;
  flex-direction: column;
  padding: 2px 1px 10px;
  border-bottom-color: color-mix(in srgb, var(--app-divider) 78%, transparent);
}

.ek-panel--h5 .ek-panel__detail-title {
  font-size: 17px;
  font-weight: 720;
}

.ek-panel--h5 .ek-panel__detail-actions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.ek-panel--h5 .ek-panel__detail-actions :deep(.ant-btn) {
  min-height: 40px;
  border-radius: 12px;
  padding-inline: 11px;
}

.ek-panel--h5 .ek-panel__item-list {
  gap: 10px;
}

/* 同 layout：column 化后基础样式的 align-items: flex-start 会让子元素收缩，
   卡片内的主信息区与动作行都需要撑满。 */
.ek-panel--h5 .ek-panel__item {
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
  padding: 14px;
  border-radius: 17px;
  border-color: color-mix(in srgb, var(--app-divider) 82%, transparent);
  background: color-mix(in srgb, var(--app-surface) 96%, transparent);
  box-shadow: 0 10px 24px color-mix(in srgb, #000 5%, transparent);
}

.ek-panel--h5 .ek-panel__item-actions {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(76px, 1fr));
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid color-mix(in srgb, var(--app-divider) 70%, transparent);
}

.ek-panel--h5 .ek-panel__item-actions-row {
  display: contents;
}

.ek-panel--h5 .ek-panel__item-actions :deep(.ant-btn) {
  min-height: 40px;
  border-radius: 11px;
}

.ek-panel--h5 .ek-panel__empty {
  padding: 28px 14px;
  border-radius: 17px;
  background: color-mix(in srgb, var(--app-surface) 88%, transparent);
}

.ek-panel--h5 :deep(.custom-models) {
  margin-top: 2px;
  padding-top: 12px;
  border-top-color: color-mix(in srgb, var(--app-divider) 78%, transparent);
}

.ek-panel--h5 :deep(.custom-models__header),
.ek-panel--h5 :deep(.custom-models__item) {
  border-radius: 16px;
}

.ek-panel--h5 :deep(.custom-models__header) {
  align-items: stretch;
  gap: 10px;
  flex-direction: column;
}

.ek-panel--h5 .ek-panel__sidebar-item-meta { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px; font-size: 10px; }
.ek-panel--h5 .ek-panel__sidebar-item-meta span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ek-panel--h5 .ek-panel__sidebar-item-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }

.ek-panel--h5 :deep(.custom-models__header .ant-btn) { min-height: 44px; border-radius: 12px; }
.ek-panel--h5 .ek-panel__item-key { white-space: normal; overflow-wrap: anywhere; }
:global(.h5-engine-key-modal .ant-select) { width: 100% !important; }
:global(.h5-engine-key-modal .ant-input), :global(.h5-engine-key-modal .ant-input-number-input) { min-height: 40px; font-size: 16px; }
:global(.h5-engine-key-modal .ant-select-selector) { min-height: 40px; align-items: center; }

.ek-panel--h5 :deep(.custom-models__subtitle) {
  max-width: 220px;
  line-height: 1.45;
}

.ek-panel--h5 :deep(.custom-models__item) {
  flex-direction: column;
  gap: 10px;
  padding: 13px;
  background: color-mix(in srgb, var(--app-surface) 96%, transparent);
}

.ek-panel--h5 :deep(.custom-models__actions) {
  width: 100%;
  justify-content: stretch;
}

.ek-panel--h5 :deep(.custom-models__actions .ant-btn) {
  flex: 1 1 0;
  min-height: 40px;
  border-radius: 11px;
}

:global(.h5-engine-key-modal) {
  display: flex;
  align-items: flex-end;
}

:global(.h5-engine-key-modal .ant-modal) {
  top: 0;
  width: 100% !important;
  max-width: 100%;
  margin: 0;
  padding: 0;
}

:global(.h5-engine-key-modal .ant-modal-content) {
  max-height: min(86dvh, 720px);
  overflow: hidden;
  border-radius: 24px 24px 0 0;
  padding: 0;
}

:global(.h5-engine-key-modal .ant-modal-header) {
  margin: 0;
  padding: 18px 20px 12px;
  border-bottom: 1px solid var(--app-divider);
}

:global(.h5-engine-key-modal .ant-modal-body) {
  max-height: min(66dvh, 520px);
  overflow-y: auto;
  padding: 14px 16px 4px;
}

:global(.h5-engine-key-modal .ant-modal-footer) {
  display: grid;
  grid-template-columns: minmax(0, 0.72fr) minmax(0, 1.28fr);
  gap: 8px;
  margin: 0;
  padding: 10px 14px max(12px, min(env(safe-area-inset-bottom, 0px), 8px));
}

:global(.h5-engine-key-modal .ant-modal-footer .ant-btn) {
  min-height: 48px;
  margin: 0;
  border-radius: 14px;
}

/* 自定义页脚包含测试/取消/添加三个操作，H5 下改为整行单列避免挤在左列。 */
:global(.h5-engine-key-modal .ant-modal-footer) {
  grid-template-columns: minmax(0, 1fr);
}
</style>

