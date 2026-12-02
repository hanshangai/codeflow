/** 用户主动停止的 turn 登记；命令匹配后只在本进程内短期有效。 */
const USER_INTERRUPT_TTL_MS = 5 * 60_000;
const userInterrupts = new Map<string, number>();

/** 只由用户点击停止的请求入口登记；系统中断（切换 Key、工作区、编排、更新）不登记。 */
export function markUserInitiatedTurnInterrupt(turnId: string, now = Date.now()): void {
  const key = String(turnId ?? "").trim();
  if (!key) return;
  userInterrupts.set(key, now);
  for (const [id, at] of userInterrupts) {
    if (now - at > USER_INTERRUPT_TTL_MS) userInterrupts.delete(id);
  }
}

/** 会话钩子判断 manual_interrupt 是否来自用户主动操作。 */
export function isUserInitiatedTurnInterrupt(turnId: string, now = Date.now()): boolean {
  const key = String(turnId ?? "").trim();
  const at = userInterrupts.get(key);
  if (at === undefined) return false;
  if (now - at > USER_INTERRUPT_TTL_MS) {
    userInterrupts.delete(key);
    return false;
  }
  return true;
}
