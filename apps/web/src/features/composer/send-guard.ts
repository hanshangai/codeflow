import { type ThreadQueuePauseReason } from "@codeflowai/shared";

/**
 * 主按钮是否允许提交：
 * - allowDuringRunning=true：即使 active turn 在跑也可提交（提交即入队，由 chat-composer 决定走 send 还是 enqueue）
 * - allowDuringRunning=false：保持原行为（旧调用点兼容）
 */
export function shouldAllowComposerSend(input: {
  disabled: boolean;
  connected: boolean;
  hasWebSession: boolean;
  /** 仅真实本机普通聊天可独立于云端会话发送。 */
  localReady?: boolean;
  sending: boolean;
  hasModelRequirement: boolean;
  hasSelectedModel: boolean;
  hasContent: boolean;
  runningTurnId: string | null;
  allowDuringRunning?: boolean;
}): boolean {
  if (input.disabled) return false;
  if (!input.localReady && (!input.connected || !input.hasWebSession)) return false;
  if (input.sending) return false;
  if (input.runningTurnId && !input.allowDuringRunning) return false;
  if (input.hasModelRequirement && !input.hasSelectedModel) return false;
  return input.hasContent;
}

/**
 * Enter 触发提交；带辅助键的 Enter 留给换行；输入法组合期间一律不提交。
 * 运行中是否允许 Enter 由 allowDuringRunning 决定（与 shouldAllowComposerSend 对齐）。
 */
export function shouldSubmitOnEnter(input: {
  key: string;
  isComposing: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  runningTurnId: string | null;
  allowDuringRunning?: boolean;
}): boolean {
  if (input.key !== "Enter") return false;
  if (input.isComposing) return false;
  if (input.shiftKey || input.ctrlKey || input.metaKey || input.altKey) return false;
  if (input.runningTurnId && !input.allowDuringRunning) return false;
  return true;
}

/**
 * 根据回合和队列状态决定是否入队。编排节点和运行中的会话始终入队。
 * 空闲会话因用户中断暂停时走直发，由 Client 恢复队列。
 * 普通会话和节点讨论因回合失败暂停时只直发新消息，旧队列继续暂停。
 */
export function shouldEnqueueInsteadOfSend(input: {
  threadSubtype?: string | null;
  runningTurnId: string | null;
  queueLength: number;
  /** 队列当前的暂停原因；未暂停时为 null。 */
  queuePausedReason?: ThreadQueuePauseReason | null;
}): boolean {
  if (input.threadSubtype === "node") return true;
  if (input.runningTurnId) return true;
  if (input.queuePausedReason === "user_stop") return false;
  if (input.queuePausedReason === "turn_error" && (input.threadSubtype == null || input.threadSubtype === "node-discussion")) {
    return false;
  }
  return input.queueLength > 0;
}
