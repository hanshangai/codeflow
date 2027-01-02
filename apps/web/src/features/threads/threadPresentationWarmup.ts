import type { ThreadId, WorkspaceId } from "@codeflowai/shared";
import type { ApiRequestContext } from "../../api/request";
import { warmThreadPresentation } from "../../api/threads";
import { isSharedWorkspaceSelectionId } from "../../utils/workspaceId";

type WarmTask = { ctx: ApiRequestContext; workspaceId: WorkspaceId; threadId: ThreadId; key: string };

const HOVER_DELAY_MS = 150;
const IDLE_DELAY_MS = 800;
const RECENT_WARM_LIMIT = 3;
const warmedKeys = new Set<string>();
const queuedKeys = new Set<string>();
const queue: WarmTask[] = [];
let activeWorkspaceId = "";
let running: WarmTask | null = null;
let runningAbort: AbortController | null = null;
let hoverTimer: ReturnType<typeof setTimeout> | null = null;
let hoverKey = "";
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let idleCallback: number | null = null;

function scopeKey(workspaceId: WorkspaceId | string, threadId: ThreadId | string): string {
  return `${String(workspaceId)}::${String(threadId)}`;
}

/** 清理空闲预热计时器，避免列表清空后仍预热旧候选项。 */
function clearIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (idleCallback != null) {
    if (typeof cancelIdleCallback === "function") cancelIdleCallback(idleCallback);
    idleCallback = null;
  }
}

/** 清理尚未触发的悬停与空闲计时器；不回滚已入队任务。 */
function clearPendingTimers(): void {
  if (hoverTimer) {
    clearTimeout(hoverTimer);
    hoverTimer = null;
  }
  hoverKey = "";
  clearIdleTimer();
}

/** 工作区切换或列表卸载时中止在途预热、清空队列与完成标记。 */
export function resetThreadPresentationWarmup(workspaceId?: WorkspaceId | string | null): void {
  if (workspaceId != null && activeWorkspaceId === String(workspaceId)) return;
  clearPendingTimers();
  queue.length = 0;
  queuedKeys.clear();
  warmedKeys.clear();
  runningAbort?.abort();
  runningAbort = null;
  running = null;
  activeWorkspaceId = workspaceId == null ? "" : String(workspaceId);
}

function isWarmEligible(workspaceId: WorkspaceId, threadId: ThreadId): boolean {
  if (isSharedWorkspaceSelectionId(workspaceId)) return false;
  const key = scopeKey(workspaceId, threadId);
  return !warmedKeys.has(key) && !queuedKeys.has(key) && running?.key !== key;
}

function enqueueTask(task: WarmTask): void {
  if (!isWarmEligible(task.workspaceId, task.threadId)) return;
  queuedKeys.add(task.key);
  queue.push(task);
  void runWarmQueue();
}

/** 单飞串行消费预热队列；失败只影响预热，点击打开仍走正常加载和错误展示。 */
async function runWarmQueue(): Promise<void> {
  if (running || queue.length === 0) return;
  const task = queue.shift()!;
  running = task;
  queuedKeys.delete(task.key);
  const controller = new AbortController();
  runningAbort = controller;
  try {
    const result = await warmThreadPresentation(task.ctx, { workspaceId: task.workspaceId, threadId: task.threadId }, { signal: controller.signal });
    if (result.ok) {
      if (!controller.signal.aborted) warmedKeys.add(task.key);
    } else if (!controller.signal.aborted) {
      console.warn("[thread-presentation.warm.failed]", { code: "THREAD_PRESENTATION_WARM_FAILED",
        workspaceId: task.workspaceId, threadId: task.threadId, rootCause: result.message });
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      console.warn("[thread-presentation.warm.failed]", { code: "THREAD_PRESENTATION_WARM_ERROR",
        workspaceId: task.workspaceId, threadId: task.threadId, rootCause: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    // 仅当前任务仍持有运行槽时释放，避免被中止的旧任务清掉新工作区的在途任务。
    if (runningAbort === controller) {
      runningAbort = null;
      running = null;
    }
    if (!controller.signal.aborted) void runWarmQueue();
  }
}

/** 悬停 150ms 后预热该会话的展示投影；离开可取消尚未触发的预热。 */
export function warmThreadPresentationOnHover(ctx: ApiRequestContext, workspaceId: WorkspaceId | null | undefined, threadId: ThreadId): void {
  const normalizedWorkspace = String(workspaceId ?? "").trim();
  if (!normalizedWorkspace || isSharedWorkspaceSelectionId(workspaceId)) return;
  if (activeWorkspaceId !== normalizedWorkspace) resetThreadPresentationWarmup(normalizedWorkspace);
  if (!isWarmEligible(normalizedWorkspace as WorkspaceId, threadId)) return;
  const key = scopeKey(normalizedWorkspace, threadId);
  if (hoverTimer && hoverKey === key) return;
  if (hoverTimer) {
    clearTimeout(hoverTimer);
    hoverTimer = null;
  }
  hoverKey = key;
  hoverTimer = setTimeout(() => {
    hoverTimer = null;
    hoverKey = "";
    enqueueTask({ ctx, workspaceId: normalizedWorkspace as WorkspaceId, threadId, key });
  }, HOVER_DELAY_MS);
}

/** 取消指定会话尚未触发的悬停预热。 */
export function cancelThreadPresentationWarmupHover(threadId: ThreadId): void {
  if (!hoverTimer || hoverKey !== scopeKey(activeWorkspaceId, threadId)) return;
  clearTimeout(hoverTimer);
  hoverTimer = null;
  hoverKey = "";
}

/** 空闲时预热最近可见的会话，限制条数并串行执行，避免与列表加载抢资源。 */
export function scheduleThreadPresentationWarmup(ctx: ApiRequestContext, workspaceId: WorkspaceId | null | undefined, threadIds: readonly ThreadId[]): void {
  const normalizedWorkspace = String(workspaceId ?? "").trim();
  if (!normalizedWorkspace || isSharedWorkspaceSelectionId(workspaceId)) return;
  if (activeWorkspaceId !== normalizedWorkspace) resetThreadPresentationWarmup(normalizedWorkspace);
  clearIdleTimer();
  if (threadIds.length === 0) return;
  const tasks = threadIds
    .slice(0, RECENT_WARM_LIMIT)
    .map(threadId => ({ ctx, workspaceId: normalizedWorkspace as WorkspaceId, threadId, key: scopeKey(normalizedWorkspace, threadId) }))
    .filter(task => isWarmEligible(task.workspaceId, task.threadId));
  if (!tasks.length) return;
  const run = () => {
    idleTimer = null;
    idleCallback = null;
    for (const task of tasks) enqueueTask(task);
  };
  if (typeof requestIdleCallback === "function") {
    idleCallback = requestIdleCallback(run, { timeout: 1500 });
  } else {
    idleTimer = setTimeout(run, IDLE_DELAY_MS);
  }
}
