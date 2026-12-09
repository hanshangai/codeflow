import { computed, ref, watchEffect } from "vue";

const COMPLETED_NOTICE_MS = 3_000;

type MonitoredTask = { noticeId: string; status: string; exitedAt: number | null; succeeded: boolean };

/** 仅合并同一回合、同一进程的已记录失败，其他任务和错误继续各自显示。 */
export function isDuplicateManagedTaskFailure(
  task: { serviceId: string; status: string; exitedAt: number | null; succeeded: boolean; progress?: { turnId?: string | null } | null },
  items: readonly { kind: string; type?: string; code?: string; turnId?: string; text?: string }[],
): boolean {
  if (task.exitedAt == null || task.succeeded || task.status === "stopped" || !task.progress?.turnId) return false;
  const prefix = `错误：后台任务「${task.serviceId}」运行失败（`;
  return items.some(item => item.kind === "systemMessage" && item.type === "error" && item.code === "MANAGED_TURN_TASK_FAILED"
    && item.turnId === task.progress?.turnId && item.text?.startsWith(prefix));
}

/** 只为成功退出的任务计算提示到期时间。 */
function expiresAt(task: MonitoredTask): number | null {
  return task.status === "exited" && task.succeeded && task.exitedAt !== null
    ? task.exitedAt + COMPLETED_NOTICE_MS
    : null;
}

/** 显隐只作用于提示层，进程查询和历史详情继续使用原快照。 */
export function useManagedTaskNotices<T extends MonitoredTask>(tasks: () => readonly T[]) {
  const now = ref(Date.now());
  const dismissed = ref<ReadonlySet<string>>(new Set());
  const visible = computed(() => tasks().filter(task =>
    !dismissed.value.has(task.noticeId) && (expiresAt(task) ?? Infinity) > now.value));

  watchEffect(onCleanup => {
    const currentTime = Date.now();
    now.value = currentTime;
    let deadline = Infinity;
    for (const task of visible.value) deadline = Math.min(deadline, expiresAt(task) ?? Infinity);
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => { now.value = Date.now(); }, deadline - currentTime);
    onCleanup(() => clearTimeout(timer));
  });

  /** 记住本面板已关闭的任务实例，防止下一轮状态轮询重新显示。 */
  function dismiss(noticeId: string): void {
    dismissed.value = new Set([...dismissed.value, noticeId]);
  }

  return { visible, dismiss };
}
