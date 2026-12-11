import { defineStore } from "pinia";
import { message } from "ant-design-vue";
import type {
  ThreadId,
  ThreadMessageQueueItem,
  ThreadQueueAppendRequestBody,
  ThreadQueuePauseReason,
  ThreadQueueSendOptions,
  ThreadQueueSnapshot,
  ThreadQueueState,
  WorkspaceId,
} from "@codeflowai/shared";

import { createApiResultError, type ApiRequestContext } from "../api/request";
import { handleWorkspaceClientOffline } from "../utils/clientOfflineNotice";
import {
  appendThreadQueueItem,
  clearThreadQueue,
  listThreadQueue,
  moveThreadQueueItem,
  pauseThreadQueue,
  removeThreadQueueItem,
  resumeThreadQueue,
} from "../api/threads-queue";

type ThreadQueueSlot = {
  items: ThreadMessageQueueItem[];
  state: ThreadQueueState;
  loading: boolean;
  error: string | null;
};

const queueRefreshInFlight = new Map<string, Promise<void>>();
const queueRefreshQueued = new Map<string, Promise<void>>();
const queueAppendBarrierBySlot = new WeakMap<ThreadQueueSlot, Promise<void>>();

/** 为同一 workspace/thread 生成刷新合并键。 */
function queueRefreshKey(workspaceId: WorkspaceId, threadId: ThreadId): string {
  return `${String(workspaceId)}\u0000${String(threadId)}`;
}

function defaultState(threadId: ThreadId): ThreadQueueState {
  return {
    threadId,
    workspaceId: "" as WorkspaceId,
    paused: false,
    pausedReason: null,
    pausedAt: null,
    lastConsumedQueueId: null,
    lastConsumedTurnId: null,
  };
}

function defaultSlot(threadId: ThreadId): ThreadQueueSlot {
  return { items: [], state: defaultState(threadId), loading: false, error: null };
}

/**
 * 队列状态在前端按 thread 切片：
 * - chip 与 panel 都从这里读 itemCountFor / pausedFor
 * - ws 事件 thread.queue.changed 触发主动 refresh
 * - 写操作（append/move/remove/clear/resume/pause）通过 actions 走 API
 */
export const useThreadQueueStore = defineStore("threadQueue", {
  state: () => ({
    byThreadId: {} as Record<string, ThreadQueueSlot>,
  }),
  getters: {
    /** 当前活跃项数（pending + sending）。 */
    itemCountFor: (state) => (threadId: ThreadId): number => {
      return state.byThreadId[String(threadId)]?.items.length ?? 0;
    },
    pausedFor: (state) => (threadId: ThreadId): boolean => {
      return state.byThreadId[String(threadId)]?.state.paused ?? false;
    },
    pausedReasonFor: (state) => (threadId: ThreadId): ThreadQueuePauseReason | null => {
      return state.byThreadId[String(threadId)]?.state.pausedReason ?? null;
    },
    itemsFor: (state) => (threadId: ThreadId): ThreadMessageQueueItem[] => {
      return state.byThreadId[String(threadId)]?.items ?? [];
    },
    snapshotFor: (state) => (threadId: ThreadId): ThreadQueueSnapshot => {
      const slot = state.byThreadId[String(threadId)];
      if (!slot) return { state: defaultState(threadId), items: [] };
      return { state: slot.state, items: slot.items };
    },
  },
  actions: {
    ensureSlot(threadId: ThreadId): ThreadQueueSlot {
      const key = String(threadId);
      if (!this.byThreadId[key]) {
        this.byThreadId[key] = defaultSlot(threadId);
      }
      return this.byThreadId[key];
    },

    /** 合并刷新。入队收口后再读，丢弃已被本地写入越过的快照。 */
    async refresh(ctx: ApiRequestContext, workspaceId: WorkspaceId, threadId: ThreadId): Promise<void> {
      const refreshKey = queueRefreshKey(workspaceId, threadId);
      const queued = queueRefreshQueued.get(refreshKey);
      if (queued) return queued;
      const existing = queueRefreshInFlight.get(refreshKey);
      if (existing) {
        /** 后到的刷新单独读取快照，前一次请求的失败仍由原调用方接收。 */
        const refreshNext = () => {
          queueRefreshQueued.delete(refreshKey);
          return this.refresh(ctx, workspaceId, threadId);
        };
        const next = existing.then(refreshNext, refreshNext);
        queueRefreshQueued.set(refreshKey, next);
        return next;
      }

      const slot = this.ensureSlot(threadId);
      const refreshPromise = (async () => {
        try {
          for (;;) {
            slot.loading = true;
            slot.error = null;
            const appendBarrier = queueAppendBarrierBySlot.get(slot);
            if (appendBarrier) await appendBarrier;
            const { items, state } = slot;
            const result = await listThreadQueue(ctx, { workspaceId, threadId });
            if (!result.ok) {
              slot.error = result.message;
              throw createApiResultError(result);
            }
            if (appendBarrier !== queueAppendBarrierBySlot.get(slot) || items !== slot.items || state !== slot.state) continue;
            slot.items = result.items ?? [];
            slot.state = result.state ?? defaultState(threadId);
            return;
          }
        } finally {
          slot.loading = false;
          queueRefreshInFlight.delete(refreshKey);
        }
      })();
      queueRefreshInFlight.set(refreshKey, refreshPromise);
      return refreshPromise;
    },

    /** 入队后只在活跃队列保留仍待投递或投递中的回执。 */
    async append(
      ctx: ApiRequestContext,
      workspaceId: WorkspaceId,
      threadId: ThreadId,
      payload: {
        text: string;
        inputKind?: ThreadMessageQueueItem["inputKind"];
        skillMentions?: ThreadMessageQueueItem["skillMentions"];
        images: ThreadMessageQueueItem["images"];
        files: ThreadMessageQueueItem["files"];
        pathReferences: ThreadMessageQueueItem["pathReferences"];
        sendOptions: ThreadQueueSendOptions;
        clientItemId?: string;
      },
    ): Promise<void> {
      const body: ThreadQueueAppendRequestBody = {
        workspaceId,
        threadId,
        text: payload.text,
        ...(payload.inputKind ? { inputKind: payload.inputKind } : {}),
        ...(payload.skillMentions?.length
          ? { skillMentions: payload.skillMentions.map((binding) => ({ ...binding })) }
          : {}),
        images: payload.images,
        files: payload.files,
        pathReferences: payload.pathReferences,
        sendOptions: payload.sendOptions,
        clientItemId: payload.clientItemId,
      };
      const slot = this.ensureSlot(threadId);
      const append = appendThreadQueueItem(ctx, body).then(result => {
        if (!result.ok) throw createApiResultError(result);
        const item = result.item;
        if (!item) return;
        // 幂等回执可能返回已经投递的队列项。
        if (item.status === "pending" || item.status === "sending") {
          const exists = slot.items.some((it) => it.id === item.id);
          if (!exists) slot.items = [...slot.items, item];
        } else {
          slot.items = slot.items.filter((it) => it.id !== item.id);
        }
      });
      // 读取只等待入队结算；入队失败仍交给原请求方。
      const settled = Promise.allSettled([queueAppendBarrierBySlot.get(slot), append]).then(() => undefined);
      queueAppendBarrierBySlot.set(slot, settled);
      await append;
    },

    async moveUp(ctx: ApiRequestContext, workspaceId: WorkspaceId, threadId: ThreadId, queueItemId: string): Promise<void> {
      const result = await moveThreadQueueItem(ctx, { workspaceId, threadId, queueItemId, direction: "up" });
      if (!result.ok) {
        if (handleWorkspaceClientOffline(result, { scope: "thread-queue.move-up", workspaceId, threadId })) return;
        message.error(result.message);
        return;
      }
      const slot = this.ensureSlot(threadId);
      slot.items = result.items ?? slot.items;
    },

    async moveDown(ctx: ApiRequestContext, workspaceId: WorkspaceId, threadId: ThreadId, queueItemId: string): Promise<void> {
      const result = await moveThreadQueueItem(ctx, { workspaceId, threadId, queueItemId, direction: "down" });
      if (!result.ok) {
        if (handleWorkspaceClientOffline(result, { scope: "thread-queue.move-down", workspaceId, threadId })) return;
        message.error(result.message);
        return;
      }
      const slot = this.ensureSlot(threadId);
      slot.items = result.items ?? slot.items;
    },

    async remove(ctx: ApiRequestContext, workspaceId: WorkspaceId, threadId: ThreadId, queueItemId: string): Promise<void> {
      const result = await removeThreadQueueItem(ctx, { workspaceId, threadId, queueItemId });
      if (!result.ok) {
        if (handleWorkspaceClientOffline(result, { scope: "thread-queue.remove", workspaceId, threadId })) return;
        message.error(result.message);
        return;
      }
      // 乐观删除；以 ws 推送拉来的快照为准
      const slot = this.ensureSlot(threadId);
      slot.items = slot.items.filter((it) => it.id !== queueItemId);
    },

    /** 清空 pending 项后立即拉权威快照，保留可能仍在发送的队列项展示。 */
    async clear(ctx: ApiRequestContext, workspaceId: WorkspaceId, threadId: ThreadId): Promise<void> {
      const result = await clearThreadQueue(ctx, { workspaceId, threadId });
      if (!result.ok) {
        if (handleWorkspaceClientOffline(result, { scope: "thread-queue.clear", workspaceId, threadId })) return;
        message.error(result.message);
        return;
      }
      await this.refresh(ctx, workspaceId, threadId);
    },

    async resume(ctx: ApiRequestContext, workspaceId: WorkspaceId, threadId: ThreadId): Promise<void> {
      const result = await resumeThreadQueue(ctx, { workspaceId, threadId });
      if (!result.ok) {
        if (handleWorkspaceClientOffline(result, { scope: "thread-queue.resume", workspaceId, threadId })) return;
        message.error(result.message);
        return;
      }
      const slot = this.ensureSlot(threadId);
      slot.items = result.items ?? slot.items;
      slot.state = result.state ?? slot.state;
    },

    async pause(
      ctx: ApiRequestContext,
      workspaceId: WorkspaceId,
      threadId: ThreadId,
      reason?: ThreadQueuePauseReason,
    ): Promise<void> {
      const result = await pauseThreadQueue(ctx, { workspaceId, threadId, reason });
      if (!result.ok) {
        if (handleWorkspaceClientOffline(result, { scope: "thread-queue.pause", workspaceId, threadId })) return;
        message.error(result.message);
        return;
      }
      const slot = this.ensureSlot(threadId);
      slot.state = { ...slot.state, paused: true, pausedReason: reason ?? slot.state.pausedReason };
    },

    /** 收到 thread.queue.changed ws 推送时主动拉新快照。 */
    async ingestServerEvent(ctx: ApiRequestContext, workspaceId: WorkspaceId, threadId: ThreadId): Promise<void> {
      await this.refresh(ctx, workspaceId, threadId);
    },

    /** 切 thread / 切 workspace 时清理本地切片，避免显示旧数据。 */
    resetThread(threadId: ThreadId): void {
      delete this.byThreadId[String(threadId)];
    },
  },
});
