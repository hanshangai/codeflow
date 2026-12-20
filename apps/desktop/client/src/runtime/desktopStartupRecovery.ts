import { snapshotDesktopStartupMode, type DesktopStartupMode, type WorkspaceId } from "@codeflowai/shared";
import { isWorkspaceSqliteSidecarFailure } from "../db/clientDb.js";
import { DesktopWorkspaceBuiltinAssetError } from "../orchestration/desktopBuiltinAssetService.js";

const workspaceRecoveryStages = ["cards", "assets", "prepare", "events", "queue", "orchestration"] as const;
type WorkspaceRecoveryStage = typeof workspaceRecoveryStages[number];
type AssetRecovery = { stage: "assets" | "prepare"; failure: DesktopWorkspaceBuiltinAssetError };

/** 用户可以继续普通会话；仅需要本地团队资产的执行暂时不可用。 */
export class WorkspaceBuiltinAssetsUnavailableError extends Error {
  readonly code = "WORKSPACE_BUILTIN_ASSETS_UNAVAILABLE";
  readonly status = 503;

  /** 保留已记录的安装根因；响应只展示修复指引。 */
  constructor(readonly workspaceId: WorkspaceId, cause: DesktopWorkspaceBuiltinAssetError) {
    super("当前工作区的团队协作暂不可用。内置资产安装失败，请检查资产冲突或联系支持；修复后会自动重试。", { cause });
  }
}

/** 在原恢复顺序内保留各工作区的首个未完成步骤。 */
export function createDesktopWorkspaceStartupRecovery(input: {
  workspaces: ReadonlyMap<WorkspaceId, string>;
  steps: Record<WorkspaceRecoveryStage, (workspaceId: WorkspaceId, assetsRepaired: boolean, canStart: () => boolean) => void | false | "paused" | Promise<void | false | "paused">>;
  onAssetFailure(workspaceId: WorkspaceId, requestId: string, error: DesktopWorkspaceBuiltinAssetError): void;
  onDeferred(workspaceId: WorkspaceId, stage: WorkspaceRecoveryStage, requestId: string, error: unknown): void;
  track(work: Promise<void>): void;
  canRetry(): boolean;
  canRecoverWorkspace?(workspaceId: WorkspaceId): boolean;
  retryMs?: number;
}) {
  const pending = new Map<WorkspaceId, {
    directory: string; step: number; deferred?: boolean; assetRecovery?: AssetRecovery;
    assetsRepaired?: boolean; timer?: ReturnType<typeof setTimeout>;
  }>(
    [...input.workspaces].map(([workspaceId, directory]) => [workspaceId, { directory, step: 0 }]),
  );

  /** 资产失败跳到会话步骤；编排恢复前先接回资产安装与快照补录。 */
  const advance = async (workspaceId: WorkspaceId, end: number, requestId: string, signal?: AbortSignal, operation?: DesktopStartupOperation): Promise<void> => {
    const item = pending.get(workspaceId);
    if (!item || signal?.aborted) return;
    // 就绪准备仍可在启动围栏内执行；接续同时遵守更新和工作区准入。
    const canStart = () => !signal?.aborted && (!operation || input.canRetry()) && input.canRecoverWorkspace?.(workspaceId) !== false;
    while (item.step <= end && canStart()) {
      const directory = input.workspaces.get(workspaceId);
      if (directory !== item.directory) {
        if (directory === undefined || !item.assetRecovery) {
          pending.delete(workspaceId);
          return;
        }
        // 同一工作区换目录不能清除失败；在新路径重新验证安装。
        item.directory = directory;
        item.assetRecovery.stage = "assets";
      }
      const orderedStage = workspaceRecoveryStages[item.step]!;
      const assetRetry = orderedStage === "orchestration" ? item.assetRecovery : undefined;
      const stage = assetRetry?.stage ?? orderedStage;
      try {
        const result = await input.steps[stage](workspaceId, item.assetsRepaired === true, canStart);
        if (result === "paused") return;
        if (result === false) {
          item.deferred = true;
          return;
        }
      }
      catch (error) {
        if (!signal?.aborted && stage === "assets" && error instanceof DesktopWorkspaceBuiltinAssetError && error.workspaceId === workspaceId) {
          input.onAssetFailure(workspaceId, requestId, error);
          item.assetRecovery = { stage: "assets", failure: error };
          if (assetRetry) return;
          item.step = workspaceRecoveryStages.indexOf("events");
          continue;
        }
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
      if (assetRetry) {
        if (stage === "assets") assetRetry.stage = "prepare";
        else {
          item.assetRecovery = undefined;
          item.assetsRepaired = true;
        }
      } else item.step++;
    }
    if (item.step === workspaceRecoveryStages.length) pending.delete(workspaceId);
  };

  return {
    /** 供本机编排派发和队列恢复共用，普通会话不检查此状态。 */
    hasAssetFailure(workspaceId: WorkspaceId): boolean {
      return pending.get(workspaceId)?.assetRecovery !== undefined;
    },
    /** 阻止任何依赖本机编排资产的执行，直到安装和必要快照补录均完成。 */
    assertAssetsAvailable(workspaceId: WorkspaceId): void {
      const failure = pending.get(workspaceId)?.assetRecovery?.failure;
      if (failure) throw new WorkspaceBuiltinAssetsUnavailableError(workspaceId, failure);
    },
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
