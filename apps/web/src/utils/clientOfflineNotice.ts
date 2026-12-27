import { message } from "ant-design-vue";
import type { ActiveWorkspaceRuntimeState } from "../store/presence";
import { isSharedWorkspaceSelectionId } from "./workspaceId";

const WORKSPACE_CLIENT_OFFLINE_MESSAGE_KEY = "workspace-client-offline";
const WORKSPACE_CLIENT_OFFLINE_NOTICE = "当前工作区 Client 未连接，连接后会自动恢复。";
const WORKSPACE_CLIENT_OFFLINE_NOTICE_COOLDOWN_MS = 10_000;
let lastWorkspaceClientOfflineNoticeAt = Number.NEGATIVE_INFINITY;

/** 桌面共享后台读取由 Host 在线状态展示失败，同时保留原始请求关联。 */
export function reportSharedHostReadRetirement(
  error: unknown,
  context: { workspaceId: unknown; operation: string; requestId?: unknown; code?: unknown; threadId?: unknown },
): boolean {
  const failure = error as { code?: unknown; requestId?: unknown; details?: { requestId?: unknown; serverRequestId?: unknown } } | null;
  const code = failure?.code ?? context.code;
  if (!isSharedWorkspaceSelectionId(String(context.workspaceId ?? "")) || code !== "CLIENT_CONNECTION_RETIRED") return false;
  console.warn("[workspace.shared_host_read_retired]", {
    ...context, code, requestId: failure?.details?.requestId ?? failure?.details?.serverRequestId ?? failure?.requestId ?? context.requestId ?? null,
    rootCause: error instanceof Error ? error.message : String(error),
  });
  return true;
}

const WORKSPACE_OFFLINE_CODE = /^(?:CLIENT_OFFLINE|SHARED_WORKSPACE_HOST_UNAVAILABLE)$/u;
const WORKSPACE_OFFLINE_TEXT = /CLIENT_OFFLINE|SHARED_WORKSPACE_HOST_UNAVAILABLE|client 未连接|client 未在线|请先连接 client|client\s*已?离线|客户端已离线|host client 未在线|host client 在请求下发前已切换/iu;
const NETWORK_FETCH_FAILURE_TEXT = /^(?:failed to fetch|fetch failed|load failed|networkerror when attempting to fetch resource\.?|network request failed)$/iu;
/** 浏览器网络中断期间的统一提示，多个只读轮询共用一条，避免逐资源重复展示原始英文错误。 */
export const NETWORK_FETCH_FAILURE_MESSAGE = "网络连接异常，请检查网络后重试。";

/** 判断是否为浏览器 fetch 层网络中断（兼容 Chrome/Firefox/Safari 及 IPC 包装的 cause）。 */
export function isNetworkFetchFailure(error: unknown): boolean {
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > 3 || value == null) return false;
    if (typeof value === "string") return NETWORK_FETCH_FAILURE_TEXT.test(value.trim());
    if (typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    const fields = Object.getOwnPropertyDescriptors(value);
    const message = fields.message?.value;
    if (typeof message === "string" && NETWORK_FETCH_FAILURE_TEXT.test(message.trim())) return true;
    return visit(fields.cause?.value, depth + 1);
  };
  return visit(error, 0);
}

/** 判断错误是否来自当前工作区执行端不可用，供自动刷新链路降噪使用。 */
export function isWorkspaceClientOfflineError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && WORKSPACE_OFFLINE_CODE.test(code)) return true;
    const message = (error as { message?: unknown }).message;
    return typeof message === "string" && WORKSPACE_OFFLINE_TEXT.test(message);
  }
  return WORKSPACE_OFFLINE_TEXT.test(String(error ?? ""));
}

/** 按当前工作区运行态生成不可用提示；共享工作区只描述 Host，不引导成员安装 Client。 */
export function resolveWorkspaceRuntimeUnavailableMessage(
  runtime: ActiveWorkspaceRuntimeState,
  messages: { local: string; sharedOffline: string },
): string {
  if (runtime.kind !== "shared") return messages.local;
  if (runtime.status === "unbound") return "共享工作区尚未绑定执行主机，请联系工作区管理员处理。";
  if (runtime.status === "forbidden") return "当前账号暂无该共享工作区访问权限，请联系企业管理员。";
  if (runtime.status === "unknown") return "正在确认共享工作区 Host 状态，请稍后重试。";
  return messages.sharedOffline;
}

/** 用户主动操作遇到工作区 Client 离线时，合并提示并限制短时间重复弹出。 */
export function notifyWorkspaceClientOffline(messageText = WORKSPACE_CLIENT_OFFLINE_NOTICE, now = Date.now()): void {
  if (now >= lastWorkspaceClientOfflineNoticeAt
    && now - lastWorkspaceClientOfflineNoticeAt < WORKSPACE_CLIENT_OFFLINE_NOTICE_COOLDOWN_MS) return;
  lastWorkspaceClientOfflineNoticeAt = now;
  message.info({
    key: WORKSPACE_CLIENT_OFFLINE_MESSAGE_KEY,
    content: messageText,
    duration: 3,
  });
}

/**
 * 统一收口工作区 Client 离线：自动刷新静默跳过，用户操作按冷却合并提示。
 * 返回 true 表示调用方应停止后续错误提示与副作用。
 */
export function handleWorkspaceClientOffline(
  error: unknown,
  context: Record<string, unknown> = {},
  options: { notify?: boolean } = {},
): boolean {
  if (!isWorkspaceClientOfflineError(error)) return false;
  console.debug("[workspace.clientOffline]", {
    ...context,
    code: (error as { code?: unknown } | null)?.code ?? null,
    reason: error instanceof Error ? error.message : String(error ?? ""),
  });
  if (options.notify !== false) notifyWorkspaceClientOffline();
  return true;
}
