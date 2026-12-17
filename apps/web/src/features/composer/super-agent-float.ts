import { CHAT_WORKFLOW_ACTIVE_STATUSES, getPendingInteractionItems, type ChatWorkflowSnapshot, type ChatWorkflowView, type ConversationItem, type ConversationMessage, type ThreadConversationState } from "@codeflowai/shared";

/** 会话是否存在待补充输入或待确认交互。 */
export function hasPendingSuperAgentInteraction(conversation: ThreadConversationState | null | undefined): boolean {
  return getPendingInteractionItems(conversation).length > 0;
}

/**
 * 会话出现待补充输入或待确认卡片时，角色头像浮窗让位给工具栏入口，
 * 避免浮窗覆盖上方的交互卡片及其按钮；待办处理完自动恢复浮窗。
 */
export function shouldCollapseSuperAgentFloat(
  rosterCount: number,
  conversation: ThreadConversationState | null | undefined,
): boolean {
  return rosterCount > 0 && hasPendingSuperAgentInteraction(conversation);
}

export const SUPER_AGENT_START_CONFIRMATION = "确认启动 Super Agent";

type SuperAgentLaunchContext = { goal: string; context: string };

/** 主会话的澄清与启动上下文不包含角色汇报或启动回执。 */
function mainChatMessages(conversation: ThreadConversationState | null | undefined): ConversationMessage[] {
  return (conversation?.items ?? []).filter((item): item is ConversationMessage =>
    item.kind === "message" && !item.actor && item.id?.startsWith("item_super_agent_") !== true,
  );
}

/** 只解析最新澄清回合最终回复末尾的启动提示，返回仍应显示的正文。 */
export function resolveSuperAgentStartPrompt(conversation: ThreadConversationState | null | undefined, workflowId: string) {
  const messages = mainChatMessages(conversation);
  let userIndex = messages.length - 1;
  while (userIndex >= 0 && messages[userIndex]!.role !== "user") userIndex--;
  const user = messages[userIndex];
  if (!user?.turnId || user.superAgentWorkflowId !== workflowId) return null;
  for (let i = messages.length - 1; i > userIndex; i--) {
    const reply = messages[i]!;
    if (reply.turnId !== user.turnId || reply.phase === "commentary" || !reply.text.trim()) continue;
    if (reply.streamState === "streaming") return null;
    const match = /(?:^|\r?\n)[ \t]*请在主会话发送[ \t]*[「“]确认启动 Super Agent[」”][ \t]*[，,][ \t]*由系统启动(?:该)?团队协作[。.]?$/u.exec(reply.text.trimEnd());
    if (!match) return null;
    return { itemId: String(reply.id), turnId: user.turnId, summary: reply.text.slice(0, match.index).trimEnd() || "需求澄清已完成。" };
  }
  return null;
}

/** 以所选团队协作本次澄清的首条用户需求作为标题来源，交接内容从这条消息起算。 */
export function buildSuperAgentLaunchContext(
  conversation: ThreadConversationState | null | undefined,
  workflowId: string,
  previousTask?: Pick<ChatWorkflowView["task"], "sourceTurnId" | "createdAt">,
): SuperAgentLaunchContext | null {
  const messages = mainChatMessages(conversation);
  const lastUser = messages.findLastIndex(item => item.role === "user");
  if (messages[lastUser]?.superAgentWorkflowId !== workflowId) return null;
  const previousLaunch = previousTask?.sourceTurnId
    ? messages.findIndex(item => item.role === "user" && item.turnId === previousTask.sourceTurnId)
    : -1;
  const otherConversation = messages.findLastIndex(item => item.role === "user" && item.superAgentWorkflowId !== workflowId);
  const boundary = Math.max(previousLaunch, otherConversation);
  // 上一次启动的来源被删除时，按时间排除那次澄清记录。
  const nextUser = messages.findIndex((item, index) => index > boundary && item.role === "user" && Boolean(item.text.trim())
    && (!previousTask || previousLaunch >= 0 || (item.createdAt ?? 0) > previousTask.createdAt));
  if (nextUser < 0) return null;
  const lastTurnId = messages[lastUser]!.turnId;
  if (!messages.slice(lastUser + 1).some(item => item.role === "assistant" && Boolean(item.text.trim())
    && (!lastTurnId || item.turnId === lastTurnId)
    && item.streamState !== "streaming" && item.phase !== "commentary")) return null;
  const clarification = messages.slice(nextUser);
  const clarificationTurns = new Set(clarification.filter(item => item.role === "user").map(item => item.turnId));
  return {
    goal: messages[nextUser]!.text.trim(),
    context: clarification.filter(item => item.text.trim() && (item.role === "user" || !item.turnId || clarificationTurns.has(item.turnId)))
      .map(item => `${item.role === "user" ? "用户" : "助手"}：${item.text.trim()}`).join("\n"),
  };
}

type SuperAgentSessionStatus = { kind: "running" | "waiting"; summary: string } | null;

/** 只把实际执行或等待用户决策的 Super Agent 任务投影到主会话处理中区域。 */
export function resolveSuperAgentSessionStatus(snapshot: ChatWorkflowSnapshot | null | undefined): SuperAgentSessionStatus {
  const candidates = (snapshot?.tasks ?? []).filter((view) =>
    view.task.state === "starting" || (view.task.state === "linked"
      && Boolean(view.status && view.status !== "paused" && CHAT_WORKFLOW_ACTIVE_STATUSES.has(view.status))),
  );
  const view = candidates.sort((left, right) => right.task.updatedAt - left.task.updatedAt)[0];
  if (!view) return null;
  const waiting = view.status === "waiting-start" || view.status === "waiting-approval" || view.status === "waiting-feedback";
  const summary = view.todos[0]?.label ?? view.updates.at(-1)?.text ?? view.task.title;
  return { kind: waiting ? "waiting" : "running", summary };
}

type SuperAgentRoleDetails = Pick<ChatWorkflowView, "stages" | "artifacts" | "updates" | "checks">;

/** 从当前节点状态读取失败原因，角色详情只展示所选角色的失败。 */
export function resolveSuperAgentFailures(view: ChatWorkflowView, roleId?: string | null) {
  const stages = roleId ? filterSuperAgentRoleDetails(view, roleId).stages : view.stages;
  const failures = stages.filter(stage => stage.status === "failed").map(stage => ({
    nodeId: stage.nodeId, label: stage.label, reason: stage.error?.trim() || "未记录失败原因",
  }));
  if (!roleId && view.status === "failed" && !failures.length) {
    const error = view.updates.findLast(update => !update.nodeId && update.error)?.error;
    return [{ nodeId: null, label: view.task.title, reason: error ?? "未记录失败原因" }];
  }
  return failures;
}

/** 按角色筛选节点过程与成果；无节点归属的常规流程事件仍保留。 */
export function filterSuperAgentRoleDetails(view: ChatWorkflowView, roleId: string | null | undefined): SuperAgentRoleDetails {
  const selectedRoleId = String(roleId ?? "").trim();
  if (!selectedRoleId) return { stages: view.stages, artifacts: view.artifacts, updates: view.updates, checks: view.checks };
  const nodeIds = new Set(view.task.workflow.nodes
    .filter((node) => node.type === "role" && String(node.roleId ?? "").trim() === selectedRoleId)
    .map((node) => node.id));
  return {
    stages: view.stages.filter((stage) => nodeIds.has(stage.nodeId)),
    artifacts: view.artifacts.filter((artifact) => nodeIds.has(artifact.nodeId)),
    updates: view.updates.filter(update => update.nodeId ? nodeIds.has(update.nodeId) : !update.error),
    checks: view.checks.filter((check) => nodeIds.has(check.nodeId)),
  };
}


/** 按实例、节点和轮次关联主会话汇报；老消息用已有的成果或轮次 ID 定位。 */
export function resolveSuperAgentReport(message: Pick<ConversationMessage, "id" | "actor">, snapshot: ChatWorkflowSnapshot | undefined) {
  const report = message.actor?.workflowReport;
  const id = String(message.id);
  const prefix = "item_orch_report_";
  if (!report && !id.startsWith(prefix)) return null;
  const attemptId = report?.attemptId ?? id.slice(prefix.length);
  const view = snapshot?.tasks.find(view => report ? view.task.instanceId === report.instanceId
    : view.stages.some(stage => stage.attempt?.id === attemptId) || view.artifacts.some(artifact => artifact.attemptId === attemptId));
  const nodeId = report?.nodeId ?? view?.stages.find(stage => stage.attempt?.id === attemptId)?.nodeId
    ?? view?.artifacts.find(artifact => artifact.attemptId === attemptId)?.nodeId;
  const nodeStage = view?.stages.find(stage => stage.nodeId === nodeId);
  const stageAttemptNo = nodeStage?.attempt?.number ?? nodeStage?.attemptNo ?? 0;
  const sameAttempt = nodeStage?.attempt?.id === attemptId;
  const reset = nodeStage?.status === "pending" || nodeStage?.status === "ready" || nodeStage?.status === "queued";
  const invalidated = !nodeStage?.attempt && (nodeStage?.status === "failed" || nodeStage?.status === "cancelled"
    || nodeStage?.status === "skipped" || nodeStage?.status === "waiting-feedback");
  const stage = sameAttempt || (invalidated && report?.attemptNo === stageAttemptNo) ? nodeStage : undefined;
  const superseded = !sameAttempt && Boolean((nodeStage?.attempt || reset && stageAttemptNo > 0)
    && (!report || stageAttemptNo >= report.attemptNo));
  const artifacts = new Map<string, Pick<ChatWorkflowView["artifacts"][number], "id" | "title" | "version" | "summary">>();
  const persisted = report?.artifact ? [report.artifact] : [];
  for (const artifact of [...persisted, ...(view?.artifacts.filter(item => item.nodeId === nodeId && item.attemptId === attemptId) ?? [])]) {
    const key = artifact.title.replace(/\s+v\d+$/u, "");
    if ((artifacts.get(key)?.version ?? 0) < artifact.version) artifacts.set(key, artifact);
  }
  return { stage, superseded, artifacts: [...artifacts.values()] };
}

/** 节点子会话可以复用，只保留当前执行绑定的用户消息及其后续回复和过程。 */
export function selectRoleAttemptMessages(items: ConversationItem[], turnIds: readonly string[]): ConversationItem[] {
  const selected = new Set(turnIds);
  let inAttempt = false;
  return items.filter(item => {
    const belongsToAttempt = "turnId" in item && item.turnId ? selected.has(item.turnId) : null;
    if (item.kind === "message" && item.role === "user") inAttempt = belongsToAttempt === true;
    if (belongsToAttempt === false || (belongsToAttempt === null && !inAttempt)) return false;
    return item.kind === "message" || item.kind === "process" || item.kind === "systemMessage";
  });
}
