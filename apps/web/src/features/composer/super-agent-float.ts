import { CHAT_WORKFLOW_ACTIVE_STATUSES, getPendingInteractionItems, type ChatWorkflowSnapshot, type ChatWorkflowView, type ConversationItem, type ThreadConversationState } from "@codeflowai/shared";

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

/** 从当前主会话完整消息记录生成工作流需求与澄清上下文；没有用户需求时不允许启动。 */
export function buildSuperAgentLaunchContext(
  conversation: ThreadConversationState | null | undefined,
  previousTask?: Pick<ChatWorkflowView["task"], "sourceTurnId" | "createdAt">,
): SuperAgentLaunchContext | null {
  const messages = (conversation?.items ?? []).filter((item): item is Extract<ThreadConversationState["items"][number], { kind: "message" }> =>
    item.kind === "message" && !item.actor && item.id?.startsWith("item_super_agent_") !== true && Boolean(item.text.trim()),
  );
  const boundary = previousTask?.sourceTurnId
    ? messages.findIndex(item => item.role === "user" && item.turnId === previousTask.sourceTurnId)
    : -1;
  // 来源消息被删除时，以已保存的启动时间识别下一轮需求。
  const nextUser = messages.findIndex((item, index) => item.role === "user" && (
    boundary >= 0 ? index > boundary : !previousTask || (item.createdAt ?? 0) > previousTask.createdAt
  ));
  const lastUser = messages.findLastIndex(item => item.role === "user");
  if (nextUser < 0 || !messages.slice(lastUser + 1).some(item => item.role === "assistant" && item.streamState !== "streaming" && item.phase !== "commentary")) return null;
  const firstUserMessage = messages[nextUser]!;
  return {
    goal: firstUserMessage.text.trim(),
    context: messages.map((item) => `${item.role === "user" ? "用户" : "助手"}：${item.text.trim()}`).join("\n"),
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
