<script setup lang="ts">
import { KNOWLEDGE_CATEGORIES, KNOWLEDGE_DEFAULT_DOCUMENTS, knowledgeChangeRecheckHeading, normalizeExtractedPdfText, resolveEngineModelProvider, resolveThreadPrefsWithCatalogDefaults, type KnowledgeCategory } from "@codeflowai/shared";
import type {
  ApiResult, EngineType, KnowledgeAssetDetail, KnowledgeAssetNode, KnowledgeAssetsSnapshot, KnowledgeAssetSearchHit, KnowledgeChangeDetail,
  KnowledgeGenerationItem, KnowledgeGenerationRunView, KnowledgeConversationSummary, KnowledgeAssetDocument, KnowledgeAssetSource, KnowledgeReviewIssue, KnowledgeReviewReportView, KnowledgePendingChangeNode, ThreadId, ThreadSummary, WorkspaceId,
} from "@codeflowai/shared";
import { message, Modal } from "ant-design-vue";
import { EllipsisOutlined, ExclamationCircleFilled, FileTextOutlined, FolderOutlined, InfoCircleFilled, QuestionCircleOutlined, RightOutlined, SearchOutlined, UploadOutlined } from "@ant-design/icons-vue";
import dayjs from "dayjs";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter, type LocationQueryRaw } from "vue-router";
import { requestKnowledgeAsset, type KnowledgeAssetInput } from "../../../api/projectKnowledge";
import { uploadWorkspaceFile } from "../../../api/fs";
import { updateThreadPrefs } from "../../../api/threads";
import { createApiResultError, isApiResultError, type ApiRequestContext } from "../../../api/request";
import { useChatStore } from "../../../store/chat";
import { useComposerStore } from "../../../store/composer";
import { useConfigStore } from "../../../store/config";
import { useEngineStore } from "../../../store/engine";
import { useUiStore, type PreviewWindow } from "../../../store/ui";
import { useWorkspacesStore } from "../../../store/workspaces";
import { isDesktopWorkspace } from "../../../services/desktop";
import { loadWorkspaceFilePreview } from "../../explorer/workspaceFilePreview";
import { buildModelSelectOptionGroups } from "../../../composables/modelSelectOptions";
import DesktopPanelResizeHandle from "../../../components/layout/desktop-panel-resize-handle.vue";
import ChatPanel from "../../chat/components/chat-panel.vue";
import MarkdownContent from "../../markdown/MarkdownContent.vue";
import KnowledgeAssetTree from "./knowledge-asset-tree.vue";
import KnowledgeReviewReport from "./knowledge-review-report.vue";
import KnowledgeUpdateSettings from "./knowledge-update-settings.vue";
import KnowledgeManagementPolicy from "./knowledge-management-policy.vue";
import KnowledgeUpdates from "./knowledge-updates.vue";
import KnowledgeOverview from "./knowledge-overview.vue";
import KnowledgeChangeInbox from "./knowledge-change-inbox.vue";
import { knowledgeCategoryDisplayTitle, knowledgeDisplayTitle, knowledgeNodeHasBody, knowledgeSelectedNodes } from "../knowledgeTreeModel";
import { knowledgeDocumentSession, knowledgeLibraryTree, type KnowledgeDocumentContext } from "../knowledgeWorkTreeModel";
import { knowledgeDocumentReviewActivity, knowledgeItemNeedsReview, knowledgeItemNeedsRunWork, knowledgeReviewLabel } from "../knowledgeReviewModel";
import { clearKnowledgePageCache, readKnowledgeNode, readKnowledgeSnapshot, rememberKnowledgeNode, rememberKnowledgeSnapshot } from "../knowledgePageCache";

defineOptions({ name: "ProjectKnowledgePage" });

const config = useConfigStore();
const chat = useChatStore();
const composer = useComposerStore();
const engines = useEngineStore();
const ui = useUiStore();
const workspaces = useWorkspacesStore();
const route = useRoute();
const router = useRouter();
// 审批提示链接携带所属工作区，避免当前选择另一个项目时误读或误审批。
watch(() => route.query.workspaceId, value => {
  if (route.name === "project-knowledge" && typeof value === "string" && value && value !== config.workspaceId) config.switchWorkspace(value, { reloadPage: false, preservePrimaryThreadUrl: true });
}, { immediate: true });
const requestedThreadId = computed(() => route.name === "project-knowledge" && typeof route.query.threadId === "string" ? route.query.threadId.trim() : "");
const requestedExecutionThreadId = computed(() => route.name === "project-knowledge" && typeof route.query.executionThreadId === "string" ? route.query.executionThreadId.trim() : "");
const workspaceId = computed(() => String(config.workspaceId ?? "").trim() as WorkspaceId);
const desktopWorkspace = computed(() => isDesktopWorkspace(config, workspaceId.value));
const conversationActorId = computed(() => desktopWorkspace.value
  ? config.desktopCloudAccount?.status === "linked" ? config.desktopCloudAccount.userSummary?.userId : `local:${config.desktopClient!.clientId}`
  : config.userSummary?.userId);
/** 快照和正文缓存按桌面/Server、账号与工作区隔离，权限变化不复用旧内容。 */
function knowledgeCacheScopeKey(): string {
  return JSON.stringify([desktopWorkspace.value ? "desktop" : config.serverWsOrigin, conversationActorId.value ?? "", workspaceId.value]);
}
function knowledgeNodeCacheKey(nodeId: string): string {
  return JSON.stringify([knowledgeCacheScopeKey(), nodeId]);
}
const workspaceName = computed(() => workspaces.byId.get(workspaceId.value)?.title ?? workspaceId.value);
// 资产树是不可变的整棵快照；避免 Vue 为大树的每个节点建立深层响应式代理。
const snapshot = shallowRef<KnowledgeAssetsSnapshot | null>(null);
const detail = ref<KnowledgeAssetDetail | null>(null);
const selectedId = ref<string | null>(null);
const overviewOpen = ref(true);
const changeHistoryOpen = ref(false);
type KnowledgeUpdateTarget = { scopeNodeId: string | null; changeId?: string | null; focusId?: string | null; focusRunId?: string; report?: boolean; recoveryRunId?: string };
const updatesTarget = shallowRef<KnowledgeUpdateTarget | null>(null);
const updatesBusy = ref(false);
const approvalRouteNodeId = ref<string | null>(null);
let adoptedTransitionNodeId: string | null = null;
const maintenanceRunId = ref<string | null>(null);
const suppressAutoPreview = ref<string | null>(null);
const pendingEditDecision = shallowRef<((choice: "save" | "discard" | "stay") => void) | null>(null);
/** 用户最后一次明确选择的节点；异步快照短暂不完整时也不能把它覆盖成概览。 */
const selectedNodeIntent = ref<string | null>(null);
let selectedNodeIntentWorkspace: WorkspaceId | null = null;
const checkedIds = ref<string[]>([]);
const selectionResetKey = ref(0);
const conversations = ref<KnowledgeConversationSummary[]>([]);
const batchOpen = ref(false), batchIncludeDescendants = ref(true), batchPrompt = ref("");
const batchStrategy = ref<"missing" | "all">("all");
const batchSelectedIds = ref<string[]>([]);
const batchEngine = ref<EngineType>("codex");
const batchModelId = ref("");
const batchEffort = ref("");
const batchConcurrency = ref(2);
const MAX_BATCH_CONCURRENCY = 16;
const batchError = ref<string | null>(null);
const batchReviewLoading = ref(false);
let reviewExecutionRequest = 0;
const batchMode = ref<"batch" | "review">("batch");
const batchReviewEnabled = ref(true), batchReviewAutoRepair = ref(true), batchReviewMaxRounds = ref(1);
const buildStarting = ref(false);
/** 一键生成只让用户选择模型，其余配置使用项目默认值。 */
const QUICK_MODEL_SEPARATOR = "\u0001";
const quickGenerateOpen = ref(false);
const quickModelKey = ref("");
const quickScopeIds = ref<string[]>([]);
const quickDefaultRules = ref(false);
const quickModelLoading = ref(false);
const quickSubmitting = ref(false);
const quickGenerateError = ref<string | null>(null);
type PendingGeneration = { input: KnowledgeAssetInput<"generate">; runId: string | null };
const pendingBuild = shallowRef<PendingGeneration | null>(null), pendingBatch = shallowRef<PendingGeneration | null>(null);
/** 当前页面发起的规则更新结束后显示结果入口，避免用户自行寻找待确认页面。 */
const userBuildRunId = ref<string | null>(null);
const completedResultRun = shallowRef<KnowledgeGenerationRunView | null>(null);
const batchRevisionRunId = ref<string | null>(null);
const batchLocked = computed(() => busy.value || batchReviewLoading.value || !buildSettingsMode.value && Boolean(pendingBatch.value));
const buildSettingsMode = ref(false);
const pendingBuildIds = ref<string[] | null>(null);
type KnowledgeBuildPrefs = { engine: EngineType; model: string | null; effort: string | null };
const KNOWLEDGE_BUILD_PREFS_KEY = "codeflow:knowledge-build-prefs";

/** 构建设置按工作区持久化：直接完善时沿用上次选的引擎与模型。 */
function readKnowledgeBuildPrefs(workspaceId: string): KnowledgeBuildPrefs | null {
  if (!workspaceId || typeof window === "undefined") return null;
  let parsed: Partial<KnowledgeBuildPrefs> | null;
  try {
    parsed = JSON.parse(window.localStorage.getItem(`${KNOWLEDGE_BUILD_PREFS_KEY}:${workspaceId}`) ?? "null") as Partial<KnowledgeBuildPrefs> | null;
  } catch {
    throw new Error("项目模型配置格式无效，请重新保存构建设置");
  }
  if (parsed === null) return null;
  if ((parsed.engine !== "codex" && parsed.engine !== "claude") || (parsed.model != null && typeof parsed.model !== "string") || (parsed.effort != null && typeof parsed.effort !== "string")) throw new Error("项目模型配置格式无效，请重新保存构建设置");
  return { engine: parsed.engine, model: parsed.model ?? null, effort: parsed.effort ?? null };
}

/** 记住本次构建设置，供后续完善规格直接沿用。 */
function writeKnowledgeBuildPrefs(workspaceId: string, prefs: KnowledgeBuildPrefs): void {
  if (!workspaceId || typeof window === "undefined") return;
  window.localStorage.setItem(`${KNOWLEDGE_BUILD_PREFS_KEY}:${workspaceId}`, JSON.stringify(prefs));
}

const buildPrefs = ref<KnowledgeBuildPrefs | null>(null);
const buildPrefsError = ref<string | null>(null);
const batchRepairReports = ref<Array<{ nodeId: string; reportId: string }>>([]);
const previewRevisionId = ref<string | null>(null);
const previewDocument = ref<KnowledgeAssetDocument | null>(null);
const revisionLoading = ref(false), reportsLoading = ref(false);
const reportsReadError = ref<string | null>(null);
const nodeReports = ref<KnowledgeReviewReportView[]>([]);
// 任务结果体积可能很大（批量资产会携带每项复检状态）；结果列表本身只按整批替换，
// 不需要让 Vue 为每个运行项建立深层响应式代理。
const taskList = shallowRef<KnowledgeGenerationRunView[]>([]);
const viewTab = ref<"node" | "sources" | "review">("node");
const candidateView = ref<"diff" | "document" | "report">("diff");
const activeRun = ref<KnowledgeGenerationRunView | null>(null);
const executionSession = ref<{ threadId: ThreadId; title: string; kind: "知识工作会话" | "复检会话" } | null>(null);
const executionSessionLoading = ref(false);
const executionSessionError = ref<string | null>(null);
const hydratedExecutionThreadId = ref<string | null>(null);
const updatePreview = shallowRef<KnowledgeDocumentContext | null>(null);
const showProjectConversation = ref(false);
const updateSettingsOpen = ref(false);
const policyOpen = ref(false);
const importCategory = ref<KnowledgeCategory>("product");
const importAppliesTo = ref("");
const searchQuery = ref("");
const searchResults = shallowRef<KnowledgeAssetSearchHit[]>([]);
const searchFocus = shallowRef<KnowledgeAssetSearchHit | null>(null);
const searchLocationElement = ref<HTMLElement | null>(null);
const searchLoading = ref(false);
const searchError = ref<string | null>(null);
const searchVisible = ref(false);
const resultsLoading = ref(false);
const resultsLoadError = ref<string | null>(null);
const selectedChangeId = ref<string | null>(null);
const pendingChangeNodes = shallowRef<KnowledgePendingChangeNode[]>([]);
const loading = ref(false);
/** 缓存命中后首屏快照仍在后台刷新；用于延迟深链会话处理。 */
const initialSnapshotRefreshing = ref(false);
const nodeLoading = ref(false);
const documentReadError = ref<{ message: string; revisionId: string | null } | null>(null);
const snapshotStatesError = ref<string | null>(null);
const busy = ref(false);
const errorText = ref<string | null>(null);
const errorDiagnostics = ref<{ code: string; source: string; requestId: string | null; operation: string | null; rootCause: string | null } | null>(null);
const treeOpen = ref(true);
const assistantOpen = ref(false);
const sessionMenuOpen = ref(false);
const editing = ref(false);
const editContent = ref("");
const assistantThreadId = ref<ThreadId | null>(null);
const assistantPanel = ref<InstanceType<typeof ChatPanel> | null>(null);
const boundNodeId = ref<string | null>(null);
const bindingReady = ref(false);
const binding = ref(false);
/** 会话历史在资产树之后后台恢复，避免大段聊天回放阻塞知识页首屏。 */
const conversationLoading = ref(false);
const bindingError = ref<string | null>(null);
const initialEngine = ref<EngineType>("claude");
const batchEngineOptions = computed(() => ([
  { value: "codex" as EngineType, label: "Codex" },
  { value: "claude" as EngineType, label: "Claude" },
]));
const narrowQuery = typeof window === "undefined" ? null : window.matchMedia("(max-width: 1100px)");
const narrowScreen = ref(narrowQuery?.matches ?? false);
const layoutElement = ref<HTMLElement | null>(null);
const treeElement = ref<HTMLElement | null>(null);
const assistantContainer = ref<HTMLElement | null>(null);
const treeWidthStorageKey = "codeflow:knowledge-tree-width";
const treeMinWidth = 180;
const treeMaxWidthLimit = 520;
const mainMinWidth = 360;
const treeWidth = ref<number | null>(readTreeWidthPreference());
const treePreviewWidth = ref<number | null>(null);
const treeRenderedWidth = ref(240);
const treeMaxWidth = ref(treeMaxWidthLimit);
const treeEffectiveWidth = computed(() => Math.min(treeMaxWidth.value, Math.max(treeMinWidth, treePreviewWidth.value ?? treeWidth.value ?? treeRenderedWidth.value)));
const treeLayoutStyle = computed(() => {
  const width = treePreviewWidth.value ?? treeWidth.value;
  return width === null || narrowScreen.value ? {} : { "--tree-width": `${treeEffectiveWidth.value}px` };
});
const assistantWidth = ref<number | null>(null);
const assistantPreviewWidth = ref<number | null>(null);
const assistantRenderedWidth = ref(360);
const assistantMinWidth = 320;
const assistantMaxWidth = ref(700);
let panelResizeObserver: ResizeObserver | null = null;
const assistantEffectiveWidth = computed(() => Math.min(assistantMaxWidth.value, assistantPreviewWidth.value ?? assistantWidth.value ?? assistantRenderedWidth.value));
const assistantLayoutStyle = computed(() => {
  const width = assistantPreviewWidth.value ?? assistantWidth.value;
  return width === null || !assistantOpen.value || narrowScreen.value ? {} : { "--assistant-width": `${assistantEffectiveWidth.value}px` };
});

/** 读取上次目录宽度偏好；损坏或越界数据按默认宽度处理。 */
function readTreeWidthPreference(): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(treeWidthStorageKey);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= treeMinWidth && value <= treeMaxWidthLimit ? Math.round(value) : null;
  } catch (error) {
    console.error("[knowledge-page]", { code: "KNOWLEDGE_TREE_WIDTH_RESTORE_FAILED", requestId: null, rootCause: String(error) });
    return null;
  }
}

/** 保存目录宽度偏好；存储失败只记录结构化错误，不阻断拖动结果。 */
function persistTreeWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(treeWidthStorageKey, String(Math.round(width)));
  } catch (error) {
    console.error("[knowledge-page]", { code: "KNOWLEDGE_TREE_WIDTH_SAVE_FAILED", requestId: null, rootCause: String(error), width });
  }
}

/** 按实际容器限制目录和会话宽度，保证正文至少保留 360px。 */
function measurePanelLayout(): void {
  if (!layoutElement.value || narrowScreen.value) return;
  const layoutWidth = layoutElement.value.clientWidth;
  const assistantContainerWidth = assistantContainer.value?.getBoundingClientRect().width ?? 0;
  const assistantOccupied = libraryNoAssistant.value ? 0 : assistantOpen.value ? assistantContainerWidth || assistantEffectiveWidth.value : 40;
  const treeRendered = treeElement.value?.getBoundingClientRect().width ?? treeRenderedWidth.value;
  treeRenderedWidth.value = treeRendered;
  assistantMaxWidth.value = Math.max(assistantMinWidth, Math.min(700, layoutWidth - treeRendered - mainMinWidth));
  treeMaxWidth.value = Math.max(treeMinWidth, Math.min(treeMaxWidthLimit, layoutWidth - assistantOccupied - mainMinWidth));
  if (assistantOpen.value && assistantContainer.value) assistantRenderedWidth.value = assistantContainer.value.getBoundingClientRect().width;
}

/** 拖动期间只预览目录宽度，取消时恢复已确认的宽度。 */
function startTreeResize(): void {
  measurePanelLayout();
  treePreviewWidth.value = treeElement.value?.getBoundingClientRect().width ?? treeEffectiveWidth.value;
}

/** 保存目录宽度偏好并结束拖动。 */
function commitTreeResize(width: number): void {
  treeWidth.value = width;
  treePreviewWidth.value = null;
  persistTreeWidth(width);
}

function cancelTreeResize(): void {
  treePreviewWidth.value = null;
}

/** 拖动期间只预览会话宽度，取消时恢复已确认的宽度。 */
function startAssistantResize(): void {
  measurePanelLayout();
  assistantPreviewWidth.value = assistantRenderedWidth.value;
}

/** 保存确认的宽度，收起再展开时继续沿用。 */
function commitAssistantResize(width: number): void {
  assistantWidth.value = width;
  assistantPreviewWidth.value = null;
}

onMounted(() => {
  measurePanelLayout();
  panelResizeObserver = new ResizeObserver(measurePanelLayout);
  if (layoutElement.value) panelResizeObserver.observe(layoutElement.value);
  if (assistantContainer.value) panelResizeObserver.observe(assistantContainer.value);
});
onBeforeUnmount(() => panelResizeObserver?.disconnect());
if (narrowScreen.value) { treeOpen.value = false; assistantOpen.value = false; }
/** 屏幕变窄时收起侧栏，恢复宽屏不替用户打开聊天。 */
function syncViewport(event: MediaQueryListEvent): void {
  narrowScreen.value = event.matches;
  if (event.matches) { treeOpen.value = false; assistantOpen.value = false; }
  else { treeOpen.value = true; }
}
narrowQuery?.addEventListener("change", syncViewport);

type ImportItem = { path: string; title: string; contentHash: string | null; kind: "text" | "document"; sizeBytes?: number; folderPath?: string };
type ImportDirectorySelection = { path: string; folderPath: string };
const importOpen = ref(false);
const importItems = ref<ImportItem[]>([]);
const importDirectories = ref<string[]>([]);
const importDirectory = ref("");
const importDirectoryInput = ref("");
const importError = ref<string | null>(null);
const importSubmitError = ref<string | null>(null);
const importCategoryLocked = ref(false);
/** 同名覆盖确认框打开期间锁定导入弹窗关闭与重复上传，避免重试落错作用域或目录。 */
const uploadConfirmPending = ref(false);
/** 从目录行进入导入时记录目标目录，避免读取其余文档后丢失导入位置。 */
const importTargetNodeId = ref<string | null>(null);
const selectedImportPaths = ref<string[]>([]);
const selectedImportFiles = ref<Record<string, ImportItem>>({});
/** 勾选目录后不预扫描文件数；按勾选时所在来源目录记录相对知识目录层级。 */
const selectedImportDirectories = ref<ImportDirectorySelection[]>([]);
const selectedImportDirectoryPaths = computed(() => selectedImportDirectories.value.map(item => item.path));
const importProgress = ref("");
const importLoading = ref(false);
const importNextOffset = ref<number | null>(null);
/** 导入位置与实际提交共用同一口径，来源目录不决定知识分类。 */
const importCategories = computed(() => KNOWLEDGE_CATEGORIES.filter(item => item.category !== "architecture"));
const importDestination = computed(() => {
  const category = KNOWLEDGE_CATEGORIES.find(item => item.category === importCategory.value)!;
  const node = snapshot.value?.tree.nodes.find(item => item.id === (importTargetNodeId.value ?? selectedId.value));
  const parent = node?.contentMode === "directory" && ancestors(node)[0]?.category === importCategory.value ? node : null;
  return { parentId: parent?.id ?? null, title: parent ? pathTitle(parent) : knowledgeCategoryDisplayTitle(category.category, category.title) };
});
/** 分类说明强调原文用途；规格引用会直接参与对应范围的规则读取。 */
const importCategoryHint = computed((): string => ({
  specifications: "已确认、长期有效的开发要求。导入后作为所选范围的规格规则生效。",
  architecture: "与当前实现一致的架构设计、核心流程和关键机制说明。",
  product: "需求资料、架构说明、使用手册等原始资料，供检索与引用。",
} as Record<string, string>)[importCategory.value] ?? "");
const canWrite = computed(() => snapshot.value?.canWrite === true);
const snapshotStatesReady = computed(() => {
  const current = snapshot.value;
  return Boolean(current && (current.tree.nodes.length === 0 || current.states.length === current.tree.nodes.length));
});
const visibleWorkTree = computed(() => knowledgeLibraryTree(snapshot.value?.tree.nodes ?? [], snapshot.value?.states ?? [], taskList.value, pendingChangeNodes.value, snapshot.value?.latestRevisionIds, { pendingReady: snapshotStatesReady.value }));
const visibleTreeNodes = computed(() => visibleWorkTree.value.nodes);
/** 本次完成更新的待确认数量，供结果提示条展示。 */
const completedResultCount = computed(() => completedResultRun.value ? visibleWorkTree.value.updates.filter(update => update.runId === completedResultRun.value!.id).length : 0);
const nodeMap = computed(() => new Map(visibleTreeNodes.value.map(item => [item.id, item])));
/** 生成范围只接受正式树节点，待采用候选保留阅读和原任务修订入口。 */
const formalNodeIds = computed(() => new Set(snapshot.value?.tree.nodes.filter(item => !item.archived).map(item => item.id) ?? []));
const selectedNode = computed(() => selectedId.value ? nodeMap.value.get(selectedId.value) ?? null : null);
const readingNodeId = computed(() => selectedId.value);
const node = computed(() => readingNodeId.value ? nodeMap.value.get(readingNodeId.value) ?? null : null);
const specificationPaths = computed(() => node.value && ancestors(node.value)[0]?.category === "specifications"
  ? [...ancestors(node.value)].reverse().find(parent => parent.appliesTo !== undefined)?.appliesTo ?? [] : null);
const nodeCount = computed(() => snapshot.value?.tree.nodes.filter(item => !item.archived).length ?? 0);
const statesById = computed(() => new Map(snapshot.value?.states.map(state => [state.nodeId, state]) ?? []));
const DEFAULT_DOCUMENT_IDS = new Set<string>(KNOWLEDGE_DEFAULT_DOCUMENTS.map(item => item.id));
/** 仅旧架构默认文档按需隐藏；默认规格文档即使空白也常驻，便于用户按需初始化。 */
const LEGACY_DEFAULT_DOCUMENT_IDS = new Set<string>(KNOWLEDGE_DEFAULT_DOCUMENTS.filter(item => item.parentId === "knowledge-architecture").map(item => item.id));
/** 文件行菜单只对正式文档开放编辑；引用原文由原文文件直接维护。 */
const editableDocumentIds = computed(() => visibleTreeNodes.value.filter(item => formalNodeIds.value.has(item.id)
  && item.contentMode !== "directory" && item.contentMode !== "reference").map(item => item.id));
/** 文件与子目录支持彻底删除；分类根、默认文档和待新增候选不提供删除。 */
const deletableNodeIds = computed(() => visibleTreeNodes.value.filter(item => formalNodeIds.value.has(item.id)
  && !DEFAULT_DOCUMENT_IDS.has(item.id) && (item.contentMode !== "directory" || item.parentId !== null)).map(item => item.id));
const RULES_ROOT_ID = "knowledge-specifications", ARCHITECTURE_ROOT_ID = "knowledge-architecture", PRODUCT_ROOT_ID = "knowledge-product";
/** 项目规格目录下的文档统一使用规格术语，避免和项目知识库资料混淆。 */
function isSpecificationNode(item: KnowledgeAssetNode | null): boolean {
  const root = item ? ancestors(item)[0] : undefined;
  return Boolean(root && (root.category === "specifications" || root.id === RULES_ROOT_ID));
}
/** 旧架构分类内容已并入项目知识库：隐藏原根目录，把其节点挂到项目知识库下展示。 */
const displayTreeNodes = computed(() => {
  const nodes = visibleTreeNodes.value;
  const mergeArchitecture = nodes.some(node => node.id === ARCHITECTURE_ROOT_ID) && nodes.some(node => node.id === PRODUCT_ROOT_ID);
  return nodes.flatMap(node => {
    if (mergeArchitecture && node.id === ARCHITECTURE_ROOT_ID) return [];
    const visibleNode = mergeArchitecture && node.parentId === ARCHITECTURE_ROOT_ID ? { ...node, parentId: PRODUCT_ROOT_ID } : node;
    if (!LEGACY_DEFAULT_DOCUMENT_IDS.has(visibleNode.id) || visibleNode.id === selectedId.value) return [visibleNode];
    if (visibleNode.contentMode === "reference" || visibleNode.reference) return [visibleNode];
    const state = statesById.value.get(visibleNode.id);
    return state?.revisionId || state?.draftCount || state?.error
      || visibleWorkTree.value.counts[visibleNode.id] || visibleWorkTree.value.structureCounts[visibleNode.id] || visibleWorkTree.value.generatingCounts[visibleNode.id]
      ? [visibleNode] : [];
  });
});
/** 旧架构文档仅保留阅读、检索和手工编辑，不再参与自动生成或复检。 */
const legacyArchitectureIds = computed(() => new Set(visibleTreeNodes.value.filter(node => isLegacyArchitecture(node)).map(node => node.id)));
/** 判断节点是否来自已并入项目知识库的旧架构分类（同时兼容缺少 category 的旧数据）。 */
function isLegacyArchitecture(item: KnowledgeAssetNode | null): boolean {
  const root = item ? ancestors(item)[0] : undefined;
  return Boolean(root && (root.category === "architecture" || root.id === ARCHITECTURE_ROOT_ID));
}
/** 项目知识库节点只维护原文与资料，不提供 AI 自动生成或复检。 */
function isProductNode(item: KnowledgeAssetNode | null): boolean {
  const root = item ? ancestors(item)[0] : undefined;
  return Boolean(root && (root.category === "product" || root.id === PRODUCT_ROOT_ID));
}
/** 项目知识库（含并入的旧架构资料）只做阅读与编辑，不显示右侧会话面板。 */
const libraryNoAssistant = computed(() => Boolean(node.value && (isProductNode(node.value) || isLegacyArchitecture(node.value))));
watch([libraryNoAssistant, assistantOpen, narrowScreen], async () => {
  await nextTick();
  measurePanelLayout();
});
const productNodeIds = computed(() => visibleTreeNodes.value.filter(node => isProductNode(node)).map(node => node.id));
/** 不提供 AI 生成/复检菜单的目录节点。 */
const noAiDirectoryIds = computed(() => [...new Set([...productNodeIds.value, ...legacyArchitectureIds.value])]);
/** 从项目知识库目录进入导入时锁定对应分类并指向该目录，减少重复选择。 */
async function openImportForNode(item: KnowledgeAssetNode): Promise<void> {
  const category = ancestors(item)[0]?.category;
  if (category === "product" || category === "specifications") importCategory.value = category;
  await openImport(importDirectoryInput.value, true, item.id);
}
/** 目录行操作菜单只允许导入到项目规格/项目知识库目录，旧架构目录继续只读。 */
const importableDirectoryIds = computed(() => visibleTreeNodes.value.filter(item => item.contentMode === "directory" && !item.archived
  && !isLegacyArchitecture(item) && ["product", "specifications"].includes(ancestors(item)[0]?.category ?? "")).map(item => item.id));
async function openImportForDirectory(nodeId: string): Promise<void> {
  if (!importableDirectoryIds.value.includes(nodeId)) return;
  const item = visibleTreeNodes.value.find(entry => entry.id === nodeId);
  if (item) await openImportForNode(item);
}
/**
 * 左树只依赖结构投影，不能因为权限、节点状态或任务列表仍在同步而重新进入骨架。
 * 结果页在权威 snapshot 尚未返回时，也可以直接用本轮已收到的任务投影绘制待处理路径。
 */
const treeProjectionReady = computed(() => Boolean(snapshot.value) || taskList.value.length > 0 || visibleTreeNodes.value.length > 0);
const treeLoading = computed(() => !treeProjectionReady.value && loading.value);
const treeEmptyText = computed(() => snapshot.value || loading.value ? undefined : "规格库目录读取失败");
const treeTitle = "目录";
const visibleTreeCount = computed(() => displayTreeNodes.value.length);
const currentUpdatesCount = computed(() => readingNodeId.value ? visibleWorkTree.value.updates.filter(update => update.nodeId === readingNodeId.value).length + (pendingChangeNodes.value.find(item => item.nodeId === readingNodeId.value)?.count ?? 0) : 0);
const autoPreview = computed(() => Boolean(!editing.value && !documentReadError.value && node.value && node.value.contentMode !== "directory" && !detail.value?.reference && !nodeLoading.value && !detail.value?.current && currentUpdatesCount.value && suppressAutoPreview.value !== readingNodeId.value));
const showUpdates = computed(() => Boolean(updatesTarget.value) || autoPreview.value);
/** 自动预览与显式候选共用实际范围，保存首次选择不会被误判为切换范围。 */
const updatesScopeNodeId = computed(() => updatesTarget.value ? updatesTarget.value.scopeNodeId : readingNodeId.value);
const fileConversationMode = computed(() => !libraryNoAssistant.value && !showProjectConversation.value && Boolean(requestedExecutionThreadId.value || executionSession.value || showUpdates.value || node.value && node.value.contentMode !== "directory"));
/** 正文和变更视图共用当前文件节点，目录与项目知识库不绑定工作会话。 */
const sessionNodeId = computed(() => {
  const nodeId = showUpdates.value ? updatePreview.value?.nodeId ?? updatesScopeNodeId.value : readingNodeId.value;
  return !libraryNoAssistant.value && nodeId && nodeMap.value.get(nodeId)?.contentMode !== "directory" ? nodeId : null;
});
const fileHistoryRuns = shallowRef<KnowledgeGenerationRunView[]>([]);
const fileHistoryLoading = ref(false);
const fileHistoryError = ref<string | null>(null);
const fileHistoryRetry = ref(0);
const recentDocumentSession = computed(() => sessionNodeId.value
  ? knowledgeDocumentSession(taskList.value, { nodeId: sessionNodeId.value, runId: null, revisionId: null }) : null);
const documentSession = computed(() => recentDocumentSession.value ?? (sessionNodeId.value
  ? knowledgeDocumentSession(fileHistoryRuns.value, { nodeId: sessionNodeId.value, runId: null, revisionId: null }) : null));
const displayedExecutionSession = computed(() => executionSession.value ?? (requestedExecutionThreadId.value ? null : documentSession.value));
/** 全局列表找不到当前文件时按节点查历史，切换后撤销旧查询。 */
watch(() => [workspaceId.value, sessionNodeId.value, fileConversationMode.value && assistantOpen.value
  && !loading.value && !resultsLoading.value && !executionSession.value && !requestedExecutionThreadId.value && !recentDocumentSession.value, fileHistoryRetry.value] as const,
async ([scope, nodeId, lookup], _previous, onCleanup) => {
  fileHistoryRuns.value = [];
  fileHistoryError.value = null;
  fileHistoryLoading.value = Boolean(scope && nodeId && lookup);
  if (!scope || !nodeId || !lookup) return;
  const controller = new AbortController();
  const epoch = scopeEpoch;
  onCleanup(() => controller.abort());
  /** 切换项目或文件后，迟到的历史结果不能挂到新会话。 */
  const current = () => !controller.signal.aborted && isCurrent(epoch, scope) && sessionNodeId.value === nodeId;
  try {
    const runs = unwrap(await requestKnowledgeAsset(ctx(), "runs", { workspaceId: scope, nodeId }, { signal: controller.signal }));
    if (current()) fileHistoryRuns.value = runs;
  } catch (error) {
    if (current()) fileHistoryError.value = reportError(error, "KNOWLEDGE_FILE_SESSIONS_READ_FAILED", { nodeId });
  } finally {
    if (current()) fileHistoryLoading.value = false;
  }
});
const executionThreadRunning = computed(() => Boolean(chat.threadDisplayRunningStateForThread(displayedExecutionSession.value?.threadId ?? null)?.runningTurnId));
/** 正文或实时引用就绪即结束文档加载展示，复检报告仍按原入口独立读取。 */
const documentLoading = computed(() => !documentReadError.value && (nodeLoading.value || revisionLoading.value) && !previewDocument.value && !detail.value?.reference);
/** 输入区仅说明只读权限或正在处理的采用操作。 */
const executionInputRestriction = computed(() => {
  if (!canWrite.value) return "当前为只读状态，不能编辑或发送。";
  return updatesBusy.value ? "正在处理采用结果，请稍候，原草稿已保留。" : null;
});
/** 独立正文就绪即展示；任务候选仍沿原入口等待节点判定，避免闪现普通正文页。 */
const readingPending = computed(() => nodeLoading.value && !detail.value?.current && !detail.value?.reference && (!previewDocument.value || currentUpdatesCount.value > 0)
  || (!selectedId.value || selectedNode.value?.contentMode === "directory") && (loading.value || resultsLoading.value || snapshot.value && !snapshotStatesReady.value && !snapshotStatesError.value));
const summaryRun = computed(() => taskList.value.find(run => run.active) ?? taskList.value.find(run => run.error || ["partial", "interrupted", "failed"].includes(run.phase ?? "")
  || run.items.some(item => item.status === "failed" || item.reviewConfig?.enabled !== false && (item.review?.stale || ["issues", "failed"].includes(item.review?.status ?? "")))
  || run.id === maintenanceRunId.value || run.adoptions?.some(receipt => !receipt.completed && !receipt.cancelled)) ?? null);
const summaryIssue = computed(() => summaryRun.value?.error?.message ?? summaryRun.value?.items.find(item => item.error || item.review?.error)?.error?.message
  ?? summaryRun.value?.items.find(item => item.review?.error)?.review?.error?.message
  ?? (summaryRun.value?.items.some(item => item.reviewConfig?.enabled !== false && (item.review?.stale || item.review?.status === "issues")) ? "复检发现问题或已失效，请查看对应文档的复检报告" : null));
/** 优先调整未交付正文；仅剩复检时只允许修改复检配置。 */
function adjustableRunItems(run: KnowledgeGenerationRunView): KnowledgeGenerationRunView["items"] {
  const nodes = run.proposedTree?.nodes ?? snapshot.value?.tree.nodes ?? [];
  const ids = new Set(nodes.filter(node => !node.archived && knowledgeNodeHasBody(node)).map(node => node.id));
  const pending = run.items.filter(item => ids.has(item.nodeId) && item.status !== "completed");
  if (pending.length) return pending;
  return run.items.filter(item => ids.has(item.nodeId) && item.status === "completed"
    && (item.reviewConfig ?? run.reviewConfig)?.enabled !== false
    && (item.review?.status === "pending" || item.review?.status === "failed"
      || knowledgeItemNeedsRunWork(item, run.mode as "batch" | "review" | "build", run.reviewConfig)));
}
/** 仅对可续跑的批任务展示恢复动作，已完成版本不重复执行。 */
const summaryUnfinished = computed(() => summaryRun.value && ["batch", "review", "build"].includes(summaryRun.value.mode) && !summaryRun.value.active
  && (["planned", "partial", "interrupted", "failed"].includes(summaryRun.value.phase ?? "")
    || summaryRun.value.items.some(item => knowledgeItemNeedsRunWork(item, summaryRun.value!.mode as "batch" | "review" | "build", summaryRun.value!.reviewConfig))));
/** 调整入口仅面向原任务中确实存在的未完成知识。 */
const summaryAdjustable = computed(() => Boolean(summaryRun.value && summaryUnfinished.value && adjustableRunItems(summaryRun.value).length));
const summaryFailed = computed(() => summaryRun.value?.items.some(item => item.status === "failed" || item.review?.status === "failed") ?? false);
const readyCount = computed(() => snapshot.value?.tree.nodes.filter(item => !item.archived && (statesById.value.get(item.id)?.revisionId || item.contentMode === "reference")).length ?? 0);
const draftCount = computed(() => visibleWorkTree.value.pendingCount);
const emptyCount = computed(() => {
  const generatingIds = new Set(visibleWorkTree.value.generatingIds);
  return snapshot.value?.tree.nodes.filter(item => !item.archived && knowledgeNodeHasBody(item) && !legacyArchitectureIds.value.has(item.id)
    && !statesById.value.get(item.id)?.revisionId && !statesById.value.get(item.id)?.draftCount
    && !generatingIds.has(item.id)).length ?? 0;
});
/** 已导入 PDF 快照展示和编辑统一使用整理后的文本，避免旧提取字符在保存时写回。 */
function documentDisplayContent(document: KnowledgeAssetDocument | null): string {
  if (!document) return "";
  const importedPdf = document.revision.origin === "import"
    && document.sources.some(source => source.kind === "document" && Boolean(source.path) && /\.pdf$/iu.test(source.path ?? ""));
  return importedPdf ? normalizeExtractedPdfText(document.content) : document.content;
}
const rawDocumentText = computed(() => detail.value?.reference?.content ?? previewDocument.value?.content ?? "");
const documentText = computed(() => detail.value?.reference?.content ?? documentDisplayContent(previewDocument.value));
/** 按指纹和行号定位原文；超长单行用原文中的命中摘要截取有限上下文。 */
const searchLocation = computed(() => {
  const hit = searchFocus.value;
  if (!hit || hit.nodeId !== selectedId.value || !detail.value || !hit.startLine || !hit.endLine) return null;
  const changed = !hit.contentHash || hit.contentHash !== (detail.value.reference?.contentHash ?? previewDocument.value?.revision.contentHash);
  if (changed) return { hit, warning: "原文或版本已变化，请重新搜索定位", content: "" };
  let content = rawDocumentText.value.replace(/\r\n/g, "\n").split("\n").slice(hit.startLine - 1, hit.endLine).join("\n");
  if (content.length > 4000) {
    const position = hit.excerpt ? content.indexOf(hit.excerpt) : -1;
    if (position < 0) return { hit, warning: "命中片段无法定位，请重新搜索", content: "" };
    let start = Math.max(0, position - 120), end = Math.min(content.length, start + 2000);
    if (start > 0 && /[\uDC00-\uDFFF]/.test(content[start]!)) start--;
    if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1]!)) end--;
    content = content.slice(start, end);
  }
  return { hit, warning: null, content };
});
const referenceReadAt = computed(() => detail.value?.reference ? new Date(detail.value.reference.readAt).toLocaleString() : "");
const previewIsDraft = computed(() => Boolean(previewRevisionId.value && previewRevisionId.value !== detail.value?.current?.revision.id));
const previewReports = computed(() => nodeReports.value.filter(report => report.revisionId === previewRevisionId.value).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
/** 同时保留当前版本的复检项目和所属任务，用于恢复原执行。 */
const previewReview = computed(() => {
  for (const run of [activeRun.value, ...taskList.value]) {
    const item = run?.items.find(item => item.nodeId === readingNodeId.value && item.revisionId === previewRevisionId.value && item.review);
    if (run && item) return { run, item };
  }
  return null;
});
const previewReviewItem = computed(() => previewReview.value?.item);
/** 正式版本的中断和失败复检从原任务续跑。 */
const resumableReadingReview = computed(() => {
  const review = previewReview.value;
  return review && !review.run.active && usesUnifiedPreview(review.run) && knowledgeItemNeedsReview(review.item) ? review : null;
});
/** 活动任务正在处理的节点；重新复检只避开这些节点，不整个阻塞。 */
const activelyProcessedNodeIds = computed(() => {
  const ids = new Set<string>();
  for (const run of [activeRun.value, ...taskList.value]) {
    if (!run?.active) continue;
    for (const item of run.items) {
      if (run.activeItemId === item.id || run.activeItemIds?.includes(item.id)) ids.add(item.nodeId);
    }
  }
  return ids;
});
/** 当前阅读版本是否正被任务处理，用于单独放行「重新复检」。 */
const readingReviewActivity = computed(() => readingNodeId.value ? knowledgeDocumentReviewActivity(taskList.value, readingNodeId.value, previewRevisionId.value) : null);
const previewReviewStatus = computed(() => {
  if (reportsReadError.value) return "报告读取失败";
  const report = previewReports.value[0];
  return report ? report.stale ? "复检已失效" : report.outcome === "passed" ? "复检通过" : report.outcome === "passed_with_warnings" ? "复检通过（有提醒）" : "发现问题" : previewReviewItem.value ? knowledgeReviewLabel(previewReviewItem.value) : "未复检";
});
const statusLabel = computed(() => {
  const current = node.value;
  if (!current) return "";
  if (current.contentMode === "directory") return "";
  if (current.contentMode === "reference") return "实时引用";
  const state = statesById.value.get(current.id);
  if (detail.value?.drafts.length || !detail.value && state?.draftCount) return "有待采用版本";
  if (detail.value?.current || !detail.value && state?.revisionId) return "已确认采用";
  if (nodeLoading.value) return "加载中";
  return isSpecificationNode(current) ? "待补充" : "待生成";
});
/** 已入库启用用绿色标识；其余状态沿用默认标签样式。 */
const statusColor = computed(() => statusLabel.value === "已确认采用" ? "green" : undefined);
const thread = computed(() => assistantThreadId.value ? chat.threadSummaryById(assistantThreadId.value) : null);
const threadRunning = computed(() => Boolean(chat.threadDisplayRunningStateForThread(assistantThreadId.value)?.runningTurnId));
const knowledgeConversation = computed(() => conversations.value.find(c => c.threadId === assistantThreadId.value));
const modelSettingsBlocked = computed(() => !canWrite.value || binding.value || busy.value || updatesBusy.value || buildStarting.value || threadRunning.value || Boolean(activeRun.value?.active));
/** 已连接会话的真实配置用于后续构建；未开始对话时沿用已保存选择。 */
const knowledgeModelPrefs = computed<KnowledgeBuildPrefs>(() => {
  const current = knowledgeConversation.value;
  if (current && bindingReady.value) {
    const prefs = chat.threadPrefsByThreadId[current.threadId];
    const selected = { model: prefs?.model !== undefined ? prefs.model : current.model, effort: prefs?.effort !== undefined ? prefs.effort : current.effort };
    const models = engines.byTypeForWorkspace(workspaceId.value).get(current.engine)?.models ?? [];
    const resolved = models.length ? resolveThreadPrefsWithCatalogDefaults(current.engine, selected, models) : selected;
    return { engine: current.engine, model: resolved.model, effort: resolved.effort };
  }
  return buildPrefs.value ?? { engine: initialEngine.value, ...knowledgeConversationCreatePrefs(initialEngine.value) };
});
const sortedConversations = computed(() => [...conversations.value].sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.threadId.localeCompare(b.threadId)));
const conversationOptions = computed(() => sortedConversations.value.map(c => ({ value: c.threadId, label: c.title, description: conversationDescription(c) })));
const startNodeId = computed(() => null);
const recentConversation = computed(() => latestConversation(startNodeId.value));
const batchTargets = computed(() => {
  const revisionRun = batchRevisionRunId.value ? taskList.value.find(run => run.id === batchRevisionRunId.value) : null;
  const nodes = revisionRun?.proposedTree?.nodes ?? snapshot.value?.tree.nodes ?? [];
  return knowledgeSelectedNodes(nodes, batchSelectedIds.value, batchIncludeDescendants.value).filter(n => {
    if (!knowledgeNodeHasBody(n)) return false;
    const category = ancestors(n)[0]?.category;
    // 项目知识库只维护导入资料；旧架构说明也不再参与自动生成或复检。
    if (category === "product" || category === "architecture") return false;
    const state = statesById.value.get(n.id);
    return batchMode.value === "review" ? Boolean(state?.revisionId || state?.draftCount || revisionRun?.items.some(item => item.nodeId === n.id && item.revisionId))
      : batchStrategy.value === "all" || !state?.revisionId && !state?.draftCount;
  });
});
const batchHasGeneration = computed(() => batchMode.value === "batch");
const batchModel = computed(() => ({ engine: batchEngine.value, model: batchModelId.value || null, effort: batchEffort.value || null }));
const batchEngineStatus = computed(() => engines.byTypeForWorkspace(workspaceId.value).get(batchEngine.value));
const batchModelGroups = computed(() => buildModelSelectOptionGroups(batchEngineStatus.value?.models ?? [], batchModelId.value));
/** 更新项目规格的模型列表按引擎分组，界面只展示模型名称。 */
const quickModelGroups = computed(() => batchEngineOptions.value.map(engine => {
  const models = engines.byTypeForWorkspace(workspaceId.value).get(engine.value)?.models ?? [];
  return {
    engine: engine.value,
    label: engine.label,
    models: models.map(model => ({ value: `${engine.value}${QUICK_MODEL_SEPARATOR}${model.id}`, label: model.displayName, isDefault: model.isDefault === true })),
  };
}).filter(group => group.models.length));
const quickScopeLabel = computed(() => quickDefaultRules.value ? "项目规格" : quickScopeIds.value.length ? `已选 ${quickScopeIds.value.length} 项及其后代` : "全项目");
/** 一键生成入口在顶部、欢迎区和会话菜单共用同一可用条件。 */
const quickGenerateDisabled = computed(() => !canWrite.value || busy.value || updatesBusy.value || !snapshotStatesReady.value || buildStarting.value || binding.value || conversationLoading.value || taskList.value.some(run => run.active));
const batchModelInfo = computed(() => {
  const models = batchEngineStatus.value?.models ?? [];
  return batchModelId.value ? models.find(model => model.id === batchModelId.value) : models.find(model => model.isDefault);
});
const batchEffortOptions = computed(() => {
  const info = batchModelInfo.value;
  const options: Array<{ value: string; label: string }> = (info?.supportedReasoningEfforts ?? []).map(option => ({
    value: option.reasoningEffort,
    label: option.reasoningEffort === info?.defaultReasoningEffort ? `${option.reasoningEffort}（默认）` : option.reasoningEffort,
  }));
  if (!info && batchEffort.value) options.unshift({ value: batchEffort.value, label: `${batchEffort.value}（当前值）` });
  return options;
});
const batchCatalog = computed(() => engines.byWorkspaceId[workspaceId.value]);
const batchIncludesProduct = computed(() => batchTargets.value.some(node => ancestors(node)[0]?.category === "product"));
const batchReviewToggleLabel = computed(() => batchIncludesProduct.value
  ? "生成后复检（产品原文保留）"
  : batchReviewEnabled.value && !batchReviewAutoRepair.value
    ? "生成后仅复检，问题需手动修订"
    : "生成后复检并自动修订阻断问题");
/** 生成复检开关统一启用自动修订；纯复检任务继续单独控制自动修订。 */
const batchReviewConfig = computed(() => ({ enabled: batchMode.value === "review" || batchReviewEnabled.value, model: batchModel.value.model, effort: batchModel.value.effort, autoRepair: batchReviewAutoRepair.value && !batchIncludesProduct.value, maxRounds: batchReviewAutoRepair.value && !batchIncludesProduct.value ? Math.max(2, batchReviewMaxRounds.value) : batchReviewMaxRounds.value }));
/** 生成任务用单一开关表达自动复检和阻断问题修订，避免两个开关组合出歧义。 */
function setPostGenerationReview(enabled: boolean): void {
  batchReviewEnabled.value = enabled;
  batchReviewAutoRepair.value = enabled;
}
watch([batchModelInfo, batchOpen], () => {
  if (!batchOpen.value || !batchModelInfo.value || !batchEffort.value) return;
  const info = batchModelInfo.value;
  if (!info.supportedReasoningEfforts?.some(option => option.reasoningEffort === batchEffort.value)) {
    batchEffort.value = info.defaultReasoningEffort ?? "";
  }
});
const boundScopeTitle = computed(() => pathTitle(snapshot.value?.tree.nodes.find(item => item.id === boundNodeId.value) ?? null));
/** 统一任务记录显示和结果判断，讨论记录不冒充可交付结果。 */
function taskHasResult(run: KnowledgeGenerationRunView | null): boolean {
  return Boolean(run && (run.mode === "build" || run.proposedTree || run.appliedTreeHash || run.items.length || run.error || run.phase === "interrupted" || run.phase === "partial" || run.phase === "failed"));
}
/** 批任务草稿走统一预览，独立讨论沿用正文采用接口。 */
function usesUnifiedPreview(run: KnowledgeGenerationRunView): boolean { return ["build", "batch", "review"].includes(run.mode); }


let scopeEpoch = 0;
let executionSessionEpoch = 0;
let nodeEpoch = 0;
let revisionEpoch = 0;
let reportsEpoch = 0;
let importEpoch = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight = false;
let runRequestVersion = 0;
// run.start 之前会先等待绑定原知识会话；这段等待期间 busy 还没来得及更新，
// 连续点击会让两个请求同时进入 Client。动作令牌在第一次 await 前同步占位，
// 并且只允许持有当前令牌的 finally 释放 busy，避免旧请求覆盖新动作状态。
let knowledgeActionFlight = 0;
let snapshotStatesTimer: ReturnType<typeof setTimeout> | null = null;
let readController: AbortController | null = null;
let searchController: AbortController | null = null;
let searchRequestEpoch = 0;
let pendingRouteThreadId: string | null = null;
let hydratingPageState = false;


/** 本机规格库请求直接进入 Client；共享工作区仍由请求层选择 Server。 */
function ctx(): ApiRequestContext {
  return { desktopClientId: config.desktopClient?.clientId, serverWsOrigin: config.serverWsOrigin, sessionToken: config.sessionToken, webSessionId: config.webSessionId,
    ensureSession: signal => config.ensureSession(signal), clearSession: () => config.expireCurrentSession() };
}
function unwrap<T>(result: ApiResult<{ data: T }>): T {
  if (!result.ok) throw createApiResultError(result);
  return result.data;
}
/** 检索整个规格库，结果不受左侧目录选择影响。 */
async function runKnowledgeSearch(): Promise<void> {
  const query = searchQuery.value.trim();
  if (!query) {
    closeSearchResults();
    return;
  }
  const requestEpoch = ++searchRequestEpoch;
  searchController?.abort();
  const controller = new AbortController();
  searchController = controller;
  searchLoading.value = true;
  searchError.value = null;
  searchVisible.value = true;
  try {
    const result = unwrap(await requestKnowledgeAsset(ctx(), "search", {
      workspaceId: workspaceId.value,
      query,
      includeDrafts: true,
    }, { signal: controller.signal }));
    if (controller.signal.aborted || requestEpoch !== searchRequestEpoch) return;
    searchResults.value = result.items;
    searchError.value = result.issues.length ? result.issues.map(item => `${item.nodeId}：${item.message}`).join("；") : null;
  } catch (error) {
    if (!isAborted(error) && !controller.signal.aborted && requestEpoch === searchRequestEpoch) searchError.value = reportError(error, "KNOWLEDGE_SEARCH_FAILED");
  } finally {
    if (searchController === controller && requestEpoch === searchRequestEpoch) {
      searchController = null;
      searchLoading.value = false;
    }
  }
}
/** 关闭搜索结果并使迟到响应失效，避免结果重新出现或继续占用页面交互。 */
function closeSearchResults(): void {
  searchRequestEpoch += 1;
  searchController?.abort();
  searchController = null;
  searchLoading.value = false;
  searchResults.value = [];
  searchError.value = null;
  searchVisible.value = false;
}
/** 打开命中的正式或草稿版本，并保留章节行段定位；切换项目或节点后忽略迟到结果。 */
async function openSearchResult(item: KnowledgeAssetSearchHit): Promise<void> {
  if (!await guardEdits()) return;
  const scope = workspaceId.value, epoch = scopeEpoch;
  closeSearchResults();
  updatesTarget.value = null;
  const selectionEpoch = searchRequestEpoch;
  if (!await selectNode(item.nodeId) || !isCurrent(epoch, scope) || selectionEpoch !== searchRequestEpoch) return;
  const revision = [detail.value?.current?.revision, ...(detail.value?.drafts ?? [])].find(revision => revision?.contentHash === item.contentHash);
  if (revision && previewRevisionId.value !== revision.id) await viewRevision(revision.id);
  if (isCurrent(epoch, scope) && selectionEpoch === searchRequestEpoch && selectedId.value === item.nodeId) {
    searchFocus.value = item;
    await nextTick();
    if (searchFocus.value === item) searchLocationElement.value?.scrollIntoView({ block: "nearest" });
  }
}
/** 复用工作区文件预览窗口，原文及相对资源沿真实项目路径打开。 */
async function openWorkspaceFile(filePath: string): Promise<void> {
  const scope = workspaceId.value, epoch = scopeEpoch;
  try {
    const result = await loadWorkspaceFilePreview(ctx(), scope, filePath);
    if (!isCurrent(epoch, scope)) return;
    const win: PreviewWindow = { id: crypto.randomUUID(), workspaceId: scope, filePath, type: "file", previewType: result.previewType,
      content: result.preview?.content ?? null, base64: result.preview?.base64 ?? null, mimeType: result.preview?.mimeType ?? result.spreadsheet?.mimeType ?? null,
      spreadsheet: result.spreadsheet ?? null, diffOriginal: null, diffModified: null, diffStaged: false, diffVersionOld: null, diffVersionNew: null,
      cascadeIndex: ui.explorerPreviewWindows.length, zIndex: 0 };
    if (window.innerWidth <= 767) ui.pushMobilePage({ type: "explorer-preview", context: { win } });
    else ui.openPreviewWindow(win);
  } catch (error) { if (isCurrent(epoch, scope)) errorText.value = reportError(error, "KNOWLEDGE_SOURCE_PREVIEW_FAILED", { filePath }); }
}
/** 保留接口错误原因，无明确信息时展示所属模块的失败提示。 */
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : "规格知识库请求失败"; }
/** 记录知识库请求失败；background 用于首屏/轮询读取，失败态已在对应区域展示，不占用顶部横幅。 */
function reportError(error: unknown, code: string, extras: Record<string, unknown> = {}, options: { background?: boolean } = {}): string {
  const text = errorMessage(error);
  const apiDetails = isApiResultError(error) && error.details && typeof error.details === "object" && !Array.isArray(error.details)
    ? error.details as Record<string, unknown>
    : null;
  const requestId = String(apiDetails?.requestId ?? (error && typeof error === "object" && "requestId" in error ? (error as { requestId?: unknown }).requestId : "") ?? "").trim() || null;
  const operation = String(apiDetails?.operation ?? "").trim() || null;
  const rootCause = String(apiDetails?.rootCause ?? "").trim() || null;
  if (!options.background) errorDiagnostics.value = { code: isApiResultError(error) ? error.code : code, source: typeof extras.operation === "string" ? extras.operation : code, requestId, operation, rootCause };
  console.error("[knowledge-page]", { code, workspaceId: workspaceId.value, nodeId: selectedId.value,
    requestId, runId: activeRun.value?.id ?? null, threadId: assistantThreadId.value, rootCause: rootCause || text, ...extras });
  return requestId ? `${text}（请求 ID：${requestId}）` : text;
}
function dismissError(): void { errorText.value = null; errorDiagnostics.value = null; }
async function copyErrorDiagnostics(): Promise<void> {
  const diagnostics = errorDiagnostics.value;
  if (!diagnostics) return;
  const text = [
    `code=${diagnostics.code}`,
    diagnostics.requestId ? `requestId=${diagnostics.requestId}` : "",
    diagnostics.operation ? `operation=${diagnostics.operation}` : "",
    diagnostics.rootCause ? `rootCause=${diagnostics.rootCause}` : "",
  ].filter(Boolean).join("\n");
  try {
    await navigator.clipboard?.writeText(text);
    message.success("错误诊断已复制");
  } catch {
    message.info(text);
  }
}
/** 异步结果必须同时属于当前页面、工作区和 URL 指定的项目。 */
function isCurrent(epoch: number, scope: WorkspaceId): boolean { return epoch === scopeEpoch && scope === workspaceId.value && (!route.query.workspaceId || route.query.workspaceId === scope); }
function isAborted(error: unknown): boolean { return error instanceof DOMException && error.name === "AbortError"; }
function ancestors(item: KnowledgeAssetNode): KnowledgeAssetNode[] {
  const result: KnowledgeAssetNode[] = [];
  const seen = new Set<string>();
  let current: KnowledgeAssetNode | undefined = item;
  while (current && !seen.has(current.id)) {
    seen.add(current.id); result.unshift(current);
    const parentId: string | null = current.parentId;
    current = parentId ? nodeMap.value.get(parentId) : undefined;
  }
  return result;
}
function pathTitle(item: KnowledgeAssetNode | null): string { return item ? ancestors(item).map(parent => knowledgeDisplayTitle(parent)).join(" / ") : "整个项目"; }
function conversationDescription(item: KnowledgeConversationSummary): string {
  const scope = item.nodeId ? pathTitle(snapshot.value?.tree.nodes.find(n => n.id === item.nodeId) ?? null) : "整个项目";
  return `${scope} · ${item.engine === "codex" ? "Codex" : "Claude"} · ${new Date(item.updatedAt).toLocaleString("zh-CN", { hour12: false })}`;
}
/** 将知识接口返回的会话摘要同步进会话列表，创建后无需等待下一次列表轮询。 */
function upsertKnowledgeThreadSummary(item: KnowledgeConversationSummary): void {
  chat.upsertThreadSummary({
    id: item.threadId,
    title: item.title,
    threadType: "chat",
    threadSubtype: "knowledge-conversation",
    archived: false,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    engine: item.engine,
  } satisfies ThreadSummary);
}
/** 文件工作会话进入规格分类，列表点击后由规格库右侧打开。 */
function upsertKnowledgeExecutionThreadSummary(input: { threadId: string; title: string; engine: EngineType; createdAt: number; updatedAt: number }): void {
  chat.upsertThreadSummary({
    id: input.threadId as ThreadId,
    title: input.title,
    threadType: "orchestration",
    threadSubtype: "knowledge-assets",
    archived: false,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    engine: input.engine,
  } satisfies ThreadSummary);
}
/** 同步文件工作会话；新复检子任务不再创建独立列表入口。 */
function syncKnowledgeExecutionThreadSummaries(runs: KnowledgeGenerationRunView[]): void {
  for (const run of runs) {
    const timestamp = Date.parse(run.createdAt) || Date.now();
    for (const item of run.items) {
      if (item.executionThreadId) upsertKnowledgeExecutionThreadSummary({ threadId: item.executionThreadId, title: `[知识工作] ${item.title}`, engine: run.engine, createdAt: timestamp, updatedAt: timestamp });
      if (item.review?.executionThreadId && !item.review.parentThreadId) upsertKnowledgeExecutionThreadSummary({ threadId: item.review.executionThreadId, title: `[知识复检] ${item.title}`, engine: run.engine, createdAt: timestamp, updatedAt: timestamp });
    }
  }
}
function executionSessionInfo(runs: KnowledgeGenerationRunView[], threadId: string): { title: string; kind: "知识工作会话" | "复检会话"; model?: string; effort?: string } | null {
  for (const run of runs) for (const item of run.items) {
    if (item.executionThreadId === threadId) {
      const config = item.executionConfig ?? run;
      return { title: item.title, kind: "知识工作会话", ...(config.model ? { model: config.model } : {}), ...(config.effort ? { effort: config.effort } : {}) };
    }
    if (item.review?.executionThreadId === threadId) {
      const config = item.reviewConfig ?? run.reviewConfig ?? run;
      return { title: item.title, kind: "复检会话", ...(config.model ? { model: config.model } : {}), ...(config.effort ? { effort: config.effort } : {}) };
    }
  }
  return null;
}
/** 恢复本人的同范围会话；已保存模型时只推荐配置一致的会话。 */
function latestConversation(nodeId: string | null): KnowledgeConversationSummary | undefined {
  const owned = (conversation: KnowledgeConversationSummary) => conversation.engine === (buildPrefs.value?.engine ?? initialEngine.value)
    && (!buildPrefs.value?.model || conversation.model === buildPrefs.value.model) && conversation.createdByUserId === conversationActorId.value;
  return sortedConversations.value.find(c => c.nodeId === nodeId && owned(c))
    ?? (nodeId !== null ? sortedConversations.value.find(c => c.nodeId === null && owned(c)) : undefined);
}
async function startConversation(nodeId: string | null = startNodeId.value): Promise<void> {
  const recent = latestConversation(nodeId);
  if (recent) await connectConversation(recent.threadId);
  else await createConversation(nodeId);
}
/** 会话链接保留当前阅读视图，避免切换讨论时覆盖正文或概览意图。 */
async function syncConversationRoute(threadId: string | null): Promise<void> {
  if (route.name !== "project-knowledge" || requestedThreadId.value === (threadId ?? "")) return;
  const query: LocationQueryRaw = { ...route.query };
  if (threadId) query.threadId = threadId; else delete query.threadId;
  try { await router.replace({ name: "project-knowledge", query }); }
  catch (error) { reportError(error, "KNOWLEDGE_CONVERSATION_ROUTE_FAILED", { targetThreadId: threadId }); }
}
/** 恢复链接指定的规格会话，任务运行时显式阻止切换。 */
async function connectRequestedConversation(id: string): Promise<void> {
  if (id === assistantThreadId.value && bindingReady.value) { showProjectConversation.value = true; assistantOpen.value = true; return; }
  if (binding.value || threadRunning.value || activeRun.value?.active) {
    message.warning("请先停止当前任务，再切换规格会话");
    await syncConversationRoute(assistantThreadId.value); return;
  }
  const target = conversations.value.find(c => c.threadId === id);
  if (!target || !canWrite.value) {
    bindingError.value = reportError(new Error("当前项目中没有可访问的规格会话；请检查账号、工作区或会话是否已归档。"), "KNOWLEDGE_CONVERSATION_UNAVAILABLE", { targetThreadId: id });
    assistantOpen.value = true;
    return;
  }
  const scope = workspaceId.value, epoch = scopeEpoch;
  await connectConversation(id);
  if (!isCurrent(epoch, scope) || !bindingReady.value || assistantThreadId.value !== id) return;
  // 会话范围和当前阅读资产是两件事；刷新时不得用一级会话范围覆盖用户已选的子资产。
  if (!selectedNodeIntent.value && !selectedId.value && target.nodeId && snapshot.value?.tree.nodes.some(n => n.id === target.nodeId)) await selectNode(target.nodeId);
  if (!isCurrent(epoch, scope) || assistantThreadId.value !== id) return;
  // 显式讨论深链应打开原讨论，阅读文件的自动映射不能抢走该选择。
  showProjectConversation.value = true;
  assistantOpen.value = true;
  if (narrowScreen.value) treeOpen.value = false;
}
/** 首屏、缓存刷新或会话恢复未完成时，深链会话必须排队而不是误判为不存在。 */
function shouldDeferRouteThread(): boolean {
  return loading.value || initialSnapshotRefreshing.value || conversationLoading.value || binding.value;
}
async function drainRequestedConversation(): Promise<void> {
  if (shouldDeferRouteThread()) return;
  const target = pendingRouteThreadId;
  pendingRouteThreadId = null;
  if (target && target === requestedThreadId.value && target !== assistantThreadId.value) await connectRequestedConversation(target);
}
/** 目录与首次进入共用阅读优先级：正式正文、引用、候选；空文档保留在左树。 */
function preferredDocument(scopeId: string | null): KnowledgeAssetNode | null {
  const base = scopeId ? knowledgeSelectedNodes(visibleTreeNodes.value, [scopeId], true) : visibleTreeNodes.value;
  const merged = scopeId === PRODUCT_ROOT_ID ? knowledgeSelectedNodes(visibleTreeNodes.value, [ARCHITECTURE_ROOT_ID], true) : [];
  const documents = [...new Map([...base, ...merged].map(item => [item.id, item])).values()].filter(item => !item.archived && item.contentMode !== "directory");
  return documents.find(item => statesById.value.get(item.id)?.revisionId || item.contentMode === "reference" && snapshot.value?.tree.nodes.some(node => node.id === item.id))
    ?? documents.find(item => statesById.value.get(item.id)?.draftCount || visibleWorkTree.value.counts[item.id]) ?? null;
}
/** 缓存与首屏共用同一选择恢复顺序；当前用户意图优先于刷新前的旧选择。 */
function restoreSelectedNode(targetSnapshot: KnowledgeAssetsSnapshot, restored: KnowledgePageState | null, scope: WorkspaceId): void {
  const routeNodeId = typeof route.query.nodeId === "string" ? route.query.nodeId : null;
  const rawCandidateId = route.query.view === "overview" ? null : routeNodeId ?? selectedNodeIntent.value ?? restored?.selectedId ?? null;
  const candidateNodeId = rawCandidateId === ARCHITECTURE_ROOT_ID ? PRODUCT_ROOT_ID : rawCandidateId;
  const restoredNode = candidateNodeId && targetSnapshot.tree.nodes.some(item => item.id === candidateNodeId && !item.archived) ? candidateNodeId : null;
  selectedNodeIntent.value = candidateNodeId;
  selectedNodeIntentWorkspace = restoredNode ? scope : null;
  selectedId.value = restoredNode;
  overviewOpen.value = route.query.view === "overview" || !candidateNodeId && !updatesTarget.value && !requestedExecutionThreadId.value && !requestedThreadId.value && route.query.view !== "assets";
  if (restoredNode && targetSnapshot.tree.nodes.find(item => item.id === restoredNode)?.contentMode === "directory") {
    const legacyFile = restored?.directoryPreviewId && knowledgeSelectedNodes(visibleTreeNodes.value, [restoredNode], true).find(item => item.id === restored.directoryPreviewId && item.contentMode !== "directory");
    selectedId.value = legacyFile ? legacyFile.id : preferredDocument(restoredNode)?.id ?? restoredNode;
    selectedNodeIntent.value = selectedId.value;
  }
  const restoredTarget = selectedId.value ? targetSnapshot.tree.nodes.find(item => item.id === selectedId.value) : null;
  const restoredCategory = restoredTarget ? ancestors(restoredTarget)[0]?.category : undefined;
  viewTab.value = restoredCategory === "product" || restoredCategory === "architecture" ? "node" : restored?.viewTab ?? "node";
}
/** 本机会话按可信 actor 隔离，Server 地址变化不丢失单机选择。 */
function conversationStorageKey(): string {
  return `knowledge-active-session:${encodeURIComponent(JSON.stringify([desktopWorkspace.value ? "desktop" : config.serverWsOrigin, conversationActorId.value ?? "", workspaceId.value]))}`;
}
/** 本机目录展开只跟随项目，避免 Server 或认证变化重置选择。 */
function treeStorageKey(): string {
  return `knowledge-tree:${encodeURIComponent(JSON.stringify([desktopWorkspace.value ? "desktop" : config.serverWsOrigin, workspaceId.value]))}`;
}
/** 生成当前工作区的页面状态键；会话级状态不依赖可变的 Server 地址。 */
function pageStateKey(): string {
  return `knowledge-page-state:v2:${encodeURIComponent(workspaceId.value)}`;
}
/** 读取旧版本按 Server 地址和工作区分隔的状态键，仅用于迁移已有页面选择。 */
function previousPageStateKey(): string {
  return `knowledge-page-state:${encodeURIComponent(JSON.stringify([config.serverWsOrigin, workspaceId.value]))}`;
}
/** 读取更早版本按账号分隔的状态键，仅用于迁移已有页面选择。 */
function legacyPageStateKey(): string {
  return `knowledge-page-state:${encodeURIComponent(JSON.stringify([config.serverWsOrigin, config.userSummary?.userId ?? "", workspaceId.value]))}`;
}
type KnowledgePageState = { selectedId: string | null; overviewOpen?: boolean; directoryPreviewId?: string | null; viewTab: "node" | "sources" | "review"; assistantOpen: boolean; assistantOpenExplicit: boolean; selectedChangeId: string | null; updatesTarget: KnowledgeUpdateTarget | null };
/** 读取本标签页上次的目录、面板和文档视图状态；损坏数据按空状态处理并记录错误。 */
function restorePageState(): KnowledgePageState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = [pageStateKey(), previousPageStateKey(), legacyPageStateKey()]
      .map(key => window.sessionStorage.getItem(key))
      .find(value => value !== null) ?? null;
    const parsed: unknown = JSON.parse(raw ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const value = parsed as Record<string, unknown>;
    const viewTab = ["node", "sources", "review"].includes(String(value.viewTab)) ? value.viewTab as KnowledgePageState["viewTab"] : "node";
    const legacyNode = value.pageView === "results" ? value.resultNodeId : value.pageView === "approvals" ? value.approvalNodeId : value.selectedId;
    const target = value.updatesTarget && typeof value.updatesTarget === "object" ? value.updatesTarget as Record<string, unknown> : null;
    return { selectedId: typeof legacyNode === "string" ? legacyNode : typeof value.selectedId === "string" ? value.selectedId : null,
      directoryPreviewId: typeof value.directoryPreviewId === "string" ? value.directoryPreviewId : null,
      viewTab, overviewOpen: value.overviewOpen === true,
      assistantOpen: value.assistantOpenExplicit === true ? value.assistantOpen === true : false, assistantOpenExplicit: true,
      selectedChangeId: typeof value.selectedChangeId === "string" ? value.selectedChangeId : null,
      updatesTarget: target ? { scopeNodeId: typeof target.scopeNodeId === "string" ? target.scopeNodeId : null, changeId: typeof target.changeId === "string" ? target.changeId : null, focusId: typeof target.focusId === "string" ? target.focusId : null, focusRunId: typeof target.focusRunId === "string" ? target.focusRunId : undefined, report: target.report === true, recoveryRunId: typeof target.recoveryRunId === "string" ? target.recoveryRunId : undefined }
        : value.updatesOpen === true || value.pageView === "results" || value.pageView === "approvals" ? { scopeNodeId: typeof legacyNode === "string" ? legacyNode : null } : null };
  } catch (error) { reportError(error, "KNOWLEDGE_PAGE_STATE_RESTORE_FAILED"); return null; }
}
/** 保存页面视图状态，不保存正文或会话凭据。 */
function persistPageState(): void {
  if (typeof window === "undefined" || hydratingPageState || !snapshot.value) return;
  try {
    // 后台快照不能清空用户已选节点，正文选择与左树保持一致。
    const persistedSelectedId = selectedId.value ?? selectedNodeIntent.value;
    window.sessionStorage.setItem(pageStateKey(), JSON.stringify({ selectedId: overviewOpen.value ? null : persistedSelectedId, overviewOpen: overviewOpen.value, viewTab: viewTab.value, assistantOpen: assistantOpen.value, assistantOpenExplicit: true, selectedChangeId: selectedChangeId.value, updatesTarget: updatesTarget.value } satisfies KnowledgePageState));
  }
  catch (error) { reportError(error, "KNOWLEDGE_PAGE_STATE_SAVE_FAILED"); }
}

function restoreConversation(): { threadId: ThreadId; nodeId: string | null } | null {
  try {
    const raw = window.sessionStorage.getItem(conversationStorageKey());
    if (!raw) return null;
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object" || !("threadId" in saved) || typeof saved.threadId !== "string" || !saved.threadId) return null;
    return { threadId: saved.threadId as ThreadId, nodeId: "nodeId" in saved && typeof saved.nodeId === "string" ? saved.nodeId : null };
  } catch (error) { reportError(error, "KNOWLEDGE_CONVERSATION_RESTORE_FAILED"); return null; }
}
function rememberConversation(threadId: ThreadId | null, nodeId: string | null = null): void {
  try {
    if (threadId) window.sessionStorage.setItem(conversationStorageKey(), JSON.stringify({ threadId, nodeId }));
    else window.sessionStorage.removeItem(conversationStorageKey());
  } catch (error) { reportError(error, "KNOWLEDGE_CONVERSATION_MEMORY_FAILED"); }
}
function discardUnavailableConversation(): void {
  rememberConversation(null);
  assistantThreadId.value = null; bindingReady.value = false; boundNodeId.value = null;

}
function isUnavailableConversation(error: unknown): boolean {
  if (!isApiResultError(error)) return false;
  return /(?:NOT_FOUND|PERMISSION_DENIED|FORBIDDEN)$/u.test(error.code)
    || (error.code === "KNOWLEDGE_ASSET_CONFLICT" && error.message === "请选择未归档的普通会话");
}
/** 读取失败保留当前目标供重试；采用后优先正式版本，目录与引用不加载正文复检。 */
async function readNode(id: string, preferCurrent = false): Promise<boolean> {
  const scope = workspaceId.value, epoch = scopeEpoch, requestEpoch = ++nodeEpoch;
  if (detail.value?.node.contentMode === "reference") detail.value = null;
  if (documentReadError.value && errorText.value === documentReadError.value.message) dismissError();
  documentReadError.value = null;
  nodeLoading.value = true;
  try {
    if (!snapshot.value?.tree.nodes.some(node => node.id === id)) { detail.value = null; return false; }
    const loaded = unwrap(await requestKnowledgeAsset(ctx(), "node", { workspaceId: scope, nodeId: id }));
    if (!isCurrent(epoch, scope) || requestEpoch !== nodeEpoch || readingNodeId.value !== id || editing.value) return false;
    detail.value = loaded;
    if (!knowledgeNodeHasBody(loaded.node)) { previewDocument.value = null; previewRevisionId.value = null; nodeReports.value = []; return true; }
    const target = loaded.current?.revision.id ?? (preferCurrent ? null : loaded.drafts[0]?.id ?? null);
    await Promise.all([viewRevision(target, false), readReports(id)]);
    return isCurrent(epoch, scope) && requestEpoch === nodeEpoch && readingNodeId.value === id && !reportsReadError.value && (!target || previewDocument.value?.revision.id === target);
  } catch (error) {
    if (isCurrent(epoch, scope) && requestEpoch === nodeEpoch && readingNodeId.value === id && !isAborted(error)) {
      const failure = reportError(error, "KNOWLEDGE_NODE_READ_FAILED", { nodeId: id });
      documentReadError.value = { message: failure, revisionId: null };
      errorText.value = failure;
    }
    return false;
  } finally { if (requestEpoch === nodeEpoch) nodeLoading.value = false; }
}
/** 用户切版本先保护编辑；已确认的内部重读可跳过离开检查，同版本正文保持 DOM。 */
async function viewRevision(id: string | null, protectEdits = true): Promise<void> {
  if (protectEdits && id !== previewRevisionId.value && !await guardEdits()) return;
  const scope = workspaceId.value, epoch = scopeEpoch, requestEpoch = ++revisionEpoch, nodeId = readingNodeId.value;
  if (id === previewRevisionId.value && previewDocument.value) return;
  if (documentReadError.value && errorText.value === documentReadError.value.message) dismissError();
  documentReadError.value = null;
  previewRevisionId.value = id; editing.value = false;
  if (!id || !nodeId) return;
  if (detail.value?.current?.revision.id === id) { previewDocument.value = detail.value.current; editContent.value = documentDisplayContent(detail.value.current); return; }
  previewDocument.value = null;
  revisionLoading.value = true;
  try {
    const document = unwrap(await requestKnowledgeAsset(ctx(), "revision", { workspaceId: scope, nodeId, revisionId: id }));
    if (!isCurrent(epoch, scope) || requestEpoch !== revisionEpoch || nodeId !== readingNodeId.value) return;
    previewDocument.value = document; editContent.value = documentDisplayContent(document);
  } catch (error) {
    if (isCurrent(epoch, scope) && requestEpoch === revisionEpoch && nodeId === readingNodeId.value) {
      const failure = reportError(error, "KNOWLEDGE_REVISION_READ_FAILED", { nodeId, revisionId: id });
      documentReadError.value = { message: failure, revisionId: id };
      errorText.value = failure;
    }
  }
  finally { if (requestEpoch === revisionEpoch) revisionLoading.value = false; }
}
/** 按失败请求重读节点或确切版本，不根据上次成功的正文猜测重试目标。 */
async function retryReadDocument(): Promise<void> {
  if (!readingNodeId.value || !documentReadError.value || busy.value || updatesBusy.value) return;
  if (documentReadError.value.revisionId) await viewRevision(documentReadError.value.revisionId, false);
  else await readNode(readingNodeId.value);
}
/** 报告与当前阅读文件及请求代次绑定，失败显示明确原因。 */
async function readReports(nodeId: string): Promise<void> {
  const scope = workspaceId.value, epoch = scopeEpoch, requestEpoch = nodeEpoch, reportRequest = ++reportsEpoch;
  const isCurrentRead = () => isCurrent(epoch, scope) && readingNodeId.value === nodeId && requestEpoch === nodeEpoch && reportRequest === reportsEpoch;
  if (reportsReadError.value && errorText.value === reportsReadError.value) dismissError();
  reportsLoading.value = true; reportsReadError.value = null;
  try {
    const reports = unwrap(await requestKnowledgeAsset(ctx(), "reviews", { workspaceId: scope, nodeId }));
    if (isCurrentRead()) nodeReports.value = reports;
  } catch (error) {
    if (isCurrentRead()) {
      nodeReports.value = [];
      reportsReadError.value = `复检报告读取失败：${reportError(error, "KNOWLEDGE_REVIEW_READ_FAILED", { nodeId })}`;
      errorText.value = reportsReadError.value;
    }
  }
  finally { if (isCurrentRead()) reportsLoading.value = false; }
}
/** 独立复检结束时重读同一正式版本的报告，即使正文和树状态未更新。 */
watch([readingReviewActivity, readingNodeId, previewRevisionId], ([activity, nodeId, revisionId], [previous, previousNodeId, previousRevisionId]) => {
  if (!showUpdates.value && !activity && previous && nodeId && nodeId === previousNodeId && revisionId === previousRevisionId) void readReports(nodeId);
});
/** 左树统一切换正文；内部恢复保留会话深链，目录优先打开可读后代。 */
async function selectNode(id: string, preserveLink = false): Promise<boolean> {
  if (!await guardEdits()) return false;
  const normalizedId = id === ARCHITECTURE_ROOT_ID ? PRODUCT_ROOT_ID : id;
  const targetId = nodeMap.value.get(normalizedId)?.contentMode === "directory" ? preferredDocument(normalizedId)?.id ?? normalizedId : normalizedId;
  if (!preserveLink && !await clearApprovalRoute(targetId)) return false;
  if (!preserveLink) closeExecutionSession();
  const scope = workspaceId.value, epoch = scopeEpoch;
  overviewOpen.value = false;
  searchFocus.value = null;
  if (documentReadError.value && errorText.value === documentReadError.value.message) dismissError();
  selectedNodeIntent.value = targetId;
  selectedNodeIntentWorkspace = workspaceId.value || null;
  selectedId.value = targetId; updatesTarget.value = null; suppressAutoPreview.value = null;
  detail.value = null; previewDocument.value = null; previewRevisionId.value = null; documentReadError.value = null; nodeReports.value = []; reportsReadError.value = null; editing.value = false; viewTab.value = "node";
  if (narrowScreen.value) treeOpen.value = false;
  const reading = node.value?.contentMode !== "directory" && readingNodeId.value ? readNode(readingNodeId.value) : null;
  const ticket = nodeEpoch;
  await reading;
  return isCurrent(epoch, scope) && selectedId.value === targetId && ticket === nodeEpoch;
}

/** 返回规格概览时清理文档定位，保留现有会话与后台任务。 */
async function openOverview(): Promise<void> {
  if (!await guardEdits()) return;
  const query: LocationQueryRaw = { ...route.query, view: "overview" };
  delete query.nodeId; delete query.changeId; delete query.executionThreadId;
  try {
    if (router.resolve({ name: "project-knowledge", query }).fullPath !== route.fullPath) {
      const failure = await router.replace({ name: "project-knowledge", query });
      if (failure) throw failure;
    }
  } catch (error) { errorText.value = reportError(error, "KNOWLEDGE_OVERVIEW_ROUTE_FAILED"); return; }
  closeExecutionSession(); closeSearchResults();
  selectedId.value = null; selectedNodeIntent.value = null; updatesTarget.value = null; selectedChangeId.value = null;
  detail.value = null; previewDocument.value = null; previewRevisionId.value = null;
  overviewOpen.value = true;
  if (narrowScreen.value) treeOpen.value = false;
  persistPageState();
}

/** 常用对话入口复用原会话；编辑等待期间切换工作区时不操作新页面。 */
async function openSpecificationConversation(): Promise<void> {
  const scope = workspaceId.value, epoch = scopeEpoch;
  if (!await guardEdits() || !isCurrent(epoch, scope)) return;
  assistantOpen.value = true; showProjectConversation.value = true;
  if (narrowScreen.value) treeOpen.value = false;
  if (!bindingReady.value) await startConversation();
}

/** 把原提案及其指纹送入重新整理请求，并在异步操作后核对工作区。 */
async function recheckKnowledgeChange(change: KnowledgeChangeDetail): Promise<void> {
  if (!canWrite.value || busy.value || binding.value || threadRunning.value) return;
  const scope = workspaceId.value, epoch = scopeEpoch;
  await openSpecificationConversation();
  if (!isCurrent(epoch, scope)) return;
  if (bindingReady.value && boundNodeId.value !== null) await startConversation(null);
  if (!isCurrent(epoch, scope)) return;
  if (!bindingReady.value || !assistantThreadId.value || boundNodeId.value !== null) {
    bindingError.value = bindingError.value || reportError(new Error("项目范围规格会话尚未就绪，原提案未发送，请重试连接"), "KNOWLEDGE_CHANGE_RECHECK_SCOPE_UNAVAILABLE", { nodeId: change.nodeId, changeId: change.id });
    return;
  }
  const prompt = [
    knowledgeChangeRecheckHeading(change),
    `原提案指纹：${change.hash}`,
    `过期原因：${change.staleReasons.join("；")}`,
    "先读取当前节点与直接来源，逐项判断原建议是否仍需要；冲突指出影响并询问，不能自动选择优先级。需要修订时提交新的待确认建议，旧提案保持可追溯，不直接修改正式文档。",
    "原建议正文：", change.content,
  ].join("\n\n");
  composer.enqueueExternalAction({ workspaceId: scope, threadId: assistantThreadId.value, kind: "append-text", text: prompt });
}

/** 来源变化只启动后台核对，保留当前工作会话和变更选择。 */
async function recheckChangeSources(change: KnowledgeChangeDetail): Promise<KnowledgeChangeDetail> {
  const fingerprint = change.sourceRecheck?.fingerprint;
  if (!fingerprint || !canWrite.value) throw new Error("当前变更无法启动来源核对");
  const scope = workspaceId.value, epoch = scopeEpoch;
  const prefs = knowledgeModelPrefs.value;
  const owner = knowledgeConversation.value && bindingReady.value && boundNodeId.value === null
    ? knowledgeConversation.value : await createTaskConversation(prefs.engine, prefs.model, prefs.effort, scope);
  if (!isCurrent(epoch, scope)) throw new Error("工作区已变化，来源核对未启动");
  const detail = unwrap(await requestKnowledgeAsset(ctx(), "change.recheck", { workspaceId: scope, changeId: change.id, fingerprint, ownerThreadId: owner.threadId }, { method: "POST" }));
  if (detail.id !== change.id || detail.nodeId !== change.nodeId || !Array.isArray(detail.staleReasons)) throw new Error("来源核对返回了不匹配的提案");
  return detail;
}

/** 概览重试沿用已有状态与任务读取边界，失败仍在各自入口显示。 */
async function retryOverview(): Promise<void> {
  await refreshSnapshotStates(workspaceId.value, scopeEpoch, snapshot.value?.treeHash ?? null);
  await refreshRuns();
}
/** 重读成功后按入口和诊断身份清除旧读取错误，不覆盖期间出现的其他错误。 */
async function retryUpdatesIndex(): Promise<void> {
  const previous = errorDiagnostics.value;
  await restoreRunsInBackground(workspaceId.value, scopeEpoch);
  if (!resultsLoadError.value && previous && errorDiagnostics.value === previous
    && ["updates.read", "KNOWLEDGE_RUN_INITIAL_LOAD_FAILED", "KNOWLEDGE_RUN_REFRESH_FAILED"].includes(previous.source)) dismissError();
}

/** 进入编辑时同步当前展示文本，保证缓存恢复后也可直接编辑且未被修改时不触发保存确认。 */
function startEditing(): void {
  if (!canWrite.value) return;
  editContent.value = documentText.value;
  editing.value = true;
}
/** 目录或文件的全部后代节点 ID，供删除范围、选中回退和会话清理共用。 */
function subtreeNodeIds(nodes: KnowledgeAssetNode[], rootId: string): string[] {
  const ids = new Set<string>([rootId]), queue = [rootId];
  while (queue.length) {
    const parentId = queue.shift()!;
    for (const item of nodes) if (item.parentId === parentId && !ids.has(item.id)) { ids.add(item.id); queue.push(item.id); }
  }
  return [...ids];
}
/** 从文件行菜单进入编辑：先切换并读取目标文档，再进入编辑态。 */
async function editDocumentFromTree(nodeId: string): Promise<void> {
  if (!canWrite.value || busy.value || updatesBusy.value || editing.value || !editableDocumentIds.value.includes(nodeId)) return;
  if (readingNodeId.value === nodeId) {
    if (!await guardEdits()) return;
    viewTab.value = "node";
  } else if (!await selectNode(nodeId) || readingNodeId.value !== nodeId) return;
  if (!node.value || node.value.contentMode === "directory" || node.value.contentMode === "reference") return;
  if (previewIsDraft.value) { message.info("当前文档有待确认版本，请先处理后再编辑正文"); return; }
  startEditing();
}
/** 删除知识文件或目录时彻底清理节点及后代数据并退回父目录；原始项目文件保留。 */
function deleteNodeById(nodeId: string): void {
  if (!deletableNodeIds.value.includes(nodeId) || !canWrite.value || busy.value || updatesBusy.value || buildStarting.value
    || threadRunning.value || executionThreadRunning.value || activeRun.value?.active) return;
  if (editing.value) { message.warning("请先保存或取消当前编辑，再删除知识"); return; }
  const nodes = snapshot.value?.tree.nodes ?? [];
  const target = nodes.find(item => item.id === nodeId && !item.archived);
  if (!target) { message.info("该知识已不存在，请刷新后查看"); return; }
  const isDirectory = target.contentMode === "directory";
  const deletedIds = subtreeNodeIds(nodes, nodeId);
  const documentCount = nodes.filter(item => deletedIds.includes(item.id) && !item.archived && item.contentMode !== "directory").length;
  const title = target.title, parentId = target.parentId;
  const fromProductLibrary = isProductNode(target) || isLegacyArchitecture(target);
  const fallbackParent = fromProductLibrary ? PRODUCT_ROOT_ID : RULES_ROOT_ID;
  Modal.confirm({
    title: isDirectory ? `删除目录「${title}」？` : `删除知识文件「${title}」？`,
    content: isDirectory
      ? `目录${documentCount ? `及其中 ${documentCount} 个知识文件` : ""}将从知识库移除，原始项目文件不会被删除。`
      : fromProductLibrary
        ? "文件将从项目知识库移除，原始项目文件不会被删除。"
        : "文件将从规格知识库移除，不再作为研发会话的规格依据；原始项目文件不会被删除。",
    okText: "删除",
    okType: "danger",
    cancelText: "取消",
    onOk: async () => {
      const currentSnapshot = snapshot.value;
      if (!currentSnapshot || busy.value || updatesBusy.value) return;
      const targetNode = currentSnapshot.tree.nodes.find(item => item.id === nodeId && !item.archived);
      if (!targetNode) { message.info("该知识已不存在，请刷新后查看"); return; }
      const removedIds = subtreeNodeIds(currentSnapshot.tree.nodes, nodeId);
      const removed = new Set(removedIds);
      const scope = workspaceId.value, epoch = scopeEpoch;
      busy.value = true;
      try {
        const saved = unwrap(await requestKnowledgeAsset(ctx(), "document.delete", { workspaceId: scope, nodeId, expectedHash: currentSnapshot.treeHash }, { method: "POST" }));
        if (!isCurrent(epoch, scope)) return;
        snapshot.value = saved;
        checkedIds.value = checkedIds.value.filter(id => !removed.has(id));
        if (assistantThreadId.value && conversations.value.some(conversation => conversation.threadId === assistantThreadId.value && conversation.nodeId && removed.has(conversation.nodeId))) {
          assistantThreadId.value = null; boundNodeId.value = null; bindingReady.value = false; bindingError.value = null; sessionMenuOpen.value = false;
          conversations.value = conversations.value.map(conversation => conversation.nodeId && removed.has(conversation.nodeId) ? { ...conversation, nodeId: null, active: false } : conversation);
          rememberConversation(null);
        }
        void refreshPendingChanges(scope, epoch);
        void refreshRuns();
        if (selectedId.value && removed.has(selectedId.value)) {
          busy.value = false;
          await selectNode(parentId ?? fallbackParent);
        }
        message.success(isDirectory ? `已删除知识目录：${title}` : `已删除知识文件：${title}`);
      } catch (error) {
        if (isCurrent(epoch, scope)) errorText.value = reportError(error, "KNOWLEDGE_DOCUMENT_DELETE_FAILED", { workspaceId: scope, nodeId });
      } finally { if (isCurrent(epoch, scope)) busy.value = false; }
    },
  });
}
/** 未保存编辑离开时提供保存、放弃和继续编辑，写入失败不会继续导航。 */
async function guardEdits(): Promise<boolean> {
  if (updatesBusy.value || busy.value) return false;
  if (!editing.value || editContent.value === documentText.value) return true;
  if (pendingEditDecision.value) return false;
  const choice = await new Promise<"save" | "discard" | "stay">(resolve => { pendingEditDecision.value = resolve; });
  pendingEditDecision.value = null;
  if (choice === "stay") return false;
  if (choice === "save") { await saveManual(); return !editing.value; }
  editing.value = false; editContent.value = documentText.value;
  return true;
}

/** 来源和复检属于当前正文的次级查看，切换前同样保护未保存编辑。 */
async function setContentView(value: "node" | "sources" | "review"): Promise<void> {
  // 文档内切换内容时退出变更/复检视图，保持文档标题和标签栏不变。
  if (showUpdates.value) {
    await closeUpdates();
    if (showUpdates.value) return;
  }
  if (await guardEdits()) viewTab.value = value;
}

/** 更新确认复用主阅读区；返回是否成功切换，取消编辑保护时停止后续定位。 */
async function openUpdates(scopeNodeId: string | null = selectedId.value): Promise<boolean> {
  const scope = workspaceId.value, epoch = scopeEpoch;
  if (!await guardEdits() || !isCurrent(epoch, scope)) return false;
  const keepDiscussion = showProjectConversation.value;
  const query: LocationQueryRaw = { ...route.query, view: "results" };
  delete query.changeId; delete query.executionThreadId;
  try {
    if (router.resolve({ name: "project-knowledge", query }).fullPath !== route.fullPath) {
      const failure = await router.replace({ name: "project-knowledge", query });
      if (failure) throw failure;
    }
  } catch (error) { errorText.value = reportError(error, "KNOWLEDGE_UPDATES_ROUTE_FAILED"); return false; }
  if (!isCurrent(epoch, scope)) return false;
  closeExecutionSession();
  completedResultRun.value = null;
  showProjectConversation.value = keepDiscussion;
  overviewOpen.value = false;
  updatesTarget.value = { scopeNodeId }; selectedChangeId.value = null;
  candidateView.value = "diff";
  if (narrowScreen.value) { treeOpen.value = false; if (!keepDiscussion) assistantOpen.value = false; }
  return true;
}

/** 返回正式内容，空文件保留可见占位，不自动再次打开候选。 */
async function closeUpdates(): Promise<void> {
  if (updatesBusy.value || !await guardEdits()) return;
  if (!await clearApprovalRoute(selectedId.value ?? undefined)) return;
  closeExecutionSession();
  updatesTarget.value = null; selectedChangeId.value = null; suppressAutoPreview.value = readingNodeId.value;
  overviewOpen.value = route.query.view === "overview" || route.query.view !== "assets" && !readingNodeId.value;
}

/** 主栏直接切换文档、候选对比和对应的复检报告。 */
async function setWorkspaceView(view: "document" | "diff" | "report"): Promise<void> {
  if (view === "report" && (isProductNode(node.value) || isLegacyArchitecture(node.value))) return;
  if (view === "report" && !showUpdates.value && !currentUpdatesCount.value) {
    await setContentView("review");
    return;
  }
  if (view !== "document") {
    if (!showUpdates.value && !await openUpdates(selectedId.value)) return;
    candidateView.value = view;
    return;
  }
  if (showUpdates.value) await closeUpdates();
  if (!showUpdates.value && viewTab.value === "review") await setContentView("node");
}

/** Tab列表使用左右方向键循环切换，并与点击复用相同的编辑保护。 */
function moveTabFocus(event: KeyboardEvent): void {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const current = event.target;
  if (!(current instanceof HTMLButtonElement)) return;
  const list = current.closest<HTMLElement>("[role='tablist']");
  const tabs = list ? Array.from(list.querySelectorAll<HTMLButtonElement>("[role='tab']:not(:disabled)")) : [];
  const index = tabs.indexOf(current);
  if (index < 0 || tabs.length < 2) return;
  event.preventDefault();
  const offset = event.key === "ArrowRight" ? 1 : -1;
  const next = tabs[(index + offset + tabs.length) % tabs.length]!;
  next.focus();
  next.click();
}

/** 采用或不采用后刷新事实和索引，不改变文件、版本、会话选择。 */
async function updatesChanged(run?: KnowledgeGenerationRunView): Promise<void> {
  if (run) receiveRun(run);
  try { await refreshSnapshot(); await refreshPendingChanges(workspaceId.value, scopeEpoch); }
  catch (error) { errorText.value = reportError(error, "KNOWLEDGE_UPDATES_REFRESH_FAILED"); }
}

/** 历史建议采用后同步正式快照和正在阅读的正文，不只刷新后台任务。 */
async function historyChangeReviewed(): Promise<void> {
  await updatesChanged();
  if (readingNodeId.value) await readNode(readingNodeId.value);
}

/** 成功采用后重读正式事实；批量仍有待办时保留清单，否则交付当前正文。 */
async function afterApply(context: KnowledgeDocumentContext, count: number): Promise<boolean> {
  const scope = workspaceId.value, epoch = scopeEpoch, target = updatesTarget.value;
  const scopeNodeId = target?.scopeNodeId ?? (target ? null : readingNodeId.value);
  await refreshSnapshot();
  if (!isCurrent(epoch, scope)) return true;
  const refreshed = await refreshPendingChanges(scope, epoch);
  if (!isCurrent(epoch, scope)) return true;
  if (!refreshed) throw new Error("内容已采用，但待确认更新读取失败，请重试。");
  const ids = scopeNodeId ? new Set(knowledgeSelectedNodes(visibleTreeNodes.value, [scopeNodeId], true).map(node => node.id)) : null;
  const remaining = visibleWorkTree.value.updates.some(update => !ids || ids.has(update.nodeId)) || pendingChangeNodes.value.some(change => !ids || ids.has(change.nodeId));
  if ((!scopeNodeId || nodeMap.value.get(scopeNodeId)?.contentMode === "directory") && remaining) {
    message.success(`已采用 ${count} 项更新`);
    return false;
  }
  const adoptedNode = nodeMap.value.get(context.nodeId);
  const nodeId = adoptedNode?.contentMode === "directory"
    ? knowledgeSelectedNodes(snapshot.value?.tree.nodes ?? [], [adoptedNode.id], true).find(node => node.contentMode === "reference" || snapshot.value?.states.some(state => state.nodeId === node.id && state.revisionId))?.id ?? context.nodeId
    : context.nodeId;
  if (!nodeMap.value.has(nodeId)) throw new Error("内容已采用，但正式目录尚未同步，请重试。");
  selectedNodeIntent.value = nodeId; selectedNodeIntentWorkspace = scope;
  selectedId.value = nodeId;
  executionSession.value = knowledgeDocumentSession(taskList.value, context);
  if (nodeMap.value.get(nodeId)?.contentMode === "directory") {
    detail.value = null; previewDocument.value = null; previewRevisionId.value = null; nodeReports.value = [];
  } else {
    const loaded = await readNode(nodeId, true);
    if (!isCurrent(epoch, scope)) return true;
    if (!loaded) throw new Error("内容已采用，但正式正文读取失败，请重新选择该文件重试。");
  }
  if (knowledgeNodeHasBody(nodeMap.value.get(nodeId)!) && !detail.value?.current && !detail.value?.reference) throw new Error("内容已采用，但未能读取正式版本，请重新选择该文件重试。");
  const readEpoch = nodeEpoch;
  approvalRouteNodeId.value = nodeId;
  try {
    if (!await clearApprovalRoute(nodeId)) throw new Error("内容已采用，但页面定位更新失败，请重试。");
  } finally { approvalRouteNodeId.value = null; }
  if (!isCurrent(epoch, scope) || selectedId.value !== nodeId || readEpoch !== nodeEpoch) return true;
  viewTab.value = "node"; editing.value = false; searchFocus.value = null;
  suppressAutoPreview.value = nodeId; selectedChangeId.value = null;
  showProjectConversation.value = false;
  executionSession.value = null;
  adoptedTransitionNodeId = nodeId;
  message.success(`已采用 ${count} 项更新`);
  return true;
}

/** 自动候选进入写入阶段后固定确认上下文，避免正式版本出现时卸载采用组件。 */
async function handleUpdatesBusy(value: boolean): Promise<void> {
  const previous = updatesBusy.value;
  if (value) completedResultRun.value = null;
  if (value && autoPreview.value && !updatesTarget.value) updatesTarget.value = { scopeNodeId: readingNodeId.value };
  updatesBusy.value = value;
  if (previous && !value) {
    if (adoptedTransitionNodeId && selectedId.value === adoptedTransitionNodeId) updatesTarget.value = null;
    adoptedTransitionNodeId = null;
    try { await refreshMaintenanceRecovery(taskList.value, workspaceId.value, scopeEpoch); }
    catch (error) { errorText.value = reportError(error, "KNOWLEDGE_MAINTENANCE_RECOVERY_READ_FAILED"); }
  }
}

/** 仅记住用户明确点开的候选，页面刷新不把旧版本替换成最新版本。 */
async function rememberUpdateFocus(focusId: string): Promise<void> {
  closeExecutionSession();
  const scope = workspaceId.value, epoch = scopeEpoch;
  const target = updatesTarget.value ?? { scopeNodeId: readingNodeId.value };
  if (route.query.changeId) {
    const query: LocationQueryRaw = { ...route.query, view: "results" }; delete query.changeId;
    try { await router.replace({ name: "project-knowledge", query }); }
    catch (error) { errorText.value = reportError(error, "KNOWLEDGE_UPDATE_FOCUS_ROUTE_FAILED", { focusId }); return; }
  }
  if (!isCurrent(epoch, scope)) return;
  selectedChangeId.value = null;
  const next = { ...target, focusId, report: false }; delete next.changeId; delete next.focusRunId;
  updatesTarget.value = next;
}
/** 讨论进度按原会话归属恢复；后台构建进度由独立构建卡展示。 */
function chooseRun(runs: KnowledgeGenerationRunView[]): KnowledgeGenerationRunView | null {
  const scoped = runs.filter(run => (run.ownerThreadId ?? run.threadId) === assistantThreadId.value);
  return scoped.find(run => run.active) ?? scoped[0] ?? null;
}
/** 保留原始任务身份，候选目录投影在使用处单独去重。 */
function receiveReviews(runs: KnowledgeGenerationRunView[]): void {
  taskList.value = runs.filter(taskHasResult);
  // 结果树的目录筛选可能暂时引用旧节点；任务投影已经可用时仍应先展示任务正文，
  // 等快照回来后再按目录范围收窄，不能因此把主区渲染成空加载态。
}
/** 左树仅切换阅读目标，保持统一目录导航。 */
function selectTreeNode(id: string): void {
  closeSearchResults();
  void selectNode(id);
}
/** 清除旧审批链接；采用后同步已有文件深链，路由失败则中止导航。 */
async function clearApprovalRoute(nodeId?: string): Promise<boolean> {
  if (!route.query.changeId && !route.query.view && (!nodeId || !route.query.nodeId || route.query.nodeId === nodeId)) return true;
  const query = { ...route.query }; delete query.changeId; delete query.view;
  if (nodeId && route.query.nodeId) query.nodeId = nodeId;
  try {
    const failure = await router.replace({ name: "project-knowledge", query });
    if (failure) throw failure;
    return true;
  }
  catch (error) { errorText.value = reportError(error, "KNOWLEDGE_VIEW_ROUTE_FAILED"); return false; }
}
/** 按所属会话同步活动任务，交付结果统一加入任务索引。 */
function receiveRun(run: KnowledgeGenerationRunView | null): void {
  if (!run || (run.ownerThreadId ?? run.threadId) === assistantThreadId.value) activeRun.value = run;
  if (run && taskHasResult(run)) receiveReviews([run, ...taskList.value.filter(item => item.id !== run.id)]);
}
/** 定时更新结果直接在主页面展示，优先定位本次任务的候选。 */
async function openUpdateResult(run: KnowledgeGenerationRunView): Promise<void> {
  const scope = workspaceId.value, epoch = scopeEpoch;
  receiveRun(run);
  const candidate = visibleWorkTree.value.updates.find(update => update.runId === run.id);
  if (!await openUpdates(candidate?.nodeId ?? null) || !isCurrent(epoch, scope)) return;
  if (candidate && updatesTarget.value) updatesTarget.value = { ...updatesTarget.value, focusId: `${candidate.id}:${candidate.revisionId ?? 'structure'}` };
}
/** 打开本次更新完成的全部待确认项并定位首篇，用户可直接勾选应用。 */
async function openCompletedResult(): Promise<void> {
  const run = completedResultRun.value;
  if (!run || busy.value || updatesBusy.value) return;
  const scope = workspaceId.value, epoch = scopeEpoch;
  const candidate = visibleWorkTree.value.updates.find(update => update.runId === run.id);
  if (!await openUpdates(null) || !isCurrent(epoch, scope)) return;
  if (candidate && updatesTarget.value) updatesTarget.value = { ...updatesTarget.value, focusId: `${candidate.id}:${candidate.revisionId ?? 'structure'}` };
}
/** 主页面沿原回执恢复采用或维护保存，不重新建立任务。 */
async function openRecovery(run: KnowledgeGenerationRunView): Promise<void> {
  const scope = workspaceId.value, epoch = scopeEpoch;
  if (!await openUpdates(null) || !isCurrent(epoch, scope)) return;
  if (updatesTarget.value) updatesTarget.value = { ...updatesTarget.value, recoveryRunId: run.id };
}
/** 将显式会话入口映射到右侧；内部复检链接也回到父工作会话。 */
async function openExecutionSession(threadId: string, title: string, kind: "知识工作会话" | "复检会话", prompt?: string): Promise<ThreadId | null> {
  let id = String(threadId ?? "").trim();
  if (!id || updatesBusy.value) return null;
  const parent = taskList.value.flatMap(run => run.items).find(item => item.review?.executionThreadId === id)?.review?.parentThreadId;
  if (parent) { id = parent; kind = "知识工作会话"; }
  executionSession.value = { threadId: id as ThreadId, title, kind };
  showProjectConversation.value = false;
  assistantOpen.value = true;
  if (prompt) composer.enqueueExternalAction({ workspaceId: workspaceId.value, threadId: id as ThreadId, kind: "append-text", text: prompt });
  return id as ThreadId;
}
/** 按阅读目标加载会话；每次切换撤销旧请求的展示资格，不阻塞正文。 */
async function hydrateExecutionSession(): Promise<void> {
  const scope = workspaceId.value, epoch = scopeEpoch;
  const id = displayedExecutionSession.value?.threadId;
  const ticket = ++executionSessionEpoch;
  hydratedExecutionThreadId.value = null;
  executionSessionError.value = null;
  executionSessionLoading.value = Boolean(id && assistantOpen.value && fileConversationMode.value);
  if (!executionSessionLoading.value || !id) return;
  const current = () => isCurrent(epoch, scope) && ticket === executionSessionEpoch;
  const knownConfig = executionSessionInfo(
    [activeRun.value, ...taskList.value, ...fileHistoryRuns.value].filter((run): run is KnowledgeGenerationRunView => Boolean(run)),
    id,
  );
  try {
    await chat.ensureThreadHydrated(ctx(), { workspaceId: scope, threadId: id as ThreadId });
    if (!current()) return;
    // 旧执行线程可能保存过错误的默认配置；任务快照才是本次资产执行的冻结配置。
    if (knownConfig?.model || knownConfig?.effort) {
      const expectedPrefs = {
        model: knownConfig.model ?? null,
        effort: knownConfig.effort ?? null,
      };
      const currentPrefs = chat.threadPrefsByThreadId[id] ?? {};
      const needsRepair = currentPrefs.model !== expectedPrefs.model
        || currentPrefs.effort !== expectedPrefs.effort;
      if (needsRepair && canWrite.value) {
        const result = await updateThreadPrefs(ctx(), { workspaceId: scope, threadId: id as ThreadId, prefs: expectedPrefs });
        if (!result.ok) throw createApiResultError(result);
      }
      if (!current()) return;
      chat.setThreadPrefs(id as ThreadId, { ...chat.threadPrefsByThreadId[id], ...expectedPrefs });
    }
    if (current()) hydratedExecutionThreadId.value = id;
  } catch (error) {
    const failure = reportError(error, "KNOWLEDGE_EXECUTION_SESSION_READ_FAILED", { executionThreadId: id });
    if (current()) executionSessionError.value = failure;
  } finally {
    if (current()) executionSessionLoading.value = false;
  }
}
/** 清理显式会话选择与深链；自动映射仍由当前阅读文件决定。 */
function closeExecutionSession(): void {
  executionSession.value = null;
  showProjectConversation.value = false;
  if (!requestedExecutionThreadId.value || route.name !== "project-knowledge") return;
  const query = { ...route.query };
  delete query.executionThreadId;
  void router.replace({ name: "project-knowledge", query }).catch(error => { errorText.value = reportError(error, "KNOWLEDGE_EXECUTION_ROUTE_FAILED"); });
}
/** 状态补齐请求可能晚于树请求返回旧快照；保留当前树和选中节点，只合并可用状态。 */
function preserveSelectedTree(current: KnowledgeAssetsSnapshot | null, loaded: KnowledgeAssetsSnapshot): KnowledgeAssetsSnapshot | null {
  const intent = selectedNodeIntent.value;
  if (!current || current.root !== loaded.root || !intent || !current.tree.nodes.some(item => item.id === intent && !item.archived) || loaded.tree.nodes.some(item => item.id === intent && !item.archived)) return null;
  const loadedStates = new Map(loaded.states.map(state => [state.nodeId, state]));
  const currentStates = new Map(current.states.map(state => [state.nodeId, state]));
  return { ...current, canWrite: loaded.canWrite, latestRevisionIds: loaded.latestRevisionIds ?? current.latestRevisionIds, states: current.tree.nodes.map(item => loadedStates.get(item.id) ?? currentStates.get(item.id) ?? { nodeId: item.id, revisionId: null, draftCount: 0, error: null }) };
}
/** 更新项目快照；只有选中资产的版本状态变化时才重读正文，避免轮询清空预览。 */
async function refreshSnapshot(): Promise<void> {
  const scope = workspaceId.value, epoch = scopeEpoch;
  const loaded = unwrap(await requestKnowledgeAsset(ctx(), "snapshot", { workspaceId: scope }));
  if (!isCurrent(epoch, scope)) return;
  snapshotStatesError.value = null;
  const previousState = readingNodeId.value ? snapshot.value?.states.find(state => state.nodeId === readingNodeId.value) : null;
  const nextState = readingNodeId.value ? loaded.states.find(state => state.nodeId === readingNodeId.value) : null;
  const nodeStateChanged = JSON.stringify(previousState ?? null) !== JSON.stringify(nextState ?? null)
    || (readingNodeId.value && snapshot.value?.latestRevisionIds?.[readingNodeId.value] !== loaded.latestRevisionIds?.[readingNodeId.value]);
  if (snapshot.value && snapshot.value.root === loaded.root && snapshot.value.treeHash === loaded.treeHash && snapshot.value.canWrite === loaded.canWrite
    && JSON.stringify(snapshot.value.states) === JSON.stringify(loaded.states) && JSON.stringify(snapshot.value.latestRevisionIds) === JSON.stringify(loaded.latestRevisionIds)) return;
  const preserved = preserveSelectedTree(snapshot.value, loaded);
  if (preserved) { snapshot.value = preserved; return; }
  snapshot.value = loaded;
  if (selectedId.value && !loaded.tree.nodes.some(item => item.id === selectedId.value)) {
    // 轮询或任务写入期间可能读到短暂的旧树；保留用户选择，避免页面跳回一级概览。
    if (selectedNodeIntent.value !== selectedId.value) { selectedId.value = null; detail.value = null; }
  }
  if (!selectedId.value && selectedNodeIntent.value && loaded.tree.nodes.some(item => item.id === selectedNodeIntent.value && !item.archived)) {
    selectedId.value = selectedNodeIntent.value;
    void readNode(selectedNodeIntent.value);
  }
  if (readingNodeId.value && !editing.value && !showUpdates.value && nodeStateChanged) await readNode(readingNodeId.value);
}
/** 后台补齐节点状态；失败结束加载并保留目录，用户可沿原入口重试。 */
async function refreshSnapshotStates(scope: WorkspaceId, epoch: number, expectedTreeHash: string | null): Promise<void> {
  // 任务执行期间状态会随每项提交变化；此时全量扫描所有 revision 只会抢占 Client
  // 事件循环，任务面板已经提供实时进度，等任务结束再补权威快照。
  if (activeRun.value?.active || pollInFlight) return;
  snapshotStatesError.value = null;
  try {
    const loaded = unwrap(await requestKnowledgeAsset(ctx(), "snapshot", { workspaceId: scope, includeStates: true }));
    if (!isCurrent(epoch, scope) || !snapshot.value) return;
    if (loaded.treeHash === expectedTreeHash) snapshot.value = { ...snapshot.value, states: loaded.states, latestRevisionIds: loaded.latestRevisionIds, canWrite: loaded.canWrite };
    else {
      const preserved = preserveSelectedTree(snapshot.value, loaded);
      if (preserved) { snapshot.value = preserved; return; }
      snapshot.value = loaded;
      if (selectedId.value && !loaded.tree.nodes.some(item => item.id === selectedId.value)) {
        // 状态补齐不应改变用户当前阅读的资产；下一次完整加载再确认节点是否已被移除。
        if (selectedNodeIntent.value !== selectedId.value) { selectedId.value = null; detail.value = null; previewDocument.value = null; }
      }
    }
    if (!selectedId.value && selectedNodeIntent.value && loaded.tree.nodes.some(item => item.id === selectedNodeIntent.value && !item.archived)) {
      selectedId.value = selectedNodeIntent.value;
      void readNode(selectedNodeIntent.value);
    }
  } catch (error) {
    if (isCurrent(epoch, scope) && !isAborted(error)) snapshotStatesError.value = reportError(error, "KNOWLEDGE_ASSET_STATES_REFRESH_FAILED");
  }
}
/** 后台更新任务与待确认索引，完成后补齐正式状态，不抢占阅读选区。 */
async function refreshRuns(): Promise<void> {
  if (pollInFlight || !workspaceId.value) return;
  pollInFlight = true;
  const requestVersion = ++runRequestVersion;
  const scope = workspaceId.value, epoch = scopeEpoch;
  try {
    const runs = unwrap(await requestKnowledgeAsset(ctx(), "runs", { workspaceId: scope }));
    if (!isCurrent(epoch, scope)) return;
    syncKnowledgeExecutionThreadSummaries(runs);
    const previous = activeRun.value;
    const completedBackground = runs.some(run => !run.active && taskList.value.some(previousRun => previousRun.id === run.id && previousRun.active));
    const next = chooseRun(runs);
    receiveRun(next);
    receiveReviews(runs);
    await refreshPendingChanges(scope, epoch);
    resultsLoadError.value = null;
    if (userBuildRunId.value) {
      const finished = runs.find(run => run.id === userBuildRunId.value && !run.active);
      completedResultRun.value = finished && visibleWorkTree.value.updates.some(update => update.runId === finished.id) ? finished : null;
    }
    const runChanged = next && (previous?.id !== next.id || previous.phase !== next.phase || JSON.stringify(previous.items.map(item => [item.status, item.review])) !== JSON.stringify(next.items.map(item => [item.status, item.review])));
    // 运行中只更新任务投影；每 5 秒再读整棵资产树会把 Client 的同步文件扫描叠加到引擎 RPC。
    // 任务结束后再读取一次权威状态，保证树上的文档计数最终一致。
    if (completedBackground || runChanged && next && !next.active) await refreshSnapshot();
  } catch (error) {
    if (isCurrent(epoch, scope) && !isAborted(error)) {
      resultsLoadError.value = errorMessage(error);
      errorText.value = reportError(error, "KNOWLEDGE_RUN_REFRESH_FAILED");
    }
  } finally {
    if (requestVersion === runRequestVersion) pollInFlight = false;
    if (isCurrent(epoch, scope) && requestVersion === runRequestVersion && snapshot.value && !activeRun.value?.active && !snapshotStatesReady.value) scheduleSnapshotStates(scope, epoch, snapshot.value.treeHash);
  }
}
/** 任务索引不阻塞资产树首屏，后台补齐进度、候选和执行会话。 */
async function restoreRunsInBackground(scope: WorkspaceId, epoch: number): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  const requestVersion = ++runRequestVersion;
  resultsLoading.value = true;
  try {
    const runList = unwrap(await requestKnowledgeAsset(ctx(), "runs", { workspaceId: scope }));
    if (!isCurrent(epoch, scope)) return;
    syncKnowledgeExecutionThreadSummaries(runList);
    const initialRun = chooseRun(runList);
    // 恢复历史任务只补齐后台状态，不能把用户已经恢复的资产视图切换成“生成结果”。
    receiveRun(initialRun);
    receiveReviews(runList);
    if (requestedExecutionThreadId.value) {
      const info = executionSessionInfo(runList, requestedExecutionThreadId.value);
      void openExecutionSession(requestedExecutionThreadId.value, info?.title ?? "规格执行", info?.kind ?? "知识工作会话");
    }
    if (runList.some(run => run.active)) poll();
    await refreshMaintenanceRecovery(runList, scope, epoch);
    if (isCurrent(epoch, scope)) resultsLoadError.value = null;
  } catch (error) {
    if (isCurrent(epoch, scope) && !isAborted(error)) {
      // 保留当前页面已经收到的结果，避免一次暂时性的 Client/Server 错误把结果树误显示成空目录。
      resultsLoadError.value = errorMessage(error);
      errorText.value = reportError(error, "KNOWLEDGE_RUN_INITIAL_LOAD_FAILED");
    }
  } finally {
    if (requestVersion === runRequestVersion) pollInFlight = false;
    if (isCurrent(epoch, scope) && requestVersion === runRequestVersion) resultsLoading.value = false;
    if (isCurrent(epoch, scope) && requestVersion === runRequestVersion && snapshot.value && !activeRun.value?.active) scheduleSnapshotStates(scope, epoch, snapshot.value.treeHash);
  }
}
/** 内容采用回执与项目计划共同决定维护恢复入口，页面刷新后仍可仅重试计划。 */
async function refreshMaintenanceRecovery(runs: KnowledgeGenerationRunView[], scope: WorkspaceId, epoch: number): Promise<void> {
  const adopted = runs.find(run => run.adoptions?.some(receipt => receipt.completed));
  if (!adopted) { maintenanceRunId.value = null; return; }
  const result = unwrap(await requestKnowledgeAsset(ctx(), "update.schedule", { workspaceId: scope }));
  if (isCurrent(epoch, scope)) maintenanceRunId.value = result.schedule ? null : adopted.id;
}
/** 只加载建议摘要索引，返回是否成功以阻止采用后的错误跳转。 */
async function refreshPendingChanges(scope: WorkspaceId, epoch: number): Promise<boolean> {
  try {
    const changes = unwrap(await requestKnowledgeAsset(ctx(), "changes", { workspaceId: scope, status: "pending", offset: 0 }));
    if (isCurrent(epoch, scope)) pendingChangeNodes.value = changes.pendingNodes;
    return isCurrent(epoch, scope);
  } catch (error) {
    // 建议索引是轮询读取的次要信息，失败只记录日志，避免每轮刷新都弹顶部横幅。
    if (isCurrent(epoch, scope) && !isAborted(error)) reportError(error, "KNOWLEDGE_PENDING_INDEX_FAILED", {}, { background: true });
    return false;
  }
}
/** 新 Server 支持树/状态分阶段读取；旧运行进程拒绝可选参数时只回退本次请求。 */
async function requestInitialSnapshot(scope: WorkspaceId, signal: AbortSignal): Promise<ReturnType<typeof requestKnowledgeAsset<"snapshot">>> {
  const fast = await requestKnowledgeAsset(ctx(), "snapshot", { workspaceId: scope, includeStates: false }, { signal });
  if (fast.ok || fast.code !== "BAD_REQUEST") return fast;
  return requestKnowledgeAsset(ctx(), "snapshot", { workspaceId: scope }, { signal });
}
/** 活动任务沿原入口刷新；空闲时仅更新轻量建议索引，不重读正文或任务历史。 */
const KNOWLEDGE_RUN_POLL_INTERVAL_MS = 5000;
/** 页面可见时更新任务摘要，轮询不重读正在预览的正文。 */
function poll(): void {
  if (!pollTimer) {
    pollTimer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (threadRunning.value || taskList.value.some(run => run.active)) void refreshRuns();
      else void refreshPendingChanges(workspaceId.value, scopeEpoch);
    }, KNOWLEDGE_RUN_POLL_INTERVAL_MS);
  }
}
function stopPoll(): void { if (pollTimer) clearInterval(pollTimer); pollTimer = null; }
/** 状态点是次要信息，延后读取，避免首次绘制与 runs/会话恢复争抢 Client 中继。 */
function scheduleSnapshotStates(scope: WorkspaceId, epoch: number, expectedTreeHash: string | null): void {
  if (snapshotStatesTimer) clearTimeout(snapshotStatesTimer);
  snapshotStatesTimer = setTimeout(() => {
    snapshotStatesTimer = null;
    if (isCurrent(epoch, scope)) void refreshSnapshotStates(scope, epoch, expectedTreeHash);
  }, 250);
}
/**
 * 会话列表和历史回放不参与资产页首屏门禁。
 * 知识页先展示项目资产，随后再恢复上次会话；失败只影响会话区，不影响资产浏览。
 */
async function restoreKnowledgeConversationInBackground(scope: WorkspaceId, epoch: number): Promise<void> {
  try {
    const availableConversations = unwrap(await requestKnowledgeAsset(ctx(), "conversation.list", { workspaceId: scope }));
    if (!isCurrent(epoch, scope)) return;
    conversations.value = availableConversations;
    for (const conversation of availableConversations) upsertKnowledgeThreadSummary(conversation);
    if (requestedExecutionThreadId.value) return;
    if (requestedThreadId.value) await connectRequestedConversation(requestedThreadId.value);
    else {
      const restored = restoreConversation();
      const previous = conversations.value.find(c => c.threadId === restored?.threadId && c.active)
        ?? sortedConversations.value.find(c => c.nodeId === null && c.active && c.createdByUserId === conversationActorId.value);
      if (previous) await connectConversation(previous.threadId, false);
    }
  } catch (error) {
    if (isCurrent(epoch, scope) && !isAborted(error)) {
      bindingError.value = reportError(error, "KNOWLEDGE_CONVERSATION_RESTORE_FAILED");
      assistantOpen.value = true;
    }
  } finally {
    if (isCurrent(epoch, scope)) { conversationLoading.value = false; await drainRequestedConversation(); }
  }
}
/** 按工作区重建页面状态，隔离旧目录、选择和异步读取结果。 */
async function load(): Promise<void> {
  const scope = workspaceId.value, epoch = ++scopeEpoch;
  const cachedSnapshot = readKnowledgeSnapshot(knowledgeCacheScopeKey());
  closeSearchResults(); searchQuery.value = ""; searchFocus.value = null;
  if (scope && selectedNodeIntentWorkspace && selectedNodeIntentWorkspace !== scope) selectedNodeIntent.value = null;
  hydratingPageState = true;
  const restoredPage = restorePageState();
  candidateView.value = restoredPage?.updatesTarget?.report ? "report" : "diff";
  pendingRouteThreadId = null;
  readController?.abort(); stopPoll(); if (snapshotStatesTimer) clearTimeout(snapshotStatesTimer); snapshotStatesTimer = null; runRequestVersion += 1; pollInFlight = false; nodeEpoch += 1; revisionEpoch += 1; importEpoch += 1;
  snapshot.value = null; snapshotStatesError.value = null; detail.value = null; selectedId.value = null; activeRun.value = null;
  executionSessionEpoch++; executionSession.value = null; executionSessionLoading.value = false; executionSessionError.value = null; hydratedExecutionThreadId.value = null; updatePreview.value = null; showProjectConversation.value = false;
  previewDocument.value = null; previewRevisionId.value = null; documentReadError.value = null; nodeReports.value = []; reportsReadError.value = null; revisionLoading.value = false; reportsLoading.value = false;
  assistantThreadId.value = null; bindingReady.value = false; boundNodeId.value = null; bindingError.value = null;
  conversationLoading.value = false;
  fileHistoryRuns.value = []; fileHistoryLoading.value = false; fileHistoryError.value = null;
  buildStarting.value = false; pendingBuild.value = null; pendingBatch.value = null; userBuildRunId.value = null; completedResultRun.value = null;
  editing.value = false; editContent.value = ""; errorText.value = null; errorDiagnostics.value = null;
  const explicitContentView = route.query.view === "overview" || route.query.view === "assets";
  const restoreUpdates = !explicitContentView && (route.query.view === "results" || route.query.view === "approvals" || typeof route.query.changeId === "string" || Boolean(restoredPage?.updatesTarget));
  updatesTarget.value = explicitContentView ? null : typeof route.query.changeId === "string" ? { scopeNodeId: null, changeId: route.query.changeId }
    : restoredPage?.updatesTarget ?? (restoreUpdates ? { scopeNodeId: null } : null);
  suppressAutoPreview.value = null; maintenanceRunId.value = null;
  selectedChangeId.value = explicitContentView ? null : typeof route.query.changeId === "string" ? route.query.changeId : restoredPage?.selectedChangeId ?? null;
  pendingChangeNodes.value = [];
  checkedIds.value = []; conversations.value = []; taskList.value = []; resultsLoadError.value = null; batchOpen.value = false; sessionMenuOpen.value = false;
  quickGenerateOpen.value = false; quickModelKey.value = ""; quickScopeIds.value = []; quickDefaultRules.value = false; quickModelLoading.value = false; quickSubmitting.value = false; quickGenerateError.value = null;
  busy.value = false; binding.value = false; nodeLoading.value = false; loading.value = false;
  importOpen.value = false; importLoading.value = false; importItems.value = []; importDirectories.value = [];
  importCategory.value = "product"; importAppliesTo.value = ""; importTargetNodeId.value = null;
  importNextOffset.value = null; selectedImportPaths.value = []; selectedImportFiles.value = {}; selectedImportDirectories.value = []; importProgress.value = ""; importDirectory.value = ""; importDirectoryInput.value = ""; importError.value = null; importSubmitError.value = null;
  if (!narrowScreen.value) assistantOpen.value = restoredPage?.assistantOpen ?? false;
  if (!scope) { hydratingPageState = false; return; }
  // 有缓存时先交付目录和上次正文，首屏快照与状态补齐继续在后台进行。
  if (cachedSnapshot) {
    snapshot.value = cachedSnapshot;
    restoreSelectedNode(cachedSnapshot, restoredPage, scope);
    const cachedRestoredNode = selectedId.value;
    if (cachedRestoredNode) {
      const cachedNode = readKnowledgeNode(knowledgeNodeCacheKey(cachedRestoredNode));
      if (cachedNode && cachedNode.detail.node.id === cachedRestoredNode) {
        detail.value = cachedNode.detail;
        previewDocument.value = cachedNode.previewDocument;
        previewRevisionId.value = cachedNode.previewRevisionId;
        nodeReports.value = [...cachedNode.reports];
      } else if (cachedSnapshot.tree.nodes.find(item => item.id === cachedRestoredNode)?.contentMode !== "directory") {
        // 未缓存正文时立即读取，避免把“尚未缓存”渲染成“没有内容”。
        nodeLoading.value = true;
        void readNode(cachedRestoredNode);
      }
    }
  }
  // 结果页只显示本次 Client 返回的任务事实，读取期间保持固定加载态。
  resultsLoading.value = Boolean(restoreUpdates);
  loading.value = !cachedSnapshot; readController = new AbortController();
  initialSnapshotRefreshing.value = true;
  const restoreResultsInParallel = Boolean(restoreUpdates);
  try {
    // 裸地址补齐项目；主动切项目时清理上一项目深链，后续刷新沿用明确范围。
    if (route.name === "project-knowledge" && route.query.workspaceId !== scope) {
      const query: LocationQueryRaw = { ...route.query, workspaceId: scope };
      if (route.query.workspaceId) { delete query.threadId; delete query.executionThreadId; delete query.changeId; delete query.nodeId; }
      await router.replace({ name: "project-knowledge", query });
      if (!isCurrent(epoch, scope)) return;
    }
    if (restoreResultsInParallel) void restoreRunsInBackground(scope, epoch);
    const loaded = await requestInitialSnapshot(scope, readController.signal);
    if (!isCurrent(epoch, scope)) return;
    snapshot.value = unwrap(loaded);
    void refreshPendingChanges(scope, epoch);
    scheduleSnapshotStates(scope, epoch, snapshot.value.treeHash);
    restoreSelectedNode(snapshot.value, restoredPage, scope);
    // 正文与报告在后台读取，先交付左树；目录等待状态补齐后再选择可读文档。
    if (readingNodeId.value && node.value?.contentMode !== "directory") void readNode(readingNodeId.value);
    // 结果页已与首屏快照并发恢复任务；其他视图继续后台补齐，避免影响资产树首屏。
    if (!restoreResultsInParallel) void restoreRunsInBackground(scope, epoch);
    // 会话列表和整段历史回放放到后台；页面先交付可浏览的资产树。
    if (canWrite.value) {
      conversationLoading.value = true;
      void restoreKnowledgeConversationInBackground(scope, epoch);
    }

  } catch (error) {
    // 有缓存时顶栏必须提示刷新失败；权限错误同时丢弃旧权限内容。
    if (isCurrent(epoch, scope) && !isAborted(error)) {
      const failure = reportError(error, "KNOWLEDGE_LOAD_FAILED", {}, { background: !cachedSnapshot });
      if (cachedSnapshot) {
        if (isApiResultError(error) && /(?:FORBIDDEN|PERMISSION_DENIED|NOT_FOUND)$/u.test(error.code)) {
          snapshot.value = null; selectedId.value = null; selectedNodeIntent.value = null;
          detail.value = null; previewDocument.value = null; previewRevisionId.value = null; nodeReports.value = [];
          clearKnowledgePageCache();
        }
        errorText.value = failure;
      }
    }
  }
  finally {
    if (isCurrent(epoch, scope)) {
      loading.value = false;
      initialSnapshotRefreshing.value = false;
      poll();
      hydratingPageState = false;
      persistPageState();
      // 会话清单仍在后台读取时，不能用空清单提前判定深链会话不存在。
      if (!conversationLoading.value) await drainRequestedConversation();
    }
  }
}
/** 主动连接才切换讨论面板；后台恢复只准备会话，不抢正文工作会话。 */
async function activateConversation(value: KnowledgeConversationSummary, epoch: number, scope: WorkspaceId, requestedId: string, revealDiscussion: boolean): Promise<void> {
  if (!isCurrent(epoch, scope) || requestedThreadId.value !== requestedId) return;
  await chat.ensureThreadHydrated(ctx(), { workspaceId: scope, threadId: value.threadId as ThreadId });
  if (!isCurrent(epoch, scope) || requestedThreadId.value !== requestedId) return;
  upsertKnowledgeThreadSummary(value);
  conversations.value = [value, ...conversations.value.filter(c => c.threadId !== value.threadId)]; sessionMenuOpen.value = false;
  assistantThreadId.value = value.threadId as ThreadId; boundNodeId.value = value.nodeId; initialEngine.value = value.engine;
  bindingReady.value = true; rememberConversation(value.threadId as ThreadId, value.nodeId);
  if (revealDiscussion) { showProjectConversation.value = true; assistantOpen.value = true; }
  await refreshRuns();
  if (revealDiscussion && isCurrent(epoch, scope) && requestedThreadId.value === requestedId) await syncConversationRoute(value.threadId);
  if (revealDiscussion && isCurrent(epoch, scope) && assistantThreadId.value === value.threadId && requestedThreadId.value === value.threadId) {
    showProjectConversation.value = true; assistantOpen.value = true;
  }
}
/** 复用原连接鉴权，后台调用通过 revealDiscussion 保留当前阅读面板。 */
async function connectConversation(id?: string, revealDiscussion = true): Promise<void> {
  if (binding.value || !canWrite.value || threadRunning.value || activeRun.value?.active) return;
  const target = id ?? assistantThreadId.value;
  if (!target) { await startConversation(); return; }
  const scope = workspaceId.value, epoch = scopeEpoch, requestedId = requestedThreadId.value;
  binding.value = true; bindingReady.value = false; bindingError.value = null;
  try {
    const value = unwrap(await requestKnowledgeAsset(ctx(), "conversation.connect", { workspaceId: scope, threadId: target }, { method: "POST" }));
    await activateConversation(value, epoch, scope, requestedId, revealDiscussion);
  } catch (error) {
    if (isCurrent(epoch, scope) && requestedThreadId.value === requestedId) {
      bindingError.value = reportError(error, "KNOWLEDGE_CONVERSATION_CONNECT_FAILED");
      assistantOpen.value = true;
      if (isUnavailableConversation(error)) {
        conversations.value = conversations.value.filter(c => c.threadId !== target);
        discardUnavailableConversation();
        await syncConversationRoute(null);
      }
    }
  }
  finally { if (isCurrent(epoch, scope)) { binding.value = false; await drainRequestedConversation(); } }
}
/** 从紧凑会话菜单切换独立知识会话，并在切换后关闭菜单。 */
async function selectConversation(id: string): Promise<void> {
  sessionMenuOpen.value = false;
  await connectConversation(id);
}
/** 新会话优先项目偏好，再沿用本人最近同引擎知识会话，最后参考本项目研发会话。 */
function knowledgeConversationCreatePrefs(engine: EngineType): { model: string | null; effort: string | null } {
  if (buildPrefs.value?.engine === engine) return { model: buildPrefs.value.model, effort: buildPrefs.value.effort };
  const recent = sortedConversations.value.find(item => item.engine === engine && item.createdByUserId === conversationActorId.value);
  for (const candidate of [knowledgeConversation.value, recent]) {
    if (candidate?.engine !== engine) continue;
    const prefs = chat.threadPrefsByThreadId[candidate.threadId];
    return { model: prefs?.model !== undefined ? prefs.model : candidate.model, effort: prefs?.effort !== undefined ? prefs.effort : candidate.effort };
  }
  const selectedId = chat.workspaceActivation.workspaceId === workspaceId.value ? chat.selectedThreadId : null;
  if (selectedId && chat.threadSummaryById(selectedId)?.engine === engine) {
    const prefs = chat.threadPrefsByThreadId[selectedId];
    if (prefs) return { model: prefs.model ?? null, effort: prefs.effort ?? null };
  }
  return { model: null, effort: null };
}
/** 新会话统一归属项目；创建失败恢复原会话就绪状态，允许继续修复模型配置。 */
async function createConversation(nodeId: string | null): Promise<void> {
  if (binding.value || !canWrite.value || threadRunning.value || activeRun.value?.active) return;
  const scope = workspaceId.value, epoch = scopeEpoch, requestedId = requestedThreadId.value;
  const previousThreadId = assistantThreadId.value, previousReady = bindingReady.value;
  binding.value = true; bindingReady.value = false; bindingError.value = null;
  try {
    if (buildPrefsError.value) throw new Error(buildPrefsError.value);
    const engine = buildPrefs.value?.engine ?? initialEngine.value;
    const prefs = knowledgeConversationCreatePrefs(engine);
    await engines.refresh(ctx(), scope, { shouldApply: () => isCurrent(epoch, scope) });
    if (!isCurrent(epoch, scope)) return;
    const issue = engines.byWorkspaceId[scope]?.lastError || buildEngineIssue(engine, prefs.model);
    if (issue) { await openBuildSettings(); throw new Error(`${issue}，请保存构建设置后重试`); }
    const value = unwrap(await requestKnowledgeAsset(ctx(), "conversation.create", {
      workspaceId: scope,
      nodeId,
      engine,
      model: prefs.model,
      effort: prefs.effort,
    }, { method: "POST" }));
    await activateConversation(value, epoch, scope, requestedId, true);
  } catch (error) {
    if (isCurrent(epoch, scope) && requestedThreadId.value === requestedId) {
      if (assistantThreadId.value === previousThreadId) bindingReady.value = previousReady;
      bindingError.value = reportError(error, "KNOWLEDGE_CONVERSATION_CREATE_FAILED");
    }
  }
  finally { if (isCurrent(epoch, scope)) { binding.value = false; await drainRequestedConversation(); } }
}
/** 为本次后台任务创建项目会话，不改变当前讨论或自动打开聊天面板。 */
async function createTaskConversation(engine: EngineType, model: string | null, effort: string | null, scope: WorkspaceId): Promise<KnowledgeConversationSummary> {
  return unwrap(await requestKnowledgeAsset(ctx(), "conversation.create", { workspaceId: scope, nodeId: null, engine, model, effort }, { method: "POST" }));
}
/** 续跑历史任务先连接原归属会话，交由现有权限边界校验。 */
async function ensureRunConversation(run: KnowledgeGenerationRunView): Promise<boolean> {
  const ownerId = run.ownerThreadId ?? run.threadId;
  if (!ownerId) throw new Error("此任务缺少所属规格会话，无法继续生成或复检");
  if (ownerId === assistantThreadId.value && bindingReady.value) return true;
  if (binding.value || threadRunning.value || activeRun.value?.active) throw new Error("请先停止当前会话的任务，再继续这份历史任务");
  const scope = workspaceId.value, epoch = scopeEpoch;
  await connectConversation(ownerId, false);
  if (!isCurrent(epoch, scope)) return false;
  if (!bindingReady.value || assistantThreadId.value !== ownerId) throw new Error(bindingError.value || "原规格会话未连接，请稍后重试");
  return true;
}
/** 构建前只检查已有引擎状态，缺少必要配置时先展示设置，不创建会话或任务。 */
function buildEngineIssue(engine: EngineType, model: string | null): string | null {
  const status = engines.byTypeForWorkspace(workspaceId.value).get(engine);
  if (!status?.installed) return `${engine === "claude" ? "Claude" : "Codex"} 尚未就绪，请选择已配置的引擎`;
  if (status.credentialStatus?.available === false && !status.providerCredentialStatus?.some(provider => provider.available)) return status.credentialStatus.message || "当前引擎缺少可用凭据，请先配置大模型 Key 或本机登录";
  if (status.providerCredentialStatus?.length && !status.providerCredentialStatus.some(provider => provider.available)) return "当前引擎没有可用模型凭据，请先配置大模型 Key 或本机登录";
  if (!model) return "请确认本次使用的具体模型";
  const modelInfo = status.models.find(item => item.id === model);
  if (!modelInfo) return "所选模型不在当前引擎目录中，请重新选择";
  const provider = status.providerCredentialStatus?.find(item => item.providerId === resolveEngineModelProvider(modelInfo).providerId);
  if (provider?.available === false) return provider.message || "所选模型缺少可用凭据，请先配置大模型 Key 或本机登录";
  return null;
}
/** 打开一键生成确认框：只读取模型目录，不改动当前会话。 */
async function openQuickGenerate(): Promise<void> {
  if (!canWrite.value || busy.value || updatesBusy.value || !snapshotStatesReady.value || buildStarting.value || quickSubmitting.value || binding.value || conversationLoading.value || taskList.value.some(run => run.active)) return;
  const explicitSelection = checkedIds.value.length > 0;
  quickDefaultRules.value = !explicitSelection && formalNodeIds.value.has(RULES_ROOT_ID);
  quickScopeIds.value = explicitSelection ? [...checkedIds.value] : quickDefaultRules.value ? [RULES_ROOT_ID] : [];
  const preferred = knowledgeModelPrefs.value;
  const hadPreferredModel = Boolean(preferred.model);
  const scope = workspaceId.value, epoch = scopeEpoch;
  let directError: string | null = null;
  // 已保存默认模型可用时直接开始，只有模型缺失、失效或配置异常才弹选择框。
  if (preferred.model && !buildPrefsError.value) {
    quickSubmitting.value = true;
    try {
      await engines.refresh(ctx(), scope, { shouldApply: () => isCurrent(epoch, scope) });
      if (!isCurrent(epoch, scope)) return;
      const availableModels = engines.byTypeForWorkspace(scope).get(preferred.engine)?.models ?? [];
      if (availableModels.some(model => model.id === preferred.model)) {
        const prefs = resolveThreadPrefsWithCatalogDefaults(preferred.engine, { model: preferred.model, effort: preferred.effort }, availableModels);
        const issue = engines.byWorkspaceId[scope]?.lastError || buildEngineIssue(preferred.engine, prefs.model);
        if (!issue) {
          await startBuild(quickScopeIds.value, { engine: preferred.engine, model: prefs.model, effort: prefs.effort });
          return;
        }
        directError = issue;
      }
    } catch (error) {
      directError = error instanceof Error ? error.message : String(error);
    } finally {
      if (isCurrent(epoch, scope)) quickSubmitting.value = false;
    }
  }
  quickGenerateError.value = buildPrefsError.value ?? directError;
  quickModelKey.value = preferred.model ? `${preferred.engine}${QUICK_MODEL_SEPARATOR}${preferred.model}` : "";
  quickGenerateOpen.value = true;
  quickModelLoading.value = true;
  try {
    if (!await refreshBatchModels()) {
      quickGenerateError.value = batchError.value || "模型列表读取失败，请稍后重试";
      return;
    }
    if (!quickGenerateOpen.value) return;
    const available = quickModelGroups.value.flatMap(group => group.models.map(model => model.value));
    if (!available.length) {
      quickModelKey.value = "";
      if (!quickGenerateError.value) quickGenerateError.value = "当前没有可用模型，请先在设置中配置大模型 Key 或本机登录";
      return;
    }
    if (!available.includes(quickModelKey.value)) {
      if (hadPreferredModel) {
        quickModelKey.value = "";
        quickGenerateError.value = "原模型当前不可用，请重新选择模型";
      } else {
        // 无显式模型偏好时优先沿用项目默认引擎的默认模型，避免固定落到 Codex。
        const preferredGroup = quickModelGroups.value.find(group => group.engine === preferred.engine);
        const fallback = preferredGroup?.models.find(model => model.isDefault) ?? preferredGroup?.models[0] ?? quickModelGroups.value[0]?.models[0];
        quickModelKey.value = fallback?.value ?? "";
      }
    }
  } finally {
    quickModelLoading.value = false;
  }
}

/** 保存所选模型为项目默认值，本次构建使用同一模型，不改动当前讨论会话。 */
async function confirmQuickGenerate(): Promise<void> {
  if (quickSubmitting.value) return;
  const [rawEngine, model] = quickModelKey.value.split(QUICK_MODEL_SEPARATOR);
  if ((rawEngine !== "codex" && rawEngine !== "claude") || !model) {
    quickGenerateError.value = "请选择本次使用的模型";
    return;
  }
  const engine = rawEngine as EngineType;
  const scope = workspaceId.value, epoch = scopeEpoch;
  const preferred = knowledgeModelPrefs.value;
  const effort = preferred.engine === engine && preferred.model === model ? preferred.effort : null;
  quickSubmitting.value = true; quickGenerateError.value = null;
  try {
    await engines.refresh(ctx(), scope, { shouldApply: () => isCurrent(epoch, scope) });
    if (!isCurrent(epoch, scope)) return;
    const available = engines.byTypeForWorkspace(scope).get(engine)?.models ?? [];
    const prefs = resolveThreadPrefsWithCatalogDefaults(engine, { model, effort }, available);
    const issue = engines.byWorkspaceId[scope]?.lastError || buildEngineIssue(engine, prefs.model);
    if (issue) throw new Error(issue);
    rememberKnowledgeModelPrefs({ engine, model: prefs.model, effort: prefs.effort });
    quickGenerateOpen.value = false;
    await startBuild(quickScopeIds.value, { engine, model: prefs.model, effort: prefs.effort });
  } catch (error) {
    if (isCurrent(epoch, scope)) quickGenerateError.value = reportError(error, "KNOWLEDGE_QUICK_GENERATE_FAILED");
  } finally {
    quickSubmitting.value = false;
  }
}

/** 复用现有模型控件，供首次配置和配置故障时修复。 */
async function openBuildSettings(resumeIds: string[] | null = null): Promise<void> {
  if (!canWrite.value || busy.value) return;
  const scope = workspaceId.value, epoch = scopeEpoch;
  buildSettingsMode.value = true; pendingBuildIds.value = resumeIds ? [...resumeIds] : null;
  batchMode.value = "batch"; batchError.value = null; batchOpen.value = true;
  const preferred = knowledgeModelPrefs.value;
  batchEngine.value = preferred.engine; batchModelId.value = preferred.model ?? ""; batchEffort.value = preferred.effort ?? "";
  if (!await refreshBatchModels()) return;
  if (!isCurrent(epoch, scope) || !batchOpen.value || !buildSettingsMode.value) return;
  if (batchCatalog.value?.lastError) { batchError.value = batchCatalog.value.lastError; return; }
  batchError.value = buildPrefsError.value || buildEngineIssue(batchEngine.value, batchModelId.value || null);
}
/** 保存主动选择的配置；存储失败阻止后续构建并保留明确错误。 */
function rememberKnowledgeModelPrefs(prefs: KnowledgeBuildPrefs): void {
  try { writeKnowledgeBuildPrefs(workspaceId.value, prefs); }
  catch (error) {
    buildPrefsError.value = `${assistantThreadId.value ? "会话配置已更新，但默认模型配置" : "模型配置"}保存失败：${error instanceof Error ? error.message : String(error)}。请重新选择模型后重试`;
    throw new Error(buildPrefsError.value, { cause: error });
  }
  buildPrefs.value = prefs; buildPrefsError.value = null; initialEngine.value = prefs.engine;
}
/** 输入工具栏沿用现有偏好保存机制，只同步用户主动修改到项目默认值。 */
function rememberConversationPrefs(prefs: { model: string | null; effort: string | null }): void {
  const current = knowledgeConversation.value;
  if (!current || !bindingReady.value || binding.value) return;
  try { rememberKnowledgeModelPrefs({ engine: current.engine, ...prefs }); }
  catch (error) { bindingError.value = reportError(error, "KNOWLEDGE_MODEL_PREFS_SAVE_FAILED", { engine: current.engine, model: prefs.model }); }
}
/** 跨引擎复制草稿到新会话，同引擎更新偏好；校验、草稿或创建失败时保留原会话。 */
async function applyKnowledgeModelPrefs(engine: EngineType, selected?: { model: string | null; effort: string | null }): Promise<boolean> {
  if (modelSettingsBlocked.value) return false;
  const scope = workspaceId.value, epoch = scopeEpoch, requestedId = requestedThreadId.value;
  const oldId = assistantThreadId.value, draftScope = chat.captureThreadDraftWorkspaceScopeToken();
  const draftTask = oldId ? assistantPanel.value?.prepareThreadSwitch() : null;
  if (oldId && !draftTask) throw new Error("会话输入尚未就绪，请稍后重试");
  binding.value = true; bindingError.value = null;
  try {
    const draft = await draftTask;
    if (!isCurrent(epoch, scope) || requestedThreadId.value !== requestedId) return false;
    await engines.refresh(ctx(), scope, { shouldApply: () => isCurrent(epoch, scope) });
    if (!isCurrent(epoch, scope) || requestedThreadId.value !== requestedId) return false;
    const available = engines.byTypeForWorkspace(scope).get(engine)?.models ?? [];
    const prefs = resolveThreadPrefsWithCatalogDefaults(engine, selected ?? knowledgeConversationCreatePrefs(engine), available);
    const issue = engines.byWorkspaceId[scope]?.lastError || buildEngineIssue(engine, prefs.model);
    if (issue) throw new Error(issue);
    if (oldId && knowledgeConversation.value?.engine !== engine) {
      const value = await createTaskConversation(engine, prefs.model, prefs.effort, scope);
      if (!isCurrent(epoch, scope) || requestedThreadId.value !== requestedId) return false;
      if (draft && chat.setPendingLocalThreadDraft(value.threadId as ThreadId, draft, { workspaceScopeToken: draftScope }) === null) throw new Error("工作区已变化，未切换规格会话");
      await activateConversation(value, epoch, scope, requestedId, true);
      if (!isCurrent(epoch, scope) || assistantThreadId.value !== value.threadId) return false;
    } else if (oldId) {
      const patch = { model: prefs.model, effort: prefs.effort };
      const result = await updateThreadPrefs(ctx(), { workspaceId: scope, threadId: oldId, prefs: patch });
      if (!result.ok) throw createApiResultError(result);
      if (!isCurrent(epoch, scope) || requestedThreadId.value !== requestedId) return false;
      chat.setThreadPrefs(oldId, { ...chat.threadPrefsByThreadId[oldId], ...patch }, { updateBase: true });
    }
    rememberKnowledgeModelPrefs({ engine, model: prefs.model, effort: prefs.effort });
    return true;
  } finally { if (isCurrent(epoch, scope)) { binding.value = false; await drainRequestedConversation(); } }
}
/** 工具栏切换引擎时优先沿用该引擎已保存模型，不修改旧会话历史。 */
async function changeKnowledgeEngine(engine: EngineType): Promise<void> {
  if (engine === knowledgeConversation.value?.engine) return;
  const scope = workspaceId.value, epoch = scopeEpoch;
  try { await applyKnowledgeModelPrefs(engine); }
  catch (error) { if (isCurrent(epoch, scope)) bindingError.value = reportError(error, "KNOWLEDGE_ENGINE_SWITCH_FAILED", { engine }); }
}
/** 保存后同步当前会话；仅在用户已点击构建时继续原来的冻结选区。 */
async function saveBuildSettings(): Promise<void> {
  const scope = workspaceId.value, epoch = scopeEpoch;
  try { if (!await applyKnowledgeModelPrefs(batchEngine.value, batchModel.value)) return; }
  catch (error) { if (isCurrent(epoch, scope)) batchError.value = reportError(error, "KNOWLEDGE_BUILD_PREFS_SAVE_FAILED"); return; }
  if (!isCurrent(epoch, scope)) return;
  const ids = pendingBuildIds.value;
  pendingBuildIds.value = null; batchOpen.value = false; buildSettingsMode.value = false;
  if (ids) await startBuild(ids);
}
/** 先校验正式选区再创建任务；串联生成与复检，正式内容最后采用。 */
async function startBuild(ids: string[] = [], executionOverride?: KnowledgeBuildPrefs): Promise<void> {
  if (!canWrite.value || !snapshot.value || buildStarting.value || busy.value || updatesBusy.value || binding.value || assistantThreadId.value && !bindingReady.value || taskList.value.some(run => run.active && run.mode === "build")) return;
  const unavailable = ids.filter(id => !formalNodeIds.value.has(id));
  if (unavailable.length) {
    errorText.value = reportError(new Error("所选内容尚未采用或已不在正式规格库中，请先核对采用；修订候选请打开原工作会话。"), "KNOWLEDGE_BUILD_SCOPE_UNAVAILABLE", { nodeIds: unavailable });
    return;
  }
  const scope = workspaceId.value, epoch = scopeEpoch;
  const treeHash = snapshot.value.treeHash, selectedNodeIds = [...ids];
  const execution = { ...(executionOverride ?? knowledgeModelPrefs.value) };
  buildStarting.value = true;
  dismissError();
  try {
    if (pendingBuild.value) {
      const started = await startPreparedGeneration(pendingBuild.value, epoch, scope);
      if (!started) return;
      pendingBuild.value = null; receiveRun(started); poll();
      userBuildRunId.value = started.id; completedResultRun.value = null;
      message.success("已恢复原构建任务");
      return;
    }
    if (buildPrefsError.value) { await openBuildSettings(selectedNodeIds); return; }
    await engines.refresh(ctx(), scope, { shouldApply: () => isCurrent(epoch, scope) });
    if (!isCurrent(epoch, scope)) return;
    if (engines.byWorkspaceId[scope]?.lastError) throw new Error(engines.byWorkspaceId[scope].lastError!);
    const { engine, ...prefs } = execution;
    if (buildEngineIssue(engine, prefs.model)) {
      await openBuildSettings(selectedNodeIds);
      if (isCurrent(epoch, scope) && !batchError.value) batchError.value = "请确认本次构建使用的引擎和模型，保存后开始生成";
      return;
    }
    const owner = await createTaskConversation(engine, prefs.model, prefs.effort, scope);
    if (!isCurrent(epoch, scope)) return;
    conversations.value = [owner, ...conversations.value.filter(item => item.threadId !== owner.threadId)];
    upsertKnowledgeThreadSummary(owner);
    pendingBuild.value = { runId: null, input: { workspaceId: scope, requestId: crypto.randomUUID(), mode: "build", ownerThreadId: owner.threadId,
      selectedNodeIds, includeDescendants: true, strategy: "all", prompt: "", treeHash, engine, ...prefs,
      reviewConfig: { enabled: true, autoRepair: true, maxRounds: 2, model: prefs.model, effort: prefs.effort } } };
    const started = await startPreparedGeneration(pendingBuild.value, epoch, scope);
    if (!started) return;
    pendingBuild.value = null;
    receiveRun(started); poll();
    userBuildRunId.value = started.id; completedResultRun.value = null;
    message.success("已开始更新项目规格，完成后会提示你确认应用");
  } catch (error) { if (isCurrent(epoch, scope)) errorText.value = reportError(error, "KNOWLEDGE_BUILD_START_FAILED"); }
  finally { if (isCurrent(epoch, scope)) buildStarting.value = false; }
}
/** 保存原请求及已创建任务，传输或启动失败后只恢复同一任务，不重复创建。 */
async function startPreparedGeneration(pending: PendingGeneration, epoch: number, scope: WorkspaceId): Promise<KnowledgeGenerationRunView | null> {
  const context = ctx();
  if (!pending.runId) {
    const planned = unwrap(await requestKnowledgeAsset(context, "generate", pending.input, { method: "POST" }));
    if (!isCurrent(epoch, scope)) return null;
    pending.runId = planned.id; receiveRun(planned);
  }
  const started = unwrap(await requestKnowledgeAsset(context, "run.start", { workspaceId: scope, runId: pending.runId }, { method: "POST" }));
  return isCurrent(epoch, scope) ? started : null;
}
/** 明确放弃旧请求恢复后刷新项目事实；保留已有任务与产物，再允许重新配置。 */
async function resetPendingGeneration(kind: "build" | "batch"): Promise<void> {
  if (busy.value || buildStarting.value) return;
  const epoch = scopeEpoch, scope = workspaceId.value;
  busy.value = true;
  dismissError();
  try {
    await refreshSnapshot();
    if (!isCurrent(epoch, scope)) return;
    await refreshRuns();
    if (!isCurrent(epoch, scope)) return;
    if (resultsLoadError.value || errorText.value) return;
    if (kind === "build") pendingBuild.value = null;
    else pendingBatch.value = null;
    dismissError(); batchError.value = null;
  } catch (error) { if (isCurrent(epoch, scope)) errorText.value = reportError(error, "KNOWLEDGE_GENERATION_RECOVERY_RESET_FAILED"); }
  finally { if (isCurrent(epoch, scope)) busy.value = false; }
}
/** 先停止所属任务再结束对话，保留知识结果和其他会话历史。 */
async function disconnectConversation(): Promise<void> {
  if (!assistantThreadId.value || binding.value) return;
  const id = assistantThreadId.value, scope = workspaceId.value, epoch = scopeEpoch;
  binding.value = true;
  try {
    if (!await stopTask()) return;
    if (!isCurrent(epoch, scope) || assistantThreadId.value !== id) return;
    const value = unwrap(await requestKnowledgeAsset(ctx(), "conversation.end", { workspaceId: scope, threadId: id }, { method: "POST" }));
    if (!isCurrent(epoch, scope)) return;
    conversations.value = conversations.value.map(c => c.threadId === id ? value : c);
    assistantThreadId.value = null; boundNodeId.value = null; bindingReady.value = false; bindingError.value = null; sessionMenuOpen.value = false;
    activeRun.value = null; rememberConversation(null);
    await syncConversationRoute(null);
    message.success("已结束规格对话，可以选择历史会话继续");
  } catch (error) { if (isCurrent(epoch, scope)) bindingError.value = reportError(error, "KNOWLEDGE_CONVERSATION_END_FAILED"); }
  finally { if (isCurrent(epoch, scope)) binding.value = false; }
}
/** 全局入口按勾选或全项目初始化，文件入口显式传入范围；确认前不切换会话。 */
async function openBatch(ids = checkedIds.value.length ? checkedIds.value : snapshot.value?.tree.nodes.filter(n => n.parentId === null && !n.archived).map(n => n.id) ?? [], includeDescendants = true, mode: "batch" | "review" = "batch"): Promise<void> {
  if (updatesBusy.value || executionThreadRunning.value) return;
  batchRevisionRunId.value = null;
  if (pendingBatch.value) {
    const input = pendingBatch.value.input, review = input.reviewConfig as typeof batchReviewConfig.value;
    batchMode.value = input.mode as "batch" | "review";
    batchEngine.value = input.engine as EngineType; batchModelId.value = input.model as string ?? ""; batchEffort.value = input.effort as string ?? "";
    batchSelectedIds.value = [...input.selectedNodeIds as string[]]; batchIncludeDescendants.value = input.includeDescendants as boolean;
    batchStrategy.value = input.strategy as "all" | "missing"; batchPrompt.value = input.prompt as string; batchConcurrency.value = input.concurrency as number;
    batchReviewEnabled.value = review.enabled;
    batchReviewAutoRepair.value = review.enabled && (review.autoRepair ?? true); batchReviewMaxRounds.value = review.maxRounds ?? 1;
    batchRepairReports.value = (input.repairReports as typeof batchRepairReports.value | undefined)?.map(report => ({ ...report })) ?? [];
    buildSettingsMode.value = false; batchOpen.value = true;
    return;
  }
  const scope = workspaceId.value, epoch = scopeEpoch;
  if (!snapshotStatesReady.value) {
    message.info("正在读取知识状态，请稍候再批量处理");
    return;
  }
  if (!isCurrent(epoch, scope) || !ids.length) return;
  buildSettingsMode.value = false;
  const prefs = assistantThreadId.value ? chat.threadPrefsByThreadId[String(assistantThreadId.value)] : null;
  batchEngine.value = knowledgeConversation.value?.engine ?? initialEngine.value;
  batchModelId.value = (prefs?.model !== undefined ? prefs.model : knowledgeConversation.value?.model) ?? "";
  batchEffort.value = (prefs?.effort !== undefined ? prefs.effort : knowledgeConversation.value?.effort) ?? "";
  batchConcurrency.value = Math.max(1, Math.min(activeRun.value?.concurrency ?? activeRun.value?.scheduler?.limit ?? 5, MAX_BATCH_CONCURRENCY));
  batchMode.value = mode; batchReviewEnabled.value = true; batchReviewAutoRepair.value = true; batchReviewMaxRounds.value = 1; batchRepairReports.value = [];
  batchSelectedIds.value = [...ids]; batchIncludeDescendants.value = includeDescendants; batchStrategy.value = "all"; batchPrompt.value = ""; batchError.value = null; batchOpen.value = true;
  if (mode === "review") {
    await inheritReviewExecution();
  } else if (!batchEngineStatus.value && !batchCatalog.value?.loading) void refreshBatchModels();
}
/** 按Client实际待检版本继承配置；显式来源任务不因其当前版本变化而失效。 */
async function inheritReviewExecution(): Promise<boolean> {
  const scope = workspaceId.value, epoch = scopeEpoch;
  const request = ++reviewExecutionRequest;
  const targets = [...batchTargets.value];
  const targetKey = JSON.stringify(targets.map(item => item.id));
  const current = () => request === reviewExecutionRequest && isCurrent(epoch, scope) && batchOpen.value && batchMode.value === "review" && JSON.stringify(batchTargets.value.map(item => item.id)) === targetKey;
  batchError.value = null; batchReviewLoading.value = true;
  try {
    if (!targets.length) throw new Error("所选范围没有可复检的文档");
    const configs = await Promise.all(targets.map(async target => {
      if (target.contentMode === "reference") return { ...knowledgeModelPrefs.value };
      const detail = unwrap(await requestKnowledgeAsset(ctx(), "node", { workspaceId: scope, nodeId: target.id }));
      const revision = detail.drafts[0] ?? detail.current?.revision;
      const source = revision?.origin === "manual" ? detail.sourceRevision : null;
      const revisionId = source?.revisionId ?? revision?.id;
      const runId = source?.runId ?? revision?.runId;
      const owner = [...taskList.value].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .find(run => (runId ? run.id === runId : run.mode !== "review") && run.items.some(item => item.nodeId === target.id && (Boolean(runId) || item.revisionId === revisionId)));
      const item = owner?.items.find(item => item.nodeId === target.id);
      if (!owner || !item) throw new Error(`无法找到“${target.title}”当前版本的原生成配置，请先恢复原任务记录。`);
      const config = item.revisionId === revisionId ? item.executionConfig ?? owner : owner;
      return { engine: owner.engine, model: config.model, effort: config.effort };
    }));
    if (!current()) return false;
    const first = configs[0]!;
    if (configs.some(config => config.engine !== first.engine || config.model !== first.model || config.effort !== first.effort)) throw new Error("所选文档的原生成配置不同，请按相同引擎和模型分批复检。");
    batchEngine.value = first.engine; batchModelId.value = first.model ?? ""; batchEffort.value = first.effort ?? "";
    await engines.refresh(ctx(), scope, { shouldApply: current });
    if (!current()) return false;
    const readError = engines.byWorkspaceId[scope]?.lastError;
    if (readError) throw new Error(readError);
    const issue = buildEngineIssue(first.engine, first.model);
    if (issue) throw new Error(`原生成引擎暂不可用：${issue}`);
    return true;
  } catch (error) {
    if (current()) batchError.value = reportError(error, "KNOWLEDGE_REVIEW_EXECUTION_UNAVAILABLE");
    return false;
  } finally {
    if (request === reviewExecutionRequest && isCurrent(epoch, scope)) batchReviewLoading.value = false;
  }
}
/** 改变后代范围后重新读取继承配置，旧范围的错误不阻塞新范围。 */
async function changeBatchDescendants(include: boolean): Promise<void> {
  batchIncludeDescendants.value = include;
  if (batchMode.value !== "review" || pendingBatch.value || batchRevisionRunId.value) return;
  await inheritReviewExecution();
}
/** 关闭确认框取消准备资格，避免旧读取结果污染下一次任务。 */
watch(batchOpen, open => { if (!open) { reviewExecutionRequest++; batchReviewLoading.value = false; } }, { flush: "sync" });
/** 调整原任务尚未完成项的配置，保存时仍使用原任务和冻结选区。 */
async function reviseBatch(run: KnowledgeGenerationRunView): Promise<void> {
  if (!summaryAdjustable.value || busy.value || updatesBusy.value) return;
  const scope = workspaceId.value, epoch = scopeEpoch;
  try {
    if (!await ensureRunConversation(run) || !isCurrent(epoch, scope)) return;
    const unfinished = adjustableRunItems(run);
    const first = unfinished[0], execution = first?.executionConfig ?? run, review = first?.reviewConfig ?? run.reviewConfig;
    batchEngine.value = run.engine; batchModelId.value = execution.model ?? ""; batchEffort.value = execution.effort ?? "";
    batchConcurrency.value = Math.max(1, Math.min(run.concurrency ?? run.scheduler?.limit ?? 5, MAX_BATCH_CONCURRENCY));
    batchMode.value = run.mode === "review" || unfinished.every(item => item.status === "completed") ? "review" : "batch";
    batchReviewEnabled.value = review?.enabled ?? true; batchReviewAutoRepair.value = review?.autoRepair ?? run.mode === "batch";
    batchReviewMaxRounds.value = 1;
    batchRepairReports.value = []; batchSelectedIds.value = unfinished.map(item => item.nodeId);
    batchIncludeDescendants.value = false; batchStrategy.value = "all"; batchPrompt.value = "";
    batchRevisionRunId.value = run.id; buildSettingsMode.value = false; batchError.value = null; batchOpen.value = true;
    if (!batchEngineStatus.value && !batchCatalog.value?.loading) void refreshBatchModels();
  } catch (error) { if (isCurrent(epoch, scope)) errorText.value = reportError(error, "KNOWLEDGE_BATCH_REVISE_FAILED", { runId: run.id }); }
}
/** 切换批任务引擎时清空不兼容的模型/思考强度，配置只作用于本批次。 */
function changeBatchEngine(value: string): void {
  if (value !== "codex" && value !== "claude") return;
  batchEngine.value = value as EngineType;
  batchModelId.value = "";
  batchEffort.value = "";
  if (!batchEngineStatus.value && !batchCatalog.value?.loading) void refreshBatchModels();
}
/** 将原生 select 事件收窄为引擎值，避免模板把事件对象传入任务配置。 */
function changeBatchEngineEvent(event: Event): void {
  changeBatchEngine((event.target as HTMLSelectElement | null)?.value ?? "");
}
/** 复用现有确认面板，复检范围与所选知识一致。 */
async function openReview(ids?: string[], includeDescendants = true): Promise<void> { await openBatch(ids, includeDescendants, "review"); }
/** 左侧文件树发起复检：目录按后代范围展开，文件仅复检自身。 */
function reviewTreeNode(id: string, includeDescendants: boolean): void { void openReview([id], includeDescendants); }
/** 修订绑定报告版本，活动任务或恢复中的原请求不能被新修订覆盖。 */
async function repairReport(report: KnowledgeReviewReportView): Promise<void> {
  if (report.stale || !report.issues.length || !canWrite.value || busy.value || updatesBusy.value || threadRunning.value || executionThreadRunning.value || activeRun.value?.active || pendingBatch.value) return;
  const scope = workspaceId.value, epoch = scopeEpoch;
  await openBatch([report.nodeId], false);
  if (!isCurrent(epoch, scope) || !batchOpen.value) return;
  batchStrategy.value = "all"; batchRepairReports.value = [{ nodeId: report.nodeId, reportId: report.id }];
}
/** 按报告绑定的版本定位工作会话，候选预览同时遵循所属任务。 */
function reviewWorkItem(report: KnowledgeReviewReportView, runId?: string): KnowledgeGenerationItem | undefined {
  return [activeRun.value, ...taskList.value]
    .flatMap(run => run && (!runId || run.id === runId) ? run.items : [])
    .find(candidate => candidate.nodeId === report.nodeId && candidate.revisionId === report.revisionId && candidate.executionThreadId);
}
/** 把单条修复建议发送到原工作会话，切换工作区时中止发送。 */
async function repairIssue(report: KnowledgeReviewReportView, issue: KnowledgeReviewIssue, runId?: string): Promise<void> {
  if (report.stale || !canWrite.value || busy.value || updatesBusy.value || threadRunning.value || executionThreadRunning.value
    || knowledgeDocumentReviewActivity(taskList.value, report.nodeId, report.revisionId)) return;
  const scope = workspaceId.value, epoch = scopeEpoch;
  const item = reviewWorkItem(report, runId);
  if (!item?.executionThreadId) {
    message.info("找不到这份知识对应的工作会话，请通过规格对话继续讨论");
    return;
  }
  const prompt = [
    "复检报告发现以下问题，请读取当前知识和项目证据，在本知识工作会话中修订并提交新的待采用版本。",
    "",
    `问题：${issue.title}`,
    `说明：${issue.detail}`,
    `修复建议：${issue.suggestion}`,
  ].join("\n");
  const targetThreadId = await openExecutionSession(item.executionThreadId, item.title, "知识工作会话");
  if (targetThreadId && isCurrent(epoch, scope)) composer.enqueueExternalAction({ workspaceId: scope, threadId: targetThreadId, kind: "send-text", text: prompt });
}
/** 根据报告的确切正文版本打开原工作会话，只预填修订要求，由用户发送。 */
async function returnToGeneration(report: KnowledgeReviewReportView, runId?: string): Promise<void> {
  if (!canWrite.value || busy.value || updatesBusy.value || executionThreadRunning.value) return;
  const item = reviewWorkItem(report, runId);
  if (!item?.executionThreadId) {
    message.info("找不到这份知识对应的工作会话，请通过规格对话继续讨论");
    return;
  }
  const issueText = report.issues.map((issue, index) => `${index + 1}. ${issue.title}：${issue.detail}\n修改建议：${issue.suggestion}`).join("\n\n");
  await openExecutionSession(item.executionThreadId, item.title, "知识工作会话", `复检报告发现以下问题，请读取当前知识和项目证据，在本知识工作会话中修订并提交新的待采用版本：\n\n${issueText}`);
}
/** 仅续跑指定版本的原复检任务，范围限定为当前文档。 */
async function resumeCandidateReview(context: KnowledgeDocumentContext): Promise<void> {
  const run = taskList.value.find(run => run.id === context.runId);
  const item = run?.items.find(item => item.nodeId === context.nodeId && item.revisionId === context.revisionId);
  if (!run || !item || !knowledgeItemNeedsReview(item)) { message.info("此文档的复检状态已变化，请重新打开复检报告"); return; }
  await resumeGeneration(run, false, [item.nodeId]);
}
/** 模型读取失败沿批任务错误区域显式失败，调用方据返回值停止后续配置。 */
async function refreshBatchModels(): Promise<boolean> {
  const scope = workspaceId.value, epoch = scopeEpoch;
  batchError.value = null;
  try {
    await engines.refresh(ctx(), scope, { shouldApply: () => isCurrent(epoch, scope) });
    return isCurrent(epoch, scope);
  } catch (error) {
    if (isCurrent(epoch, scope)) batchError.value = reportError(error, "KNOWLEDGE_MODEL_CATALOG_FAILED");
    return false;
  }
}
function normalizeBatchConcurrency(): number | null {
  const value = Number(batchConcurrency.value);
  if (!Number.isInteger(value) || value < 1 || value > MAX_BATCH_CONCURRENCY) {
    batchError.value = `批次并发数请输入 1 到 ${MAX_BATCH_CONCURRENCY} 的整数`;
    return null;
  }
  batchConcurrency.value = value;
  return value;
}
/** 批量生成和复检后台创建项目会话，启动失败沿原请求重试。 */
async function submitBatch(): Promise<void> {
  if (!batchTargets.value.length || busy.value || batchReviewLoading.value || !canWrite.value || threadRunning.value) return;
  // 复检只避开正被处理的知识；其他模式仍不允许与活动任务并行。
  const reviewTargetBusy = batchMode.value === "review" && batchTargets.value.some(node => activelyProcessedNodeIds.value.has(node.id));
  if (reviewTargetBusy || (batchMode.value !== "review" && activeRun.value?.active)) {
    message.warning("所选知识正在被当前任务处理，请等这一步完成后再操作");
    return;
  }
  const scope = workspaceId.value, epoch = scopeEpoch; busy.value = true; batchError.value = null;
  try {
    if (batchMode.value === "review" && !pendingBatch.value && !batchRevisionRunId.value) {
      if (!await inheritReviewExecution() || !isCurrent(epoch, scope)) return;
    }
    const concurrency = normalizeBatchConcurrency();
    if (concurrency === null) return;
    let run: KnowledgeGenerationRunView;
    if (pendingBatch.value) {
      const started = await startPreparedGeneration(pendingBatch.value, epoch, scope);
      if (!started) return;
      run = started; pendingBatch.value = null;
    } else if (batchRevisionRunId.value) {
      run = unwrap(await requestKnowledgeAsset(ctx(), "run.start", { workspaceId: scope, runId: batchRevisionRunId.value,
        nodeIds: batchTargets.value.map(node => node.id), concurrency,
        ...(batchHasGeneration.value ? { prompt: batchPrompt.value, model: batchModel.value.model, effort: batchModel.value.effort } : {}),
        reviewConfig: batchReviewConfig.value }, { method: "POST" }));
    } else {
      const frozen = { workspaceId: scope, requestId: crypto.randomUUID(), mode: batchMode.value, selectedNodeIds: [...batchSelectedIds.value], includeDescendants: batchIncludeDescendants.value, strategy: batchMode.value === "review" ? "all" : batchStrategy.value, prompt: batchPrompt.value, treeHash: snapshot.value?.treeHash ?? null, concurrency, ...batchModel.value, reviewConfig: { ...batchReviewConfig.value }, ...(batchRepairReports.value.length ? { repairReports: batchRepairReports.value.map(report => ({ ...report })) } : {}) };
      const owner = await createTaskConversation(batchEngine.value, frozen.model, frozen.effort, scope);
      if (!isCurrent(epoch, scope)) return;
      pendingBatch.value = { runId: null, input: { ...frozen, ownerThreadId: owner.threadId } };
      const started = await startPreparedGeneration(pendingBatch.value, epoch, scope);
      if (!started) return;
      run = started; pendingBatch.value = null;
    }
    if (!isCurrent(epoch, scope)) return;
    receiveRun(run); batchOpen.value = false; batchRevisionRunId.value = null; poll(); await refreshRuns();
    if (isCurrent(epoch, scope)) message.success("任务已开始，完成后可在主页面查看结果");
  } catch (error) { if (isCurrent(epoch, scope)) batchError.value = reportError(error, "KNOWLEDGE_BATCH_START_FAILED"); }
  finally { if (isCurrent(epoch, scope)) busy.value = false; }
}
/** 继续或重试使用原任务 ID；指定节点时仅恢复该范围，失败保留结果与重试入口。 */
async function resumeGeneration(run: KnowledgeGenerationRunView, retryFailed = false, nodeIds?: string[]): Promise<void> {
  if (!canWrite.value || busy.value || updatesBusy.value || run.active || threadRunning.value || executionThreadRunning.value) return;
  const scope = workspaceId.value, epoch = scopeEpoch, flight = ++knowledgeActionFlight;
  busy.value = true;
  try {
    if (!await ensureRunConversation(run) || !isCurrent(epoch, scope)) return;
    const started = unwrap(await requestKnowledgeAsset(ctx(), "run.start", { workspaceId: scope, runId: run.id, ...(retryFailed ? { retryFailed: true } : {}), ...(nodeIds ? { nodeIds } : {}) }, { method: "POST" }));
    if (isCurrent(epoch, scope)) { receiveRun(started); poll(); }
  } catch (error) { if (isCurrent(epoch, scope)) errorText.value = reportError(error, retryFailed ? "KNOWLEDGE_BATCH_RETRY_FAILED" : "KNOWLEDGE_RUN_RESUME_FAILED", { runId: run.id }); }
  finally { if (flight === knowledgeActionFlight && isCurrent(epoch, scope)) busy.value = false; }
}
/** 主页面停止指定任务；失败返回明确结果，阻止结束对话继续执行。 */
async function stopGeneration(targetRun: KnowledgeGenerationRunView | null = activeRun.value): Promise<boolean> {
  if (!canWrite.value || !targetRun || busy.value) return false;
  const scope = workspaceId.value, epoch = scopeEpoch;
  const flight = ++knowledgeActionFlight;
  busy.value = true;
  try {
    const run = unwrap(await requestKnowledgeAsset(ctx(), "run.stop", { workspaceId: scope, runId: targetRun.id }, { method: "POST" }));
    if (!isCurrent(epoch, scope)) return false;
    receiveRun(run);
    await refreshSnapshot();
    if (!isCurrent(epoch, scope)) return false;
    if (run.active) poll();
    return true;
  } catch (error) {
    if (isCurrent(epoch, scope)) errorText.value = reportError(error, "KNOWLEDGE_RUN_ACTION_FAILED", { action: "run.stop", runId: targetRun.id });
    return false;
  }
  finally { if (flight === knowledgeActionFlight && isCurrent(epoch, scope)) busy.value = false; }
}
/** 停止当前归属任务及讨论轮次，不扩大历史会话权限。 */
async function stopTask(): Promise<boolean> {
  const scope = workspaceId.value, epoch = scopeEpoch, threadId = assistantThreadId.value;
  const turnId = chat.threadDisplayRunningStateForThread(threadId)?.runningTurnId;
  try {
    if (activeRun.value?.active && ["batch", "review", "build"].includes(activeRun.value.mode) && !await stopGeneration()) return false;
    if (!isCurrent(epoch, scope) || assistantThreadId.value !== threadId) return false;
    if (threadId && turnId) await chat.interruptTurn(ctx(), { workspaceId: scope, threadId, turnId });
    return true;
  }
  catch (error) { if (isCurrent(epoch, scope)) errorText.value = reportError(error, "KNOWLEDGE_CONVERSATION_STOP_FAILED"); return false; }
}
/** 批任务草稿经编辑保护后进入版本绑定预览，独立修订保留原采用入口。 */
async function adopt(id: string, confirmed = false): Promise<void> {
  if (!canWrite.value || !readingNodeId.value || reportsLoading.value) return;
  const scope = workspaceId.value, epoch = scopeEpoch, nodeId = readingNodeId.value;
  const revision = [detail.value?.current?.revision, ...(detail.value?.drafts ?? [])].find(item => item?.id === id);
  if (revision?.runId) {
    try {
      const run = taskList.value.find(item => item.id === revision.runId) ?? unwrap(await requestKnowledgeAsset(ctx(), "run", { workspaceId: scope, runId: revision.runId }));
      if (!isCurrent(epoch, scope) || readingNodeId.value !== nodeId) return;
      if (usesUnifiedPreview(run)) {
        if (!run.items.some(item => item.nodeId === nodeId && item.revisionId === id)) throw new Error("此版本已被后续修订替代，请重新打开对应文档的待确认更新");
        receiveRun(run);
        if (!await openUpdates(nodeId) || !isCurrent(epoch, scope)) return;
        if (updatesTarget.value) updatesTarget.value = { ...updatesTarget.value, focusId: `${run.id}:${nodeId}:${id}` };
        return;
      }
    } catch (error) { if (isCurrent(epoch, scope)) errorText.value = reportError(error, "KNOWLEDGE_REVISION_PREVIEW_FAILED", { nodeId, revisionId: id, runId: revision.runId }); return; }
  }
  const report = nodeReports.value.filter(item => item.revisionId === id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!confirmed && (!report || report.stale || report.outcome === "issues")) {
    Modal.confirm({ title: "确认采用这个版本？", content: report?.stale ? "复检依据已经变化，这份报告已失效。采用后该版本会成为正式文档。" : report?.outcome === "issues" ? `复检发现 ${report.issues.length} 个阻断问题。采用后该版本会成为正式文档。` : "这份文档尚未通过复检。采用后该版本会成为正式文档。", okText: "仍然采用", cancelText: "返回检查", onOk: () => { if (isCurrent(epoch, scope) && readingNodeId.value === nodeId) return adopt(id, true); } });
    return;
  }
  const expectedHash = detail.value?.currentHash ?? null;
  busy.value = true;
  try {
    const adopted = unwrap(await requestKnowledgeAsset(ctx(), "revision.adopt", { workspaceId: scope, nodeId, revisionId: id, expectedHash }, { method: "POST" }));
    if (!isCurrent(epoch, scope)) return;
    if (readingNodeId.value === nodeId) detail.value = adopted;
    await refreshSnapshot();
  } catch (error) {
    const text = reportError(error, "KNOWLEDGE_REVISION_ADOPT_FAILED", { workspaceId: scope, nodeId });
    if (isCurrent(epoch, scope)) errorText.value = text;
  }
  finally { if (isCurrent(epoch, scope)) busy.value = false; }
}
/** 人工编辑仍以当前阅读文件和正式指纹保存，失败保留编辑内容。 */
async function saveManual(): Promise<void> {
  if (!canWrite.value || !readingNodeId.value || !detail.value) return;
  const scope = workspaceId.value, epoch = scopeEpoch, nodeId = readingNodeId.value;
  const body = { workspaceId: scope, nodeId, content: editContent.value,
    sources: detail.value.current?.sources ?? [{ kind: "requirement", requirement: "人工编辑项目知识", relation: "人工编辑" }],
    expectedHash: detail.value.currentHash, summary: "人工编辑知识" };
  busy.value = true;
  try {
    const saved = unwrap(await requestKnowledgeAsset(ctx(), "document.save", body, { method: "POST" }));
    if (!isCurrent(epoch, scope)) return;
    if (readingNodeId.value === nodeId) { editing.value = false; previewRevisionId.value = saved.id; previewDocument.value = null; }
    await refreshSnapshot();
    if (isCurrent(epoch, scope) && readingNodeId.value === nodeId && !previewDocument.value) await readNode(nodeId);
    if (isCurrent(epoch, scope)) message.success("知识文档已保存到项目工作区");
  } catch (error) {
    const text = reportError(error, "KNOWLEDGE_DOCUMENT_SAVE_FAILED", { workspaceId: scope, nodeId });
    if (isCurrent(epoch, scope)) errorText.value = text;
  }
  finally { if (isCurrent(epoch, scope)) busy.value = false; }
}
/** 上级导航以已加载的来源目录为准，不使用未提交的路径输入。 */
function parentImportDirectory(): string {
  const parts = importDirectory.value.split("/").filter(Boolean);
  return parts.length > 1 ? parts.slice(0, -1).join("/") : "";
}
/** 更新选择集合与路径索引，确保跨目录和目录递归选中的文件都能被提交。 */
function setImportSelection(entries: ImportItem[], checked: boolean): void {
  const nextFiles = { ...selectedImportFiles.value };
  const selected = new Set(selectedImportPaths.value);
  for (const entry of entries) {
    if (checked) { nextFiles[entry.path] = entry; selected.add(entry.path); }
    else { delete nextFiles[entry.path]; selected.delete(entry.path); }
  }
  selectedImportFiles.value = nextFiles;
  selectedImportPaths.value = [...selected];
}
/** 选择当前来源中的文档，保留同目录分页和跨目录选择。 */
function toggleImport(item: ImportItem, event: unknown): void {
  setImportSelection([item], (event as { target?: { checked?: boolean } })?.target?.checked === true);
}
/** 兼容旧接口/夹具未带 kind 的文本项，二进制文档明确标记为 document。 */
function toImportItem(file: { path: string; title: string; contentHash?: string | null; kind?: string; sizeBytes?: number }, folderPath?: string): ImportItem {
  return { path: file.path, title: file.title, contentHash: file.contentHash ?? null, kind: file.kind === "document" ? "document" : "text", ...(file.sizeBytes === undefined ? {} : { sizeBytes: file.sizeBytes }), ...(folderPath ? { folderPath } : {}) };
}
/** 按勾选时所在来源目录计算导入后的相对目录，根目录下勾选则保留完整相对路径。 */
function importFolderPathForDirectory(directory: string): string {
  const base = importDirectory.value.replace(/\/+$/u, "");
  return base && directory.startsWith(`${base}/`) ? directory.slice(base.length + 1) : directory;
}
/** 目录复选框只记录选择与相对目录，不预扫描文件数，导入时再逐个读取处理。 */
function toggleImportDirectory(directory: string, event: unknown): void {
  const checked = (event as { target?: { checked?: boolean } })?.target?.checked === true;
  if (!checked) {
    selectedImportDirectories.value = selectedImportDirectories.value.filter(item => item.path !== directory);
    return;
  }
  if (selectedImportDirectories.value.some(item => item.path === directory)) return;
  selectedImportDirectories.value = [...selectedImportDirectories.value, { path: directory, folderPath: importFolderPathForDirectory(directory) }];
}
/** 从项目根或指定目录读取候选文档；失败保留在弹窗内，不能显示成空目录。 */
async function openImport(directory = importDirectoryInput.value, lockCategory = false, targetNodeId: string | null = null): Promise<void> {
  if (!canWrite.value || busy.value || updatesBusy.value) return;
  const scope = workspaceId.value, epoch = scopeEpoch, requestEpoch = ++importEpoch;
  directory = directory.trim().replace(/\\/g, "/");
  const opening = !importOpen.value;
  if (opening) {
    selectedImportPaths.value = []; selectedImportFiles.value = {}; selectedImportDirectories.value = []; importProgress.value = "";
    importCategoryLocked.value = lockCategory;
    importTargetNodeId.value = targetNodeId;
    if (narrowScreen.value) treeOpen.value = false;
  }
  importDirectory.value = directory; importDirectoryInput.value = directory; importOpen.value = true; importLoading.value = true;
  importItems.value = []; importDirectories.value = []; importNextOffset.value = null; importError.value = null; importSubmitError.value = null;
  try {
    const result: { files: Array<{ path: string; title: string; contentHash?: string | null; kind?: string; sizeBytes?: number }>; directories: string[]; nextOffset: number | null } = unwrap(await requestKnowledgeAsset(ctx(), "imports", { workspaceId: scope, directory, offset: 0 }));
    if (!isCurrent(epoch, scope) || requestEpoch !== importEpoch) return;
    importItems.value = result.files.map(file => toImportItem(file)); importDirectories.value = result.directories; importNextOffset.value = result.nextOffset;
  } catch (error) {
    if (isCurrent(epoch, scope) && requestEpoch === importEpoch) {
      importError.value = reportError(error, "KNOWLEDGE_IMPORT_LIST_FAILED", { workspaceId: scope, directory });
    }
  }
  finally { if (isCurrent(epoch, scope) && requestEpoch === importEpoch) importLoading.value = false; }
}
/** 追加同目录的下一页并保留多选；分页失败显式提示，可重试当前游标。 */
async function loadMoreImports(): Promise<void> {
  if (!canWrite.value || importLoading.value || importNextOffset.value === null) return;
  const scope = workspaceId.value, epoch = scopeEpoch, requestEpoch = importEpoch;
  const directory = importDirectory.value, offset = importNextOffset.value;
  importLoading.value = true; importError.value = null;
  try {
    const result: { files: Array<{ path: string; title: string; contentHash?: string | null; kind?: string; sizeBytes?: number }>; directories: string[]; nextOffset: number | null } = unwrap(await requestKnowledgeAsset(ctx(), "imports", { workspaceId: scope, directory, offset }));
    if (!isCurrent(epoch, scope) || requestEpoch !== importEpoch || directory !== importDirectory.value) return;
    importItems.value = [...new Map([...importItems.value, ...result.files.map(file => toImportItem(file))].map(item => [item.path, item])).values()];
    importDirectories.value = [...new Set([...importDirectories.value, ...result.directories])];
    importNextOffset.value = result.nextOffset;
  } catch (error) {
    if (isCurrent(epoch, scope) && requestEpoch === importEpoch) {
      importError.value = reportError(error, "KNOWLEDGE_IMPORT_LIST_FAILED", { workspaceId: scope, directory, offset });
    }
  }
  finally { if (isCurrent(epoch, scope) && requestEpoch === importEpoch) importLoading.value = false; }
}
/** 懒遍历目录：逐页列出当前目录并产出带相对目录的文件，子目录入队，不预先统计文件总数。 */
async function* iterateImportDirectory(selection: ImportDirectorySelection, scope: WorkspaceId, epoch: number, requestEpoch: number, requestContext: ApiRequestContext): AsyncGenerator<ImportItem> {
  const queue = [{ directory: selection.path, folderPath: selection.folderPath }];
  while (queue.length) {
    const current = queue.shift()!;
    let offset: number | null = 0;
    while (offset !== null) {
      const result: { files: Array<{ path: string; title: string; contentHash?: string | null; kind?: string; sizeBytes?: number }>; directories: string[]; nextOffset: number | null } = unwrap(await requestKnowledgeAsset(requestContext, "imports", { workspaceId: scope, directory: current.directory, offset }));
      if (!isCurrent(epoch, scope) || requestEpoch !== importEpoch) return;
      for (const child of result.directories) {
        const name = child.split("/").at(-1) ?? child;
        queue.push({ directory: child, folderPath: current.folderPath ? `${current.folderPath}/${name}` : name });
      }
      for (const file of result.files) yield toImportItem(file, current.folderPath);
      offset = result.nextOffset;
    }
  }
}
/** 顺序提交；首次失败即停止，目录按需逐文件读取，失败及未提交项留在弹窗内重试。 */
async function importSelected(): Promise<void> {
  const items = selectedImportPaths.value.map(path => selectedImportFiles.value[path]).filter((item): item is ImportItem => Boolean(item));
  // 外层目录优先遍历，嵌套重复选择时统一采用外层目录结构。
  const directories = [...selectedImportDirectories.value].sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  if (!canWrite.value || (!items.length && !directories.length) || busy.value || updatesBusy.value || importLoading.value || importError.value) return;
  const scope = workspaceId.value, epoch = scopeEpoch, requestContext = ctx(), requestEpoch = importEpoch;
  const { parentId } = importDestination.value;
  let treeHash = snapshot.value?.treeHash ?? null;
  busy.value = true;
  importSubmitError.value = null;
  let importedCount = 0, processedCount = 0;
  const processed = new Set<string>();
  /** 导入单个文件；成功移出显式选择，失败记录停点并返回 false。 */
  const submitImport = async (item: ImportItem): Promise<boolean> => {
    if (!isCurrent(epoch, scope) || requestEpoch !== importEpoch) return false;
    processedCount += 1;
    importProgress.value = `正在处理第 ${processedCount} 个文件：${item.path}`;
    try {
      const appliesTo = importCategory.value === "specifications" ? importAppliesTo.value.split("\n").map(path => path.trim()).filter(Boolean) : undefined;
      const common = { workspaceId: scope, path: item.path, parentId, treeHash, category: importCategory.value, ...(appliesTo === undefined ? {} : { appliesTo }), ...(item.folderPath ? { folderPath: item.folderPath } : {}) };
      let imported: KnowledgeAssetsSnapshot;
      if (item.kind === "document") {
        imported = unwrap(await requestKnowledgeAsset(requestContext, "import.document", common, { method: "POST" }));
      } else {
        if (!item.contentHash) throw new Error("导入文件缺少内容指纹，请重新读取目录");
        imported = unwrap(await requestKnowledgeAsset(requestContext, "import", { ...common, contentHash: item.contentHash }, { method: "POST" }));
      }
      if (!isCurrent(epoch, scope) || requestEpoch !== importEpoch) return false;
      snapshot.value = imported; treeHash = imported.treeHash;
      importedCount += 1;
      const nextFiles = { ...selectedImportFiles.value };
      delete nextFiles[item.path];
      selectedImportFiles.value = nextFiles;
      selectedImportPaths.value = selectedImportPaths.value.filter(path => path !== item.path);
      return true;
    } catch (error) {
      const text = reportError(error, "KNOWLEDGE_IMPORT_FAILED", { workspaceId: scope, path: item.path, nodeId: parentId });
      if (isCurrent(epoch, scope) && requestEpoch === importEpoch) {
        importSubmitError.value = `已导入 ${importedCount} 个文档；${item.path} 导入失败，后续文档尚未提交。${text}`;
        try { await refreshSnapshot(); }
        catch (refreshError) {
          const refreshText = reportError(refreshError, "KNOWLEDGE_IMPORT_REFRESH_FAILED", { workspaceId: scope, nodeId: parentId });
          if (isCurrent(epoch, scope) && requestEpoch === importEpoch) importSubmitError.value += ` 刷新知识状态失败：${refreshText}`;
        }
      }
      return false;
    }
  };
  try {
    // 目录优先，确保同时勾选目录内文件时沿用目录层级而不是被单文件平铺导入。
    for (const directory of directories) {
      if (!isCurrent(epoch, scope) || requestEpoch !== importEpoch) return;
      let listing = false;
      try {
        for await (const item of iterateImportDirectory(directory, scope, epoch, requestEpoch, requestContext)) {
          if (processed.has(item.path)) continue;
          processed.add(item.path);
          if (!await submitImport(item)) return;
        }
      } catch (error) {
        const text = reportError(error, "KNOWLEDGE_IMPORT_LIST_FAILED", { workspaceId: scope, directory: directory.path });
        if (isCurrent(epoch, scope) && requestEpoch === importEpoch) {
          importSubmitError.value = `已导入 ${importedCount} 个文档；读取目录 ${directory.path} 失败，后续文档尚未提交。${text}`;
          listing = true;
        }
      }
      if (listing) { await refreshSnapshot(); return; }
    }
    for (const item of items) {
      if (processed.has(item.path)) continue;
      processed.add(item.path);
      if (!await submitImport(item)) return;
    }
    if (!isCurrent(epoch, scope)) return;
    if (importedCount) message.success(`已导入 ${importedCount} 个文档到规格知识库`);
    else message.info("所选目录没有可导入的文档");
    selectedImportPaths.value = []; selectedImportFiles.value = {}; selectedImportDirectories.value = []; importProgress.value = ""; importOpen.value = false;
  } catch (error) {
    const text = reportError(error, "KNOWLEDGE_IMPORT_REFRESH_FAILED", { workspaceId: scope, nodeId: parentId });
    if (isCurrent(epoch, scope) && requestEpoch === importEpoch) importSubmitError.value = `${importSubmitError.value ?? ""} 刷新知识状态失败：${text}`;
  } finally { if (isCurrent(epoch, scope)) busy.value = false; importProgress.value = ""; }
}
/** Office/PDF 原文变化后重新提取，无变化时后端幂等返回当前版本。 */
const BINARY_DOCUMENT_SOURCE = /\.(?:doc|docx|xls|xlsx|ppt|pptx|pdf)$/i;
function isBinaryDocumentSource(source: { path?: string }): boolean {
  return Boolean(source.path && BINARY_DOCUMENT_SOURCE.test(source.path));
}
/** 来源类型标签与附加元信息只展示已有事实，不额外读取项目文件。 */
function sourceTypeLabel(source: KnowledgeAssetSource): string {
  if (source.kind === "requirement") return "用户要求";
  if (source.kind === "code") return "代码";
  return isBinaryDocumentSource(source) ? "原始文档" : "文档";
}
function sourceShortHash(hash?: string): string {
  return hash ? `${hash.slice(0, 12)}…` : "";
}
function sourceFreshnessLabel(path?: string): string | null {
  if (!path) return null;
  const state = detail.value?.freshness.find(item => item.path === path)?.state;
  if (!state) return null;
  return state === "unchanged" ? "未变化" : state === "changed" ? "已变化，重新提取可更新" : "原文缺失";
}
const previewTextStats = computed(() => {
  const content = previewDocument.value?.content ?? "";
  return { chars: content.length, lines: content ? content.split("\n").length : 0 };
});
const previewRevisionTime = computed(() => previewDocument.value ? dayjs(previewDocument.value.revision.createdAt).format("YYYY-MM-DD HH:mm:ss") : "");
async function reextractImportedDocument(source: { path?: string }): Promise<void> {
  const current = node.value, path = source.path;
  if (!current || !path || !canWrite.value || busy.value || updatesBusy.value) return;
  const category = current.category ?? ancestors(current)[0]?.category;
  if (!category) return;
  const scope = workspaceId.value, epoch = scopeEpoch;
  busy.value = true;
  try {
    const imported = unwrap(await requestKnowledgeAsset(ctx(), "import.document", {
      workspaceId: scope, path, parentId: current.parentId, treeHash: snapshot.value?.treeHash ?? null, category,
      ...(current.appliesTo === undefined ? {} : { appliesTo: current.appliesTo }),
    }, { method: "POST" }));
    if (!isCurrent(epoch, scope)) return;
    snapshot.value = imported;
    message.success("已重新提取原文");
    await readNode(current.id);
  } catch (error) {
    if (isCurrent(epoch, scope)) errorText.value = reportError(error, "KNOWLEDGE_DOCUMENT_REEXTRACT_FAILED", { workspaceId: scope, path, nodeId: current.id });
  } finally { if (isCurrent(epoch, scope)) busy.value = false; }
}
/** 上传复用现有文件权限和审计入口，上传后由用户选择分类并确认引用。 */
async function uploadKnowledgeDocument(file: File, overwrite = false): Promise<boolean> {
  if (!canWrite.value || busy.value || importLoading.value || importError.value) return false;
  if (!/\.(md|mdx|txt|rst|adoc|doc|docx|xls|xlsx|ppt|pptx|pdf)$/i.test(file.name)) { message.error("请上传 Markdown、TXT、RST、AsciiDoc、Word、Excel、PPT 或 PDF 文档。"); return false; }
  const scope = workspaceId.value, epoch = scopeEpoch, targetDir = importDirectory.value || null;
  busy.value = true; importSubmitError.value = null;
  try {
    const result = await uploadWorkspaceFile(ctx(), { workspaceId: scope, targetDir, file, overwrite });
    if (!result.ok) throw createApiResultError(result);
    if (!isCurrent(epoch, scope)) return false;
    busy.value = false;
    const uploadedPath = result.path.replace(/\\/g, "/").replace(/^\/+/u, "");
    await openImport(targetDir ?? "");
    if (isCurrent(epoch, scope) && !importError.value) {
      const uploaded = importItems.value.find(item => item.path === uploadedPath);
      if (uploaded) { setImportSelection([uploaded], true); message.success("原文件已上传并已选中，请确认导入"); }
      else message.success("原文件已上传，请确认分类并导入");
    } else if (isCurrent(epoch, scope)) importSubmitError.value = "原文件已上传，但来源目录读取失败，请重试读取目录后再确认导入。";
  } catch (error) {
    if (isCurrent(epoch, scope) && !overwrite && isApiResultError(error) && error.code === "FILE_ALREADY_EXISTS") {
      busy.value = false; uploadConfirmPending.value = true;
      Modal.confirm({
        title: "文件已存在",
        content: `目标目录已存在同名文件「${file.name}」，是否覆盖原文件并继续导入？`,
        okText: "覆盖并继续",
        cancelText: "取消",
        onCancel: () => { uploadConfirmPending.value = false; },
        onOk: async () => {
          uploadConfirmPending.value = false;
          if (!isCurrent(epoch, scope)) return;
          await uploadKnowledgeDocument(file, true);
        },
      });
      return false;
    }
    if (isCurrent(epoch, scope)) importSubmitError.value = reportError(error, "KNOWLEDGE_DOCUMENT_UPLOAD_FAILED", { workspaceId: scope, path: file.name });
  } finally { if (isCurrent(epoch, scope)) busy.value = false; }
  return false;
}
/** 上传回调固定单参数，忽略 Upload 传入的 fileList，避免被误当作覆盖开关。 */
function beforeUploadKnowledgeDocument(file: File): Promise<boolean> {
  return uploadKnowledgeDocument(file);
}
/** 清空目录多选，恢复整个项目范围。 */
function clearCheckedIds(): void {
  if (!checkedIds.value.length) return;
  checkedIds.value = [];
  selectionResetKey.value += 1;
}
function openMobilePanel(panel: "tree" | "assistant"): void {
  if (panel === "tree") { treeOpen.value = !treeOpen.value; assistantOpen.value = false; }
  else { assistantOpen.value = !assistantOpen.value; treeOpen.value = false; }
}
watch(threadRunning, running => {
  if (running) poll();
  if (assistantThreadId.value) void refreshRuns();
});
watch(requestedThreadId, id => {
  if (!id || id === assistantThreadId.value) return;
  if (shouldDeferRouteThread()) pendingRouteThreadId = id;
  else void connectRequestedConversation(id);
});
watch([selectedId, overviewOpen, viewTab, assistantOpen, updatesTarget, selectedChangeId], persistPageState);
watch(requestedExecutionThreadId, id => {
  if (!snapshot.value) return;
  if (!id) { closeExecutionSession(); return; }
  const info = executionSessionInfo(taskList.value, id);
  void openExecutionSession(id, info?.title ?? "规格执行", info?.kind ?? "知识工作会话");
});
/** 会话页的文档入口显式定位节点，同页跳转也沿用编辑离开检查。 */
watch(() => route.query.nodeId, id => {
  if (route.name === "project-knowledge" && typeof id === "string" && id !== selectedId.value && snapshot.value?.tree.nodes.some(node => node.id === id && !node.archived)) void selectNode(id, true);
});
/** 切文件或候选时取消显式会话固定，保留各线程自己的输入草稿。 */
watch([readingNodeId, () => updatePreview.value?.runId, () => updatePreview.value?.revisionId], () => {
  if (!loading.value && !requestedExecutionThreadId.value) executionSession.value = null;
  if (!requestedThreadId.value) showProjectConversation.value = false;
}, { flush: "sync" });
/** 候选范围改变时立即清除旧预览身份，等待子组件报告实际选中的版本。 */
watch([showUpdates, updatesScopeNodeId, readingNodeId], () => { updatePreview.value = null; }, { flush: "sync" });
watch([() => displayedExecutionSession.value?.threadId, assistantOpen, fileConversationMode], () => { void hydrateExecutionSession(); }, { flush: "sync" });
watch(() => [route.query.view, route.query.changeId], ([view, changeId], previous) => {
  if (typeof changeId === "string") { selectedChangeId.value = changeId; updatesTarget.value = { scopeNodeId: null, changeId }; }
  else if (view === "results" || view === "approvals") { selectedChangeId.value = null; updatesTarget.value = { scopeNodeId: null }; }
  else if (view === "assets" || view === "overview") {
    closeExecutionSession(); updatesTarget.value = null; selectedChangeId.value = null;
    suppressAutoPreview.value = readingNodeId.value; overviewOpen.value = view === "overview";
  } else if (previous?.some(value => value != null)) closeUpdates();
});
onBeforeRouteLeave(() => guardEdits());
/** 采用完成时只允许本次内部文件定位通过，其他导航继续等待子组件解锁。 */
onBeforeRouteUpdate((next, previous) => {
  if (approvalRouteNodeId.value) {
    const query = { ...previous.query }; delete query.changeId; delete query.view;
    if (previous.query.nodeId) query.nodeId = approvalRouteNodeId.value;
    if (next.fullPath === router.resolve({ name: "project-knowledge", query }).fullPath) return true;
  }
  return next.fullPath !== previous.fullPath ? guardEdits() : true;
});
/** 首次进入与迟到目录共用左树选择；后台状态不抢占已打开的文件或审批。 */
watch([visibleTreeNodes, snapshotStatesReady, resultsLoading, loading], () => {
  if (loading.value || updatesTarget.value || updatesBusy.value || editing.value || overviewOpen.value) return;
  if (!selectedId.value && selectedNodeIntent.value && nodeMap.value.has(selectedNodeIntent.value)) { void selectNode(selectedNodeIntent.value, true); return; }
  if (!snapshotStatesReady.value || resultsLoading.value || selectedNode.value && selectedNode.value.contentMode !== "directory") return;
  const target = preferredDocument(selectedId.value);
  if (target) void selectNode(target.id, true);
  else if (!selectedId.value && visibleTreeNodes.value[0]) void selectNode(visibleTreeNodes.value[0].id, true);
});

// 工作区/Server 变化才需要重载整页；账号摘要在握手后补齐时不应再次清空左树。
// 若首个请求早于账号会话完成而失败，再由 userId 变化触发一次重试。
/** 存储损坏必须阻止按其他模型执行，用户重新保存后才能继续。 */
watch(workspaceId, id => {
  buildPrefs.value = null; buildPrefsError.value = null;
  try { buildPrefs.value = readKnowledgeBuildPrefs(id); }
  catch (error) { buildPrefsError.value = reportError(error, "KNOWLEDGE_BUILD_PREFS_READ_FAILED"); }
}, { immediate: true });
watch(() => [workspaceId.value, desktopWorkspace.value ? "desktop" : config.serverWsOrigin, desktopWorkspace.value], load, { immediate: true });
watch(conversationActorId, (next, previous) => {
  if (next === previous) return;
  // 账号或权限身份变化后不再保留旧账号的目录与正文。
  clearKnowledgePageCache();
  if (!snapshot.value || previous !== undefined) void load();
});
/** 状态补齐后的快照才写入缓存，避免恢复时因缺少状态再次显示加载态。 */
watch(snapshot, value => {
  if (!value || !snapshotStatesReady.value) return;
  rememberKnowledgeSnapshot(knowledgeCacheScopeKey(), value);
});
/** 当前正文、版本和复检报告随详情变化写入缓存；只接受与选中节点一致的详情。 */
watch([detail, previewDocument, previewRevisionId, nodeReports, selectedId], () => {
  const id = selectedId.value;
  if (!id || !detail.value || detail.value.node.id !== id) return;
  rememberKnowledgeNode(knowledgeNodeCacheKey(id), {
    detail: detail.value, previewDocument: previewDocument.value, previewRevisionId: previewRevisionId.value,
    reports: [...nodeReports.value],
  });
});
onBeforeUnmount(() => { scopeEpoch += 1; nodeEpoch += 1; readController?.abort(); searchController?.abort(); stopPoll(); if (snapshotStatesTimer) clearTimeout(snapshotStatesTimer); narrowQuery?.removeEventListener("change", syncViewport); });
</script>

<template>
  <div class="knowledge-page">
    <header class="page-header">
      <div class="page-nav">
        <strong>规格库</strong>
        <a-button title="规格库的价值、原则与使用方法" type="text" shape="circle" aria-label="规格库说明" @click="policyOpen = true"><template #icon><QuestionCircleOutlined /></template></a-button>
      </div>
      <div class="knowledge-search" role="search" data-testid="knowledge-search">
        <a-input-search v-model:value="searchQuery" size="middle" placeholder="搜索规格与知识" :loading="searchLoading" @search="runKnowledgeSearch" />
      </div>
      <div class="header-actions">
        <a-tag v-if="snapshot && !canWrite">只读</a-tag>
        <a-tag v-if="checkedIds.length" closable class="selection-tag" @close="clearCheckedIds">已选 {{ checkedIds.length }} 项</a-tag>
        <a-button v-if="checkedIds.length" :title="`所选 ${checkedIds.length} 项及其后代：整理精简规格并自动检查，完成后由你确认应用。`" type="primary" :size="narrowScreen ? 'small' : 'middle'" :loading="buildStarting" :disabled="quickGenerateDisabled" @click="openQuickGenerate">{{ checkedIds.length ? `更新所选（${checkedIds.length}）` : '更新项目规格' }}</a-button>
        <a-dropdown :trigger="['click']"><a-button :size="narrowScreen ? 'small' : 'middle'" type="text" shape="circle" aria-label="规格库更多操作"><template #icon><EllipsisOutlined /></template></a-button><template #overlay><a-menu><a-menu-item @click="changeHistoryOpen = true">修改记录</a-menu-item><a-sub-menu key="advanced" title="高级维护"><a-menu-item :disabled="!canWrite || !nodeCount" @click="updateSettingsOpen = true">定时更新</a-menu-item><a-menu-item :disabled="!canWrite || busy || updatesBusy || !nodeCount" @click="openReview()">{{ checkedIds.length ? `复检所选 · ${checkedIds.length}项` : '复检全项目' }}</a-menu-item></a-sub-menu></a-menu></template></a-dropdown>
      </div>
    </header>
    <nav class="mobile-panels" aria-label="规格库面板"><button type="button" aria-label="规格库目录" :aria-expanded="treeOpen" @click="openMobilePanel('tree')">{{ treeTitle }} <span>{{ visibleTreeCount }}</span></button><button v-if="!libraryNoAssistant" type="button" aria-label="会话面板" :aria-expanded="assistantOpen" @click="openMobilePanel('assistant')">✦ 会话面板 <span v-if="threadRunning || activeRun?.active" class="working-indicator" /></button></nav>
    <div v-if="errorText && errorDiagnostics?.code !== 'CLIENT_OFFLINE'" class="page-error" role="alert">
      <div class="page-error-content">
        <span>{{ errorText }}</span>
        <div v-if="errorDiagnostics" class="page-error-diagnostics">
          <span v-if="errorDiagnostics.requestId">请求 ID：{{ errorDiagnostics.requestId }}</span>
          <span v-if="errorDiagnostics.operation">操作：{{ errorDiagnostics.operation }}</span>
          <span v-if="errorDiagnostics.rootCause">Client 根因：{{ errorDiagnostics.rootCause }}</span>
          <a-button size="small" type="text" @click="copyErrorDiagnostics">复制诊断</a-button>
        </div>
      </div>
      <a-button v-if="pendingBuild" size="small" :disabled="busy || buildStarting" @click="resetPendingGeneration('build')">放弃本次恢复</a-button>
      <a-button v-if="pendingBuild" size="small" :disabled="busy || buildStarting || !canWrite" @click="startBuild()">恢复生成</a-button>
      <a-button size="small" type="text" @click="dismissError">关闭</a-button>
    </div>
    <section v-if="searchVisible" class="search-results-popover" aria-label="规格库搜索结果" data-testid="knowledge-search-results" @mousedown.stop>
      <div class="search-results-heading"><strong>{{ searchQuery ? `搜索“${searchQuery}”` : '规格库搜索' }}</strong><span>全部规格与文档</span><button type="button" class="search-results-close" @click.stop="closeSearchResults">关闭</button></div>
      <p v-if="searchError" class="search-results-error">{{ searchError }}</p>
      <a-spin v-else-if="searchLoading" size="small" />
      <a-empty v-else-if="!searchResults.length" :image="null" description="没有找到匹配的规格或文档" />
      <template v-else>
        <button v-for="item in searchResults" :key="`${item.nodeId}:${item.chunkId ?? ''}`" type="button" class="search-result" :disabled="busy || updatesBusy" @click="openSearchResult(item)">
          <span class="search-result-main"><strong>{{ item.title }}</strong><small>{{ item.excerpt || '暂无摘要' }}</small><small v-if="item.startLine">{{ item.path }} · {{ item.heading }} · 第 {{ item.startLine }}–{{ item.endLine }} 行</small></span>
          <span class="search-result-meta">{{ item.matchMode === 'hybrid' ? '关键词 + 语义' : item.matchMode === 'keyword' ? '关键词' : '语义' }} · {{ item.score.toFixed(2) }}</span>
        </button>
      </template>
    </section>
    <div ref="layoutElement" class="layout" :class="{ 'assistant-collapsed': !assistantOpen, 'layout--resizing': assistantPreviewWidth !== null || treePreviewWidth !== null, 'layout--no-assistant': libraryNoAssistant }" :style="[treeLayoutStyle, assistantLayoutStyle]">
      <button v-if="narrowScreen && (treeOpen || !libraryNoAssistant && assistantOpen)" type="button" class="panel-backdrop" aria-label="关闭侧面板" @click="treeOpen = false; assistantOpen = false" />
      <aside ref="treeElement" class="tree" :class="{ open: treeOpen }" aria-label="规格库目录" data-testid="knowledge-tree">
        <div class="tree-head">
          <div class="panel-heading">
            <h2 :title="`${treeTitle} · ${visibleTreeCount} 个节点`">{{ treeTitle }} <small class="node-count">{{ visibleTreeCount }} 个节点</small></h2>
            <a-button v-if="!importableDirectoryIds.length" size="small" type="text" :disabled="!canWrite || busy || updatesBusy" @click="openImport(importDirectory, false, null)">导入文档</a-button>
          </div>
        </div>
        <a-button class="overview-link" type="text" :aria-pressed="overviewOpen" :disabled="busy || updatesBusy" @click="openOverview">概览</a-button>
        <a-button class="overview-link" type="text" :aria-pressed="showUpdates && !updatesScopeNodeId" :disabled="busy || updatesBusy" @click="openUpdates(null)">待确认更新<span v-if="visibleWorkTree.targetCount" class="overview-link__count" :title="`${visibleWorkTree.targetCount} 项待确认更新`">{{ visibleWorkTree.targetCount }}</span></a-button>
        <a-skeleton v-if="treeLoading" active :paragraph="{ rows: 7 }" />
        <KnowledgeAssetTree v-else :nodes="displayTreeNodes" :states="snapshot?.states ?? []" :selected-id="selectedId" :workspace-key="treeStorageKey()" :legacy-workspace-key="conversationStorageKey()" :can-write="canWrite && !busy && !updatesBusy" :busy="busy || updatesBusy" :counts="visibleWorkTree.documentCounts" :structure-counts="visibleWorkTree.structureCounts" :generating-counts="visibleWorkTree.generatingCounts" :importable-ids="importableDirectoryIds" :editable-ids="editableDocumentIds" :deletable-ids="deletableNodeIds" :new-node-ids="visibleWorkTree.newIds" :read-only-ids="[...legacyArchitectureIds]" :no-generate-ids="noAiDirectoryIds" :no-select-ids="productNodeIds" :empty-text="treeEmptyText" :selection-reset-key="selectionResetKey" @select="selectTreeNode" @checked-change="checkedIds = $event" @import="openImportForDirectory" @edit="editDocumentFromTree" @delete="deleteNodeById" @generate="startBuild([$event])" @review="reviewTreeNode" @updates="openUpdates($event)" />
        <footer aria-label="规格库统计"><a-button v-if="snapshotStatesError" type="text" size="small" :disabled="resultsLoading || Boolean(activeRun?.active)" :title="snapshotStatesError" @click="refreshSnapshotStates(workspaceId, scopeEpoch, snapshot?.treeHash ?? null)">状态读取失败，重试</a-button><a-spin v-else-if="snapshot && !snapshotStatesReady" size="small" /><template v-else><span title="已确认采用的规格正文或引用资料"><i class="legend-dot ready" />已生效 {{ readyCount }}</span><span title="内置默认规格或其他规格尚未补充正文，可按需初始化"><i class="legend-dot" />待补充规格 {{ emptyCount }}</span><span v-if="visibleWorkTree.generatingCount" title="正在生成或复检的文档"><i class="legend-dot generating" />生成中 {{ visibleWorkTree.generatingCount }}</span><span title="有候选更新等待确认采用"><i class="legend-dot draft" />待确认更新 {{ draftCount }}</span></template></footer>
        <DesktopPanelResizeHandle
          v-if="!narrowScreen"
          :value="treeEffectiveWidth"
          :min="treeMinWidth"
          :max="treeMaxWidth"
          aria-label="调整规格库目录宽度"
          data-testid="knowledge-tree-resize-handle"
          @resize-start="startTreeResize"
          @resize-preview="treePreviewWidth = $event"
          @resize-commit="commitTreeResize"
          @resize-cancel="cancelTreeResize"
        />
      </aside>

      <main class="main">
        <div v-if="completedResultRun && (!showUpdates || updatesScopeNodeId)" class="updates-summary result-ready" role="status">
          <span>本次规则更新已完成，等待你确认应用（{{ completedResultCount }} 项）</span>
          <a-button size="small" type="primary" :disabled="busy || updatesBusy" @click="openCompletedResult">查看并应用</a-button>
        </div>
        <div v-if="!overviewOpen" class="workspace-tabs-bar">
          <div class="workspace-tabs" role="tablist" aria-label="知识库工作区" @keydown="moveTabFocus">
            <button v-if="node && (!showUpdates || updatesScopeNodeId)" id="knowledge-document-tab-node" type="button" role="tab" aria-controls="knowledge-document-view-panel" :aria-selected="!showUpdates && viewTab === 'node'" :tabindex="!showUpdates && viewTab === 'node' ? 0 : -1" :class="{ active: !showUpdates && viewTab === 'node' }" @click="setContentView('node')">正文</button>
            <button id="knowledge-updates-tab" type="button" role="tab" aria-controls="knowledge-workspace-panel" :aria-selected="showUpdates && candidateView !== 'report'" :tabindex="showUpdates && candidateView !== 'report' ? 0 : -1" :class="{ active: showUpdates && candidateView !== 'report' }" @click="setWorkspaceView('diff')">变更</button>
            <button v-if="(showUpdates || (node && knowledgeNodeHasBody(node))) && !isLegacyArchitecture(node) && !isProductNode(node)" id="knowledge-review-tab" type="button" role="tab" aria-controls="knowledge-workspace-panel" :aria-selected="showUpdates ? candidateView === 'report' : viewTab === 'review'" :tabindex="(showUpdates ? candidateView === 'report' : viewTab === 'review') ? 0 : -1" :class="{ active: showUpdates ? candidateView === 'report' : viewTab === 'review' }" @click="setWorkspaceView('report')">复检报告</button>
            <button v-if="node && (!showUpdates || updatesScopeNodeId)" id="knowledge-document-tab-sources" type="button" role="tab" aria-controls="knowledge-document-view-panel" :aria-selected="!showUpdates && viewTab === 'sources'" :tabindex="!showUpdates && viewTab === 'sources' ? 0 : -1" :class="{ active: !showUpdates && viewTab === 'sources' }" @click="setContentView('sources')">来源依据</button>
          </div>
          <div v-if="node && (!showUpdates || updatesScopeNodeId)" class="workspace-tabs__actions">
            <a-tag v-if="statusLabel" :color="statusColor">{{ statusLabel }}</a-tag>
            <template v-if="!showUpdates && viewTab === 'node' && (documentText || editing) && node.contentMode !== 'reference' && editing">
              <a-button size="small" @click="editing = false; editContent = documentText">取消</a-button>
              <a-button size="small" type="primary" :loading="busy" :disabled="!canWrite" @click="saveManual">保存</a-button>
            </template>
          </div>
        </div>
        <div id="knowledge-workspace-panel" class="workspace-panel" role="tabpanel" :aria-labelledby="(showUpdates ? candidateView === 'report' : viewTab === 'review') ? 'knowledge-review-tab' : showUpdates ? 'knowledge-updates-tab' : undefined">
        <div v-if="summaryRun && ((!selectedId && !showUpdates && !readingPending) || summaryRun.active || (summaryUnfinished && !readingNodeId) || summaryRun.id === maintenanceRunId || summaryRun.adoptions?.some(receipt => !receipt.completed && !receipt.cancelled))" class="task-summary" role="status">
          <div><strong>{{ summaryRun.active ? '文档生成中' : summaryRun.id === maintenanceRunId ? '内容已采用，维护设置尚未保存' : summaryRun.adoptions?.some(receipt => !receipt.completed && !receipt.cancelled) ? '有未完成采用，需恢复或终止' : '文档生成需要处理' }}</strong><span>{{ summaryIssue ?? (summaryRun.mode === 'conversation' ? `已交付 ${summaryRun.items.filter(item => item.status === 'completed').length} 份文档` : `已保存 ${summaryRun.items.filter(item => item.status === 'completed').length} / ${summaryRun.items.length} 篇`) }}</span></div>
          <a-button v-if="summaryRun.id === maintenanceRunId || summaryRun.adoptions?.some(receipt => !receipt.completed && !receipt.cancelled)" size="small" :disabled="busy || updatesBusy" @click="openRecovery(summaryRun)">恢复未完成操作</a-button>
          <template v-else-if="summaryUnfinished">
            <a-button size="small" type="primary" :disabled="!canWrite || busy || updatesBusy || threadRunning" @click="resumeGeneration(summaryRun)">继续处理全部未完成项</a-button>
            <a-dropdown v-if="summaryAdjustable || summaryFailed" :trigger="['click']">
              <a-button size="small" aria-label="任务操作">任务操作</a-button>
              <template #overlay><a-menu>
                <a-menu-item v-if="summaryAdjustable" :disabled="!canWrite || busy || updatesBusy || threadRunning" @click="reviseBatch(summaryRun)">调整未完成项要求</a-menu-item>
                <a-menu-item v-if="summaryFailed" :disabled="!canWrite || busy || updatesBusy || threadRunning" @click="resumeGeneration(summaryRun, true)">只重试失败项</a-menu-item>
              </a-menu></template>
            </a-dropdown>
          </template>
          <a-button v-if="summaryRun.active" size="small" :disabled="busy || !canWrite" @click="stopGeneration(summaryRun)">停止</a-button>
        </div>
        <div v-if="visibleWorkTree.targetCount && !selectedId && !showUpdates && !readingPending" class="updates-summary"><span>{{ visibleWorkTree.documentCount }} 篇文档有待确认更新<span v-if="visibleWorkTree.structureCount">，另含 {{ visibleWorkTree.structureCount }} 项结构调整</span></span></div>
        <div class="reading-layout">
          <section class="reading-document">
        <!-- 采用至结果定位完成前持续加载，保留组件执行请求和失败恢复。 -->
        <div v-if="showUpdates && updatesBusy" class="node-loading" role="status" aria-live="polite" aria-busy="true"><a-spin aria-hidden="true" /><span>加载中</span></div>
        <KnowledgeUpdates v-if="showUpdates" v-show="!updatesBusy" :workspace-id="workspaceId" :context="ctx()" :nodes="visibleTreeNodes" :formal-nodes="snapshot?.tree.nodes ?? []" :runs="taskList" :updates="visibleWorkTree.updates" :index-loading="resultsLoading" :index-error="resultsLoadError" :scope-node-id="updatesScopeNodeId" :change-id="updatesTarget?.changeId" :focus-id="updatesTarget?.focusId" :focus-run-id="updatesTarget?.focusRunId" v-model:view="candidateView" :recovery-run-id="updatesTarget?.recoveryRunId" :recheck-sources="recheckChangeSources" :retry-index="retryUpdatesIndex" :after-apply="afterApply" @stop-run="stopGeneration($event)" @focus="rememberUpdateFocus" @preview="updatePreview = $event" :can-write="canWrite" :actions-busy="busy || threadRunning || executionThreadRunning || Boolean(pendingBatch)" @recheck="recheckKnowledgeChange" @review="openReview([$event], false)" @resume-review="resumeCandidateReview" @repair="repairReport" @repair-issue="repairIssue" @return-to-generation="returnToGeneration" @close="closeUpdates" @changed="updatesChanged" @open-file="openWorkspaceFile" @busy="handleUpdatesBusy" @error="(cause, context) => errorText = reportError(cause, 'KNOWLEDGE_UPDATES_FAILED', context)" />
        <KnowledgeOverview v-else-if="overviewOpen" :snapshot="snapshot" :runs="taskList" :changes="pendingChangeNodes" :loading="loading || Boolean(snapshot && !snapshotStatesReady && !snapshotStatesError)" :state-error="snapshotStatesError" :run-error="resultsLoadError" :can-write="canWrite" :busy="busy || updatesBusy || buildStarting || binding || conversationLoading || taskList.some(run => run.active)" :selected-count="checkedIds.length" @improve="openQuickGenerate" @discuss="openSpecificationConversation" @updates="openUpdates(null)" @import="openImport()" @select="selectTreeNode" @retry="retryOverview" @policy="policyOpen = true" />
        <!-- 尚未确定正式正文或候选预览时保持加载，避免先渲染普通正文页。 -->
        <div v-else-if="documentReadError" class="empty" role="alert"><h3>文档读取失败</h3><p>{{ documentReadError.message }}</p><a-button :disabled="busy || updatesBusy" @click="retryReadDocument">重新读取文档</a-button></div>
        <div v-else-if="readingPending" class="node-loading" role="status" aria-live="polite" aria-busy="true"><a-spin aria-hidden="true" /><span>加载中</span></div>
        <div v-else-if="snapshotStatesError && !snapshotStatesReady && (!node || node.contentMode === 'directory')" class="empty" role="alert"><h3>知识状态读取失败</h3><p>{{ snapshotStatesError }}</p><a-button :disabled="resultsLoading || Boolean(activeRun?.active)" @click="refreshSnapshotStates(workspaceId, scopeEpoch, snapshot?.treeHash ?? null)">重新读取状态</a-button></div>
        <template v-else-if="node">
          <div id="knowledge-document-view-panel" :role="viewTab === 'review' ? undefined : 'tabpanel'" :aria-labelledby="viewTab === 'review' ? undefined : `knowledge-document-tab-${viewTab}`" class="content" :class="{ 'editing-content': editing && viewTab === 'node', 'document-loading': documentLoading }">
            <div v-if="documentLoading" class="node-loading" role="status" aria-live="polite" aria-busy="true"><a-spin aria-hidden="true" /><span>加载中</span></div>
            <template v-else>
            <p v-if="viewTab === 'node' && node.summary && !editing && !isProductNode(node) && !isLegacyArchitecture(node)" class="node-summary">{{ node.summary }}</p>
            <div v-if="previewIsDraft && !currentUpdatesCount" class="revision-bar">
              <span v-if="previewDocument">待采用 · {{ dayjs(previewDocument.revision.createdAt).format('YYYY-MM-DD HH:mm:ss') }}</span>
              <span class="revision-review-status">{{ previewReviewStatus }}</span>
              <a-button v-if="previewIsDraft" size="small" :disabled="!canWrite || busy || revisionLoading || reportsLoading" @click="adopt(previewRevisionId!)">采用此版本</a-button>
            </div>
            <div v-if="viewTab === 'node' && node.contentMode === 'directory'" class="empty node-empty"><h3>{{ isProductNode(node) ? '还没有项目知识库资料' : isSpecificationNode(node) ? '此目录暂无规格' : '此目录暂无内容' }}</h3><p>{{ isLegacyArchitecture(node) ? '架构说明已并入项目知识库，仅支持阅读、检索和手工编辑。' : isProductNode(node) ? '导入本地文档或选择项目内已有文件，保留原文并支持检索引用。' : node.id === RULES_ROOT_ID ? '从项目代码和资料中整理本目录的规格。' : isSpecificationNode(node) ? '从项目代码和资料中整理此目录的规格。' : '从项目代码和文档中整理此目录的规格与知识。' }}</p><a-button v-if="isProductNode(node)" type="primary" :disabled="!canWrite || busy || !snapshotStatesReady" @click="openImportForNode(node)">导入文档</a-button><a-button v-else-if="node.id === RULES_ROOT_ID" type="primary" :loading="buildStarting" :disabled="quickGenerateDisabled" @click="openQuickGenerate">{{ checkedIds.length ? `更新所选（${checkedIds.length}）` : '更新项目规格' }}</a-button><a-button v-else-if="!isLegacyArchitecture(node)" :type="isSpecificationNode(node) ? 'primary' : undefined" :disabled="!canWrite || busy || !snapshotStatesReady" @click="startBuild([node.id])">{{ isSpecificationNode(node) ? '生成此目录规格' : '生成此目录知识' }}</a-button></div>
            <div v-else-if="viewTab === 'node' && (documentText || detail?.reference || editing)" class="document" :class="{ 'document-editing': editing }">
              <div v-if="node.contentMode === 'reference'" class="reference-status"><strong>实时引用 · {{ detail?.reference?.state === 'changed' ? '原文已变化' : '原文未变化' }}</strong><a-button type="link" size="small" @click="openWorkspaceFile(node.reference!.path)">打开原文</a-button><code>{{ node.reference?.path }}</code><span>读取时间：{{ referenceReadAt }}</span><a-button size="small" :loading="nodeLoading" @click="readNode(node.id)">重新读取原文</a-button></div>
              <div v-if="searchLocation && !editing" ref="searchLocationElement" class="search-location" :class="{ 'search-location--warning': searchLocation.warning }" :role="searchLocation.warning ? 'alert' : 'status'" data-testid="knowledge-search-location">
                <ExclamationCircleFilled v-if="searchLocation.warning" class="search-location__icon" aria-hidden="true" />
                <SearchOutlined v-else class="search-location__icon" aria-hidden="true" />
                <div class="search-location__body">
                  <div class="search-location__title">{{ searchLocation.warning || `命中章节：${searchLocation.hit.heading || node.title} · 第 ${searchLocation.hit.startLine}–${searchLocation.hit.endLine} 行` }}</div>
                  <code class="search-location__path">{{ searchLocation.hit.path }}</code>
                  <pre v-if="!searchLocation.warning" class="search-hit-preview">{{ searchLocation.content }}</pre>
                </div>
              </div>
              <a-textarea v-if="editing" v-model:value="editContent" class="document-editor" :rows="1" :auto-size="false" aria-label="知识正文" />
              <MarkdownContent v-else :text="documentText" :workspace-id="workspaceId" :resource-file-path="detail?.reference?.path" @open-workspace-file="openWorkspaceFile" />
            </div>
            <div v-else-if="viewTab === 'node' && !nodeLoading && !revisionLoading" class="empty node-empty">
              <span class="empty-symbol" aria-hidden="true">▤</span>
              <h3>{{ currentUpdatesCount ? '已有待确认变更' : node.contentMode === 'reference' ? '实时原文不可用' : isProductNode(node) ? '这份资料还没有内容' : isSpecificationNode(node) ? '这份规格还没有补充' : '这份知识还没有内容' }}</h3>
              <p v-if="!currentUpdatesCount">{{ node.contentMode === 'reference' ? '原文读取失败，请检查错误信息后重试。' : isProductNode(node) ? '请导入或上传资料后查看内容。' : isSpecificationNode(node) ? (DEFAULT_DOCUMENT_IDS.has(node.id) && !LEGACY_DEFAULT_DOCUMENT_IDS.has(node.id) ? '内置规格模板，可按需从项目代码和资料生成；没有依据的规则保持空白。' : '从项目代码和资料中整理这份规格；没有依据的规则保持空白。') : '生成前会先判断内容价值，已有资料足够时直接引用。' }}</p>
              <div v-if="currentUpdatesCount" class="quick-actions"><a-button @click="setWorkspaceView('diff')">查看变更</a-button></div>
              <div v-else-if="node.contentMode === 'reference'" class="quick-actions"><a-button @click="readNode(node.id)">重新读取</a-button></div>
              <div v-else-if="!isLegacyArchitecture(node) && !isProductNode(node)" class="quick-actions"><a-button type="primary" :disabled="!canWrite || !snapshotStatesReady" @click="startBuild([node.id])">{{ isSpecificationNode(node) ? '生成这份规格' : '生成这份知识' }}</a-button><a-button :disabled="!canWrite || !snapshotStatesReady || !detail" @click="startEditing">手工编辑</a-button></div>
            </div>
            <template v-else-if="viewTab === 'review' && reportsReadError">
              <a-alert type="error" show-icon :message="reportsReadError" />
              <a-button size="small" @click="readReports(node.id)">重新读取报告</a-button>
            </template>
            <KnowledgeReviewReport v-else-if="viewTab === 'review'" :reports="previewReports" :loading="reportsLoading" :busy="busy || threadRunning || executionThreadRunning || Boolean(activeRun?.active || readingReviewActivity)" :restart-busy="busy || threadRunning || executionThreadRunning || Boolean(readingReviewActivity) || reportsLoading" :can-write="canWrite && Boolean(previewDocument) && !isLegacyArchitecture(node)" :can-repair="ancestors(node)[0]?.category !== 'product' && !isLegacyArchitecture(node)" :pending="Boolean(previewReviewItem && knowledgeItemNeedsReview(previewReviewItem) && previewReviewItem.review?.status === 'pending')" :failure="previewReviewItem?.reviewConfig?.enabled === false ? null : previewReviewItem?.review?.error?.message" :generation-thread-id="previewReviewItem?.executionThreadId ?? null" :generation-title="node.title"
              :resume-label="resumableReadingReview ? resumableReadingReview.item.review?.status === 'failed' ? '重试复检' : '继续复检' : undefined"
              @resume="resumableReadingReview && resumeCandidateReview({ nodeId: node.id, runId: resumableReadingReview.run.id, revisionId: previewRevisionId })"
              @review="openReview([node.id], false)" @repair="repairReport" @repair-issue="repairIssue" @return-to-generation="returnToGeneration" />
            <div v-else class="sources">
              <div v-for="(source, index) in previewDocument?.sources" :key="index" class="source">
                <div class="source-heading">
                  <span class="source-type">{{ sourceTypeLabel(source) }}</span>
                  <code v-if="source.path" :title="source.path">{{ source.path }}</code>
                  <strong v-else>{{ source.requirement || '项目要求' }}</strong>
                </div>
                <p v-if="!(source.kind === 'document' && isBinaryDocumentSource(source))">{{ source.relation }}</p>
                <dl class="source-meta">
                  <div v-if="source.kind === 'requirement' && source.requirement"><dt>要求内容</dt><dd>{{ source.requirement }}</dd></div>
                  <div v-if="source.symbol"><dt>符号</dt><dd>{{ source.symbol }}</dd></div>
                  <div v-if="source.startLine"><dt>引用位置</dt><dd>第 {{ source.startLine }}{{ source.endLine ? `–${source.endLine}` : '' }} 行</dd></div>
                  <div v-if="source.kind === 'document' && isBinaryDocumentSource(source) && previewDocument">
                    <dt>{{ previewDocument.revision.origin === 'import' ? '转换时间' : '保存时间' }}</dt><dd>{{ previewRevisionTime }}</dd>
                  </div>
                  <div v-if="source.kind === 'document' && isBinaryDocumentSource(source) && previewDocument">
                    <dt>提取文本</dt><dd>{{ previewTextStats.chars }} 字 · {{ previewTextStats.lines }} 行</dd>
                  </div>
                  <div v-if="sourceFreshnessLabel(source.path)"><dt>原文状态</dt><dd>{{ sourceFreshnessLabel(source.path) }}</dd></div>
                  <div v-if="source.contentHash"><dt>内容指纹</dt><dd :title="source.contentHash"><code>{{ sourceShortHash(source.contentHash) }}</code></dd></div>
                </dl>
                <a-button v-if="isBinaryDocumentSource(source)" size="small" :loading="busy" :disabled="!canWrite" @click="reextractImportedDocument(source)">重新提取原文</a-button>
              </div>
              <div v-if="!previewDocument?.sources.length" class="empty">文档生成后会在这里列出代码和文档来源。</div>
            </div>
            </template>
          </div>
        </template>
        <div v-else class="empty page-empty">
          <span class="empty-symbol" aria-hidden="true">✦</span>
          <h2>{{ selectedNode ? '此目录暂无内容' : '建立规格知识库' }}</h2>
          <p>点击“更新项目规格”整理规格及支撑文档。确认采用后，研发会话可按任务范围读取正式规格。</p>
        </div>
          </section>
        </div>
        </div>
      </main>

      <button v-if="!libraryNoAssistant && !assistantOpen" class="collapsed-rail assistant-rail" type="button" aria-label="展开会话面板" @click="assistantOpen = true">‹ AI 助手</button>
      <div v-if="!libraryNoAssistant" ref="assistantContainer" class="assistant-container" :class="{ open: assistantOpen }">
        <DesktopPanelResizeHandle
          v-if="assistantOpen && !narrowScreen"
          side="left"
          :value="assistantEffectiveWidth"
          :min="assistantMinWidth"
          :max="assistantMaxWidth"
          aria-label="调整会话面板宽度"
          data-testid="knowledge-assistant-resize-handle"
          @resize-start="startAssistantResize"
          @resize-preview="assistantPreviewWidth = $event"
          @resize-commit="commitAssistantResize"
          @resize-cancel="assistantPreviewWidth = null"
        />
      <aside class="assistant" :class="{ open: assistantOpen, 'active-conversation': fileConversationMode ? displayedExecutionSession : assistantThreadId }" aria-label="AI 规格助手" data-testid="knowledge-assistant">
        <div class="assistant-head">
          <div class="panel-heading"><div class="assistant-title"><h2 :title="fileConversationMode ? '生成、复检与修订集中在文件工作会话；切换文件自动定位对应记录。' : '项目讨论不改变已创建任务的配置。'">{{ fileConversationMode ? displayedExecutionSession ? `${displayedExecutionSession.kind} · ${displayedExecutionSession.title}` : '文件工作会话' : '✦ 规格对话' }}</h2><span v-if="bindingReady && !fileConversationMode" class="assistant-scope" :title="boundScopeTitle">{{ boundScopeTitle }}</span></div><div class="assistant-heading-actions">
            <a-button v-if="showProjectConversation && (showUpdates || node && node.contentMode !== 'directory')" size="small" @click="showProjectConversation = false">文件会话</a-button>
            <a-popover v-if="assistantThreadId && !fileConversationMode" v-model:open="sessionMenuOpen" trigger="click" placement="bottomRight" :arrow="false">
              <template #content>
                <div class="session-popover">
                  <div class="session-popover-title"><strong>规格会话</strong><span>{{ boundScopeTitle }}</span></div>
                  <a-select v-if="conversations.length" :value="assistantThreadId ?? undefined" :options="conversationOptions" placeholder="选择规格会话" aria-label="选择规格会话" class="conversation-picker" :disabled="binding || threadRunning || Boolean(activeRun?.active)" @change="selectConversation(String($event))"><template #option="option"><div class="conversation-option"><strong>{{ option.label }}</strong><small>{{ option.description }}</small></div></template></a-select>
                  <p v-if="buildPrefs?.model">新建会话模型：{{ buildPrefs.model }}</p>
                  <div class="session-popover-actions"><a-button size="small" :disabled="modelSettingsBlocked" @click="createConversation(null)">新建规格会话</a-button><a-button size="small" :disabled="quickGenerateDisabled" @click="sessionMenuOpen = false; openQuickGenerate()">更新项目规格</a-button></div>
                  <p>会话用于讨论规格与维护文档，正式内容需确认采用并保存在规格知识库。</p>
                </div>
              </template>
              <a-button size="small" aria-label="管理规格会话" :disabled="binding">会话</a-button>
            </a-popover>
            <a-button v-if="assistantThreadId && !fileConversationMode" size="small" :loading="binding" :disabled="!canWrite" @click="disconnectConversation">结束对话</a-button>
            <a-button type="text" size="small" aria-label="收起" title="收起会话面板" @click="assistantOpen = false"><template #icon><RightOutlined aria-hidden="true" /></template></a-button>
          </div></div>
        </div>

        <div v-if="bindingError && !fileConversationMode" class="binding-error" role="alert" data-testid="knowledge-conversation-binding"><span>{{ bindingError }}</span><a-button v-if="assistantThreadId" size="small" @click="connectConversation()">重新连接</a-button></div>
        <div class="assistant-body">
          <template v-if="fileConversationMode">
            <div v-if="executionSessionLoading || fileHistoryLoading || resultsLoading && !displayedExecutionSession" class="conversation-start conversation-start--loading"><a-spin size="small" /><span>正在加载文件会话…</span></div>
            <div v-else-if="executionSessionError" class="binding-error" role="alert"><span>{{ executionSessionError }}</span><a-button size="small" @click="hydrateExecutionSession">重试</a-button></div>
            <div v-else-if="fileHistoryError" class="binding-error" role="alert"><span>{{ fileHistoryError }}</span><a-button size="small" @click="fileHistoryRetry++">重试</a-button></div>
            <template v-else-if="displayedExecutionSession && hydratedExecutionThreadId === displayedExecutionSession.threadId">
              <ChatPanel :key="displayedExecutionSession.threadId" :workspace-id="workspaceId" :thread-id="displayedExecutionSession.threadId as ThreadId" :interaction-active="assistantOpen" assistant-mode :allow-queue="false" :composer-disabled="!canWrite || updatesBusy" preserve-draft-on-disable>
                <template #composer-notice>
                  <div v-if="executionInputRestriction" class="execution-input-restriction" role="status" data-testid="knowledge-session-restriction">
                    <InfoCircleFilled class="execution-input-restriction__icon" aria-hidden="true" />
                    <span>{{ executionInputRestriction }}</span>
                  </div>
                </template>
              </ChatPanel>
            </template>
            <div v-else class="conversation-start"><p>{{ showUpdates && !updatePreview && !updatesScopeNodeId ? '选择文档可查看最近的工作会话。' : '当前文件暂无工作会话。' }}</p></div>
          </template>
          <ChatPanel v-else-if="assistantThreadId" ref="assistantPanel" :workspace-id="workspaceId" :thread-id="assistantThreadId" :interaction-active="assistantOpen" assistant-mode preserve-draft-on-disable :allow-queue="false" :composer-disabled="!canWrite || !bindingReady || binding" @model-prefs-change="rememberConversationPrefs">
            <template #toolbar-before-model="{ disabled }">
              <a-select :value="knowledgeConversation?.engine ?? initialEngine" :options="batchEngineOptions" aria-label="规格会话引擎" title="切换引擎会新建会话，并保留当前草稿" size="small" :bordered="false" :dropdown-match-select-width="false" placement="topLeft" :disabled="disabled || modelSettingsBlocked" @change="changeKnowledgeEngine($event as EngineType)" />
            </template>
          </ChatPanel>
          <div v-else-if="conversationLoading" class="conversation-start conversation-start--loading">
            <a-spin size="small" />
            <span>正在恢复规格会话…</span>
          </div>
          <div v-else class="conversation-start">
            <div class="conversation-welcome">
              <div class="conversation-intro"><span aria-hidden="true">✦</span><h3>和 AI 一起明确规格</h3><p>确认约束，整理项目规格与项目知识库。<br>采用后研发会话会按需读取规格。</p></div>
              <div v-if="canWrite" class="conversation-start-form">
                <p v-if="buildPrefs?.model">新建会话模型：{{ buildPrefs.model }}</p>
                <div class="conversation-connect"><a-button type="primary" :disabled="quickGenerateDisabled" @click="openSpecificationConversation">开始规格对话</a-button></div>
                <p v-if="buildPrefsError" role="alert">{{ buildPrefsError }}</p>
                <div v-if="recentConversation" class="recent-conversation"><span :title="conversationDescription(recentConversation)">{{ recentConversation.title }}</span><a-button type="text" size="small" :disabled="binding || loading" @click="createConversation(startNodeId)">新建独立会话</a-button></div>
                <div v-if="conversations.length" class="conversation-history"><div class="history-heading"><span class="start-label">历史会话</span></div><a-select :options="conversationOptions" placeholder="选择规格会话" aria-label="选择历史规格会话" class="conversation-picker" :disabled="binding" @change="connectConversation(String($event))"><template #option="option"><div class="conversation-option"><strong>{{ option.label }}</strong><small>{{ option.description }}</small></div></template></a-select></div>
              </div>
              <p v-else class="read-only-note">你可以浏览规格知识库，生成和修改需要写入权限。</p>
            </div>
          </div>
        </div>
      </aside>
      </div>
    </div>

    <KnowledgeUpdateSettings v-model:open="updateSettingsOpen" :workspace-id="workspaceId" :context="ctx()" :snapshot="snapshot" :selected-node-ids="checkedIds" :initial-engine="knowledgeModelPrefs.engine === 'antigravity' || knowledgeModelPrefs.engine === 'dsh' ? undefined : knowledgeModelPrefs.engine" :initial-model="knowledgeModelPrefs.model" :initial-effort="knowledgeModelPrefs.effort" @view-run="openUpdateResult" />
    <a-modal v-model:open="quickGenerateOpen" title="更新项目规格" :width="480" :footer="null" :closable="!quickSubmitting" :mask-closable="!quickSubmitting" :keyboard="!quickSubmitting">
      <div class="quick-generate">
        <p class="batch-explanation">本次范围：{{ quickScopeLabel }}。自动整理精简规格并检查；完成后由你确认应用，有异常的会单独列出。</p>
        <div class="batch-model-fields">
          <label><span>模型</span><select v-model="quickModelKey" aria-label="更新项目规格模型" :disabled="quickModelLoading || quickSubmitting">
            <option value="">请选择模型</option>
            <optgroup v-for="group in quickModelGroups" :key="group.engine" :label="group.label">
              <option v-for="model in group.models" :key="model.value" :value="model.value">{{ model.label }}</option>
            </optgroup>
          </select></label>
        </div>
        <p v-if="quickModelLoading" class="batch-model-note" role="status">正在读取模型列表…</p>
        <p v-if="quickGenerateError" class="quick-generate__error" role="alert">{{ quickGenerateError }}</p>
        <div class="batch-submit">
          <a-button :disabled="quickSubmitting" @click="quickGenerateOpen = false">取消</a-button>
          <a-button type="primary" :loading="quickSubmitting" :disabled="quickModelLoading || !quickModelKey" @click="confirmQuickGenerate">开始生成</a-button>
        </div>
      </div>
    </a-modal>
    <a-modal v-model:open="batchOpen" :title="buildSettingsMode ? '规格库构建设置' : batchMode === 'review' ? '复检已有文档' : batchRepairReports.length ? '根据报告生成修订版' : '确认批量生成'" :z-index="1100" :closable="!busy && !binding" :mask-closable="!busy && !binding" :keyboard="!busy && !binding" :footer="null" width="min(680px, calc(100vw - 24px))" :style="{ top: '56px' }">
      <div class="batch-scroll" :aria-busy="batchReviewLoading">
      <p v-if="buildSettingsMode" class="batch-explanation">目标项目：{{ workspaceName }}</p>
      <p class="batch-explanation">{{ buildSettingsMode ? '保存后同步规格对话及后续构建配置；切换引擎会新建会话并保留草稿。已创建任务保留原配置。默认复检，发现阻断问题时修订一次并再检，结果由你确认采用。' : '本次任务在后台执行，无需打开或切换规格会话。' }}</p>
      <section v-if="batchMode !== 'review' || buildSettingsMode" class="batch-model-settings" aria-label="本批次引擎配置">
        <div class="batch-model-heading"><strong>执行引擎</strong></div>
        <div class="batch-model-fields">
          <label><span>引擎</span><select v-model="batchEngine" aria-label="批量生成引擎" :disabled="batchLocked" @change="changeBatchEngineEvent">
            <option v-for="option in batchEngineOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select></label>
          <label v-if="batchHasGeneration"><span>模型</span><select v-model="batchModelId" aria-label="批量生成模型" :disabled="batchLocked || batchCatalog?.loading">
            <option value="">{{ buildSettingsMode && batchEngineStatus?.models.find(model => model.isDefault) ? `默认模型：${batchEngineStatus.models.find(model => model.isDefault)!.displayName}` : '引擎默认' }}</option>
            <optgroup v-for="group in batchModelGroups" :key="group.label" :label="group.label"><option v-for="option in group.options" :key="option.value" :value="option.value">{{ option.label }}</option></optgroup>
          </select></label>
          <label v-if="buildSettingsMode && batchHasGeneration"><span>思考强度</span><select v-model="batchEffort" aria-label="批量思考强度" :disabled="batchLocked || batchCatalog?.loading || !batchEffortOptions.length">
            <option value="">{{ batchModelInfo && !batchEffortOptions.length ? '模型不支持配置' : '模型默认' }}</option>
            <option v-for="option in batchEffortOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select></label>
        </div>
        <p v-if="buildSettingsMode" class="batch-model-note">当前规格会话与后续完善规格共用此配置；切换引擎会保留旧会话历史，保存时确定具体模型。</p>
        <p v-if="batchCatalog?.loading" class="batch-model-note" role="status">正在读取模型列表…</p>
        <p v-else-if="batchCatalog?.lastError" class="batch-model-note" role="alert">模型列表读取失败：{{ batchCatalog.lastError }} <a-button type="link" size="small" @click="refreshBatchModels">重试</a-button></p>
      </section>
      <p v-if="batchMode === 'review' && !buildSettingsMode" class="batch-explanation">复检沿用原生成引擎和模型；原始资料使用项目配置。新结果仍需确认采用。</p>
      <p v-if="batchReviewLoading" class="batch-model-note" role="status">正在读取原生成配置…</p>
      <section v-if="!buildSettingsMode" class="batch-model-settings" aria-label="本批次复检配置">
        <label v-if="batchMode === 'review'" class="review-auto-repair"><span><strong>发现阻断问题后自动修订</strong><small>开启后修订一次并再检；仅提醒不触发修订，新版本仍需确认采用。</small></span><a-switch :checked="batchReviewAutoRepair" aria-label="发现阻断问题后自动修订" :disabled="batchLocked" @update:checked="batchReviewAutoRepair = $event" /></label>
        <label v-else class="review-auto-repair"><span><strong>{{ batchReviewToggleLabel }}</strong><small>{{ batchIncludesProduct ? '生成后执行复检，但保留产品原文；发现问题后请修订原始资料。' : batchReviewEnabled && !batchReviewAutoRepair ? '生成后复检，但不会自动修改正文。' : '先复检；发现阻断问题时自动修订一次并再检。仅提醒不触发修订，新版本仍需你确认采用。' }}</small></span><a-switch :checked="batchReviewEnabled" :aria-label="batchIncludesProduct ? '生成后复检' : batchReviewToggleLabel" :disabled="batchLocked" @update:checked="setPostGenerationReview" /></label>
        <p class="batch-model-note">{{ batchMode === 'review' ? '复检已有文档；开启自动修订时，仅阻断问题触发一次修订和再检。' : batchReviewEnabled ? batchIncludesProduct ? '生成后复检；产品资料只报告问题并保留原文。' : '开启后复检并自动修订阻断问题，最多复检两次；提醒不会触发修订，新版本仍需你确认采用。' : '关闭后跳过自动复检，生成内容仍可随后单独复检。' }}</p>
        <p v-if="batchMode === 'review' && batchCatalog?.lastError" class="batch-model-note" role="alert">模型列表读取失败：{{ batchCatalog.lastError }} <a-button type="link" size="small" @click="refreshBatchModels">重试</a-button></p>
      </section>
      <div v-if="!buildSettingsMode" class="batch-settings">
        <div class="batch-settings-grid">
          <label><span>包含所选目录的后代</span><a-switch :checked="batchIncludeDescendants" :disabled="batchLocked" aria-label="包含所选目录的后代" @update:checked="changeBatchDescendants" /></label>
          <label><span>同时处理知识</span><input v-model.number="batchConcurrency" type="number" min="1" :max="MAX_BATCH_CONCURRENCY" step="1" inputmode="numeric" aria-label="批次并发数" :disabled="batchLocked" @change="normalizeBatchConcurrency" /></label>
        </div>
        <a-radio-group v-if="batchMode === 'batch' && !batchRepairReports.length" v-model:value="batchStrategy" :disabled="batchLocked"><a-radio value="all">按要求处理选中知识</a-radio><a-radio value="missing">只补齐空白</a-radio></a-radio-group>
      </div>
      <h3 v-if="!buildSettingsMode" class="batch-section-title">本次范围 · {{ batchTargets.length }} 项</h3>
      <div v-if="!buildSettingsMode" class="batch-preview">
        <div v-for="item in batchTargets" :key="item.id">{{ pathTitle(item) }}</div>
      </div>
      <a-textarea v-if="!buildSettingsMode && !(batchRevisionRunId && batchMode === 'review')" v-model:value="batchPrompt" :disabled="batchLocked" :rows="3" :placeholder="batchMode === 'review' ? '本次复检重点；自动对照项目和目录要求' : '告诉 AI 目标即可：已有知识会修改补充，没有知识会生成；目录调整会先形成计划'" aria-label="批量生成要求" />
      <p v-if="batchError" class="page-error" role="alert">{{ batchError }}</p>
      <p v-if="pendingBatch" class="batch-model-note">重试沿用原请求；需要调整时可放弃本次恢复，已有任务与产物保留在任务记录中。<a-button size="small" :disabled="busy" @click="resetPendingGeneration('batch')">重新配置</a-button></p>
      </div>
      <div class="batch-submit"><a-button :disabled="busy || binding" @click="batchOpen = false">取消</a-button><a-button v-if="buildSettingsMode" type="primary" :loading="binding" :disabled="modelSettingsBlocked || batchCatalog?.loading" @click="saveBuildSettings">{{ pendingBuildIds ? '保存并开始生成' : '保存构建设置' }}</a-button><a-button v-else type="primary" :loading="busy" :disabled="!batchTargets.length || !canWrite || threadRunning || (batchMode !== 'review' && Boolean(activeRun?.active)) || batchCatalog?.loading || batchReviewLoading || batchMode === 'review' && Boolean(batchError)" @click="submitBatch">{{ pendingBatch ? '重试原任务' : batchMode === 'review' ? '开始复检' : batchRepairReports.length ? '开始生成修订版' : '开始生成' }}</a-button></div>
    </a-modal>

    <a-modal v-model:open="changeHistoryOpen" title="修改记录" width="min(1100px, calc(100vw - 24px))" :style="{ top: '56px' }" :body-style="{ height: 'min(680px, calc(100dvh - 180px))', display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }"><p class="batch-explanation">查看会话提出的修改、审批结果和历史依据，按状态筛选后核对具体差异。</p>
      <KnowledgeChangeInbox v-if="changeHistoryOpen" :workspace-id="workspaceId" :context="ctx()" :recheck-sources="recheckChangeSources" @open-file="openWorkspaceFile" :can-write="canWrite" @recheck="changeHistoryOpen = false; recheckKnowledgeChange($event)" @changed="historyChangeReviewed" />
      <template #footer><a-button @click="changeHistoryOpen = false">关闭</a-button></template>
    </a-modal>
    <KnowledgeManagementPolicy v-model:open="policyOpen" />
    <a-modal :open="Boolean(pendingEditDecision)" title="这份文档还有未保存修改" :footer="null" @cancel="pendingEditDecision?.('stay')"><p>保存后继续、放弃修改，或留在当前文档继续编辑。</p><div class="quick-actions"><a-button @click="pendingEditDecision?.('stay')">继续编辑</a-button><a-button danger @click="pendingEditDecision?.('discard')">放弃修改</a-button><a-button type="primary" @click="pendingEditDecision?.('save')">保存并继续</a-button></div></a-modal>
    <a-modal v-model:open="importOpen" title="选择项目文档导入" wrap-class-name="knowledge-import-modal" :closable="!busy && !uploadConfirmPending" :mask-closable="!busy && !uploadConfirmPending" :keyboard="!busy && !uploadConfirmPending" width="min(880px, calc(100vw - 32px))" :style="{ top: '56px' }" :body-style="{ paddingTop: '12px' }">
      <p class="batch-explanation">选择来源与分类后导入，保留原文并按章节检索；不会自动改写原始资料。</p>
      <div class="import-layout">
        <aside class="import-settings" aria-label="导入归类设置">
          <div v-if="!importCategoryLocked">
            <h3>归入分类</h3>
            <a-radio-group v-model:value="importCategory" class="import-categories" :disabled="busy" aria-label="导入知识分类"><a-radio v-for="category in importCategories" :key="category.category" :value="category.category">{{ knowledgeCategoryDisplayTitle(category.category, category.title) }}</a-radio></a-radio-group>
            <p class="import-hint">{{ importCategoryHint }}</p>
          </div>
          <div v-else>
            <h3>归入分类</h3>
            <p class="import-hint">{{ importCategoryHint }}</p>
          </div>
          <a-collapse v-if="importCategory === 'specifications'" class="import-scope" ghost expand-icon-position="end"><a-collapse-panel key="scope" :header="`适用范围：${importAppliesTo.trim() ? '指定路径' : '整个项目'}`">
            <a-textarea v-model:value="importAppliesTo" :disabled="busy" :rows="2" aria-label="规格适用范围" placeholder="例如 apps/web，每行一个路径" />
            <p class="import-hint">填写项目相对文件或目录，留空适用于整个项目。</p>
            <p class="import-hint">包含多个专题的综合规则文件，建议通过完善规格提取到对应规格文档。</p>
          </a-collapse-panel></a-collapse>
          <div class="import-destination"><span>导入位置</span><strong>{{ importDestination.title }}</strong></div>
          <p class="import-description">勾选目录时按当前来源目录保留层级并自动复用同名目录；直接勾选的文件放在导入位置。文本文档引用原文，Word、Excel、PPT、PDF 导入时提取文字快照。</p>
        </aside>
        <section class="import-browser" aria-label="选择来源文档">
          <div class="import-browser-heading"><h3>选择文档</h3><a-upload :show-upload-list="false" :before-upload="beforeUploadKnowledgeDocument" accept=".md,.mdx,.txt,.rst,.adoc,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.pdf" :disabled="busy || uploadConfirmPending || importLoading || Boolean(importError)"><a-button :loading="busy" :disabled="uploadConfirmPending || importLoading || Boolean(importError)" :title="`上传到：${importDirectory || '项目根目录'}`"><template #icon><UploadOutlined aria-hidden="true" /></template>上传本地文档</a-button></a-upload></div>
          <p class="import-hint">引用原文支持 Markdown、TXT、RST、AsciiDoc；Word、Excel、PPT、PDF 导入时提取文字快照。</p>
          <div class="import-path"><a-input v-model:value="importDirectoryInput" :disabled="busy || importLoading" aria-label="导入来源目录" placeholder="项目相对目录，留空浏览项目根目录" @press-enter="openImport()" /><a-button :loading="importLoading" :disabled="busy" @click="openImport()">读取目录</a-button></div>
          <div class="import-nav"><a-button size="small" :disabled="busy || importLoading || !importDirectory" @click="openImport(parentImportDirectory())">上级目录</a-button><a-button v-if="importDirectory" size="small" :disabled="busy || importLoading" @click="openImport('')">返回项目根目录</a-button><code :title="importDirectory || '项目根目录'">{{ importDirectory ? `${importDirectory}/` : '项目根目录' }}</code></div>
          <div class="import-scroll" :aria-busy="importLoading">
            <a-alert v-if="importError" type="error" show-icon :message="importError" />
            <a-alert v-if="importSubmitError" type="error" show-icon :message="importSubmitError" />
            <div v-if="importProgress" class="import-loading" role="status"><a-spin /><span>{{ importProgress }}</span></div>
            <div v-for="directory in importDirectories" :key="directory" class="import-folder-row">
              <a-checkbox class="import-folder-check" :checked="selectedImportDirectoryPaths.includes(directory)" :disabled="busy || importLoading" :aria-label="`选择目录 ${directory}`" @change="toggleImportDirectory(directory, $event)" />
              <button type="button" class="import-folder" :disabled="busy || importLoading" @click="openImport(directory)"><FolderOutlined aria-hidden="true" /><span>{{ directory.split('/').at(-1) }}/</span><RightOutlined aria-hidden="true" /></button>
            </div>
            <div v-for="item in importItems" :key="item.path" class="import-row" :class="{ 'is-selected': selectedImportPaths.includes(item.path) }"><a-checkbox :checked="selectedImportPaths.includes(item.path)" :disabled="busy || importLoading" @change="toggleImport(item, $event)"><span class="import-file"><FileTextOutlined aria-hidden="true" /><span><strong>{{ item.title }}</strong><small>{{ item.path }}<template v-if="item.kind === 'document'"> · 导入时提取文字</template></small></span></span></a-checkbox></div>
            <div v-if="importLoading" class="import-loading" role="status"><a-spin /><span>正在读取目录…</span></div>
            <a-button v-if="importNextOffset !== null" class="import-more" block :loading="importLoading" :disabled="busy" @click="loadMoreImports">加载更多文档和目录</a-button>
            <a-empty v-if="!importLoading && !importError && !importItems.length && !importDirectories.length && importNextOffset === null" description="当前目录没有可导入的文档" />
          </div>
        </section>
      </div>
      <template #footer><div class="import-footer"><span v-if="selectedImportDirectories.length">已选 <strong>{{ selectedImportPaths.length }}</strong> 个文档、<strong>{{ selectedImportDirectories.length }}</strong> 个目录（导入时逐个处理）</span><span v-else>已选 <strong>{{ selectedImportPaths.length }}</strong> 个文档</span><div><a-button :disabled="busy || uploadConfirmPending" @click="importOpen = false">取消</a-button><a-button type="primary" :disabled="(!selectedImportPaths.length && !selectedImportDirectories.length) || importLoading || Boolean(importError)" :loading="busy" @click="importSelected">{{ selectedImportDirectories.length ? `导入选中的 ${selectedImportPaths.length + selectedImportDirectories.length} 项` : `导入选中的 ${selectedImportPaths.length} 个文档` }}</a-button></div></div></template>
    </a-modal>
  </div>
</template>

<style scoped>
.knowledge-page { position: relative; height: 100%; min-height: 0; min-width: 0; display: flex; flex-direction: column; overflow: hidden; background: var(--app-bg); color: var(--app-text); }
.page-header { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 16px 20px; border-bottom: 1px solid var(--app-divider); min-height: 64px; box-sizing: border-box; }
.node-count { font-size: 11px; color: var(--app-muted); }
.header-actions { min-width: 0; display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
.knowledge-search { display: flex; align-items: center; gap: 6px; min-width: 180px; max-width: 480px; flex: 1 1 360px; }
.knowledge-search :deep(.ant-input-search) { min-width: 0; flex: 1; }
.search-results-popover { position: absolute; z-index: 20; top: 60px; left: 50%; width: min(680px, calc(100% - 44px)); max-height: min(58vh, 520px); overflow: auto; transform: translateX(-50%); padding: 10px 12px; border: 1px solid var(--app-border); border-radius: 10px; background: var(--app-panel-bg); box-shadow: var(--app-shadow); }
.search-results-heading { display: flex; align-items: center; gap: 8px; padding: 2px 2px 8px; border-bottom: 1px solid var(--app-divider); font-size: 12px; }
.search-results-heading strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.search-results-heading span { color: var(--app-muted); font-size: 11px; }
.search-results-close { margin-left: auto; flex: 0 0 auto; padding: 2px 4px; border: 0; background: transparent; color: var(--app-muted); font: inherit; font-size: 11px; cursor: pointer; }
.search-results-close:hover { color: var(--app-accent); }
.search-results-error { margin: 10px 2px; color: var(--app-danger); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.search-result { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; width: 100%; padding: 10px 2px; border: 0; border-bottom: 1px solid var(--app-divider); background: transparent; color: var(--app-text); text-align: left; cursor: pointer; }
.search-result:hover { background: var(--app-sidebar-hover-bg); }
.search-result-main { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.search-result-main strong { font-size: 12px; }
.search-result-main small { color: var(--app-muted); font-size: 11px; line-height: 1.5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.search-result-meta { flex: 0 0 auto; color: var(--app-muted); font-size: 10px; white-space: nowrap; }
.mobile-panels { display: none; }
.page-error { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 8px 22px; color: var(--app-danger); background: color-mix(in srgb, var(--app-danger) 7%, var(--app-bg)); font-size: 12px; overflow-wrap: anywhere; }
.page-error-content { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.page-error-diagnostics { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--app-muted); font-size: 11px; }
.layout { --tree-width: clamp(220px, 17vw, 260px); --assistant-width: clamp(288px, 24.8vw, 384px); flex: 1; min-height: 0; min-width: 0; display: grid; grid-template-columns: var(--tree-width) minmax(0, 1fr) var(--assistant-width); overflow: hidden; }
.layout.assistant-collapsed { --assistant-width: 40px; }
.layout.layout--no-assistant { grid-template-columns: var(--tree-width) minmax(0, 1fr); }
.layout--resizing { cursor: col-resize; user-select: none; }
.assistant-container { position: relative; display: flex; min-width: 0; min-height: 0; }
.tree, .assistant, .main { display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
.tree { position: relative; overflow: visible; background: var(--app-bg); border-right: 1px solid var(--app-divider); }
.assistant { flex: 1; border-left: 1px solid var(--app-divider); background: var(--app-bg); }
.assistant-collapsed > .assistant-container { display: none; }
.tree-head { flex: 0 0 auto; padding: 12px 12px 10px; }
.panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; }
.panel-heading h2 { margin: 0; font-size: 14px; font-weight: 650; }
.panel-heading .ant-btn { flex-shrink: 0; }
.panel-heading .ant-btn:not(.ant-btn-primary) { color: var(--app-muted); }
.tree-head .panel-heading { gap: 6px; }
.tree-head h2 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.overview-link.ant-btn { flex: 0 0 auto; margin: 0 10px 8px; text-align: left; color: var(--app-muted); }
.overview-link[aria-pressed="true"] { color: var(--app-accent); background: var(--app-sidebar-hover-bg); }
.overview-link__count { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; margin-left: 6px; padding: 0 6px; border-radius: 999px; background: color-mix(in srgb, var(--app-warning) 14%, transparent); color: var(--app-warning); font-size: 11px; font-weight: 600; line-height: 1; font-variant-numeric: tabular-nums; vertical-align: 1px; }
.all-work-link { padding: 0; color: var(--app-muted); }
.tree footer { flex: 0 0 auto; display: flex; flex-wrap: wrap; gap: 8px; border-top: 1px solid var(--app-divider); padding: 8px 12px; color: var(--app-muted); font-size: 12px; }
.tree footer > span { display: flex; align-items: center; gap: 5px; }
.legend-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--app-muted); }
.legend-dot.ready { background: var(--app-success); }
.legend-dot.generating { background: var(--app-accent); }
.legend-dot.draft { background: var(--app-warning); }
.collapsed-rail { border: 0; margin: 0; padding: 14px 8px; height: 100%; min-width: 0; writing-mode: vertical-rl; text-align: start; letter-spacing: 2px; background: var(--app-sidebar-bg); color: var(--app-muted); cursor: pointer; }
.collapsed-rail:hover { background: var(--app-sidebar-hover-bg); color: var(--app-accent); }
.assistant-rail { border-left: 1px solid var(--app-divider); }
.main { background: var(--app-bg); }
.workspace-tabs-bar { display: flex; align-items: center; gap: 12px; flex: 0 0 auto; min-width: 0; padding: 0 16px; border-bottom: 1px solid var(--app-divider); }
.workspace-tabs { display: flex; align-items: stretch; gap: 14px; min-width: 0; flex: 1 1 auto; }
.workspace-tabs__actions { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.workspace-tabs__actions :deep(.ant-tag) { margin-inline-end: 0; }
.node-summary { margin: 0 0 12px; color: var(--app-muted); font-size: 12px; line-height: 1.7; }
.workspace-panel { display: flex; flex: 1 1 0; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
.workspace-tabs button { position: relative; display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 0 2px; border: 0; background: transparent; color: var(--app-muted); font: inherit; font-size: 12px; cursor: pointer; }
.workspace-tabs button.active { color: var(--app-accent); font-weight: 600; }
.workspace-tabs button.active::after { position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; background: var(--app-accent); content: ""; }
.workspace-tabs button span { min-width: 18px; padding: 0 5px; border-radius: 10px; background: var(--app-sidebar-active-bg); color: var(--app-muted); text-align: center; font-size: 10px; line-height: 18px; }
.task-summary, .updates-summary { display: flex; flex: 0 0 auto; align-items: center; flex-wrap: wrap; gap: 6px 10px; padding: 6px 12px; border-bottom: 1px solid var(--app-divider); font-size: 12px; }
.task-summary > div { display: flex; flex: 1; flex-wrap: wrap; gap: 8px; }.task-summary span { color: var(--app-muted); }
.updates-summary > span { flex: 1; }.updates-summary { background: color-mix(in srgb, var(--app-warning) 5%, var(--app-bg)); }
.updates-summary.result-ready { background: color-mix(in srgb, var(--app-accent) 8%, var(--app-bg)); color: var(--app-text); }
.reading-layout { flex: 1 1 0; display: grid; grid-template-columns: minmax(0, 1fr); min-height: 0; min-width: 0; overflow: hidden; }
.reading-document { display: flex; flex-direction: column; min-height: 0; min-width: 0; overflow: hidden; }
.node-loading { display: flex; flex: 1 1 0; min-height: 0; flex-direction: column; align-items: center; justify-content: center; gap: 12px; color: var(--app-muted); font-size: 12px; }
.reference-status { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; margin-bottom: 8px; font-size: 12px; }
.reference-status code { min-width: 0; overflow-wrap: anywhere; }
.reference-status span { color: var(--app-muted); }
.search-location {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 10px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--app-accent) 18%, var(--app-divider));
  border-radius: 10px;
  background: color-mix(in srgb, var(--app-accent) 6%, var(--app-panel-bg));
  color: var(--app-text);
  font-size: 12px;
  line-height: 1.5;
}
.search-location--warning {
  border-color: color-mix(in srgb, var(--app-warning) 26%, var(--app-divider));
  background: color-mix(in srgb, var(--app-warning) 8%, var(--app-panel-bg));
}
.search-location__icon { flex: 0 0 auto; margin-top: 2px; font-size: 13px; color: color-mix(in srgb, var(--app-accent) 72%, var(--app-text)); }
.search-location--warning .search-location__icon { color: var(--app-warning); }
.search-location__body { display: grid; gap: 2px; flex: 1 1 0; min-width: 0; }
.search-location__title { font-weight: 500; overflow-wrap: anywhere; }
.search-location__path { color: var(--app-muted); font-size: 11px; overflow-wrap: anywhere; }
.search-hit-preview {
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  margin: 6px 0 0;
  padding: 8px 10px;
  border: 1px solid var(--app-divider);
  border-radius: 8px;
  background: color-mix(in srgb, var(--app-bg) 82%, var(--app-panel-bg));
  color: var(--app-text);
  font-size: 11px;
  line-height: 1.5;
}
.page-nav { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; min-width: 0; background: var(--app-bg); }
.page-nav strong { font-size: 15px; white-space: nowrap; }
.content { flex: 1; min-height: 0; min-width: 0; overflow: auto; padding: 12px 16px; }
.editing-content { display: flex; flex-direction: column; overflow: hidden; }
.content.document-loading { display: flex; flex-direction: column; }
.document { width: 100%; max-width: none; min-width: 0; overflow-wrap: anywhere; }
.document.document-editing { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow: hidden; }
.document-editor { flex: 1; min-height: 0; resize: none; }
.revision-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin-bottom: 8px; font-size: 12px; }
.revision-review-status { color: var(--app-muted); }
.draft-banner { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 14px; margin-bottom: 20px; border: 1px solid color-mix(in srgb, var(--app-warning) 25%, var(--app-border)); background: color-mix(in srgb, var(--app-warning) 6%, var(--app-bg)); border-radius: 8px; font-size: 12px; }
.draft-banner > div { flex: 1; min-width: 160px; }
.draft-banner p { margin: 5px 0 0; color: var(--app-muted); }
.empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; color: var(--app-muted); text-align: center; min-width: 0; }
.page-empty { flex: 1; min-height: 0; overflow: auto; padding: 32px; justify-content: safe center; }
.result-empty { flex: 1; min-height: 0; overflow: auto; padding: 48px 28px; justify-content: safe center; }
.page-empty > * { flex-shrink: 0; }
.node-empty { padding: 54px 12px; }
.empty-symbol { display: grid; place-items: center; width: 50px; height: 50px; border: 1px solid var(--app-border); background: var(--app-panel-bg); border-radius: 14px; color: var(--app-accent); font-size: 26px; margin-bottom: 6px; }
.empty h2, .empty h3 { margin: 0; color: var(--app-text); font-size: 20px; font-weight: 600; }
.empty h3 { font-size: 17px; }
.empty p { margin: 0 0 8px; max-width: 390px; font-size: 13px; line-height: 1.8; }
.empty.node-empty p { max-width: none; white-space: nowrap; }
.empty-steps { display: flex; flex-wrap: wrap; justify-content: center; gap: 16px; margin-top: 24px; font-size: 11px; }
.quick-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
.source { border-bottom: 1px solid var(--app-divider); padding: 14px 0; overflow-wrap: anywhere; }
.source-heading { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.source-type { flex: 0 0 auto; padding: 1px 6px; border: 1px solid var(--app-border); border-radius: 4px; color: var(--app-muted); font-size: 11px; line-height: 1.5; }
.source code { font-size: 12px; }
.source p, .source small { color: var(--app-muted); font-size: 12px; margin: 5px 0 0; }
.source-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 6px 16px; margin: 8px 0 0; }
.source-meta > div { display: flex; align-items: baseline; gap: 6px; min-width: 0; font-size: 12px; }
.source-meta dt { flex: 0 0 auto; color: var(--app-muted); font-size: 11px; }
.source-meta dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.source > .ant-btn { margin-top: 10px; }
.assistant-head { flex: 0 0 auto; padding: 6px 12px; border-bottom: 1px solid var(--app-divider); min-width: 0; }
.assistant-title { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.assistant-title h2 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.assistant-scope { min-width: 0; max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--app-muted); font-size: 10px; }
.scope-notice, .binding-error { padding: 10px 16px; background: color-mix(in srgb, var(--app-warning) 7%, var(--app-bg)); color: var(--app-muted); font-size: 12px; overflow-wrap: anywhere; line-height: 1.6; }
.binding-error { color: var(--app-danger); display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
.conversation-start--loading { align-items: center; justify-content: center; gap: 8px; color: var(--app-muted); font-size: 12px; }
.progress-row { display: flex; align-items: center; gap: 12px; margin-top: 9px; min-width: 0; }
.progress-row > span { flex: 0 0 auto; font-size: 10px; color: var(--app-muted); }
.run-progress { flex: 1; min-width: 0; height: 3px; border-radius: 4px; background: var(--app-border); overflow: hidden; }
.run-progress i { display: block; height: 100%; background: var(--app-accent); transition: width .2s ease; }
.execution-input-restriction {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-bottom: 8px;
  padding: 6px 10px;
  border: 1px solid color-mix(in srgb, var(--app-accent) 16%, var(--app-divider));
  border-radius: 10px;
  background: color-mix(in srgb, var(--app-accent) 6%, var(--app-panel-bg));
  color: var(--app-text);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.execution-input-restriction__icon { flex: 0 0 auto; margin-top: 2px; font-size: 13px; color: color-mix(in srgb, var(--app-accent) 72%, var(--app-text)); }
.assistant-body { flex: 1; min-width: 0; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
.assistant-body :deep(.chat-panel), .assistant-body :deep(.chat-panel__body), .assistant-body :deep(.chat-panel__messages), .assistant-body :deep(.chat-panel__composer) { min-width: 0; }
.assistant-body :deep(.chat-panel__messages) { padding-inline: 14px; }
.assistant-body :deep(.chat-panel__composer) { padding-inline: 10px; }
.assistant-heading-actions { display: flex; gap: 6px; flex: 0 0 auto; }
.session-popover { width: min(300px, calc(100vw - 32px)); display: flex; flex-direction: column; gap: 10px; }
.session-popover-title { display: flex; flex-direction: column; gap: 3px; }
.session-popover-title span { color: var(--app-muted); font-size: 11px; overflow-wrap: anywhere; }
.session-popover-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.session-popover p { margin: 0; color: var(--app-muted); font-size: 11px; line-height: 1.6; }
.conversation-picker { width: 100%; min-width: 0; }
.task-controls { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 8px; }
.quick-generate { display: flex; flex-direction: column; gap: 10px; }
.quick-generate__error { margin: 0; color: var(--app-danger); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.batch-explanation { color: var(--app-muted); font-size: 12px; line-height: 1.7; overflow-wrap: anywhere; }
.batch-scroll { max-height: calc(100dvh - 220px); min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 3px; }
.batch-model-settings { padding-block: 6px; border-block: 1px solid var(--app-divider); margin-block: 6px; }
.batch-model-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; font-size: 13px; color: var(--app-text); }
.batch-model-heading > span { color: var(--app-muted); font-size: 12px; }
.batch-model-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px; }
.batch-model-fields label { display: flex; flex-direction: column; gap: 5px; min-width: 0; color: var(--app-muted); font-size: 12px; }
.batch-model-fields select { box-sizing: border-box; width: 100%; min-width: 0; height: 32px; padding: 4px 8px; border: 1px solid var(--app-border); border-radius: 6px; background: var(--app-bg); color: var(--app-text); font: inherit; font-size: 13px; text-overflow: ellipsis; }
.batch-model-fields select:focus-visible { outline: 2px solid var(--app-accent); outline-offset: 2px; }
.batch-model-fields select:disabled { opacity: .6; cursor: not-allowed; }
.review-auto-repair { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid var(--app-divider); border-radius: 7px; background: color-mix(in srgb, var(--app-muted) 3%, var(--app-bg)); }
.review-auto-repair > span { display: flex; flex-direction: column; gap: 2px; min-width: 0; color: var(--app-text); font-size: 12px; }
.review-auto-repair strong { font-weight: 600; }
.review-auto-repair small { color: var(--app-muted); font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; }
.batch-model-note { margin: 5px 0 0; font-size: 12px; color: var(--app-muted); line-height: 1.6; overflow-wrap: anywhere; }
.batch-settings { display: flex; flex-direction: column; gap: 8px; margin-block: 8px; }
.batch-settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px 16px; }
.batch-settings-grid > label { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.batch-settings select, .batch-settings input[type="number"] { box-sizing: border-box; min-width: 92px; width: 112px; height: 30px; padding: 4px 8px; border: 1px solid var(--app-border); border-radius: 6px; background: var(--app-bg); color: var(--app-text); font: inherit; font-size: 12px; }
.batch-settings input[type="number"]:focus-visible { outline: 2px solid var(--app-accent); outline-offset: 2px; }
.batch-settings input[type="number"]:disabled { opacity: .6; cursor: not-allowed; }
.batch-section-title { font-size: 13px; margin: 14px 0 8px; }
.batch-preview { max-height: 140px; min-height: 44px; overflow: auto; border: 1px solid var(--app-divider); border-radius: 6px; padding: 8px; margin-bottom: 10px; }
.batch-preview > div, .batch-preview > label { display: flex; align-items: flex-start; gap: 8px; padding: 4px; overflow-wrap: anywhere; font-size: 12px; }
.batch-submit { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
.conversation-start { flex: 1; min-height: 0; min-width: 0; overflow: auto; padding: 24px; display: flex; flex-direction: column; }
.conversation-welcome { flex: 0 0 auto; width: 100%; max-width: 360px; margin: auto; display: flex; flex-direction: column; align-items: center; gap: 22px; text-align: center; }
.conversation-intro { width: 100%; min-width: 0; }
.conversation-intro > span { display: block; font-size: 30px; line-height: 1; color: var(--app-accent); }
.conversation-intro h3 { margin: 18px 0 10px; font-size: 18px; font-weight: 600; }
.conversation-intro p { margin: 0; font-size: 13px; color: var(--app-muted); line-height: 1.8; }
.conversation-start-form { width: 100%; display: flex; flex-direction: column; gap: 14px; text-align: left; }
.start-label { display: block; margin-bottom: 9px; color: var(--app-muted); font-size: 11px; }
.scope-description { margin: 8px 0 0; min-height: 18px; color: var(--app-muted); font-size: 11px; line-height: 1.6; overflow-wrap: anywhere; }
.conversation-history { padding-top: 16px; margin-top: 4px; border-top: 1px solid var(--app-divider); }
.recent-conversation { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.recent-conversation > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--app-muted); }
.recent-conversation .ant-btn { flex-shrink: 0; color: var(--app-accent); font-size: 11px; }
.history-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 9px; }
.history-heading .start-label { margin: 0; }
.history-heading select { max-width: 50%; border: 1px solid var(--app-border); border-radius: 5px; background: var(--app-bg); color: var(--app-muted); font-size: 11px; padding: 3px 6px; }
.conversation-option { display: flex; flex-direction: column; gap: 3px; min-width: 0; padding-block: 3px; }
.conversation-option strong { font-size: 12px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; }
.conversation-option small { font-size: 10px; color: var(--app-muted); white-space: normal; overflow-wrap: anywhere; }
.conversation-connect { width: 100%; display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 10px; }
.conversation-connect .ant-select { width: 105px; text-align: left; }
.conversation-connect > .ant-btn { flex: 1; }
.conversation-welcome .read-only-note { margin: 0; }
.read-only-note { font-size: 12px; line-height: 1.8; color: var(--app-muted); }
.import-layout { height: min(560px, calc(100dvh - 260px)); display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 24px; min-height: 0; }
.import-settings { display: flex; flex-direction: column; gap: 20px; overflow: auto; min-height: 0; padding-right: 20px; border-right: 1px solid var(--app-divider); }
.import-layout h3 { margin: 0 0 12px; font-size: 13px; font-weight: 600; }
.import-categories { display: flex; flex-direction: column; gap: 12px; }
.import-hint, .import-description { margin: 10px 0 0; font-size: 12px; line-height: 1.7; color: var(--app-muted); overflow-wrap: anywhere; }
.import-description { margin: auto 0 0; }
.import-destination { display: flex; flex-direction: column; gap: 6px; padding: 12px; border: 1px solid var(--app-divider); border-radius: 8px; overflow-wrap: anywhere; }
.import-destination > span { font-size: 12px; color: var(--app-muted); }.import-destination strong { font-size: 13px; font-weight: 500; }
.import-browser { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.import-browser-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }.import-browser-heading h3 { margin: 0; }
.import-browser > .import-hint { margin: 8px 0 16px; }
.import-path { display: flex; gap: 8px; margin-bottom: 10px; }.import-path > .ant-input { min-width: 0; }
.import-nav { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 11px; color: var(--app-muted); margin-bottom: 10px; }
.import-nav code { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.import-scroll { flex: 1 1 0; min-height: 0; overflow: auto; border: 1px solid var(--app-divider); border-radius: 8px; }
.import-scroll > .ant-alert { margin: 10px; }.import-scroll > .ant-empty { margin: 40px 12px; }
.import-folder-row { display: flex; align-items: center; border-bottom: 1px solid var(--app-divider); }
.import-folder-check { flex: 0 0 auto; padding-left: 12px; }
.import-folder-row .import-folder { flex: 1; min-width: 0; border-bottom: 0; }
.import-folder { display: flex; align-items: center; gap: 10px; width: 100%; padding: 12px; border: 0; border-bottom: 1px solid var(--app-divider); background: none; color: var(--app-text); text-align: left; cursor: pointer; }
.import-folder > span:not(.anticon) { flex: 1; min-width: 0; overflow-wrap: anywhere; }.import-folder > .anticon:first-child { color: var(--app-muted); }.import-folder > .anticon:last-child { color: var(--app-muted); font-size: 10px; }
.import-folder:hover, .import-row:hover { background: var(--app-sidebar-hover-bg); }.import-folder:disabled { cursor: default; opacity: .5; }
.import-row { padding: 12px; border-bottom: 1px solid var(--app-divider); }.import-row.is-selected { background: var(--app-sidebar-active-bg); }
.import-row :deep(.ant-checkbox-wrapper) { display: flex; align-items: center; min-width: 0; }
.import-row :deep(.ant-checkbox-wrapper > span:last-child) { flex: 1; min-width: 0; }
.import-file { display: flex; align-items: center; gap: 10px; }.import-file > .anticon { color: var(--app-muted); }.import-file > span:last-child { min-width: 0; }
.import-file strong { font-size: 13px; font-weight: 500; overflow-wrap: anywhere; }.import-file small { display: block; color: var(--app-muted); font-size: 11px; overflow-wrap: anywhere; margin-top: 3px; }
.import-loading { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 32px 12px; color: var(--app-muted); font-size: 12px; }
.import-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 14px; border-top: 1px solid var(--app-divider); }.import-footer > span { color: var(--app-muted); font-size: 12px; }.import-footer > div { display: flex; gap: 8px; }
:global(.knowledge-import-modal .ant-modal-content) { padding: 20px; }
:global(.knowledge-import-modal .ant-modal-close) { top: 16px; right: 16px; }
@media (max-width: 720px) {
  .import-layout { display: flex; flex-direction: column; gap: 16px; overflow-y: auto; }
  .import-settings { flex: 0 0 auto; padding: 0 0 12px; border-right: 0; border-bottom: 1px solid var(--app-divider); gap: 12px; overflow: visible; }
  .import-categories { flex-direction: row; flex-wrap: wrap; gap: 8px; }.import-layout h3 { margin-bottom: 8px; }
  .import-settings .import-hint { margin-top: 6px; }.import-destination { flex-direction: row; padding: 8px 10px; gap: 8px; }.import-description { display: none; }
  .import-browser { flex: 1 0 auto; }.import-browser > .import-hint { margin-bottom: 10px; }
  .import-scroll { flex: 0 0 auto; min-height: 160px; overflow: visible; }
  .import-footer { flex-wrap: wrap; gap: 8px; }.import-footer > div { margin-left: auto; }
}
@media (max-width: 1200px) {
  .layout { --tree-width: 200px; --assistant-width: 296px; }
  .layout.assistant-collapsed { --assistant-width: 40px; }
  .main-nav, .content { padding-inline: 16px; }
}
@media (max-width: 1100px) {
  .layout, .layout.layout--no-assistant { grid-template-columns: minmax(0, 1fr); position: relative; }
  .tree, .assistant-container { display: none; position: absolute; top: 0; bottom: 0; z-index: 5; width: min(440px, 100%); box-shadow: var(--app-shadow); }
  .tree { left: 0; }
  .assistant-container { right: 0; }
  .tree.open, .assistant-container.open { display: flex; }
  .collapsed-rail { display: none; }
  .panel-backdrop { position: absolute; inset: 0; z-index: 4; border: 0; background: color-mix(in srgb, var(--app-text) 15%, transparent); }
  .mobile-panels { display: flex; flex: 0 0 auto; padding: 2px 12px; gap: 8px; border-bottom: 1px solid var(--app-divider); }
  .mobile-panels button { flex: 1; display: flex; align-items: center; justify-content: center; gap: 8px; padding: 6px 10px; background: transparent; color: var(--app-muted); border: 0; border-radius: 6px; cursor: pointer; font-size: 12px; }
  .mobile-panels button[aria-expanded="true"] { color: var(--app-accent); background: color-mix(in srgb, var(--app-accent) 8%, transparent); }
  .mobile-panels button span { font-size: 10px; }
  .working-indicator { width: 5px; height: 5px; border-radius: 50%; background: var(--app-accent); }
  .page-header { padding: 12px 16px; gap: 12px; }
  .knowledge-search { min-width: 140px; }
}
@media (max-width: 560px) {
  .batch-model-fields { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .page-header { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px 12px; padding: 8px 12px; }
  .header-actions { grid-column: 1 / -1; padding: 0; justify-content: flex-end; }
  .page-nav { min-width: 0; }
  .knowledge-search { grid-column: 2; grid-row: 1; width: 100%; max-width: none; min-width: 0; }
  .search-results-popover { top: 72px; width: calc(100% - 24px); }
  .conversation-start { padding: 24px; }
  .main-nav, .content { padding-inline: 12px; }
  .workspace-tabs-bar { flex-wrap: wrap; padding-bottom: 6px; }
  .workspace-tabs { flex-wrap: wrap; }
  .workspace-tabs__actions { width: 100%; justify-content: flex-end; }
  .page-empty { padding: 24px; }
  .page-empty h2 { font-size: 18px; }
}
@media (max-height: 560px) {
  .editing-content { padding-block: 8px; }
  .assistant.active-conversation { overflow-y: auto; }
  .assistant.active-conversation .assistant-body { flex: 1 0 260px; }
}
</style>
