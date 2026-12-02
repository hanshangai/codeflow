import { Modal, message, notification } from "ant-design-vue";
import { nextTick } from "vue";
import type { MessageApi, MessageArgsProps, MessageType } from "ant-design-vue/es/message";
import type { NotificationApi, NotificationArgsProps } from "ant-design-vue/es/notification";
import type { ModalFuncProps } from "ant-design-vue/es/modal";

type ModalHandle = { destroy: (...args: unknown[]) => void; update: (props: ModalFuncProps) => void };
type ModalApi = { error: (props: ModalFuncProps) => ModalHandle; warning: (props: ModalFuncProps) => ModalHandle; warn: (props: ModalFuncProps) => ModalHandle };
type FeedbackApis = { message: MessageApi; notification: NotificationApi; modal: ModalApi };
type Kind = "message" | "notification" | "modal";
type Props = MessageArgsProps | NotificationArgsProps | ModalFuncProps;
type Ticket = { props: Props; key?: string | number; done: boolean; resolve: () => void };
type Entry = { kind: Kind; type: "error" | "warning"; identity: string | symbol; tickets: Ticket[];
  props: Props; closing: boolean; settled: boolean; hide?: () => void; update?: ModalHandle["update"] };
const ERROR_CLASS = "codeflow-error-feedback";
const ERROR_KEY = "codeflow-single-error";
const installed = new WeakSet<object>();

/** 原生message/notification没有afterLeave，等待标记节点实际移除后再切换提示类型。 */
async function afterErrorRemoval(): Promise<void> {
  await nextTick();
  if (typeof document === "undefined" || !document.querySelector(`.${ERROR_CLASS}`)) return;
  await new Promise<void>((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (document.querySelector(`.${ERROR_CLASS}`)) return;
      clearTimeout(timer); observer.disconnect(); resolve();
    });
    const timer = setTimeout(() => { observer.disconnect(); reject(new Error("ERROR_FEEDBACK_CLOSE_TIMEOUT")); }, 5000);
    observer.observe(document.body, { subtree: true, childList: true });
  });
}

/** 纯文本可合并；带业务动作的Modal和复杂VNode不根据字符串猜测等价性。 */
function identity(kind: Kind, type: Entry["type"], props: Props): string | symbol {
  const data = props as MessageArgsProps & NotificationArgsProps & ModalFuncProps;
  if (kind === "modal" && (data.onOk || data.onCancel)) return Symbol();
  const parts = kind === "message" ? [data.content] : kind === "notification" ? [data.message, data.description] : [data.title, data.content];
  return parts.every(part => part === undefined || typeof part === "string") ? `${kind}:${type}:${JSON.stringify(parts)}` : Symbol();
}

/** 应用启动时统一静态错误/警告提示，不改变业务确认或成功信息。 */
export function installErrorFeedback(apis: FeedbackApis, removed: () => Promise<void> = afterErrorRemoval): void {
  if (installed.has(apis.message)) return;
  installed.add(apis.message);
  const messageOpen = apis.message.open.bind(apis.message), messageDestroy = apis.message.destroy.bind(apis.message);
  const notificationOpen = apis.notification.open.bind(apis.notification), notificationClose = apis.notification.close.bind(apis.notification);
  const notificationDestroy = apis.notification.destroy.bind(apis.notification);
  const modalError = apis.modal.error.bind(apis.modal), modalWarning = apis.modal.warning.bind(apis.modal);
  let active: Entry | null = null, pending: Entry | null = null;

  /** 每个调用者的关闭生命周期各完成一次，被后续信息替代也不留下等待Promise。 */
  function settle(entry: Entry): void {
    if (entry.settled) return;
    entry.settled = true;
    const errors: unknown[] = [];
    for (const ticket of entry.tickets) {
      if (ticket.done) continue;
      ticket.done = true;
      try {
        if (entry.kind === "modal") (ticket.props as ModalFuncProps).afterClose?.();
        else (ticket.props as MessageArgsProps | NotificationArgsProps).onClose?.();
      } catch (error) { errors.push(error); }
      finally { ticket.resolve(); }
    }
    if (errors.length) throw new AggregateError(errors, "ERROR_FEEDBACK_CLOSE_CALLBACK_FAILED");
  }

  /** 原提示开始关闭后保留槽位，直到动画/组件完成移除才放行最新待显示项。 */
  function closed(entry: Entry): void {
    if (entry.settled) return;
    entry.closing = true;
    try { settle(entry); }
    finally {
      void removed().then(() => {
        if (active !== entry) return;
        active = null;
        const next = pending; pending = null;
        if (next) show(next);
      });
    }
  }

  /** 原API保留标题、描述、按钮、点击回调和业务Modal语义，仅固定错误槽的身份。 */
  function show(entry: Entry): void {
    active = entry;
    try { openNative(entry); }
    catch (error) {
      if (active === entry) active = null;
      try { settle(entry); }
      catch (closeError) { throw new AggregateError([error, closeError], "ERROR_FEEDBACK_OPEN_FAILED", { cause: error }); }
      throw error;
    }
  }

  /** 原生渲染失败原样交调用方，槽位由show释放，不能阻塞后续真实错误。 */
  function openNative(entry: Entry): void {
    if (entry.kind === "message") {
      const props = entry.props as MessageArgsProps;
      const hide = messageOpen({ ...props, type: entry.type, key: ERROR_KEY, class: `${props.class ?? ""} ${ERROR_CLASS}`, onClose: () => closed(entry) });
      entry.hide = () => { hide(); closed(entry); };
    } else if (entry.kind === "notification") {
      const props = entry.props as NotificationArgsProps;
      notificationOpen({ ...props, type: entry.type, key: ERROR_KEY, class: `${props.class ?? ""} ${ERROR_CLASS}`, onClose: () => closed(entry) });
      entry.hide = () => { notificationClose(ERROR_KEY); closed(entry); };
    } else {
      const props = entry.props as ModalFuncProps;
      const handle = (entry.type === "error" ? modalError : modalWarning)({ ...props,
        class: `${props.class ?? ""} ${ERROR_CLASS}`, afterClose: () => closed(entry) });
      entry.hide = () => handle.destroy();
      entry.update = next => {
        const merged: ModalFuncProps = { ...(entry.props as ModalFuncProps), ...next };
        entry.props = merged;
        entry.tickets[0]!.props = merged;
        handle.update({ ...merged, class: `${merged.class ?? ""} ${ERROR_CLASS}`, afterClose: () => closed(entry) });
      };
    }
  }

  /** 关闭返回句柄只影响所属显示项，旧错误的迟到销毁不能关闭新错误。 */
  function dismiss(entry: Entry): void {
    if (pending === entry) { pending = null; settle(entry); return; }
    if (active !== entry || entry.closing) return;
    entry.closing = true;
    entry.hide?.();
  }

  /** 合并已显示的同文信息，其他失败只保留最新待显示项，永不同时打开多个。 */
  function submit(kind: Kind, type: Entry["type"], props: Props): { entry: Entry; handle: MessageType } {
    let resolve!: () => void;
    const promise = new Promise<void>(yes => { resolve = yes; });
    const ticket: Ticket = { props, key: (props as MessageArgsProps).key, done: false, resolve };
    const same = identity(kind, type, props);
    let entry: Entry;
    if (active && !active.closing && active.identity === same) {
      entry = active; entry.tickets.push(ticket);
    } else if (pending?.identity === same) {
      entry = pending; entry.tickets.push(ticket);
    } else {
      entry = { kind, type, props, identity: same, tickets: [ticket], closing: false, settled: false };
      if (!active) show(entry);
      else {
        const replaced = pending; pending = entry;
        try { if (replaced) settle(replaced); }
        finally { dismiss(active); }
      }
    }
    const handle = (() => dismiss(entry)) as MessageType;
    handle.then = promise.then.bind(promise);
    return { entry, handle };
  }

  /** 保留antd的简写参数及对象参数，包括第二参数为关闭回调的兼容形式。 */
  function messageArgs(content: Parameters<MessageApi["error"]>[0], duration?: number | (() => void), onClose?: () => void): MessageArgsProps {
    if (content && typeof content === "object" && Object.hasOwn(content, "content")) return { ...content } as MessageArgsProps;
    return { content: content as MessageArgsProps["content"], duration: typeof duration === "number" ? duration : undefined, onClose: typeof duration === "function" ? duration : onClose };
  }
  apis.message.open = props => props.type === "error" || props.type === "warning"
    ? submit("message", props.type, props).handle : messageOpen(props);
  for (const type of ["error", "warning"] as const) apis.message[type] = (content, duration, onClose) => submit("message", type, messageArgs(content, duration, onClose)).handle;
  apis.message.warn = apis.message.warning;
  apis.message.destroy = key => {
    for (const entry of [pending, active]) if (entry?.kind === "message" && (key === undefined || key === ERROR_KEY || entry.tickets.some(ticket => ticket.key === key))) dismiss(entry);
    if (key !== ERROR_KEY) messageDestroy(key);
  };
  apis.notification.open = props => props.type === "error" || props.type === "warning" ? void submit("notification", props.type, props) : notificationOpen(props);
  for (const type of ["error", "warning"] as const) apis.notification[type] = props => { submit("notification", type, props); };
  apis.notification.warn = apis.notification.warning;
  apis.notification.close = key => {
    for (const entry of [pending, active]) if (entry?.kind === "notification" && (key === ERROR_KEY || entry.tickets.some(ticket => ticket.key === key))) dismiss(entry);
    if (key !== ERROR_KEY) notificationClose(key);
  };
  apis.notification.destroy = () => {
    for (const entry of [pending, active]) if (entry?.kind === "notification") dismiss(entry);
    notificationDestroy();
  };
  for (const type of ["error", "warning"] as const) apis.modal[type] = props => {
    const { entry } = submit("modal", type, props);
    return { destroy: () => dismiss(entry), update: next => {
      if (entry.settled || entry.closing) return;
      if (entry.update) entry.update(next);
      else { entry.props = { ...(entry.props as ModalFuncProps), ...next }; entry.tickets[0]!.props = entry.props; }
    } };
  };
  apis.modal.warn = apis.modal.warning;
}

if (typeof window !== "undefined") installErrorFeedback({ message, notification, modal: Modal });
