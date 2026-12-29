import type { ClaudeAuthStatus, WorkspaceId } from "@codeflowai/shared";

import { readClaudeNativeAuthState, readClaudeOAuthState } from "../../enginesConfig.js";
import { createClaudeLoginManager, type ClaudeLoginManager } from "../../engines/claude/claudeLogin.js";
import { logger } from "../../logger.js";
import type { ApiHandlerContext, ApiRequestMessage } from "../handleApiRequest.js";
import { buildClaudeStatus, mergeNativeAuthWithProcessEnv } from "./engineHandlers.js";
import { prepareClaudeLogout, runEngineKeyMutationExclusive } from "./engineKeyHandlers.js";

let fallbackLoginManager: ClaudeLoginManager | null = null;

/** 读取当前 Client 注入的登录管理器；未显式装配时按需创建进程内单例。 */
function resolveLoginManager(ctx: ApiHandlerContext): ClaudeLoginManager {
  if (ctx.claudeAuth) return ctx.claudeAuth;
  if (!fallbackLoginManager) fallbackLoginManager = createClaudeLoginManager();
  return fallbackLoginManager;
}

async function buildStatus(ctx: ApiHandlerContext): Promise<ClaudeAuthStatus> {
  const detected = await buildClaudeStatus([]);
  const oauth = detected.installed ? readClaudeOAuthState() : { available: false, source: "none" as const, issue: null };
  const native = detected.installed
    ? mergeNativeAuthWithProcessEnv("claude", readClaudeNativeAuthState(oauth))
    : { available: false, source: "none" as const, issue: detected.error };
  return {
    installed: detected.installed,
    signedIn: oauth.available && oauth.source === "local_oauth",
    authSource: native.available ? native.source : "none",
    authIssue: native.issue ?? oauth.issue,
    login: resolveLoginManager(ctx).status(),
  };
}

/** 仅对可信本机工作区返回 Claude 账号登录状态与登录进度。 */
export async function handleClaudeAuthStatus(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalAuthWorkspace(ctx, req);
  if (!workspaceId) return;
  try {
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, auth: await buildStatus(ctx) } });
  } catch (error) {
    sendClaudeAuthError(ctx, req, error, "status", workspaceId);
  }
}

/** 启动 Claude CLI 账号登录；已有进行中的流程时幂等返回原状态。 */
export async function handleClaudeLoginStart(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalAuthWorkspace(ctx, req);
  if (!workspaceId) return;
  try {
    const flow = await resolveLoginManager(ctx).start();
    logger.info("claude-auth", "login started", {
      requestId: req.id, workspaceId, engine: "claude", action: "login.start", status: flow.status,
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, auth: await buildStatus(ctx) } });
  } catch (error) {
    sendClaudeAuthError(ctx, req, error, "login.start", workspaceId);
  }
}

/** 向等待中的 Claude 登录进程提交浏览器授权码，不记录授权码内容。 */
export async function handleClaudeLoginSubmitCode(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalAuthWorkspace(ctx, req);
  if (!workspaceId) return;
  const code = String((req.body as { code?: unknown } | null)?.code ?? "").trim();
  if (!code) {
    ctx.send({ t: "api.res", id: req.id, status: 400, body: { ok: false, code: "BAD_REQUEST", message: "参数错误：授权码不能为空" } });
    return;
  }
  try {
    const flow = await resolveLoginManager(ctx).submitCode(code);
    logger.info("claude-auth", "login code submitted", {
      requestId: req.id, workspaceId, engine: "claude", action: "login.submit", status: flow.status,
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, auth: await buildStatus(ctx) } });
  } catch (error) {
    sendClaudeAuthError(ctx, req, error, "login.submit", workspaceId);
  }
}

/** 取消正在进行的 Claude 账号登录并等待进程退出。 */
export async function handleClaudeLoginCancel(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalAuthWorkspace(ctx, req);
  if (!workspaceId) return;
  try {
    await resolveLoginManager(ctx).cancel();
    logger.info("claude-auth", "login cancelled", {
      requestId: req.id, workspaceId, engine: "claude", action: "login.cancel", status: "cancelled",
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, auth: await buildStatus(ctx) } });
  } catch (error) {
    sendClaudeAuthError(ctx, req, error, "login.cancel", workspaceId);
  }
}

/** 退出本机 Claude 账号登录；未配置 Anthropic Key 时先收口运行中的 Claude 回合。 */
export async function handleClaudeLogout(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalAuthWorkspace(ctx, req);
  if (!workspaceId) return;
  const body = req.body as { stopRunningTurns?: unknown } | null;
  const stopRunningTurns = body?.stopRunningTurns === true;
  try {
    const auth = await runEngineKeyMutationExclusive("claude", async () => {
      const activeAnthropicKey = await database(ctx, () => ctx.db.engineKeys.getActive("claude", "anthropic"));
      // 来源不明、Key 已清空或不可用的内置 Key 都不会作为运行凭据，此时仍可能依赖本机 OAuth 登录态。
      const hasUsableActiveAnthropicKey = Boolean(activeAnthropicKey && (
        (activeAnthropicKey.source === "user_configured" && Boolean(activeAnthropicKey.apiKey.trim()))
        || (activeAnthropicKey.source === "builtin" && ctx.builtInRelayCredentials?.isAvailable(activeAnthropicKey) === true)
      ));
      if (!hasUsableActiveAnthropicKey) await prepareClaudeLogout(ctx, stopRunningTurns);
      await resolveLoginManager(ctx).logout();
      const next = await buildStatus(ctx);
      if (next.signedIn) throw new Error("退出 Claude 登录后仍检测到 Claude 账号登录态，请重试");
      return next;
    });
    logger.info("claude-auth", "logged out", {
      requestId: req.id, workspaceId, engine: "claude", action: "logout", status: "success",
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, auth } });
  } catch (error) {
    sendClaudeAuthError(ctx, req, error, "logout", workspaceId);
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
      body: { ok: false, code: "FORBIDDEN", message: "Claude 账号登录仅支持本机工作区，共享工作区暂不开放" },
    });
    return null;
  }
  return workspaceId;
}

async function database<T>(ctx: ApiHandlerContext, operation: () => T): Promise<T> {
  return ctx.withDatabase ? ctx.withDatabase("claude-auth", operation) : operation();
}

function sendClaudeAuthError(
  ctx: ApiHandlerContext,
  req: ApiRequestMessage,
  cause: unknown,
  action: string,
  workspaceId: string,
): void {
  const code = String((cause as { code?: unknown } | null)?.code ?? "").trim();
  const details = (cause as { details?: unknown } | null)?.details;
  const status = code === "BAD_REQUEST" ? 400
    : code === "CONFLICT" || code === "CLAUDE_LOGIN_NOT_PENDING" || code === "CLAUDE_LOGIN_CODE_SUBMITTED" ? 409
      : 500;
  const bodyCode = status === 409 ? "CONFLICT" : status === 400 ? "BAD_REQUEST" : "INTERNAL_ERROR";
  const message = cause instanceof Error ? cause.message : String(cause);
  logger[status >= 500 ? "error" : "warn"]("claude-auth", "claude auth operation failed", {
    requestId: req.id,
    workspaceId,
    engine: "claude",
    action,
    errorCode: code || bodyCode,
    reason: String((details as Record<string, unknown> | null)?.reason ?? (status === 409 ? code || "CONFLICT" : "UNKNOWN")),
    rootCause: message,
  });
  ctx.onApiFailureLogged?.();
  ctx.send({
    t: "api.res",
    id: req.id,
    status,
    body: { ok: false, code: bodyCode, message, ...(details !== undefined ? { details } : {}) },
  });
}
