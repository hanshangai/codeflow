import { isReminderActionItem, isReminderReceiptItem, type ReminderItem } from "@codeflowai/shared";

export type ReminderNotificationBatch = {
  kind: "item" | "list";
  reminderId?: string;
  title: string;
  body: string;
};

const BODY_MAX = 240;

/** 系统通知只保留单行文本，并避免半截 emoji。 */
function truncate(value: string, max: number): string {
  const chars = [...value.replace(/\s+/gu, " ").trim()];
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
}

/** 只有未读完成回执和需要操作项需要提示；已读回执与状态项不打扰。 */
export function isReminderNotificationCandidate(item: ReminderItem): boolean {
  return isReminderActionItem(item) || isReminderReceiptItem(item) && item.readState === "unread";
}

/** 过滤已提示过的条目；顺序保持服务端返回顺序。 */
export function selectNewReminderNotificationItems(items: ReminderItem[], notifiedIds: ReadonlySet<string>): ReminderItem[] {
  return items.filter(item => isReminderNotificationCandidate(item) && !notifiedIds.has(item.id));
}

/**
 * 新条目统一记账；只有不在当前查看会话过滤范围内的条目才进入通知队列。
 * 这样当前会话完成只记录不提示，切走后也不会补发旧完成。
 */
export function collectReminderNotificationAdditions(input: {
  candidates: ReminderItem[];
  notifiableIds: ReadonlySet<string>;
  notifiedIds: Set<string>;
}): ReminderItem[] {
  const queued: ReminderItem[] = [];
  for (const item of selectNewReminderNotificationItems(input.candidates, input.notifiedIds)) {
    input.notifiedIds.add(item.id);
    if (input.notifiableIds.has(item.id)) queued.push(item);
  }
  return queued;
}

/** 单条跳具体提醒；多条聚合成清单通知，点击后打开待办浮层。 */
export function buildReminderNotificationBatch(items: ReminderItem[]): ReminderNotificationBatch | null {
  if (!items.length) return null;
  if (items.length > 1) {
    return { kind: "list", title: "CodeFlow · 任务提醒", body: `有 ${items.length} 个任务有新进展，点击查看。` };
  }
  const item = items[0]!;
  if (isReminderActionItem(item)) {
    return { kind: "item", reminderId: item.id, title: "CodeFlow · 待处理",
      body: truncate([item.title, item.statusLabel].filter(Boolean).join(" · ") || "有待处理的提醒，点击查看。", BODY_MAX) };
  }
  return { kind: "item", reminderId: item.id, title: `CodeFlow · ${truncate(item.title || "会话", 60)}`,
    body: truncate(item.summary || item.statusLabel || "有新进展，点击查看结果。", BODY_MAX) };
}
