import assert from "node:assert/strict";
import test from "node:test";

import { createReminderNotificationCenter } from "../src/desktopReminderNotifications.js";

type Listener = () => void;

class FakeNotification {
  static created: FakeNotification[] = [];
  readonly listeners = new Map<string, Listener>();
  shown = 0;
  closed = 0;

  constructor(readonly value: { title: string; body: string }) {
    FakeNotification.created.push(this);
  }

  on(event: "click" | "close", listener: Listener): this {
    this.listeners.set(event, listener);
    return this;
  }

  show(): void { this.shown += 1; }

  close(): void {
    this.closed += 1;
    this.listeners.get("close")?.();
  }

  click(): void { this.listeners.get("click")?.(); }
}

function setup(overrides: Partial<Parameters<typeof createReminderNotificationCenter>[0]> = {}) {
  FakeNotification.created = [];
  const clicks: unknown[] = [];
  const errors: string[] = [];
  let focused = 0;
  let nextId = 0;
  const center = createReminderNotificationCenter({
    supported: () => true,
    createNotification: (value) => new FakeNotification(value),
    focusWindow: () => { focused += 1; },
    broadcastClick: (click) => { clicks.push(click); },
    onError: (_error, code) => { errors.push(code); },
    newNotificationId: () => `notification-${++nextId}`,
    ...overrides,
  });
  return { center, clicks, errors, focused: () => focused };
}

const itemInput = { kind: "item" as const, reminderId: "thread:demo:receipt:turn-1", title: "CodeFlow · 会话", body: "会话已完成。" };

test("展示通知后点击会聚焦窗口、广播并可由窗口取走", async () => {
  const harness = setup();
  const result = harness.center.show(itemInput);
  assert.deepEqual(result, { shown: true, notificationId: "notification-1" });
  assert.equal(FakeNotification.created.length, 1);
  assert.deepEqual(FakeNotification.created[0]!.value, { title: itemInput.title, body: itemInput.body });
  FakeNotification.created[0]!.click();
  await Promise.resolve();
  assert.equal(harness.focused(), 1);
  assert.deepEqual(harness.clicks, [{ notificationId: "notification-1", kind: "item", reminderId: itemInput.reminderId }]);
  assert.deepEqual(harness.center.takeClick(), { notificationId: "notification-1", kind: "item", reminderId: itemInput.reminderId });
  assert.equal(harness.center.takeClick(), null);
});

test("平台不支持时显式返回未展示，不创建通知", () => {
  const harness = setup({ supported: () => false });
  assert.deepEqual(harness.center.show(itemInput), { shown: false, notificationId: null });
  assert.equal(FakeNotification.created.length, 0);
});

test("同一提醒只保留最新通知", () => {
  const harness = setup();
  harness.center.show(itemInput);
  harness.center.show({ ...itemInput, body: "更新后的状态。" });
  assert.equal(FakeNotification.created.length, 2);
  assert.equal(FakeNotification.created[0]!.closed, 1);
  assert.equal(FakeNotification.created[1]!.shown, 1);
});

test("通知数量超过上限时关闭最早一条", () => {
  const harness = setup({ maxNotifications: 2 });
  harness.center.show({ ...itemInput, reminderId: "reminder-1" });
  harness.center.show({ ...itemInput, reminderId: "reminder-2" });
  harness.center.show({ ...itemInput, reminderId: "reminder-3" });
  assert.equal(FakeNotification.created[0]!.closed, 1);
  assert.equal(FakeNotification.created[1]!.closed, 0);
  assert.equal(FakeNotification.created[2]!.closed, 0);
});

test("无效参数带固定错误码拒绝", () => {
  const harness = setup();
  for (const value of [
    null,
    { kind: "other", title: "T", body: "B" },
    { kind: "item", title: "", body: "B" },
    { kind: "item", title: "T".repeat(81), body: "B" },
    { kind: "item", title: "T", body: "B".repeat(241) },
    { kind: "item", title: "T", body: "换\n行" },
    { kind: "item", title: "T", body: "B" },
    { kind: "list", title: "T", body: "B", reminderId: "bad id" },
    { kind: "list", title: "T", body: "B", reminderId: "x".repeat(257) },
  ]) {
    assert.throws(() => harness.center.show(value), error => (error as { code?: string }).code === "DESKTOP_REMINDER_NOTIFICATION_INVALID");
  }
  assert.equal(FakeNotification.created.length, 0);
});

test("通知创建或聚焦失败时保留错误记录", async () => {
  const harness = setup({
    createNotification: () => { throw new Error("create failed"); },
  });
  assert.throws(() => harness.center.show(itemInput), /create failed/u);
  assert.deepEqual(harness.errors, ["DESKTOP_REMINDER_NOTIFICATION_CREATE_FAILED"]);

  const focusHarness = setup({ focusWindow: async () => { throw new Error("focus failed"); } });
  focusHarness.center.show(itemInput);
  FakeNotification.created[0]!.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(focusHarness.errors, ["DESKTOP_REMINDER_NOTIFICATION_FOCUS_FAILED"]);
});

test("点击已处理后确认，新窗口不会再重复取走", () => {
  const harness = setup();
  const result = harness.center.show(itemInput);
  FakeNotification.created[0]!.click();
  harness.center.acknowledgeClick(result.notificationId!);
  assert.equal(harness.center.takeClick(), null);
  harness.center.acknowledgeClick("unknown-notification");
  assert.equal(harness.center.takeClick(), null);
});

test("窗口重建期间的多次点击按顺序取走", () => {
  const harness = setup();
  harness.center.show({ ...itemInput, kind: "list", reminderId: undefined });
  harness.center.show({ ...itemInput, reminderId: "reminder-2" });
  FakeNotification.created[0]!.click();
  FakeNotification.created[1]!.click();
  assert.equal(harness.center.takeClick()?.notificationId, "notification-1");
  assert.equal(harness.center.takeClick()?.notificationId, "notification-2");
  assert.equal(harness.center.takeClick(), null);
});
