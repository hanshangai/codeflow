import assert from "node:assert/strict";
import test from "node:test";
import type { ReminderItem } from "@codeflowai/shared";

import {
  buildReminderNotificationBatch,
  collectReminderNotificationAdditions,
  isReminderNotificationCandidate,
  selectNewReminderNotificationItems,
} from "../src/features/reminders/reminderNotificationQueue.ts";

function reminder(overrides: Partial<ReminderItem> = {}): ReminderItem {
  return {
    id: "thread:demo:receipt:turn-1",
    sourceType: "chat",
    workspaceId: "client-a:ws" as ReminderItem["workspaceId"],
    displayKind: "receipt",
    title: "已完成会话",
    statusLabel: "待查收",
    tone: "success",
    summary: "会话已完成，等待您查看结果。",
    updatedAt: 1,
    isActionRequired: false,
    readState: "unread",
    primaryActionKind: "open_chat_thread",
    primaryActionLabel: "查看结果",
    ignoreMarker: "turn-1",
    routeTarget: { workspaceId: "client-a:ws" as ReminderItem["workspaceId"], threadId: "thread-demo" as never },
    ...overrides,
  };
}

test("只有未读完成回执和待处理项需要系统通知", () => {
  assert.equal(isReminderNotificationCandidate(reminder()), true);
  assert.equal(isReminderNotificationCandidate(reminder({ readState: "read" })), false);
  assert.equal(isReminderNotificationCandidate(reminder({ displayKind: "action", isActionRequired: true })), true);
  assert.equal(isReminderNotificationCandidate(reminder({ displayKind: "status", isActionRequired: false })), false);
});

test("已提示过的提醒不会再次进入通知队列", () => {
  const first = reminder();
  const second = reminder({ id: "thread:other:receipt:turn-2" });
  assert.deepEqual(selectNewReminderNotificationItems([first, second], new Set([first.id])).map((item) => item.id), [second.id]);
  assert.deepEqual(selectNewReminderNotificationItems([first], new Set([first.id])), []);
});

test("单条回执通知携带提醒 ID 与完成文案", () => {
  const batch = buildReminderNotificationBatch([reminder()]);
  assert.deepEqual(batch, {
    kind: "item",
    reminderId: "thread:demo:receipt:turn-1",
    title: "CodeFlow · 已完成会话",
    body: "会话已完成，等待您查看结果。",
  });
});

test("待处理项使用独立标题并限制正文长度", () => {
  const long = "很长的摘要".repeat(80);
  const batch = buildReminderNotificationBatch([
    reminder({ displayKind: "action", isActionRequired: true, title: "待审批", statusLabel: "需要确认", summary: long }),
  ]);
  assert.equal(batch?.kind, "item");
  assert.equal(batch?.title, "CodeFlow · 待处理");
  assert.match(String(batch?.body), /^待审批 · 需要确认/u);
  assert.ok([...String(batch?.body)].length <= 240);
});

test("多条新增聚合为清单通知，不再逐条堆叠", () => {
  const batch = buildReminderNotificationBatch([
    reminder(),
    reminder({ id: "thread:other:receipt:turn-2", title: "另一个会话" }),
    reminder({ id: "thread:third:receipt:turn-3", title: "第三个会话" }),
  ]);
  assert.deepEqual(batch, {
    kind: "list",
    title: "CodeFlow · 任务提醒",
    body: "有 3 个任务有新进展，点击查看。",
  });
  assert.equal(buildReminderNotificationBatch([]), null);
});

test("当前查看会话的新完成只记账不排队，切走后也不补发", () => {
  const item = reminder();
  const notified = new Set<string>();
  const notifiable = new Set<string>(); // 该条目因当前会话回执被过滤
  assert.deepEqual(collectReminderNotificationAdditions({ candidates: [item], notifiableIds: notifiable, notifiedIds: notified }), []);
  assert.deepEqual([...notified], [item.id]);
  // 切走后条目进入可通知集合，但已记账，不再排队。
  assert.deepEqual(collectReminderNotificationAdditions({ candidates: [item], notifiableIds: new Set([item.id]), notifiedIds: notified }), []);
});
