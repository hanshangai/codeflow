import { snapshotDesktopStartupMode, type DesktopStartupMode, type WorkspaceId } from "@codeflowai/shared";
import { isWorkspaceSqliteSidecarFailure } from "../db/clientDb.js";

const workspaceRecoveryStages = ["cards", "assets", "prepare", "events", "queue", "orchestration"] as const;
type WorkspaceRecoveryStage = typeof workspaceRecoveryStages[number];

/** 在原恢复顺序内保留各工作区的首个未完成步骤。 */
export function createDesktopWorkspaceStartupRecovery(input: {
  workspaces: ReadonlyMap<WorkspaceId, string>;
  steps: Record<WorkspaceRecoveryStage, (workspaceId: WorkspaceId) => void | false | Promise<void | false>>;
  onDeferred(workspaceId: WorkspaceId, stage: WorkspaceRecoveryStage, requestId: string, error: unknown): void;
  track(work: Promise<void>): void;
  canRetry(): boolean;
  canRecoverWorkspace?(workspaceId: WorkspaceId): boolean;
  retryMs?: number;
}) {
  const pending = new Map<WorkspaceId, { directory: string; step: number; deferred?: boolean; timer?: ReturnType<typeof setTimeout> }>(
    [...input.workspaces].map(([workspaceId, directory]) => [workspaceId, { directory, step: 0 }]),
  );

  /** 每个步骤只隔离同一工作区且业务回调尚未开始的文件拒绝。 */
  const advance = async (workspaceId: WorkspaceId, end: number, requestId: string, signal?: AbortSignal, operation?: DesktopStartupOperation): Promise<void> => {
    const item = pending.get(workspaceId);
    if (!item || signal?.aborted) return;
    while (item.step <= end && input.canRecoverWorkspace?.(workspaceId) !== false) {
      if (signal?.aborted) return;
      if (input.workspaces.get(workspaceId) !== item.directory) {
        pending.delete(workspaceId);
        return;
      }
      const stage = workspaceRecoveryStages[item.step]!;
      try {
        if (await input.steps[stage](workspaceId) === false) {
          item.deferred = true;
          return;
        }
      }
      catch (error) {
        if (!isWorkspaceSqliteSidecarFailure(error) || error.workspaceId !== workspaceId) {
          if (!operation || signal?.aborted) throw error;
          pending.delete(workspaceId);
          operation.fail(error, stage === "queue" ? "queue" : "orchestration", requestId);
          return;
        }
        if (!signal?.aborted) {
          item.deferred = true;
          input.onDeferred(workspaceId, stage, requestId, error);
        }
        return;
      }
      item.step++;
    }
    if (item.step === workspaceRecoveryStages.length) pending.delete(workspaceId);
  };

  return {
    /** 仅在事件或会话队列尚未对账时阻止新会话，编排本身可能等待用户操作。 */
    isDeferred(workspaceId: WorkspaceId): boolean {
      const item = pending.get(workspaceId);
      return item?.deferred === true && item.step <= workspaceRecoveryStages.indexOf("queue");
    },
    /** 就绪阶段准备资产及事件；持有启动围栏时不触发队列或编排。 */
    async prepare(requestId: string, signal?: AbortSignal) {
      for (const workspaceId of pending.keys()) {
        if (signal?.aborted) return;
        await advance(workspaceId, workspaceRecoveryStages.indexOf("events"), requestId, signal);
      }
    },
    /** 从最后一个已完成步骤继续，取消后停止定时重试。 */
    start(operation: DesktopStartupOperation) {
      /** 关闭流程只取消未派发的定时回调，在途步骤由原运行时排空。 */
      const stop = () => {
        for (const item of pending.values()) if (item.timer) clearTimeout(item.timer);
      };
      operation.signal.addEventListener("abort", stop, { once: true });
      for (const [workspaceId, item] of pending) {
        let attempt = 0;
        const schedule = () => {
          if (!pending.size) operation.signal.removeEventListener("abort", stop);
          if (!pending.has(workspaceId) || operation.signal.aborted) return;
          item.timer = setTimeout(() => {
            item.timer = undefined;
            if (operation.signal.aborted) return;
            if (!input.canRetry()) { schedule(); return; }
            run();
          }, input.retryMs ?? 60_000);
          item.timer.unref();
        };
        const run = () => {
          const requestId = `${operation.requestId}:${workspaceId}:recovery:${++attempt}`;
          const work = advance(workspaceId, workspaceRecoveryStages.length - 1, requestId, operation.signal, operation).then(schedule, error => {
            if (operation.signal.aborted) throw error;
            operation.fail(error, "orchestration", requestId);
          });
          input.track(work);
        };
        run();
      }
      if (!pending.size) operation.signal.removeEventListener("abort", stop);
    },
  };
}

export type DesktopStartupOperation = {
  requestId: string;
  signal: AbortSignal;
  fail(cause: unknown, stage: "scheduled_tasks" | "scheduled_tasks_interval" | "queue" | "orchestration", requestId?: string): void;
};
export type DesktopStartupHooks = { recoverLocalEvents?(signal: AbortSignal): Promise<void>; recover(operation: DesktopStartupOperation): void };

/** 启动环境必须完整且规范；未知模式或半空身份不能自动放行。 */
export function readDesktopStartupMode(mode: string | undefined, continuationId: string | undefined): DesktopStartupMode {
  if ((mode === undefined || mode === "automatic") && continuationId === undefined) return { mode: "automatic" };
  return snapshotDesktopStartupMode({ mode, continuationId });
}

/** 只登记既有恢复owner，不等待长期业务结束，也不保存另一份执行状态。 */
export function createDesktopStartupRecovery(input: {
  scheduler: {
    start(operation?: { requestId: string; fail(cause: unknown, requestId: string): void }): void;
    syncAndTick(reason: string, requestId?: string): Promise<void>;
    isIsolatedLocalConfigScanFailure(error: unknown): boolean;
    isIsolatedAccountRequestScanFailure?(error: unknown): boolean;
    isIsolatedWorkspaceStorageScanFailure?(error: unknown): boolean;
  };
  recoverLocalEvents?(signal: AbortSignal): Promise<void>;
  onContinued?(): void;
} & ({
  recoverWorkspaces(operation: DesktopStartupOperation): void;
} | {
  recoverWorkspaces?: undefined;
  recoverQueue(): void | Promise<void>;
  recoverOrchestrations(): Promise<void>;
})): DesktopStartupHooks {
  return {
    recoverLocalEvents: input.recoverLocalEvents,
    /** 只隔离原调度器已明确失败的安全扫描，其余拒绝交同一生命周期关闭。 */
    recover(operation) {
      operation.signal.throwIfAborted();
      input.scheduler.start({ requestId: operation.requestId, fail: (cause, requestId) => operation.fail(cause, "scheduled_tasks_interval", requestId) });
      void input.scheduler.syncAndTick("desktop.ready", operation.requestId).then(undefined, cause => {
        // 仅隔离已安全记录的本机坏配置或桌面账号请求；原timer后续重新扫描。
        if (!input.scheduler.isIsolatedLocalConfigScanFailure(cause) && !input.scheduler.isIsolatedAccountRequestScanFailure?.(cause)
          && !input.scheduler.isIsolatedWorkspaceStorageScanFailure?.(cause)) operation.fail(cause, "scheduled_tasks");
      });
      operation.signal.throwIfAborted();
      if (input.recoverWorkspaces) input.recoverWorkspaces(operation);
      else {
        /** 队列准入可能等待 Writer，完成后再启动编排恢复。 */
        const recoverOrchestrations = (): void => {
          operation.signal.throwIfAborted();
          void input.recoverOrchestrations().then(undefined, cause => operation.fail(cause, "orchestration"));
        };
        const queue = input.recoverQueue();
        if (queue) void queue.then(recoverOrchestrations, cause => operation.fail(cause, "queue"))
          .then(undefined, cause => operation.fail(cause, "orchestration"));
        else recoverOrchestrations();
      }
      input.onContinued?.();
    },
  };
}
