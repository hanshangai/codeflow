import { onScopeDispose, reactive, watch } from "vue";
import type { ConversationProcess, ThreadId, WorkspaceId } from "@codeflowai/shared";
import { createApiResultError, type ApiRequestContext } from "../../api/request";
import { getThreadProcess } from "../../api/threads";

/** 展开状态属于展示面板。只有消失的已展开摘要需要向 Client 核对新归属。 */
export function useProcessExpansion(
  scope: () => string,
  items: () => readonly ConversationProcess[],
  resolve: (item: ConversationProcess, signal: AbortSignal) => Promise<string | undefined>,
  report: (error: unknown, processId: string) => void,
) {
  const expanded = reactive(new Set<string>());
  const pending = new Map<string, AbortController>();
  const replacements = new Map<string, string>();
  /** 切换会话时停掉旧归属查询。 */
  const clear = () => {
    for (const controller of pending.values()) controller.abort();
    pending.clear();
    replacements.clear();
    expanded.clear();
  };
  watch(scope, clear, { flush: "sync" });
  watch(items, (current, previous) => {
    if (!expanded.size) return;
    const visible = new Set(current.map(item => item.id));
    for (const [id, controller] of pending) {
      if (visible.has(id)) {
        controller.abort();
        pending.delete(id);
      }
    }
    for (const [id, replacement] of replacements) {
      if (visible.has(id)) replacements.delete(id);
      else if (visible.has(replacement)) {
        replacements.delete(id);
        expanded.delete(id);
        expanded.add(replacement);
      }
    }
    for (const item of previous) {
      if (visible.has(item.id) || !expanded.has(item.id) || pending.has(item.id)) continue;
      const controller = new AbortController();
      pending.set(item.id, controller);
      void resolve(item, controller.signal).then(replacement => {
        if (controller.signal.aborted || items().some(summary => summary.id === item.id)) return;
        if (!replacement) expanded.delete(item.id);
        else if (items().some(summary => summary.id === replacement)) {
          expanded.delete(item.id);
          expanded.add(replacement);
        } else replacements.set(item.id, replacement);
      }).catch(error => {
        if (controller.signal.aborted) return;
        expanded.delete(item.id);
        report(error, item.id);
      }).finally(() => {
        if (pending.get(item.id) === controller) pending.delete(item.id);
      });
    }
  }, { flush: "sync" });
  onScopeDispose(clear);

  return {
    /** 判断挂载或更新后的过程应否展开。 */
    isExpanded: (id: string) => expanded.has(id),
    /** 用户主动折叠时停止未完成的归属迁移。 */
    setExpanded(id: string, open: boolean) {
      if (open) expanded.add(id);
      else {
        expanded.delete(id);
        pending.get(id)?.abort();
        pending.delete(id);
        replacements.delete(id);
      }
    },
  };
}

/** 只用一条过程详情确认归属，完整分页由接管展开状态的面板负责。 */
export function useThreadProcessExpansion(
  scope: () => { workspaceId?: WorkspaceId; threadId?: ThreadId; epoch?: number; context?: ApiRequestContext },
  items: () => readonly ConversationProcess[],
) {
  return useProcessExpansion(() => {
    const { workspaceId, threadId, epoch, context } = scope();
    return JSON.stringify([workspaceId, threadId, epoch, context?.serverWsOrigin, context?.desktopClientId, context?.sessionToken, context?.webSessionId]);
  }, items, async (item, signal) => {
    const { workspaceId, threadId, context } = scope();
    if (!workspaceId || !threadId || !context) throw new Error("缺少过程展开的会话上下文");
    const result = await getThreadProcess(context, { workspaceId, threadId, processId: item.id, throughSeq: item.version, limit: 1 }, { signal });
    if (!result.ok) throw createApiResultError(result);
    return result.replacementProcessId;
  }, (error, processId) => {
    const { workspaceId, threadId } = scope();
    const failure = error as { code?: string; details?: { requestId?: string; serverRequestId?: string } };
    console.error("[THREAD_PROCESS_EXPANSION_FAILED]", {
      workspaceId, threadId, processId, code: failure?.code, requestId: failure?.details?.requestId ?? failure?.details?.serverRequestId,
      cause: error instanceof Error ? error.message : String(error),
    });
  });
}
