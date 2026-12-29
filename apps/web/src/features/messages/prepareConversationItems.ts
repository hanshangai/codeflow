import { computed, isReactive, type ComputedRef } from "vue";
import { prepareConversationItemsForDisplay as prepareShared, type ConversationItem, type ConversationSystemMessage, type DisplayConversationItem } from "@codeflowai/shared";

export type { DisplayConversationItem, RequirementAnalysisDisplayItem } from "@codeflowai/shared";

const displayByFirstItem = new WeakMap<ConversationItem, { items: ConversationItem[]; display: ComputedRef<DisplayConversationItem[]> }>();

/** 旧进度提醒没有任务字段，只合并格式与任务名都吻合的相邻系统消息。 */
function isDuplicateManagedStopNotice(previous: DisplayConversationItem | undefined, current: ConversationSystemMessage): boolean {
  if (current.code !== "MANAGED_TURN_TASK_FAILED" || !current.turnId || previous?.kind !== "systemMessage"
    || previous.type !== "warning" || previous.turnId || previous.code) return false;
  const serviceId = previous.text.match(/^后台任务「(.+)」已中断(?:，最后阶段为 [a-z0-9-]{1,64})?。$/su)?.[1];
  return Boolean(serviceId && current.text === `提醒：后台任务「${serviceId}」已停止`);
}

/** 在用户/系统消息边界内复用响应式转换，并去除历史中重复的停进程提醒。 */
export function prepareConversationItemsForDisplay(items: ConversationItem[]): DisplayConversationItem[] {
  const output: DisplayConversationItem[] = [];
  let pending: ConversationItem[] = [];
  let previousNoticeIndex = -1;
  let visibleTurnId: ConversationSystemMessage["turnId"];
  /** 相邻工具必须整组转换，以保留 shared 的 explore 合并与去重顺序。 */
  function flush(): void {
    if (!pending.length) return;
    const group = pending;
    pending = [];
    let display: DisplayConversationItem[];
    if (group.every(item => isReactive(item))) {
      const first = group[0]!;
      let cached = displayByFirstItem.get(first);
      if (!cached || cached.items.length !== group.length || group.some((item, index) => item !== cached!.items[index])) {
        cached = { items: group, display: computed(() => prepareShared(group)) };
        displayByFirstItem.set(first, cached);
      }
      display = cached.display.value;
    } else {
      display = prepareShared(group);
    }
    for (const item of display) output.push(item);
  }
  for (const item of items) {
    if (item.kind === "systemMessage" || (item.kind === "message" && item.role === "user")) {
      flush();
      if (item.kind === "systemMessage") {
        if ((!visibleTurnId || visibleTurnId === item.turnId) && isDuplicateManagedStopNotice(output[previousNoticeIndex], item)) {
          output.splice(previousNoticeIndex, 1);
        }
        previousNoticeIndex = output.length;
      } else {
        previousNoticeIndex = -1;
        visibleTurnId = item.turnId;
      }
      output.push(item);
    } else {
      pending.push(item);
    }
  }
  flush();
  return output;
}
