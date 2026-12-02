import crypto from "node:crypto";
import type {
  DesktopReminderNotificationClick,
  DesktopReminderNotificationInput,
  DesktopReminderNotificationShowResult,
} from "@codeflowai/shared";

type NotificationLike = {
  show(): void;
  close(): void;
  on(event: "click", listener: () => void): NotificationLike;
  on(event: "close", listener: () => void): NotificationLike;
};

type NotificationEntry = { notification: NotificationLike; reminderId?: string };

const TITLE_MAX = 80;
const BODY_MAX = 240;
const MAX_NOTIFICATIONS = 5;
const MAX_PENDING_CLICKS = 3;
/** 提醒 ID 只用于原样回传，拒绝空白/控制字符和超长文本。 */
const REMINDER_ID_PATTERN = /^[^\s\u0000-\u001f]{1,256}$/u;

/** 通知参数错误带固定代码；主进程 IPC 边界记录根因。 */
function notificationError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

/** 系统通知标题/正文只允许单行文本，拒绝控制字符。 */
function hasControlChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function textLength(value: string): number {
  return [...value].length;
}

/** 校验页面提交的纯数据，长度按码点计算，禁止换行与超长正文。 */
function normalizeInput(raw: unknown): Required<Pick<DesktopReminderNotificationInput, "kind" | "title" | "body">>
  & Pick<DesktopReminderNotificationInput, "reminderId"> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw notificationError("DESKTOP_REMINDER_NOTIFICATION_INVALID");
  const record = raw as Record<string, unknown>;
  const kind = record.kind;
  if (kind !== "item" && kind !== "list") throw notificationError("DESKTOP_REMINDER_NOTIFICATION_INVALID");
  const title = typeof record.title === "string" ? record.title.trim() : "";
  const body = typeof record.body === "string" ? record.body.trim() : "";
  if (!title || textLength(title) > TITLE_MAX || hasControlChar(title)) throw notificationError("DESKTOP_REMINDER_NOTIFICATION_INVALID");
  if (!body || textLength(body) > BODY_MAX || hasControlChar(body)) throw notificationError("DESKTOP_REMINDER_NOTIFICATION_INVALID");
  if (record.reminderId != null && typeof record.reminderId !== "string") throw notificationError("DESKTOP_REMINDER_NOTIFICATION_INVALID");
  const reminderId = record.reminderId == null ? undefined : record.reminderId.trim();
  if (reminderId !== undefined && !REMINDER_ID_PATTERN.test(reminderId)) throw notificationError("DESKTOP_REMINDER_NOTIFICATION_INVALID");
  if (kind === "item" && !reminderId) throw notificationError("DESKTOP_REMINDER_NOTIFICATION_INVALID");
  return { kind, title, body, ...(reminderId ? { reminderId } : {}) };
}

export type ReminderNotificationCenter = {
  show(raw: unknown): DesktopReminderNotificationShowResult;
  takeClick(): DesktopReminderNotificationClick | null;
  acknowledgeClick(notificationId: string): void;
};

/** 应用级单例：窗口重建后点击仍可回放，同一提醒只保留最新通知。 */
export function createReminderNotificationCenter(input: {
  supported: () => boolean;
  createNotification: (value: { title: string; body: string }) => NotificationLike;
  focusWindow: () => void | Promise<void>;
  broadcastClick: (click: DesktopReminderNotificationClick) => void;
  onError?: (error: unknown, code: string) => void;
  newNotificationId?: () => string;
  maxNotifications?: number;
}): ReminderNotificationCenter {
  const notifications = new Map<string, NotificationEntry>();
  const pendingClicks: DesktopReminderNotificationClick[] = [];
  const maxNotifications = Math.max(1, Math.floor(input.maxNotifications ?? MAX_NOTIFICATIONS));

  const report = (error: unknown, code: string): void => {
    try { input.onError?.(error, code); }
    catch (logError) { console.error(JSON.stringify({ code: "DESKTOP_REMINDER_NOTIFICATION_LOG_FAILED", rootCause: String(logError) })); }
  };
  const closeEntry = (notificationId: string): void => {
    const entry = notifications.get(notificationId);
    if (!entry) return;
    notifications.delete(notificationId);
    try { entry.notification.close(); }
    catch (error) { report(error, "DESKTOP_REMINDER_NOTIFICATION_CLOSE_FAILED"); }
  };
  const closeOldest = (): void => {
    while (notifications.size >= maxNotifications) {
      const oldest = notifications.keys().next().value;
      if (oldest === undefined) return;
      closeEntry(oldest);
    }
  };

  return {
    /** 不支持通知或参数无效时显式返回/抛出，不伪造已展示。 */
    show(raw) {
      const value = normalizeInput(raw);
      if (!input.supported()) return { shown: false, notificationId: null };
      if (value.reminderId) {
        for (const [notificationId, entry] of [...notifications]) {
          if (entry.reminderId === value.reminderId) closeEntry(notificationId);
        }
      }
      closeOldest();
      const notificationId = (input.newNotificationId ?? crypto.randomUUID)();
      const click: DesktopReminderNotificationClick = { notificationId, kind: value.kind,
        ...(value.reminderId ? { reminderId: value.reminderId } : {}) };
      let notification: NotificationLike;
      try {
        notification = input.createNotification({ title: value.title, body: value.body });
      } catch (error) {
        report(error, "DESKTOP_REMINDER_NOTIFICATION_CREATE_FAILED");
        throw error;
      }
      notification.on("click", () => {
        if (pendingClicks.length >= MAX_PENDING_CLICKS) pendingClicks.shift();
        pendingClicks.push(click);
        try { input.broadcastClick(click); }
        catch (error) { report(error, "DESKTOP_REMINDER_NOTIFICATION_BROADCAST_FAILED"); }
        void Promise.resolve().then(() => input.focusWindow())
          .catch(error => report(error, "DESKTOP_REMINDER_NOTIFICATION_FOCUS_FAILED"));
      });
      notification.on("close", () => {
        if (notifications.get(notificationId)?.notification === notification) notifications.delete(notificationId);
      });
      notifications.set(notificationId, { notification, ...(value.reminderId ? { reminderId: value.reminderId } : {}) });
      try {
        notification.show();
      } catch (error) {
        notifications.delete(notificationId);
        try { notification.close(); }
        catch (closeError) {
          report(new AggregateError([error, closeError], "DESKTOP_REMINDER_NOTIFICATION_SHOW_FAILED", { cause: error }),
            "DESKTOP_REMINDER_NOTIFICATION_SHOW_FAILED");
          throw error;
        }
        report(error, "DESKTOP_REMINDER_NOTIFICATION_SHOW_FAILED");
        throw error;
      }
      return { shown: true, notificationId };
    },
    /** 新窗口挂载后取走未消费点击；空队列返回 null。 */
    takeClick() {
      return pendingClicks.shift() ?? null;
    },
    /** 页面确认处理后移除缓冲，避免重挂载重复导航。 */
    acknowledgeClick(notificationId) {
      const index = pendingClicks.findIndex(click => click.notificationId === notificationId);
      if (index >= 0) pendingClicks.splice(index, 1);
    },
  };
}
