<script setup lang="ts">
import { computed, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { ExternalLink, Play, Pause, Square, Check, RotateCcw, FileText, LoaderCircle, Circle, CircleX, CircleAlert, ArrowRight, X, Ban, ChevronDown, ChevronUp, EyeOff } from "lucide-vue-next";
import { message } from "ant-design-vue";
import { handleWorkspaceClientOffline } from "../../../utils/clientOfflineNotice";
import { getWorkspacePersistenceFailure, handleWorkspacePersistenceFailure } from "../../../utils/workspacePersistenceFailure";
import { FullscreenExitOutlined, FullscreenOutlined } from "@ant-design/icons-vue";
import type { ChatWorkflowActionInput, ChatWorkflowSnapshot, ChatWorkflowTodo, ChatWorkflowView, NodeExecutionState, OrchestrationId, WorkflowNode, WorkspaceId, ThreadId } from "@codeflowai/shared";
import { CHAT_WORKFLOW_ACTIVE_STATUSES } from "@codeflowai/shared";
import { useApiContext } from "../../../composables/useApiContext";
import { actOnChatWorkflow, getChatWorkflow, planChatWorkflowRework } from "../../../api/chatWorkflow";
import { getOrchArtifact, listOrchArtifactFiles } from "../../../api/orchestration";
import { useOrchestrationStore } from "../../../store/orchestration";
import { useRequirementAnalysisStore } from "../../../store/requirementAnalysis";
import { useChatStore } from "../../../store/chat";
import { usePresenceStore } from "../../../store/presence";
import { useConfigStore } from "../../../store/config";
import { createApiResultError, isCancelledRequestError } from "../../../api/request";
import { chatWorkflowPollDelay } from "../chatWorkflowPolling";
import SuperAgentRoleConversation from "./super-agent-role-conversation.vue";
import MarkdownContent from "../../markdown/MarkdownContent.vue";
import ArtifactFilePreview from "../../orchestration/components/artifact-file-preview.vue";
import NodeExecutionDetail from "../../orchestration/components/node-execution-detail.vue";
import { buildArtifactPresentation, type ArtifactPresentationFile } from "../../orchestration/components/artifact-preview-utils";
import { isRunningLikeStatus, nodeStatusLabel } from "../../orchestration/node-workbench";
import { isWorkflowTerminalNodeType } from "../../orchestration/workflow-node-cards";
import { isChatWorkflowCardFoldable, isChatWorkflowCardFolded, visibleChatWorkflowCards } from "../chatWorkflowCardFold";
import { hideChatWorkflowCard, hiddenWorkflowTaskIds } from "../hiddenWorkflowCards";
import { isDesktopWorkspace } from "../../../services/desktop";
import { createBrowserUuid } from "../../../utils/browserUuid";
import { filterSuperAgentRoleDetails, resolveSuperAgentFailures } from "../../composer/super-agent-float";

const props = defineProps<{ workspaceId: WorkspaceId; threadId: ThreadId; readOnly?: boolean; replyRunning?: boolean; focusedTaskId?: string | null; focusedRoleId?: string | null; detailOnly?: boolean; compact?: boolean }>();
const emit = defineEmits<{ "return-to-chat": [target?: { taskId: string; nodeId: string }] }>();
const { ctx } = useApiContext();
const orch = useOrchestrationStore();
const analysis = useRequirementAnalysisStore();
const chat = useChatStore();
const presence = usePresenceStore();
const config = useConfigStore();
const router = useRouter();
const emptySnapshot: ChatWorkflowSnapshot = { recommendationEnabled: false, tasks: [] };
const snapshot = computed(() => chat.chatWorkflowSnapshotByThreadId[String(props.threadId)] ?? emptySnapshot);
const busy = ref(false);
const panelRoot = ref<HTMLElement | null>(null);
const spotlight = ref<{ taskId: string; nodeId: string } | null>(null);

/** 聚焦来自角色抽屉的精确待办，避免在并行节点中定位到其他任务。 */
async function focusTodo(target: { taskId: string; nodeId: string }) {
  spotlight.value = target;
  await nextTick();
  const todo = Array.from(panelRoot.value?.querySelectorAll<HTMLElement>("[data-workflow-todo]") ?? []).find(el =>
    el.dataset.workflowTask === target.taskId && el.dataset.workflowTodo === target.nodeId);
  todo?.focus({ preventScroll: true });
  todo?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}
defineExpose({ focusTodo, openArtifact });
const error = ref("");
const feedback = ref<Record<string, string>>({});
const branches = ref<Record<string, string>>({});
const reworkTask = ref<ChatWorkflowView | null>(null);
const reworkNode = ref("");
const reworkReason = ref("");
const artifactPreview = ref<ArtifactPresentationFile | null>(null);
const artifactTitle = ref("");
const artifactPreviewFullscreen = ref(false);
const stageDetail = ref<{
  instanceId: OrchestrationId;
  nodeId: string;
  title: string;
  nodeState: NodeExecutionState | null;
  node: WorkflowNode | null;
  workflowNodes: WorkflowNode[];
  loading: boolean;
  error: string | null;
} | null>(null);
const emptyStagePreview = buildArtifactPresentation(null);
const stageDetailFullscreen = ref(false);
let generation = 0;
let refreshSequence = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let requestController: AbortController | null = null;
let pollInFlight: Promise<void> | null = null;
let pollAgainAfterAction: boolean | null = null;
let failures = 0;
let failureCode: string | null = null;
let failedSnapshotOrder: number | null = null;
let panelActive = true;
// 运行中节点的耗时按秒递增；常开定时器只用于驱动本面板重渲染。
const now = ref(Date.now());
const ticker = setInterval(() => { now.value = Date.now(); }, 1000);
/** 推荐能力已移除：只展示启动中与已关联实例的任务，推荐/已交回会话的旧卡不再渲染。 */
const tasks = computed(() => snapshot.value.tasks.filter(v => v.task.state === "starting" || v.task.state === "linked"));
/** 本机已隐藏的卡片 id 集合（localStorage 按会话，刷新与切回会话都仍命中）。 */
const hiddenTaskIds = computed(() => hiddenWorkflowTaskIds(props.threadId));
/** 回复期间隐藏卡片；结束后从已加载快照中过滤本机隐藏的卡片。 */
const visibleTasks = computed(() => {
  if (props.replyRunning && !props.detailOnly) {
    return props.compact && spotlight.value ? tasks.value.filter(view => view.task.id === spotlight.value?.taskId
      && view.todos.some(todo => todo.nodeId === spotlight.value?.nodeId)) : [];
  }
  // 主会话只显示用户可以处理的待办。历史隐藏设置不影响这些操作。
  if (props.compact) return tasks.value.filter(view => view.todos.length || view.task.rework
    || (view.status === "completed" && !view.accepted && view.canAccept));
  if (props.focusedRoleId) return tasks.value.filter(view => view.task.id === props.focusedTaskId);
  return props.detailOnly ? tasks.value : visibleChatWorkflowCards(tasks.value, hiddenTaskIds.value);
});
const roleDetailsByTask = computed(() => new Map(visibleTasks.value.map(view => [view.task.id, filterSuperAgentRoleDetails(view, props.focusedRoleId)])));
/** 角色详情只在该角色有待办时引导用户回主会话处理。 */
const roleTab = ref("conversation");
const selectedRoleNodeId = ref<string>();
const roleView = computed(() => props.focusedRoleId ? visibleTasks.value[0] : undefined);
const roleStages = computed(() => roleView.value ? stageItems(roleView.value) : []);
/** 兼容同一角色参与多个节点的旧流程，优先定位正在运行或最近执行的节点。 */
const roleStage = computed(() => {
  const stages = roleStages.value;
  const recent = stages.filter(stage => stage.attempt)
    .sort((a, b) => (b.attempt?.startedAt ?? 0) - (a.attempt?.startedAt ?? 0));
  return stages.find(stage => stage.nodeId === selectedRoleNodeId.value)
    ?? recent.find(stage => stage.tone === "running")
    ?? stages.find(stage => stage.tone === "running")
    ?? recent[0]
    ?? stages.findLast(stage => stage.tone !== "idle")
    ?? stages[0];
});
watch([() => props.focusedRoleId, () => props.focusedTaskId], () => {
  roleTab.value = "conversation";
  selectedRoleNodeId.value = undefined;
});
const roleTodo = computed(() => {
  const nodeId = roleStage.value?.nodeId;
  const view = roleView.value;
  const deliveryAuthorization = nodeId === "delivery" && view?.task.workflow.edges.some(edge =>
    edge.sourceNodeId === "delivery-authorization" && edge.targetNodeId === nodeId);
  return view?.todos.find(todo => todo.nodeId === nodeId)
    ?? (deliveryAuthorization ? view?.todos.find(todo => todo.nodeId === "delivery-authorization") : undefined);
});
const roleArtifacts = computed(() => {
  const stage = roleStage.value;
  if (!stage) return [];
  return latestArtifacts((roleView.value?.artifacts ?? []).filter(artifact => artifact.nodeId === stage.nodeId
    && (stage.attempt ? artifact.attemptId === stage.attempt.id : !artifact.attemptId && stage.status === "completed")));
});
const roleChecks = computed(() => (roleView.value?.checks ?? []).filter(check => check.nodeId === roleStage.value?.nodeId));

/** 显示门禁和验收结论，保留尚未验证的状态。 */
function checkStatusLabel(passed: boolean | null): string {
  if (passed === null) return "未验证";
  return passed ? "通过" : "未通过";
}
const roleUpdates = computed(() => {
  const stage = roleStage.value;
  if (!stage || (!stage.attempt && stage.tone === "idle")) return [];
  return (roleView.value?.updates ?? []).filter(event =>
    (event.nodeId === stage.nodeId || (stage.attempt && !event.nodeId && !event.error))
    && (!stage.attempt || event.createdAt >= stage.attempt.startedAt)).sort((a, b) => a.createdAt - b.createdAt);
});
const roleEmptyText = computed(() => {
  if (roleStage.value?.deliveryReceipt) return "该节点由平台执行，交付回执见「成果与验证」。";
  if (roleStage.value?.tone === "running") return "正在等待本轮执行消息";
  if (roleStage.value?.status === "skipped") return "本次运行已跳过该节点";
  if (roleStage.value?.tone === "idle") return "节点尚未启动";
  return "本轮暂无执行对话";
});
const hasDrawerTodo = computed(() => props.detailOnly && visibleTasks.value.some(view => {
  if (!props.focusedRoleId) return view.todos.length > 0;
  const stages = roleDetailsByTask.value.get(view.task.id)?.stages ?? [];
  return view.todos.some(todo => stages.some(stage => stage.nodeId === todo.nodeId));
}));
/** 主会话关注最近启动的运行，抽屉反馈跟随所选任务和角色。 */
const visibleFailures = computed(() => {
  if (props.detailOnly) return visibleTasks.value.flatMap(view => resolveSuperAgentFailures(view, props.focusedRoleId)
    .map(failure => ({ ...failure, taskId: view.task.id })));
  if (!props.compact) return [];
  const latest = [...tasks.value].sort((a, b) => b.task.createdAt - a.task.createdAt)[0];
  return latest ? resolveSuperAgentFailures(latest).map(failure => ({ ...failure, taskId: latest.task.id })) : [];
});
/** 用户手动展开过的卡片 id；默认折叠态完全由判定函数推出，这里只记「点开过」的。 */
const expandedTaskIds = ref<Set<string>>(new Set());
/** 该卡是否可折叠成一行摘要（已结束、无待办、无待确认返工）。 */
function isFoldable(view: ChatWorkflowView): boolean { return !props.compact && !props.detailOnly && isChatWorkflowCardFoldable(view); }
/** 该卡当前是否处于折叠态：可折叠且用户未手动展开。 */
function isFolded(view: ChatWorkflowView): boolean { return !props.compact && !props.detailOnly && isChatWorkflowCardFolded(view, expandedTaskIds.value); }
/**
 * 切换单卡的展开态。写时复制：轮询只替换 snapshot 引用，按稳定 task.id 索引的集合不受影响。
 * 不清理已失效的 id：后端瞬时返回部分列表时清理会吞掉用户刚点开的展开，会话切换即整体释放。
 */
function toggleCardExpanded(taskId: string): void {
  const next = new Set(expandedTaskIds.value);
  if (next.has(taskId)) next.delete(taskId);
  else next.add(taskId);
  expandedTaskIds.value = next;
}
/** 本机隐藏该卡：仅记显示偏好，不删业务记录；只读会话下入口与执行双守卫。 */
function hideCard(taskId: string): void {
  if (props.readOnly) return;
  hideChatWorkflowCard(props.threadId, taskId);
}
const statusLabels: Record<string, string> = { pending: "等待执行", running: "执行中", paused: "已暂停", "waiting-start": "待启动", "waiting-approval": "待审核", "waiting-feedback": "待补充", completed: "执行完成", failed: "执行失败", cancelled: "已终止", queued: "排队中", skipped: "已跳过", ready: "待执行" };
function label(view: ChatWorkflowView): string {
  if (view.accepted) return "验收通过";
  if (view.status === "completed") return "执行完成，待验收";
  return view.status ? statusLabels[view.status] ?? view.status : view.task.state === "starting" ? "正在启动" : "待确认使用";
}
/** 状态标签配色：验收通过为绿、执行失败为红，其余走中性色。 */
function labelColor(view: ChatWorkflowView): string {
  if (view.accepted) return "green";
  return view.status === "failed" ? "red" : "default";
}
/** 流程是否处于活跃状态（可暂停）。 */
function isActive(view: ChatWorkflowView): boolean {
  return Boolean(view.status && CHAT_WORKFLOW_ACTIVE_STATUSES.has(view.status));
}
/** 待办的稳定键：跨卡片区分同一节点。 */
function todoKey(view: ChatWorkflowView, todo: ChatWorkflowTodo): string {
  return `${view.task.id}:${todo.nodeId}:${todo.version}`;
}
/**
 * 全量快照中恰有一条待补充且所在流程活跃时，才允许会话框接管。
 * 门禁待办也参与计数，但需要保留重新评估和忽略等人工动作。
 */
const composerInputKey = computed(() => {
  const candidates = snapshot.value.tasks.flatMap(view => view.todos
    .filter(todo => todo.actions.some(a => a.action === "resume_with_input"))
    .map(todo => ({ view, todo })));
  if (candidates.length !== 1) return "";
  const { view, todo } = candidates[0]!;
  if (todo.actions.some(a => a.action === "override")) return "";
  return isActive(view) ? todoKey(view, todo) : "";
});
/** 该待办已改由会话框补充：命中唯一键时隐藏内联输入与其自身动作按钮。readOnly 下不接管。 */
function isComposerInput(view: ChatWorkflowView, todo: ChatWorkflowTodo): boolean {
  return !props.readOnly && composerInputKey.value !== "" && composerInputKey.value === todoKey(view, todo);
}
/**
 * 可由会话框「审核通过：意见」直接提交的唯一待审核待办键；空串表示不能。
 * 判据与 composerInputKey 同构（含 approve 动作、全局恰好 1 个、所在流程 isActive），
 * 只读 snapshot.value.tasks 而非模板 tasks，避免「实际 2 个」被误判为唯一。
 * 多个待审核时前缀无法指向具体待办，提示会是假话，故只有唯一时才接管。
 */
const composerApprovalKey = computed(() => {
  const candidates = snapshot.value.tasks.flatMap(view => view.todos
    .filter(todo => todo.actions.some(a => a.action === "approve"))
    .map(todo => ({ view, todo })));
  if (candidates.length !== 1) return "";
  const { view, todo } = candidates[0]!;
  return isActive(view) ? todoKey(view, todo) : "";
});
/** 该待办可在会话框批准：只隐藏内联 textarea，动作按钮与分支选择保留。readOnly 下不接管。 */
function isComposerApproval(view: ChatWorkflowView, todo: ChatWorkflowTodo): boolean {
  return !props.readOnly && composerApprovalKey.value !== "" && composerApprovalKey.value === todoKey(view, todo);
}
type ChatWorkflowStage = ChatWorkflowView["stages"][number];
/** 流程条节点的视觉分档：已终结、进行中、等待人工、失败、已取消、未到达。 */
type StageTone = "done" | "running" | "attention" | "failed" | "cancelled" | "idle";
/** 已完成或跳过的节点算已终结。 */
function isStageFinished(status: ChatWorkflowStage["status"]): boolean {
  return status === "completed" || status === "skipped";
}
/** 节点视觉分档：失败/已取消/已终结优先于「进行中」判定，未到达的归 idle。 */
function stageToneOf(stage: ChatWorkflowStage): StageTone {
  if (isStageFinished(stage.status)) return "done";
  if (stage.status === "failed") return "failed";
  if (stage.status === "cancelled") return "cancelled";
  // 三种等待人工的状态由人推进，仍归「进行中」一档，与监控口径一致。
  if (stage.status === "waiting-start" || stage.status === "waiting-approval" || stage.status === "waiting-feedback") return "attention";
  if (isRunningLikeStatus(stage.status)) return "running";
  return "idle";
}
/** 该节点累计执行耗时文案：无执行区间时为空串，维持原状态文案。 */
function activeDurationText(stage: ChatWorkflowStage): string {
  const closed = Math.max(0, stage.activeMs ?? 0);
  const open = stage.activeSinceAt == null ? 0 : Math.max(0, now.value - stage.activeSinceAt);
  // 未执行过的节点不显示 0s；仍在执行的节点即使不足 1 秒也要显示数字。
  return closed > 0 || stage.activeSinceAt != null ? formatActiveDuration(closed + open) : "";
}
/** 耗时格式：不足 1 分钟 `45s`、不足 1 小时 `3m 07s`、超过 1 小时 `1h 05m`。 */
function formatActiveDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
/** 流程条渲染项：分档、文案、错误提示与连线着色一次算好，避免模板内重复求值。 */
/** 并行分支序号用带圈数字，超出十个时退回 #n，保证再长的分支也能标出归属。 */
const BRANCH_BADGES = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];

/** 生成当前视图的节点状态与耗时。 */
function stageItems(view: ChatWorkflowView) {
  const stages = roleDetailsByTask.value.get(view.task.id)?.stages ?? view.stages;
  return stages.map((stage, index) => {
    const tone = stageToneOf(stage);
    const statusText = nodeStatusLabel(stage.status);
    const previous = stages[index - 1];
    const branchIndex = typeof stage.parallelBranchIndex === "number" ? stage.parallelBranchIndex : null;
    return {
      ...stage,
      tone,
      // 未到达的节点不转圈，避免整列一起转。
      spinning: tone === "running" || tone === "attention",
      statusText,
      // 耗时与状态同行内联，节点高度不变。
      statusLine: [statusText, activeDurationText(stage)].filter(Boolean).join(" · "),
      title: [stage.label, statusText, stage.error].filter(Boolean).join(" · "),
      arrowDone: previous ? isStageFinished(previous.status) : false,
      terminal: isWorkflowTerminalNodeType(stage.nodeType),
      // 分支起点前用 ∥：它标志「这里开始并列」；同一分支内部仍是先后关系，照画箭头。
      // 起点由服务端按展示顺序标出——分支在数组里可能交错，用相邻序号比较会误判。
      parallelLink: stage.isBranchStart === true,
      // 分支内每个节点都带序号，避免后续节点看不出自己属于哪一支。
      branchBadge: branchIndex === null ? null : (BRANCH_BADGES[branchIndex] ?? `#${branchIndex + 1}`),
    };
  });
}
/** 点流程条节点立即打开弹框，实例和详情在框内加载。 */
async function openStageDetail(view: ChatWorkflowView, stage: ChatWorkflowStage) {
  const instanceId = view.task.instanceId;
  if (!instanceId) { message.info("团队协作尚未启动，暂无节点详情"); return; }
  stageDetail.value = {
    instanceId, nodeId: stage.nodeId, title: stage.label, nodeState: null,
    node: null, workflowNodes: [], loading: false, error: null,
  };
  await loadStageDetail();
}

/** 实例返回即展示节点；目录失败可重试，关闭或切换后禁止旧请求回写。 */
async function loadStageDetail(): Promise<void> {
  const detail = stageDetail.value;
  if (!detail || detail.loading) return;
  const scope = generation;
  const workspaceId = props.workspaceId;
  const threadId = props.threadId;
  const isCurrent = () => scope === generation && stageDetail.value === detail;
  const retry = Boolean(detail.error);
  detail.loading = true;
  detail.error = null;
  try {
    const instance = await orch.loadInstance(ctx.value, workspaceId, detail.instanceId, { loadDetails: false });
    if (!isCurrent()) return;
    if (!instance) throw new Error("运行实例不存在或已被清理，无法打开节点详情");
    const nodeState = instance.nodeStates[detail.nodeId];
    if (!nodeState) throw new Error("该节点尚未执行，暂无详情");
    const workflowNodes = instance.workflowSnapshot.nodes;
    detail.nodeState = nodeState;
    detail.node = workflowNodes.find((node) => node.id === detail.nodeId) ?? null;
    detail.workflowNodes = workflowNodes;
    await orch.ensureSelectedInstanceDetails(ctx.value, workspaceId, instance.id, {
      force: retry, allowNetworkHydration: isCurrent,
    });
  } catch (cause) {
    if (!isCurrent() || isCancelledRequestError(cause)) return;
    detail.error = cause instanceof Error ? cause.message : String(cause);
    const diagnostic = cause as { code?: string; requestId?: string; details?: { requestId?: string; serverRequestId?: string } } | null;
    console.error("[chat-workflow.node-detail.failed]", {
      code: diagnostic?.code ?? "CHAT_WORKFLOW_NODE_DETAIL_FAILED",
      requestId: diagnostic?.requestId ?? diagnostic?.details?.serverRequestId ?? diagnostic?.details?.requestId ?? null,
      workspaceId, threadId, instanceId: detail.instanceId, nodeId: detail.nodeId, rootCause: detail.error,
    });
  } finally {
    if (isCurrent()) detail.loading = false;
  }
}
/** 切换节点详情弹框的全屏态。 */
function toggleStageDetailFullscreen() { stageDetailFullscreen.value = !stageDetailFullscreen.value; }
const stageDesktopFullscreen = computed(() => stageDetailFullscreen.value && config.isDesktop);
const stageDetailWrapClass = computed(() => [
  "chat-workflow__node-detail-modal",
  stageDetailFullscreen.value ? "chat-workflow__node-detail-modal--fullscreen" : "",
  stageDesktopFullscreen.value ? "chat-workflow__node-detail-modal--desktop-fullscreen" : "",
].filter(Boolean).join(" "));
// 关闭弹框一律复位全屏态，Esc / 点遮罩 / 点 ✕ 都走 @cancel 关闭。
watch(stageDetail, (value) => { if (!value) stageDetailFullscreen.value = false; });

/** 使当前读取失效；恢复通知必须先隔离旧响应再启动新查询。 */
function invalidateCurrentRefresh(): void {
  refreshSequence++;
  requestController?.abort();
}

/** 清除当前会话查询的错误提示及退避状态。 */
function clearRefreshFailure(): void {
  error.value = "";
  failures = 0;
  failureCode = null;
  failedSnapshotOrder = null;
}

/** 当前请求才可回写快照；切换、隐藏或替换请求时取消旧读取。 */
async function refresh(scope: number): Promise<void> {
  if (scope !== generation) return;
  requestController?.abort();
  const controller = new AbortController();
  requestController = controller;
  const sequence = ++refreshSequence;
  const snapshotOrder = chat.beginChatWorkflowSnapshotRead();
  try {
    const result = await getChatWorkflow(ctx.value, props.workspaceId, props.threadId, controller.signal);
    if (scope !== generation || sequence !== refreshSequence || controller.signal.aborted) return;
    if (!result.ok) throw createApiResultError(result);
    chat.setChatWorkflowSnapshot(props.threadId, result, snapshotOrder);
    clearRefreshFailure();
  } catch (cause) {
    if (scope !== generation || sequence !== refreshSequence || controller.signal.aborted) return;
    if (!chat.isChatWorkflowSnapshotCurrent(props.threadId, snapshotOrder) || isCancelledRequestError(cause)) return;
    failedSnapshotOrder = snapshotOrder;
    if (handleWorkspacePersistenceFailure(cause, { workspaceId: props.workspaceId, operation: "chat-workflow.refresh" })) {
      failureCode = "CLIENT_DB_LOCK_TIMEOUT";
      error.value = "";
      return;
    }
    // 离线期间不展示面板错误条，恢复后由下一轮轮询自动刷新。
    if (handleWorkspaceClientOffline(cause, { scope: "chat-workflow.refresh", workspaceId: props.workspaceId, threadId: props.threadId }, { notify: false })) {
      failures++;
      failureCode = "CLIENT_OFFLINE";
      error.value = "";
      return;
    }
    failures++;
    failureCode = typeof (cause as { code?: unknown })?.code === "string" ? (cause as { code: string }).code : null;
    error.value = cause instanceof Error ? cause.message : String(cause);
    const details = (cause as { details?: { requestId?: unknown; serverRequestId?: unknown } })?.details;
    console.warn("[chat-workflow.read.failed]", { code: failureCode ?? "CHAT_WORKFLOW_FAILED", requestId: details?.serverRequestId ?? details?.requestId ?? null,
      workspaceId: props.workspaceId, threadId: props.threadId, rootCause: error.value });
  } finally {
    if (requestController === controller) requestController = null;
  }
}
/** 串行核对团队协作；操作成功允许重新验证升级状态，详情面板只按需刷新。 */
async function poll(scope: number, afterAction = false): Promise<void> {
  if (scope !== generation || getWorkspacePersistenceFailure(props.workspaceId)) return;
  if (afterAction && failureCode === "CLIENT_UPGRADE_REQUIRED") failureCode = null;
  if (document.hidden || !panelActive || (props.detailOnly && !afterAction) || failureCode === "CLIENT_UPGRADE_REQUIRED") return;
  if (pollInFlight) {
    if (afterAction) invalidateCurrentRefresh();
    pollAgainAfterAction = afterAction || pollAgainAfterAction === true;
    return pollInFlight;
  }
  clearTimeout(timer);
  pollInFlight = (async () => {
    try {
      await refresh(scope);
    } finally {
      pollInFlight = null;
    }
    if (pollAgainAfterAction !== null) {
      const queuedAfterAction = pollAgainAfterAction;
      pollAgainAfterAction = null;
      return poll(generation, queuedAfterAction);
    }
    if (scope !== generation || props.detailOnly || getWorkspacePersistenceFailure(props.workspaceId)) return;
    const delay = chatWorkflowPollDelay({ visible: panelActive && !document.hidden, snapshot: snapshot.value, errorCode: failureCode, failures });
    if (delay !== null) timer = setTimeout(() => void poll(scope), delay);
  })();
  return pollInFlight;
}
// 故障期间停掉后台轮询；只有统一健康检查解除后才重新读取真实状态。
watch(() => Boolean(getWorkspacePersistenceFailure(props.workspaceId)), blocked => {
  clearTimeout(timer);
  if (!blocked) void poll(generation);
});
/** 回到前台立即核对；后台取消请求和计时器。 */
function onVisibilityChanged(): void {
  clearTimeout(timer);
  if (document.hidden) requestController?.abort();
  else void poll(generation);
}
// 连接恢复先取消旧读，防止迟到结果覆盖当前状态。
watch(() => [config.connectionStatus, presence.clientForWorkspace(props.workspaceId)?.connectedAt,
  presence.runtimeStateForWorkspace(props.workspaceId).status], (current, previous) => {
  if (current[0] === "connected" && (previous[0] !== "connected" || current[1] !== previous[1]
    || current[2] === "online" && previous[2] !== "online")) {
    failures = 0; failureCode = null; invalidateCurrentRefresh(); void poll(generation);
  }
});
watch([() => props.replyRunning, () => chat.threadWorkflowByThreadId[String(props.threadId)]], () => void poll(generation));
// 同一会话收到新快照时，清除较早查询的失败；切换实例时隔离启动前已发出的查询。
watch([
  () => props.threadId,
  () => snapshot.value.tasks[0]?.task.instanceId,
  () => chat.chatWorkflowSnapshotOrderByThreadId[String(props.threadId)],
], ([threadId, instanceId], [previousThreadId, previousInstanceId]) => {
  if (threadId !== previousThreadId) return;
  const recovered = failedSnapshotOrder !== null && !chat.isChatWorkflowSnapshotCurrent(threadId, failedSnapshotOrder);
  if (recovered) clearRefreshFailure();
  if (instanceId !== previousInstanceId) {
    invalidateCurrentRefresh();
    void poll(generation);
  } else if (recovered && !pollInFlight) {
    void poll(generation);
  }
});
watch(() => [props.workspaceId, props.threadId], () => {
  generation++;
  pollAgainAfterAction = null;
  stageDetail.value = null;
  invalidateCurrentRefresh();
  clearRefreshFailure();
  busy.value = false;
  clearTimeout(timer);
  feedback.value = {}; branches.value = {}; reworkTask.value = null;
  // :key="thread.id" 重挂载已覆盖大部分场景，这处兜底 key 未变而 threadId 变的情况。
  expandedTaskIds.value = new Set();
  void poll(generation);
}, { immediate: true });
// 本机连接恢复独立于云端 WebSocket，立即重试原查询并隔离迟到响应。
watch(() => [config.localRuntimeReady, config.desktopClient?.connectedAt], (current, previous) => {
  if (!isDesktopWorkspace(config, props.workspaceId) || current[0] === previous[0] && current[1] === previous[1]) return;
  failures = 0; failureCode = null;
  invalidateCurrentRefresh();
  void poll(generation);
});
onMounted(() => document.addEventListener("visibilitychange", onVisibilityChanged));
onActivated(() => { panelActive = true; void poll(generation); });
onDeactivated(() => { panelActive = false; stageDetail.value = null; clearTimeout(timer); requestController?.abort(); });
onUnmounted(() => {
  panelActive = false;
  generation++;
  pollAgainAfterAction = null;
  invalidateCurrentRefresh();
  clearTimeout(timer);
  clearInterval(ticker);
  document.removeEventListener("visibilitychange", onVisibilityChanged);
});

/** 合并当前会话的动作回包，只用它更新较旧的任务视图。 */
function applyActionView(view: ChatWorkflowView) {
  const current = snapshot.value;
  const previous = current.tasks.find(item => item.task.id === view.task.id);
  if (!previous || previous.task.version >= view.task.version) return;
  chat.setChatWorkflowSnapshot(props.threadId, {
    ...current,
    tasks: current.tasks.map(item => item.task.id === view.task.id ? view : item),
  });
}

/** 提交流程动作并刷新状态；失败后释放 busy，允许用户重试。 */
async function action(view: ChatWorkflowView, actionName: ChatWorkflowActionInput["action"], extras: Partial<ChatWorkflowActionInput> = {}) {
  if (busy.value || props.readOnly || props.replyRunning || props.focusedRoleId) return;
  busy.value = true;
  const scope = generation;
  try {
    const result = await actOnChatWorkflow(ctx.value, { workspaceId: props.workspaceId, threadId: props.threadId, taskId: view.task.id, requestId: createBrowserUuid(), expectedVersion: view.task.version, resultVersion: view.resultVersion ?? undefined, action: actionName, ...extras });
    if (scope !== generation) return;
    if (!result.ok) throw createApiResultError(result);
    applyActionView(result.view);
    await poll(scope, true);
  } catch (cause) {
    if (scope === generation) {
      if (handleWorkspaceClientOffline(cause, { scope: "chat-workflow.action", workspaceId: props.workspaceId, threadId: props.threadId })) return;
      if (handleWorkspacePersistenceFailure(cause, { workspaceId: props.workspaceId, operation: "chat-workflow.action" })) return;
      message.error(cause instanceof Error ? cause.message : String(cause));
      await poll(scope);
    }
  }
  finally { if (scope === generation) busy.value = false; }
}
/** 识别主会话中语义固定的内置提交授权，其他分支继续使用通用待办。 */
function isDeliveryAuthorization(view: ChatWorkflowView, todo: ChatWorkflowTodo): boolean {
  return Boolean(props.compact) && view.task.workflow.kind === "builtin" && todo.nodeId === "delivery-authorization"
    && todo.actions.length === 1 && todo.actions[0]?.action === "choose_branch"
    && todo.branches.length === 2 && todo.branches.some(branch => branch.nodeId === "end")
    && todo.branches.some(branch => branch.nodeId === "delivery");
}

const deliveryAuthorizationOptions = [
  { value: "end", title: "仅完成验证", description: "保留工作区改动" },
  { value: "delivery", title: "授权本地提交", description: "执行本地 Git 提交" },
] as const;

/** 构造待办动作负载，只读取当前任务和节点版本的输入。 */
function todoActionPayload(view: ChatWorkflowView, todo: ChatWorkflowTodo) {
  const key = todoKey(view, todo);
  return { nodeId: todo.nodeId, nodeVersion: todo.version, feedback: feedback.value[key], targetNodeId: branches.value[key] };
}

/** 等待编排工作区首屏需求列表加载完成，避免列表刷新把刚落下的选择清掉。 */
async function waitForOrchestrationIntakesReady(timeoutMs = 10_000): Promise<void> {
  await nextTick();
  const deadline = Date.now() + timeoutMs;
  while (orch.intakesLoading) {
    if (Date.now() >= deadline) throw new Error("编排工作区需求列表加载超时");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
/** 打开执行详情：切到编排工作区的「需求编排」并选中该团队协作所属需求与实例。 */
async function openDetails(view: ChatWorkflowView) {
  const instanceId = view.task.instanceId;
  const intakeId = view.task.intakeId;
  if (!instanceId || !intakeId) return;
  try {
    // 侧边栏 segmented 的唯一真源是 analysis.viewMode，不切模式会落在「原始需求」。
    analysis.openIntakeMode();
    await router.push("/orchestration/workspace");
    // 首屏 hydration 会 resetForWorkspace 并重拉需求列表，必须等它就绪后再落选择。
    await waitForOrchestrationIntakesReady();
    const instance = await orch.loadInstance(ctx.value, props.workspaceId, instanceId as any, { loadDetails: true });
    if (!instance) throw new Error("运行实例不存在或已被清理，无法打开执行详情");
    orch.selectedIntakeId = intakeId as any;
    // 用实例上冻结的需求快照兜底，列表未收录该需求时消费端守卫也能通过。
    orch.selectedIntakeSnapshot = instance.intakeSnapshot;
    orch.dispatchUiIntent({ kind: "open_monitor", intakeId: intakeId as any, instanceId: instanceId as any, nodeId: null });
  } catch (cause) {
    if (handleWorkspaceClientOffline(cause, { scope: "chat-workflow.open-details", workspaceId: props.workspaceId, threadId: props.threadId })) return;
    if (handleWorkspacePersistenceFailure(cause, { workspaceId: props.workspaceId, operation: "chat-workflow.open-details" })) return;
    message.error(cause instanceof Error ? cause.message : String(cause));
  }
}
/**
 * 同一节点的同一产物只保留最新版本：节点重跑是「INSERT 新行 + version 递增」，后端会全量返回历史行。
 * 标题由后端拼成 `${节点标签} 输出 v${version}`，去掉尾部版本号即为产物名称，分组键取「节点 + 产物名称」。
 * 边界：标题不含空格+版本号后缀时按不合并处理（退化为现状，不会误删产物）；输出顺序沿用入参顺序。
 */
function latestArtifacts(artifacts: ChatWorkflowView["artifacts"]): ChatWorkflowView["artifacts"] {
  const keyOf = (artifact: ChatWorkflowView["artifacts"][number]) => `${artifact.nodeId}::${artifact.title.replace(/\s+v\d+$/u, "")}`;
  const latest = new Map<string, ChatWorkflowView["artifacts"][number]>();
  for (const artifact of artifacts) {
    const current = latest.get(keyOf(artifact));
    if (!current || artifact.version > current.version) latest.set(keyOf(artifact), artifact);
  }
  // 保持后端按产出时间升序的原始顺序，只把非最新的历史版本剔掉。
  return artifacts.filter(artifact => latest.get(keyOf(artifact)) === artifact);
}
/** 打开产物预览：复用编排产物展示层的解析，按落盘格式渲染而不是把 contentJson 当纯文本。 */
async function openArtifact(id: string, title: string) {
  try {
    const [artifactResult, filesResult] = await Promise.all([
      getOrchArtifact(ctx.value, { workspaceId: props.workspaceId, artifactId: id as any }),
      listOrchArtifactFiles(ctx.value, { workspaceId: props.workspaceId, artifactId: id }),
    ]);
    if (!artifactResult.ok) throw createApiResultError(artifactResult);
    if (!filesResult.ok) throw createApiResultError(filesResult);
    if (!artifactResult.artifact) throw new Error("产物不存在或已被清理，请刷新后重试");
    artifactTitle.value = title;
    artifactPreview.value = buildArtifactPresentation(artifactResult.artifact, filesResult.files);
  } catch (cause) {
    if (handleWorkspaceClientOffline(cause, { scope: "chat-workflow.artifact", workspaceId: props.workspaceId, threadId: props.threadId })) return;
    if (handleWorkspacePersistenceFailure(cause, { workspaceId: props.workspaceId, operation: "chat-workflow.artifact" })) return;
    message.error(cause instanceof Error ? cause.message : String(cause));
  }
}
/** 切换产物预览弹框的全屏态。 */
function toggleArtifactPreviewFullscreen() { artifactPreviewFullscreen.value = !artifactPreviewFullscreen.value; }
const artifactDesktopFullscreen = computed(() => artifactPreviewFullscreen.value && config.isDesktop);
const artifactPreviewWrapClass = computed(() => [
  "chat-workflow__preview-modal",
  artifactPreviewFullscreen.value ? "chat-workflow__preview-modal--fullscreen" : "",
  artifactDesktopFullscreen.value ? "chat-workflow__preview-modal--desktop-fullscreen" : "",
].filter(Boolean).join(" "));
// 关闭弹框一律复位全屏态，Esc / 点遮罩 / 点 ✕ 都走 @cancel 关闭，因此全屏下 Esc 仍是直接关闭。
watch(artifactPreview, (value) => { if (!value) artifactPreviewFullscreen.value = false; });
function startRework(view: ChatWorkflowView) {
  reworkTask.value = view; reworkReason.value = "";
  reworkNode.value = view.task.workflow.nodes.find(n => n.type === "role")?.id ?? "";
}
/** 提交返工方案后核对当前会话，切换会话时不接受旧回包。 */
async function prepareRework() {
  if (busy.value || !reworkTask.value || !reworkReason.value.trim()) return;
  busy.value = true;
  const scope = generation;
  try {
    const result = await planChatWorkflowRework(ctx.value, { workspaceId: props.workspaceId, threadId: props.threadId, taskId: reworkTask.value.task.id, nodeId: reworkNode.value, reason: reworkReason.value });
    if (scope !== generation) return;
    if (!result.ok) throw createApiResultError(result);
    applyActionView(result.view);
    reworkTask.value = null;
    await poll(scope, true);
  } catch (cause) {
    if (scope !== generation) return;
    if (handleWorkspaceClientOffline(cause, { scope: "chat-workflow.rework", workspaceId: props.workspaceId, threadId: props.threadId })) return;
    if (handleWorkspacePersistenceFailure(cause, { workspaceId: props.workspaceId, operation: "chat-workflow.rework" })) return;
    message.error(cause instanceof Error ? cause.message : String(cause));
  }
  finally { if (scope === generation) busy.value = false; }
}
</script>

<template>
  <div v-if="props.focusedRoleId" class="role-run">
    <header v-if="roleStage && roleView" class="role-run__summary">
      <div class="role-run__task" :title="roleView.task.title">{{ roleView.task.title }}</div>
      <div class="role-run__heading">
        <a-select v-if="roleStages.length > 1" :value="roleStage.nodeId" aria-label="执行节点"
          :options="roleStages.map(stage => ({ value: stage.nodeId, label: stage.label }))" @update:value="selectedRoleNodeId = String($event)" />
        <strong v-else>{{ roleStage.label }}</strong>
        <a-tag :bordered="false" :color="({ running: 'processing', attention: 'warning', failed: 'error', done: 'success' } as Record<string, string>)[roleStage.tone]">{{ roleTodo ? statusLabels[roleTodo.status] : roleStage.statusText }}</a-tag>
      </div>
      <div v-if="roleStage.attempt || activeDurationText(roleStage)" class="role-run__meta">
        <span v-if="roleStage.attempt">第 {{ roleStage.attempt.number }} 轮</span>
        <span v-if="activeDurationText(roleStage)">{{ activeDurationText(roleStage) }}</span>
        <a-tag v-if="roleStage.attempt?.execution?.model" :bordered="false">
          {{ roleStage.attempt.execution.model }}<template v-if="roleStage.attempt.execution.effort"> · {{ roleStage.attempt.execution.effort }}</template>
        </a-tag>
      </div>
      <a-alert v-if="roleStage.error && roleStage.tone === 'failed'" type="error" show-icon message="执行失败" :description="roleStage.error" />
      <div v-if="roleTodo" class="role-run__pending" role="status" aria-live="polite">
        <span class="role-run__pending-icon" aria-hidden="true"><CircleAlert :size="17" /></span>
        <div class="role-run__pending-copy">
          <strong class="role-run__pending-title">{{ roleTodo.label }}</strong>
          <p v-if="roleTodo.question" class="role-run__pending-question">{{ roleTodo.question }}</p>
        </div>
        <a-button class="role-run__pending-action" size="small" @click="emit('return-to-chat', { taskId: roleView.task.id, nodeId: roleTodo.nodeId })">
          去主会话处理<ArrowRight :size="14" />
        </a-button>
      </div>
    </header>
    <a-alert v-if="error" class="role-run__error" type="error" show-icon :message="error">
      <template #action><a-button size="small" @click="poll(generation)">重试</a-button></template>
    </a-alert>
    <template v-if="roleStage">
      <a-tabs v-model:active-key="roleTab" class="role-run__tabs" size="small" :tab-bar-gutter="24" :tab-bar-style="{ marginBottom: 0 }">
        <a-tab-pane key="conversation" tab="执行对话" />
        <a-tab-pane key="results" :tab="roleArtifacts.length ? '成果与验证 (' + roleArtifacts.length + ')' : '成果与验证'" />
        <a-tab-pane key="timeline" tab="运行记录" />
      </a-tabs>
      <SuperAgentRoleConversation v-if="roleTab === 'conversation'" :key="roleStage.nodeId"
        :workspace-id="workspaceId" :attempt="roleStage.attempt" :running="roleStage.tone === 'running'" :empty-text="roleEmptyText" />
      <div v-else class="role-run__content">
        <template v-if="roleTab === 'results'">
          <a-alert v-if="roleStage.deliveryReceipt" type="success" show-icon message="本地交付回执" :description="roleStage.deliveryReceipt" />
          <div v-for="artifact in roleArtifacts" :key="artifact.id" class="role-run__result">
            <button type="button" class="role-run__file" @click="openArtifact(artifact.id, artifact.title)"><FileText :size="17" /><strong>{{ artifact.title }}</strong><span>版本 {{ artifact.version }}</span><ExternalLink :size="14" /></button>
            <p v-if="artifact.summary">{{ artifact.summary }}</p>
          </div>
          <div v-for="(check, index) in roleChecks" :key="`${check.criterion}:${index}`" class="role-run__result">
            <a-tag :bordered="false" :color="check.passed === null ? undefined : check.passed ? 'success' : 'error'">{{ checkStatusLabel(check.passed) }}</a-tag>
            <strong>{{ check.label || check.criterion }}</strong><p v-if="check.message">{{ check.message }}</p>
          </div>
          <a-empty v-if="!roleArtifacts.length && !roleChecks.length && !roleStage.deliveryReceipt" description="本轮暂无成果和验证结果" />
        </template>
        <a-timeline v-else-if="roleUpdates.length">
          <a-timeline-item v-for="event in roleUpdates" :key="event.id" :color="event.error ? 'red' : 'gray'">
            <time>{{ new Date(event.createdAt).toLocaleTimeString() }}</time><p>{{ event.text }}</p>
          </a-timeline-item>
        </a-timeline>
        <a-empty v-else description="本轮暂无运行记录" />
      </div>
    </template>
    <a-empty v-else-if="!error" class="role-run__empty" description="该角色尚无执行记录" />
  </div>
  <section v-if="props.focusedRoleId || visibleTasks.length || visibleFailures.length || error" ref="panelRoot" :class="{ 'chat-workflow': !props.focusedRoleId, 'chat-workflow--detail': !props.focusedRoleId && props.detailOnly, 'chat-workflow--compact': !props.focusedRoleId && props.compact }" :aria-label="props.focusedRoleId ? undefined : '会话团队协作'">
    <template v-if="!props.focusedRoleId">
    <a-alert v-if="error" type="warning" :message="error" show-icon />
    <a-button v-if="hasDrawerTodo" size="small" type="link" @click="emit('return-to-chat')">
      返回主会话处理
    </a-button>
    <details v-for="failure in visibleFailures" :key="`${failure.taskId}:${failure.nodeId}`" class="chat-workflow__failure">
      <summary>
        <CircleX :size="16" class="chat-workflow__failure-icon" aria-hidden="true" />
        <strong>{{ failure.label }}执行失败</strong>
        <span v-if="failure.reason === 'CLIENT_DB_LEGACY_ACCESS_REQUIRED'" class="chat-workflow__failure-meta">本地数据访问失败</span>
        <span class="chat-workflow__failure-toggle">详情 <ChevronDown :size="12" aria-hidden="true" /></span>
      </summary>
      <div class="chat-workflow__failure-detail">{{ failure.reason }}</div>
    </details>
    <article v-for="view in visibleTasks" :key="view.task.id" :class="{ 'chat-workflow__task': !props.compact }">
      <!-- 已结束且无人工信号的卡收成一行摘要，可展开回看完整卡片、也可仅在本机隐藏。 -->
      <div v-if="isFolded(view)" class="chat-workflow__summary">
        <a-tag :color="labelColor(view)">{{ label(view) }}</a-tag>
        <strong class="chat-workflow__summary-title">{{ view.task.title }}</strong>
        <span class="chat-workflow__summary-meta">{{ view.task.workflow.name }}</span>
        <a-button size="small" aria-expanded="false" @click="toggleCardExpanded(view.task.id)" data-analytics-event="chat_workflow_panel_toggle_card_expanded"><ChevronDown :size="14" />展开</a-button>
        <a-popconfirm v-if="!readOnly" title="仅在本机隐藏此团队协作卡片？需求编排工作区中的记录不受影响。" @confirm="hideCard(view.task.id)"><a-button size="small" :disabled="busy" data-analytics-event="chat_workflow_panel_hide_card"><EyeOff :size="14" />隐藏</a-button></a-popconfirm>
      </div>
      <template v-else>
        <div v-if="!props.compact" class="chat-workflow__title"><strong>{{ view.task.title }}</strong><a-button v-if="isFoldable(view)" size="small" aria-expanded="true" @click="toggleCardExpanded(view.task.id)" data-analytics-event="chat_workflow_panel_toggle_card_expanded"><ChevronUp :size="14" />收起</a-button></div>
        <div v-if="props.detailOnly" class="chat-workflow__meta">{{ props.focusedRoleId ? view.task.workflow.name + " · 角色详情" : view.task.workflow.name }}</div>
        <div v-if="!props.compact" class="chat-workflow__stages"><template v-for="(stage, index) in stageItems(view)" :key="stage.nodeId"><span v-if="index > 0" class="chat-workflow__arrow" :class="{ 'chat-workflow__arrow--done': stage.arrowDone, 'chat-workflow__arrow--parallel': stage.parallelLink }" aria-hidden="true"></span><a-tooltip :title="stage.title" placement="bottom"><button type="button" class="chat-workflow__stage" :class="[`chat-workflow__stage--${stage.tone}`, { 'chat-workflow__stage--terminal': stage.terminal, 'chat-workflow__stage--alert': Boolean(stage.error) }]" @click="openStageDetail(view, stage)" data-analytics-event="chat_workflow_panel_open_stage_detail"><span class="chat-workflow__stage-head"><Check v-if="stage.tone === 'done'" :size="12" /><X v-else-if="stage.tone === 'failed'" :size="12" /><Ban v-else-if="stage.tone === 'cancelled'" :size="12" /><LoaderCircle v-else-if="stage.spinning" class="chat-workflow__spinner" :size="12" /><Circle v-else :size="12" /><span v-if="stage.branchBadge" class="chat-workflow__stage-branch">{{ stage.branchBadge }}</span><span class="chat-workflow__stage-label">{{ stage.label }}</span></span><span class="chat-workflow__stage-status">{{ stage.statusLine }}</span></button></a-tooltip></template></div>
        <div v-if="!props.compact" class="chat-workflow__actions">
          <a-tag :color="labelColor(view)">{{ label(view) }}</a-tag>
          <a-button v-if="!props.focusedRoleId" size="small" @click="openDetails(view)" data-analytics-event="chat_workflow_panel_open_details"><ExternalLink :size="14" />执行详情</a-button>
          <a-button v-if="!props.focusedRoleId && view.status === 'paused'" size="small" :disabled="readOnly || busy || replyRunning" @click="action(view, 'resume')" data-analytics-event="chat_workflow_panel_action_resume"><Play :size="14" />恢复流程</a-button>
          <a-button v-else-if="!props.focusedRoleId && isActive(view)" size="small" :disabled="readOnly || busy || replyRunning" @click="action(view, 'pause')" data-analytics-event="chat_workflow_panel_action_pause"><Pause :size="14" />暂停流程</a-button>
          <a-popconfirm v-if="!props.focusedRoleId && isActive(view)" title="终止此团队协作？已产生的结果将保留。" @confirm="action(view, 'cancel')"><a-button size="small" danger :disabled="readOnly || busy || replyRunning" data-analytics-event="chat_workflow_panel_action_cancel"><Square :size="14" />终止流程</a-button></a-popconfirm>
        </div>
        <div v-for="todo in props.detailOnly ? [] : view.todos" :key="`${todo.nodeId}:${todo.version}`" class="chat-workflow__todo"
          :class="{ 'chat-workflow__delivery': isDeliveryAuthorization(view, todo) }"
          :data-workflow-task="view.task.id" :data-workflow-todo="todo.nodeId" tabindex="-1">
          <div v-if="isDeliveryAuthorization(view, todo)" class="chat-workflow__delivery-header">
            <strong class="chat-workflow__delivery-title">交付 · 待授权</strong>
            <span>是否授权本地 Git 提交？</span>
          </div>
          <template v-else>
            <strong>{{ todo.label }} · {{ statusLabels[todo.status] }}</strong>
            <p>{{ todo.question }}</p>
          </template>
          <MarkdownContent v-if="todo.summary" class="chat-workflow__todo-summary" :text="todo.summary" />
          <template v-if="isComposerInput(view, todo)">
            <p class="chat-workflow__todo-hint">请在下方会话框输入补充说明并发送</p>
            <div class="chat-workflow__actions"><a-button :disabled="readOnly || busy" @click="startRework(view)" data-analytics-event="chat_workflow_panel_start_rework"><RotateCcw :size="14" />提出修改</a-button></div>
          </template>
          <template v-else>
            <template v-if="isDeliveryAuthorization(view, todo)">
              <a-radio-group v-model:value="branches[todoKey(view, todo)]" class="chat-workflow__delivery-options"
                :name="todoKey(view, todo)" :disabled="readOnly || busy || replyRunning" role="radiogroup" aria-label="本地 Git 提交授权">
                <a-radio v-for="option in deliveryAuthorizationOptions" :key="option.value" :value="option.value"
                  class="chat-workflow__delivery-option"
                  :class="{ 'chat-workflow__delivery-option--selected': branches[todoKey(view, todo)] === option.value }">
                  <strong>{{ option.title }}</strong>
                  <span class="chat-workflow__delivery-description">{{ option.description }}</span>
                </a-radio>
              </a-radio-group>
              <details class="chat-workflow__delivery-note">
                <summary>添加说明（可选）</summary>
                <a-textarea v-model:value="feedback[todoKey(view, todo)]" aria-label="交付说明（可选）" :rows="2"
                  :disabled="readOnly || busy || replyRunning" />
              </details>
            </template>
            <template v-else>
              <p v-if="isComposerApproval(view, todo)" class="chat-workflow__todo-hint">可在下方会话框输入「审核通过：审核意见」提交；要打回重跑请点「提出修改」</p>
              <a-textarea v-else v-model:value="feedback[todoKey(view, todo)]" placeholder="审核意见或补充内容" :rows="2" :disabled="readOnly || busy" />
              <a-select v-if="todo.actions.some(a => a.action === 'choose_branch')" v-model:value="branches[todoKey(view, todo)]" placeholder="选择分支" :options="todo.branches.map(b => ({ label: b.label, value: b.nodeId }))" :disabled="readOnly || busy" />
            </template>
            <div class="chat-workflow__actions">
              <a-button v-if="isDeliveryAuthorization(view, todo)" type="primary" data-analytics-event="chat_workflow_panel_action_feedback"
                :disabled="readOnly || busy || replyRunning || !todo.branches.some(branch => branch.nodeId === branches[todoKey(view, todo)])"
                @click="action(view, 'feedback', { ...todoActionPayload(view, todo), feedbackAction: 'choose_branch' })">
                {{ branches[todoKey(view, todo)] === 'delivery' ? '授权并提交' : branches[todoKey(view, todo)] === 'end' ? '仅完成验证' : '确认选择' }}
              </a-button>
              <template v-else>
                <a-tooltip v-for="choice in todo.actions" :key="choice.action" :title="choice.effect">
                  <a-popconfirm v-if="choice.action === 'override'" title="确认忽略门禁并通过该节点？后续流程可能因缺少可靠结果而失败。" ok-text="确认忽略门禁" cancel-text="取消"
                    @confirm="action(view, 'feedback', { ...todoActionPayload(view, todo), feedbackAction: choice.action })">
                    <a-button danger :disabled="readOnly || busy" data-analytics-event="chat_workflow_panel_action_override"><Check :size="14" />{{ choice.label }}</a-button>
                  </a-popconfirm>
                  <a-button v-else :type="choice.action === 'approve' ? 'primary' : 'default'"
                    :disabled="readOnly || busy || (choice.action === 'choose_branch' && !branches[todoKey(view, todo)])"
                    @click="action(view, 'feedback', { ...todoActionPayload(view, todo), feedbackAction: choice.action })"
                    data-analytics-event="chat_workflow_panel_action_feedback"><Check :size="14" />{{ choice.label }}</a-button>
                </a-tooltip>
              </template>
              <a-button :disabled="readOnly || busy" @click="startRework(view)" data-analytics-event="chat_workflow_panel_start_rework"><RotateCcw :size="14" />提出修改</a-button>
            </div>
          </template>
        </div>
        <div v-for="artifact in props.compact ? [] : latestArtifacts(roleDetailsByTask.get(view.task.id)?.artifacts ?? [])" :key="artifact.id" class="chat-workflow__artifacts">
          <a-button type="link" @click="openArtifact(artifact.id, artifact.title)" data-analytics-event="chat_workflow_panel_open_artifact"><FileText :size="14" />{{ artifact.title }}</a-button>
          <p v-if="artifact.summary">{{ artifact.summary }}</p>
        </div>
        <template v-if="!props.focusedRoleId && (!props.compact && ['completed', 'failed', 'cancelled'].includes(view.status ?? '')
          || props.compact && view.status === 'completed' && !view.accepted && view.canAccept)">
          <component v-if="view.acceptance.length || (props.compact && view.checks.some(check => check.label))"
            :is="props.compact ? 'details' : 'div'" :class="{ 'chat-workflow__acceptance': props.compact }">
            <summary v-if="props.compact">验收明细</summary>
            <ul v-if="view.acceptance.length">
              <li v-for="criterion in view.acceptance" :key="criterion.text">
                {{ criterion.status === 'passed' ? '通过' : criterion.status === 'failed' ? '未通过' : '未验证' }}：{{ criterion.text }}<span v-if="criterion.evidence"> · {{ criterion.evidence }}</span>
              </li>
            </ul>
            <ul v-else>
              <li v-for="(check, index) in view.checks.filter(check => check.label)" :key="`${check.nodeId}:${index}`">
                {{ checkStatusLabel(check.passed) }}：{{ check.label }}<span v-if="check.message"> · {{ check.message }}</span>
              </li>
            </ul>
          </component>
          <div class="chat-workflow__actions"><a-button v-if="view.status === 'completed' && !view.accepted" type="primary" :disabled="readOnly || busy || replyRunning || !view.canAccept" @click="action(view, 'accept')" data-analytics-event="chat_workflow_panel_action_accept"><Check :size="14" />最终验收通过</a-button><a-button :disabled="readOnly || busy" @click="startRework(view)" data-analytics-event="chat_workflow_panel_start_rework"><RotateCcw :size="14" />提出修改</a-button></div>
        </template>
        <div v-if="!props.detailOnly && view.task.rework" class="chat-workflow__todo"><strong>待确认返工</strong><p>{{ view.task.rework.reason }}</p><p>影响阶段：{{ view.task.rework.affectedNodeIds.map(id => view.stages.find(s => s.nodeId === id)?.label ?? id).join(' / ') }}</p><a-button :disabled="readOnly || busy || view.resultVersion !== view.task.rework.resultVersion" @click="action(view, 'confirm_rework')" data-analytics-event="chat_workflow_panel_action_confirm_rework"><RotateCcw :size="14" />确认返工</a-button></div>
        <ul v-if="!props.compact && roleDetailsByTask.get(view.task.id)?.checks.length"><li v-for="(check, index) in roleDetailsByTask.get(view.task.id)?.checks" :key="`${check.nodeId}:${check.criterion}:${index}`">{{ checkStatusLabel(check.passed) }}：{{ check.message || check.label || check.criterion }}</li></ul>
        <details v-if="!props.compact && roleDetailsByTask.get(view.task.id)?.updates.length" class="chat-workflow__history" :open="props.detailOnly || undefined"><summary>执行记录</summary><div v-for="update in roleDetailsByTask.get(view.task.id)?.updates" :key="update.id"><time>{{ new Date(update.createdAt).toLocaleTimeString() }}</time> {{ update.text }}</div></details>
      </template>
    </article>
    </template>
    <a-modal :open="Boolean(reworkTask)" title="准备返工方案" ok-text="查看返工影响" :confirm-loading="busy" @ok="prepareRework" @cancel="reworkTask = null">
      <a-select v-model:value="reworkNode" class="chat-workflow__full" :options="reworkTask?.task.workflow.nodes.filter(n => n.type === 'role').map(n => ({ label: n.label, value: n.id }))" />
      <a-textarea v-model:value="reworkReason" :rows="4" placeholder="修改意见" class="chat-workflow__reason" />
    </a-modal>
    <a-modal
      :open="artifactPreview !== null"
      :width="artifactPreviewFullscreen ? '100vw' : '800px'"
      :wrap-class-name="artifactPreviewWrapClass"
      :footer="null"
      :closable="false"
      @cancel="artifactPreview = null"
    >
      <template #title>
        <div class="chat-workflow__preview-titlebar">
          <span class="chat-workflow__preview-titletext">{{ artifactTitle }}</span>
          <div class="chat-workflow__preview-actions">
            <a-tooltip :title="artifactPreviewFullscreen ? '还原' : '全屏查看'">
              <a-button size="small" type="text" :aria-label="artifactPreviewFullscreen ? '还原产物预览弹框' : '全屏查看产物预览弹框'" @click.stop="toggleArtifactPreviewFullscreen" data-analytics-event="chat_workflow_panel_toggle_artifact_preview_fullscreen">
                <component :is="artifactPreviewFullscreen ? FullscreenExitOutlined : FullscreenOutlined" />
              </a-button>
            </a-tooltip>
            <a-tooltip title="关闭预览">
              <a-button size="small" type="text" aria-label="关闭产物预览弹框" @click.stop="artifactPreview = null" data-analytics-event="chat_workflow_panel_close_artifact_preview">
                <X :size="14" />
              </a-button>
            </a-tooltip>
          </div>
        </div>
      </template>
      <div v-if="artifactPreview" class="chat-workflow__preview" :class="{ 'chat-workflow__preview--fullscreen': artifactPreviewFullscreen }"><ArtifactFilePreview :workspace-id="workspaceId" :preview="artifactPreview" /></div>
    </a-modal>
    <a-modal
      :open="stageDetail !== null"
      :width="stageDetailFullscreen ? '100vw' : '90%'"
      :wrap-class-name="stageDetailWrapClass"
      :footer="null"
      :closable="false"
      destroy-on-close
      @cancel="stageDetail = null"
    >
      <template #title>
        <div class="chat-workflow__node-detail-titlebar">
          <span class="chat-workflow__node-detail-titletext">{{ stageDetail?.title }}</span>
          <div class="chat-workflow__preview-actions">
            <a-tooltip :title="stageDetailFullscreen ? '还原' : '全屏查看'">
              <a-button size="small" type="text" :aria-label="stageDetailFullscreen ? '还原节点详情弹框' : '全屏查看节点详情弹框'" @click.stop="toggleStageDetailFullscreen" data-analytics-event="chat_workflow_panel_toggle_stage_detail_fullscreen">
                <component :is="stageDetailFullscreen ? FullscreenExitOutlined : FullscreenOutlined" />
              </a-button>
            </a-tooltip>
            <a-tooltip title="关闭预览">
              <a-button size="small" type="text" aria-label="关闭节点详情弹框" @click.stop="stageDetail = null" data-analytics-event="chat_workflow_panel_close_stage_detail">
                <X :size="14" />
              </a-button>
            </a-tooltip>
          </div>
        </div>
      </template>
      <div v-if="stageDetail" class="chat-workflow__node-detail" :class="{ 'chat-workflow__node-detail--fullscreen': stageDetailFullscreen }">
        <ArtifactFilePreview
          v-if="!stageDetail.nodeState"
          :workspace-id="workspaceId"
          :preview="emptyStagePreview"
          :loading="stageDetail.loading"
          :error="stageDetail.error"
          loading-text="正在加载节点详情..."
          @retry="loadStageDetail"
        />
        <template v-else>
          <a-alert v-if="stageDetail.error" type="error" :message="stageDetail.error" show-icon>
            <template #action><a-button size="small" :loading="stageDetail.loading" @click="loadStageDetail" data-analytics-event="chat_workflow_panel_load_stage_detail">重试</a-button></template>
          </a-alert>
          <NodeExecutionDetail :workspace-id="workspaceId" :instance-id="stageDetail.instanceId" :node-state="stageDetail.nodeState" :node="stageDetail.node" :workflow-nodes="stageDetail.workflowNodes" fill-height :artifacts="orch.selectedInstanceArtifacts" :prompt-snapshots="orch.selectedInstancePromptSnapshots" hide-headline-title />
        </template>
      </div>
    </a-modal>
  </section>
</template>

<style scoped>
.role-run { height: 100%; min-height: 0; display: flex; flex-direction: column; }
.role-run__summary { display: grid; gap: 10px; flex: none; max-height: 48dvh; overflow: auto; padding: 16px 20px; background: var(--app-panel-bg); }
.role-run__task, .role-run__meta, .role-run__file span, .role-run__content time { color: var(--app-muted); font-size: 12px; }
.role-run__task { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.role-run__heading, .role-run__meta, .role-run__file { display: flex; align-items: center; gap: 10px; }
.role-run__heading strong { font-size: 17px; }
/* 角色抽屉待办提示：低饱和暖色卡片承载待人工确认事项，避免默认告警条的大块黄底。 */
.role-run__pending { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 12px; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--app-warning, #f59e0b) 26%, var(--app-border)); border-radius: 12px; background: color-mix(in srgb, var(--app-warning, #f59e0b) 7%, var(--app-panel-bg)); }
.role-run__pending-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 999px; color: color-mix(in srgb, var(--app-warning, #f59e0b) 88%, var(--app-text)); background: color-mix(in srgb, var(--app-warning, #f59e0b) 16%, transparent); }
.role-run__pending-copy { flex: 1 1 180px; min-width: 0; display: grid; gap: 2px; }
.role-run__pending-title { font-size: 13px; font-weight: 600; line-height: 1.45; color: var(--app-text); overflow-wrap: anywhere; }
.role-run__pending-question { margin: 0; font-size: 12px; line-height: 1.5; color: var(--app-muted); overflow-wrap: anywhere; }
.role-run__pending-action.ant-btn { flex: none; display: inline-flex; align-items: center; gap: 4px; margin-left: auto; height: 28px; padding: 0 10px; border-radius: 999px; border-color: color-mix(in srgb, var(--app-warning, #f59e0b) 28%, var(--app-border)); background: var(--app-panel-bg); color: var(--app-text); font-size: 12px; box-shadow: none; }
.role-run__pending-action.ant-btn:hover,
.role-run__pending-action.ant-btn:focus-visible { color: var(--app-accent); border-color: color-mix(in srgb, var(--app-accent) 42%, var(--app-border)); background: color-mix(in srgb, var(--app-accent) 6%, var(--app-panel-bg)); }
.role-run__error { margin: 12px 20px; }
.role-run__tabs { padding: 0 20px; flex: none; }
.role-run__content { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 12px 20px 20px; }
.role-run__result { padding: 12px 0; border-bottom: 1px solid var(--app-border); overflow-wrap: anywhere; }
/* 成果文件为可点击链接，使用蓝色链接色区分普通文本；版本等元信息仍沿用次级灰。 */
.role-run__file { width: 100%; padding: 0; border: 0; background: transparent; color: #1677ff; text-align: left; cursor: pointer; }
.role-run__file strong { flex: 1; }
.role-run__file:hover { color: #4096ff; }
.role-run__result p, .role-run__content p { margin: 6px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.role-run__empty { flex: 1; display: grid; place-content: center; }
.chat-workflow__todo:focus { outline: 2px solid var(--app-accent); outline-offset: 2px; }

/* 左缩进与消息内容列对齐：消息行是「头像 + 行内间距」再放内容，卡片没有头像，需要补同样的偏移。
   取值跟随 apps/web/src/styles/messages.css 的 .msg-row gap 与 .msg-avatar width，改动需同步。 */
.chat-workflow { min-width: 0; margin: 12px 0 12px 38px; font-size: 13px; }
/* 抽屉内不跟随主会话的消息列缩进，与抽屉内容内边距保持左右一致。 */
.chat-workflow.chat-workflow--detail { margin-left: 0; }
.chat-workflow.chat-workflow--compact { margin-top: 4px; }
.chat-workflow__failure { color: var(--app-text); overflow-wrap: anywhere; }
.chat-workflow__failure > summary { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; padding: 5px 0; cursor: pointer; }
.chat-workflow__failure > summary::-webkit-details-marker { display: none; }
.chat-workflow__failure-icon { flex: none; color: var(--app-danger); }
.chat-workflow__failure-meta, .chat-workflow__failure-toggle, .chat-workflow__failure-detail { color: var(--app-muted); }
.chat-workflow__failure-toggle { display: inline-flex; align-items: center; gap: 2px; font-size: 12px; }
.chat-workflow__failure[open] .chat-workflow__failure-toggle svg { transform: rotate(180deg); }
.chat-workflow__failure-detail { padding: 2px 0 6px 24px; font-size: 12px; white-space: pre-wrap; }
.chat-workflow__title, .chat-workflow__actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.chat-workflow__task { border: 1px solid var(--border-color, #d9d9d9); border-radius: 6px; padding: 12px; margin-top: 10px; overflow-wrap: anywhere; }
.chat-workflow__title { justify-content: space-between; }
.chat-workflow__meta { color: var(--text-secondary, #777); margin-top: 4px; }
/* 折叠行：与卡片同宽的单行摘要，窄屏换行而非横向撑开；不设 overflow，不引入新的滚动盒。 */
.chat-workflow__summary { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.chat-workflow__summary-title { font-weight: 600; }
.chat-workflow__summary-meta { color: var(--text-secondary, #777); }
.chat-workflow__actions { margin-top: 10px; }
.chat-workflow__actions :deep(.ant-btn), .chat-workflow__artifacts :deep(.ant-btn), .chat-workflow__summary :deep(.ant-btn) { display: inline-flex; align-items: center; gap: 5px; height: auto; min-height: 28px; white-space: normal; max-width: 100%; }
/* 从左到右的流程条：单行横向滚动，节点不压缩、不换行。 */
.chat-workflow__stages { display: flex; flex-direction: row; align-items: stretch; margin-top: 10px; padding: 3px 0 4px; overflow-x: auto; overflow-y: hidden; }
/* 节点内容在框内左右居中：图标+标题成组居中，状态行同宽居中。 */
.chat-workflow__stage { --stage-tone: var(--app-muted); flex: 0 0 auto; display: flex; flex-direction: column; align-items: center; gap: 2px; min-width: 76px; max-width: 176px; padding: 6px 10px; border: 1px solid var(--app-border); border-radius: 8px; background: transparent; color: var(--app-text); font: inherit; text-align: center; cursor: pointer; }
/* 开始/终审用胶囊形，与中间的角色节点区分。 */
.chat-workflow__stage--terminal { border-radius: 999px; padding-inline: 14px; }
/* max-width 兜住居中后的长标题：不收窄就会向两侧溢出节点框，标题也不会走省略号。 */
.chat-workflow__stage-head { display: flex; align-items: center; gap: 5px; min-width: 0; max-width: 100%; }
.chat-workflow__stage-head > svg { flex: 0 0 auto; color: var(--stage-tone); }
.chat-workflow__stage-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
/* 并行分支序号：标出这个节点属于哪一条并行分支。 */
.chat-workflow__stage-branch { flex: 0 0 auto; font-size: 11px; line-height: 1; color: var(--app-accent); }
.chat-workflow__stage-status { font-size: 11px; color: var(--app-muted); }
/* 每档只声明一个色值，边框与底色由它派生；实心底色表示已发生或正在发生，无底色表示等待人工，虚线表示未到达。 */
.chat-workflow__stage--done { --stage-tone: var(--app-success); border-color: var(--stage-tone); background: color-mix(in srgb, var(--stage-tone) 12%, transparent); }
.chat-workflow__stage--running { --stage-tone: var(--app-accent); border-color: var(--stage-tone); background: color-mix(in srgb, var(--stage-tone) 12%, transparent); }
.chat-workflow__stage--attention { --stage-tone: var(--app-warning); border-color: var(--stage-tone); }
.chat-workflow__stage--failed { --stage-tone: var(--app-danger); border-color: var(--stage-tone); background: color-mix(in srgb, var(--stage-tone) 12%, transparent); }
.chat-workflow__stage--cancelled { --stage-tone: var(--app-muted); border-color: var(--stage-tone); }
.chat-workflow__stage--idle { border-style: dashed; }
/* 带错误原因的节点加红点，具体原因在 title 里。 */
.chat-workflow__stage--alert { position: relative; }
.chat-workflow__stage--alert::after { content: ""; position: absolute; top: -3px; right: -3px; width: 6px; height: 6px; border-radius: 50%; background: var(--app-danger); }
.chat-workflow__stages:not(.chat-workflow__stages--preview) .chat-workflow__stage:hover { box-shadow: var(--app-shadow-sm); }
.chat-workflow__stage:focus-visible { outline: none; box-shadow: var(--app-ring); }
/* 未启动的团队协作只做预览，点击不导航，因此不给悬停反馈。 */
.chat-workflow__stages--preview .chat-workflow__stage { cursor: default; }
.chat-workflow__arrow { flex: 0 0 auto; align-self: center; position: relative; width: 18px; height: 8px; }
.chat-workflow__arrow::before { content: ""; position: absolute; top: 50%; right: 5px; left: 0; border-top: 1px solid var(--app-border); }
.chat-workflow__arrow::after { content: ""; position: absolute; top: 50%; right: 4px; width: 4px; height: 4px; border-top: 1px solid var(--app-border); border-right: 1px solid var(--app-border); transform: translateY(-50%) rotate(45deg); }
.chat-workflow__arrow--done::before, .chat-workflow__arrow--done::after { border-color: var(--app-success); }
/* 并行段内改用 ∥：分支之间是并列关系，画箭头会被读成先后顺序。 */
.chat-workflow__arrow--parallel { height: auto; }
.chat-workflow__arrow--parallel::before {
  content: "∥";
  position: static;
  display: flex;
  align-items: center;
  justify-content: center;
  border-top: 0;
  font-size: 12px;
  line-height: 1;
  color: var(--app-muted);
}
.chat-workflow__arrow--parallel::after { content: none; }
.chat-workflow__todo { border-top: 1px solid var(--border-color, #ddd); padding-top: 10px; margin-top: 12px; }
/* 会话框接管的待补充待办只留一句原位提示；层次沿用 --app-muted，自动跟随亮/暗主题。 */
.chat-workflow__todo-hint { color: var(--app-muted); font-size: 12px; }
.chat-workflow__todo-summary { max-height: 240px; overflow: auto; overflow-wrap: anywhere; font-size: inherit; }
.chat-workflow__todo :deep(.ant-select) { width: 100%; margin-top: 8px; }
.chat-workflow__delivery {
  box-sizing: border-box;
  max-width: 720px;
  padding: 10px 12px;
  border: 1px solid var(--app-border);
  border-radius: var(--app-radius-sm);
  background: var(--app-bg-secondary);
}
.chat-workflow__delivery-header { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 10px; }
.chat-workflow__delivery-title { font-size: 14px; }
.chat-workflow__delivery-options {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  gap: 8px;
  margin-top: 8px;
}
.chat-workflow__delivery-option {
  align-items: center;
  margin: 0;
  padding: 6px 10px;
  border: 1px solid var(--app-border);
  border-radius: var(--app-radius-sm);
}
.chat-workflow__delivery-option--selected {
  background: color-mix(in srgb, var(--app-accent) 8%, transparent);
}
/* 关闭鼠标选中波纹，键盘焦点继续由 Radio 本身显示。 */
.chat-workflow__delivery-option :deep(.ant-radio-checked::after) { content: none; }
.chat-workflow__delivery-description { display: block; color: var(--app-muted); font-size: 12px; }
.chat-workflow__acceptance > summary { width: fit-content; color: var(--app-muted); cursor: pointer; }
.chat-workflow__acceptance > ul { max-height: min(240px, 30dvh); overflow: auto; overflow-wrap: anywhere; margin: 6px 0 0; }
.chat-workflow__delivery-note { margin-top: 6px; }
.chat-workflow__delivery-note > summary { width: fit-content; color: var(--app-muted); cursor: pointer; }
.chat-workflow__delivery-note[open] > summary { margin-bottom: 6px; }
.chat-workflow__spinner { vertical-align: -0.125em; animation: chat-workflow-spin 1s linear infinite; }
@keyframes chat-workflow-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .chat-workflow__spinner { animation: none; } }

/* 小屏下消息行改用 24px 头像 + 8px 间距，卡片缩进同步收窄。 */
@media (max-width: 767px) { .chat-workflow { margin-left: 32px; } }
.chat-workflow__full { width: 100%; }
.chat-workflow__reason { margin-top: 12px; }
.chat-workflow__history { margin-top: 12px; max-height: 180px; overflow: auto; }
.chat-workflow__history time { color: var(--text-secondary, #777); }
/* 预览器内部按 height:100% 布局，弹窗内需要一个确定高度的容器。 */
.chat-workflow__preview { height: 70vh; overflow: hidden; }
/* 全屏时高度由弹窗 flex 布局决定；必须写在上一行之后。 */
.chat-workflow__preview--fullscreen { flex: 1 1 auto; height: auto; min-height: 0; }
/* 标题栏与项目全屏详情弹窗一致：标题左对齐，右上方全屏/关闭按钮成组对齐。 */
.chat-workflow__preview-titlebar, .chat-workflow__node-detail-titlebar { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; width: 100%; box-sizing: border-box; }
.chat-workflow__preview-titletext, .chat-workflow__node-detail-titletext { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-workflow__preview-actions { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; }
/* 弹框内容被 antd teleport 到 body，scoped 选择器够不到内部元素，只能用整体包裹的 :global(A B)；
   width/top/margin 必须 !important，因为 antd 把宽度写进 .ant-modal 的内联 style。 */
:global(.chat-workflow__preview-modal .ant-modal-header),
:global(.chat-workflow__node-detail-modal .ant-modal-header) { display: flex; align-items: center; flex: 0 0 auto; min-height: 56px; padding: 0; margin: 0; border-bottom: 1px solid color-mix(in srgb, var(--app-border, #d9d9d9) 86%, transparent); }
:global(.chat-workflow__preview-modal--fullscreen .ant-modal-header),
:global(.chat-workflow__node-detail-modal--fullscreen .ant-modal-header) { padding: 0 24px; }
:global(.chat-workflow__preview-modal .ant-modal-title),
:global(.chat-workflow__node-detail-modal .ant-modal-title) { width: 100%; min-width: 0; }
@media (max-width: 640px) {
  :global(.chat-workflow__preview-modal .ant-modal-header),
  :global(.chat-workflow__node-detail-modal .ant-modal-header) { min-height: 52px; padding: 0; }
  :global(.chat-workflow__preview-modal--fullscreen .ant-modal-header),
  :global(.chat-workflow__node-detail-modal--fullscreen .ant-modal-header) { padding: 0 16px; }
}
/* 全屏铺满视口；桌面全屏保留 44px 顶栏，用 top/bottom 锚定避免视口单位缝隙。 */
:global(.chat-workflow__preview-modal--fullscreen.ant-modal-wrap),
:global(.chat-workflow__node-detail-modal--fullscreen.ant-modal-wrap) { overflow: hidden !important; }
:global(.chat-workflow__preview-modal--desktop-fullscreen.ant-modal-wrap),
:global(.chat-workflow__node-detail-modal--desktop-fullscreen.ant-modal-wrap) { top: 44px !important; bottom: 0 !important; height: auto !important; }
:global(.chat-workflow__preview-modal--fullscreen .ant-modal),
:global(.chat-workflow__node-detail-modal--fullscreen .ant-modal) { width: 100vw !important; max-width: 100vw !important; height: 100dvh !important; min-height: 100dvh !important; max-height: 100dvh !important; margin: 0 !important; top: 0 !important; padding-bottom: 0 !important; }
:global(.chat-workflow__preview-modal--desktop-fullscreen .ant-modal),
:global(.chat-workflow__node-detail-modal--desktop-fullscreen .ant-modal) { height: 100% !important; min-height: 100% !important; max-height: 100% !important; }
/* 补齐 Ant Design 焦点容器的高度，让百分比高度沿全屏弹框传递，预览内容才有确定高度可滚动。 */
:global(.chat-workflow__preview-modal--desktop-fullscreen .ant-modal > div:first-child),
:global(.chat-workflow__node-detail-modal--desktop-fullscreen .ant-modal > div:first-child) { height: 100%; }
:global(.chat-workflow__preview-modal--fullscreen .ant-modal-content),
:global(.chat-workflow__node-detail-modal--fullscreen .ant-modal-content) { display: flex; flex-direction: column; height: 100dvh !important; max-height: 100dvh !important; border-radius: 0; overflow: hidden; }
:global(.chat-workflow__preview-modal--desktop-fullscreen .ant-modal-content),
:global(.chat-workflow__node-detail-modal--desktop-fullscreen .ant-modal-content) { height: 100% !important; max-height: 100% !important; }
/* 全屏 body 作为纵向 flex 容器，内容区自身滚动，避免裁剪无滚动条。 */
:global(.chat-workflow__preview-modal--fullscreen .ant-modal-body),
:global(.chat-workflow__node-detail-modal--fullscreen .ant-modal-body) { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow: hidden !important; }
/* 节点详情同样按 fill-height 布局，容器给确定高度。 */
.chat-workflow__node-detail { height: 70vh; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
/* 全屏时高度由弹窗 flex 布局决定；必须写在上一行之后。 */
.chat-workflow__node-detail--fullscreen { flex: 1 1 auto; height: auto; min-height: 0; }
.chat-workflow p { margin: 8px 0; }
</style>
