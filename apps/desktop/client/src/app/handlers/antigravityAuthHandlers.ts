import type { AntigravityAuthStatus, WorkspaceId } from "@codeflowai/shared";

import { buildAntigravityStatus, mergeNativeAuthWithProcessEnv } from "./engineHandlers.js";
import { readAntigravityNativeAuthState } from "../../engines/antigravity/antigravityAuth.js";
import { createAntigravityLoginManager, type AntigravityLoginManager } from "../../engines/antigravity/antigravityLogin.js";
import { logger } from "../../logger.js";
import type { ApiHandlerContext, ApiRequestMessage } from "../handleApiRequest.js";
import { prepareAntigravityKeySwitch } from "./engineKeyHandlers.js";

let fallbackLoginManager: AntigravityLoginManager | null = null;

/** 读取当前 Client 注入的 Antigravity 登录管理器；未显式装配时按需创建进程内单例。 */
function resolveLoginManager(ctx: ApiHandlerContext): AntigravityLoginManager {
  if (ctx.antigravityAuth) return ctx.antigravityAuth;
  if (!fallbackLoginManager) fallbackLoginManager = createAntigravityLoginManager();
  return fallbackLoginManager;
}

async function buildStatus(ctx: ApiHandlerContext): Promise<AntigravityAuthStatus> {
  const status = await buildAntigravityStatus([]);
  let native = status.installed
    ? await readAntigravityNativeAuthState()
    : { available: false, source: "none" as const, issue: status.error };
  native = mergeNativeAuthWithProcessEnv("antigravity", native);
  return {
    installed: status.installed,
    signedIn: native.available && native.source === "local_oauth",
    authSource: native.available ? native.source : "none",
    authIssue: native.issue,
    login: resolveLoginManager(ctx).status(),
  };
}

/** 仅对可信本机工作区返回 Antigravity 登录状态与登录进度。 */
export async function handleAntigravityAuthStatus(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalAuthWorkspace(ctx, req);
  if (!workspaceId) return;
  ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, auth: await buildStatus(ctx) } });
}

/** 启动 Antigravity 浏览器登录；已有进行中的登录时幂等返回当前状态。 */
export async function handleAntigravityLoginStart(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalAuthWorkspace(ctx, req);
  if (!workspaceId) return;
  try {
    const flow = await resolveLoginManager(ctx).start();
    logger.info("antigravity-auth", "login started", {
      requestId: req.id, workspaceId, engine: "antigravity", action: "login.start", status: flow.status,
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, auth: await buildStatus(ctx) } });
  } catch (error) {
    sendAntigravityAuthError(ctx, req, error, "login.start", workspaceId);
  }
}

/** 取消正在进行的 Antigravity 浏览器登录。 */
export async function handleAntigravityLoginCancel(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalAuthWorkspace(ctx, req);
  if (!workspaceId) return;
  try {
    await resolveLoginManager(ctx).cancel();
    logger.info("antigravity-auth", "login cancelled", {
      requestId: req.id, workspaceId, engine: "antigravity", action: "login.cancel", status: "cancelled",
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, auth: await buildStatus(ctx) } });
  } catch (error) {
    sendAntigravityAuthError(ctx, req, error, "login.cancel", workspaceId);
  }
}

/** 退出本机 Antigravity CLI 登录态；未配置 CodeFlow Key 时先收口运行中的 Antigravity 回合。 */
export async function handleAntigravityLogout(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalAuthWorkspace(ctx, req);
  if (!workspaceId) return;
  const body = req.body as { stopRunningTurns?: unknown } | null;
  const stopRunningTurns = body?.stopRunningTurns === true;
  try {
    const hasActiveKey = await database(ctx, () => ctx.db.engineKeys.hasActiveKeysForEngine("antigravity"));
    if (!hasActiveKey) await prepareAntigravityKeySwitch(ctx, stopRunningTurns);
    await resolveLoginManager(ctx).logout();
    logger.info("antigravity-auth", "logged out", {
      requestId: req.id, workspaceId, engine: "antigravity", action: "logout", status: "success",
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, auth: await buildStatus(ctx) } });
  } catch (error) {
    sendAntigravityAuthError(ctx, req, error, "logout", workspaceId);
  }
}

/** 共享工作区与远端工作区一律拒绝登录操作。 */
function requireLocalAuthWorkspace(ctx: ApiHandlerContext, req: ApiRequestMessage): string | null {
  const workspaceId = String((req.body as { workspaceId?: unknown } | null)?.workspaceId ?? "").trim();
  if (!workspaceId || !workspaceId.startsWith(`${ctx.clientId}:`) || !ctx.workspaces.has(workspaceId as WorkspaceId)) {
    ctx.send({
      t: "api.res",
      id: req.id,
      status: 403,
      body: { ok: false, code: "FORBIDDEN", message: "Antigravity 登录仅支持本机工作区，共享工作区暂不开放" },
    });
    return null;
  }
  return workspaceId;
}

async function database<T>(ctx: ApiHandlerContext, operation: () => T): Promise<T> {
  return ctx.withDatabase ? ctx.withDatabase("antigravity-auth", operation) : operation();
}

function sendAntigravityAuthError(
  ctx: ApiHandlerContext,
  req: ApiRequestMessage,
  cause: unknown,
  action: string,
  workspaceId: string,
): void {
  const code = String((cause as { code?: unknown } | null)?.code ?? "").trim();
  const details = (cause as { details?: unknown } | null)?.details;
  const status = code === "CONFLICT" ? 409 : 500;
  const bodyCode = status === 409 ? "CONFLICT" : "INTERNAL_ERROR";
  const message = cause instanceof Error ? cause.message : String(cause);
  logger[status >= 500 ? "error" : "warn"]("antigravity-auth", "antigravity auth operation failed", {
    requestId: req.id,
    workspaceId,
    engine: "antigravity",
    action,
    errorCode: code || bodyCode,
    reason: String((details as Record<string, unknown> | null)?.reason ?? "UNKNOWN"),
    rootCause: message,
  });
  ctx.onApiFailureLogged?.();
  ctx.send({
    t: "api.res",
    id: req.id,
    status,
    body: {
      ok: false,
      code: bodyCode,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  });
}
