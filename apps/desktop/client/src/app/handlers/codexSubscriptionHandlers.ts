import type { CodexSubscriptionStatus, WorkspaceId } from "@codeflowai/shared";

import { readCodexNativeAuthState, writeEngineConfig } from "../../enginesConfig.js";
import { createCodexSubscriptionLoginManager, isCodexCliInstalled, type CodexSubscriptionLoginManager } from "../../engines/codexSubscriptionLogin.js";
import { logger } from "../../logger.js";
import type { ApiHandlerContext, ApiRequestMessage } from "../handleApiRequest.js";
import { prepareCodexKeySwitch, runEngineKeyMutationExclusive, switchCodexToLocalSubscription } from "./engineKeyHandlers.js";

const CODEX_SUBSCRIPTION_LOGIN_REQUIRED = "codex_subscription_login_required";

let fallbackLoginManager: CodexSubscriptionLoginManager | null = null;

/** 读取当前 Client 注入的登录管理器；未显式装配时按需创建进程内单例。 */
function resolveLoginManager(ctx: ApiHandlerContext): CodexSubscriptionLoginManager {
  if (ctx.codexSubscription) return ctx.codexSubscription;
  if (!fallbackLoginManager) fallbackLoginManager = createCodexSubscriptionLoginManager();
  return fallbackLoginManager;
}

/** 读取持久化订阅选择与原生认证状态，不返回令牌内容。 */
async function buildSubscriptionStatus(ctx: ApiHandlerContext): Promise<CodexSubscriptionStatus> {
  const selected = await database(ctx, () => ctx.db.engineKeys.isCodexLocalSubscriptionSelected());
  const native = readCodexNativeAuthState();
  const authSource = native.available ? native.source : "none";
  return {
    installed: isCodexCliInstalled(),
    authAvailable: native.available,
    authSource,
    authIssue: native.issue,
    selected,
    login: resolveLoginManager(ctx).status(),
  };
}

/** 仅对可信本机工作区返回当前订阅状态与设备登录进度。 */
export async function handleCodexSubscriptionStatus(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalSubscriptionWorkspace(ctx, req);
  if (!workspaceId) return;
  ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, subscription: await buildSubscriptionStatus(ctx) } });
}

/** 启动 Codex CLI 设备码登录；已有进行中的登录时幂等返回原流程。 */
export async function handleCodexSubscriptionLoginStart(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalSubscriptionWorkspace(ctx, req);
  if (!workspaceId) return;
  try {
    const flow = await runEngineKeyMutationExclusive("codex", () => resolveLoginManager(ctx).start());
    logger.info("codex-subscription", "device login started", {
      requestId: req.id, workspaceId, engine: "codex", action: "login.start", status: flow.status,
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, subscription: await buildSubscriptionStatus(ctx) } });
  } catch (error) {
    sendCodexSubscriptionError(ctx, req, error, "login.start", workspaceId);
  }
}

/** 取消正在进行的设备码登录并恢复登录前 auth.json。 */
export async function handleCodexSubscriptionLoginCancel(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalSubscriptionWorkspace(ctx, req);
  if (!workspaceId) return;
  try {
    await resolveLoginManager(ctx).cancel();
    logger.info("codex-subscription", "device login cancelled", {
      requestId: req.id, workspaceId, engine: "codex", action: "login.cancel", status: "cancelled",
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, subscription: await buildSubscriptionStatus(ctx) } });
  } catch (error) {
    sendCodexSubscriptionError(ctx, req, error, "login.cancel", workspaceId);
  }
}

/** 退出本机 Codex CLI 登录态；若当前正在使用订阅则先安全收口运行中的回合。 */
export async function handleCodexSubscriptionLogout(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalSubscriptionWorkspace(ctx, req);
  if (!workspaceId) return;
  const body = req.body as { workspaceId?: unknown; stopRunningTurns?: unknown } | null;
  const stopRunningTurns = body?.stopRunningTurns === true;
  try {
    await runEngineKeyMutationExclusive("codex", async () => {
      const state = await database(ctx, () => {
        const keys = ctx.db.engineKeys.list().filter((key) => key.engine === "codex");
        const active = ctx.db.engineKeys.getFirstActiveForEngine("codex");
        return {
          selected: ctx.db.engineKeys.isCodexLocalSubscriptionSelected(),
          active,
          activeKeyIds: new Set(keys.filter((key) => key.isActive).map((key) => key.id)),
        };
      });
      if (state.selected || !state.active) await prepareCodexKeySwitch(ctx, stopRunningTurns);
      await resolveLoginManager(ctx).logout();
      if (state.selected) {
        await database(ctx, () => ctx.db.engineKeys.setCodexLocalSubscriptionSelected(false));
        ctx.builtInRelayCredentials?.revokeInactive("codex", state.activeKeyIds);
      }
      if (state.active?.source === "user_configured" && state.active.apiKey.trim()) {
        await writeEngineConfig("codex", { apiKey: state.active.apiKey, baseUrl: state.active.baseUrl });
      } else if (!state.active) {
        await ctx.sessions.restartCodexProcesses();
      }
    });
    logger.info("codex-subscription", "codex subscription logged out", {
      requestId: req.id, workspaceId, engine: "codex", action: "logout", status: "success",
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, subscription: await buildSubscriptionStatus(ctx) } });
  } catch (error) {
    sendCodexSubscriptionError(ctx, req, error, "logout", workspaceId);
  }
}

/** 将 Codex 凭据来源切换为本机 ChatGPT 订阅，并停用现有 Codex Key。 */
export async function handleCodexSubscriptionSelect(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const workspaceId = requireLocalSubscriptionWorkspace(ctx, req);
  if (!workspaceId) return;
  const body = req.body as { workspaceId?: unknown; stopRunningTurns?: unknown } | null;
  const stopRunningTurns = body?.stopRunningTurns === true;
  try {
    const native = readCodexNativeAuthState();
    if (!native.available || native.source !== "local_oauth") {
      const message = native.issue ?? (native.available
        ? "当前本机 Codex CLI 使用 API Key 登录，请先使用 ChatGPT 账号登录后再选择订阅"
        : "请先登录本机 ChatGPT 官方订阅");
      ctx.send({
        t: "api.res",
        id: req.id,
        status: 409,
        body: { ok: false, code: "CONFLICT", message, details: { reason: CODEX_SUBSCRIPTION_LOGIN_REQUIRED } },
      });
      return;
    }
    await switchCodexToLocalSubscription(ctx, stopRunningTurns);
    logger.info("codex-subscription", "codex switched to local subscription", {
      requestId: req.id, workspaceId, engine: "codex", action: "select", status: "success",
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, subscription: await buildSubscriptionStatus(ctx) } });
  } catch (error) {
    sendCodexSubscriptionError(ctx, req, error, "select", workspaceId);
  }
}

/** 共享/企业与非本机工作区一律拒绝订阅操作，防止绕过桌面字段校验入口。 */
function requireLocalSubscriptionWorkspace(ctx: ApiHandlerContext, req: ApiRequestMessage): string | null {
  const workspaceId = String((req.body as { workspaceId?: unknown } | null)?.workspaceId ?? "").trim();
  const summary = ctx.desktopCloudAccount?.snapshot().userSummary ?? null;
  const personalAccount = !summary || (summary.accountRole === "personal_normal" && !summary.enterpriseId);
  if (!personalAccount || !workspaceId || !workspaceId.startsWith(`${ctx.clientId}:`) || !ctx.workspaces.has(workspaceId as WorkspaceId)) {
    ctx.send({
      t: "api.res",
      id: req.id,
      status: 403,
      body: { ok: false, code: "FORBIDDEN", message: personalAccount ? "ChatGPT 订阅仅支持个人本机工作区" : "ChatGPT 订阅仅支持个人账号使用，企业账号暂不开放" },
    });
    return null;
  }
  return workspaceId;
}

/** 短段持数据库许可读取与修改订阅选择，字段均为同步仓储调用。 */
async function database<T>(ctx: ApiHandlerContext, operation: () => T): Promise<T> {
  return ctx.withDatabase ? ctx.withDatabase("codex-subscription", operation) : operation();
}

/** 订阅操作统一错误边界：保留冲突码与 details，记录结构化失败日志。 */
function sendCodexSubscriptionError(
  ctx: ApiHandlerContext,
  req: ApiRequestMessage,
  cause: unknown,
  action: string,
  workspaceId: string,
): void {
  const code = String((cause as { code?: unknown } | null)?.code ?? "").trim();
  const details = (cause as { details?: unknown } | null)?.details;
  const status = code === "CONFLICT" ? 409 : code === "CODEX_SUBSCRIPTION_LOGIN_REQUIRED" ? 409 : 500;
  const bodyCode = status === 409 ? "CONFLICT" : "INTERNAL_ERROR";
  const message = cause instanceof Error ? cause.message : String(cause);
  logger[status >= 500 ? "error" : "warn"]("codex-subscription", "codex subscription operation failed", {
    requestId: req.id, workspaceId, engine: "codex", action, errorCode: code || bodyCode,
    reason: String((details as Record<string, unknown> | null)?.reason ?? "UNKNOWN"), rootCause: message,
  });
  ctx.onApiFailureLogged?.();
  ctx.send({
    t: "api.res",
    id: req.id,
    status,
    body: { ok: false, code: bodyCode, message, ...(details ? { details } : {}) },
  });
}
