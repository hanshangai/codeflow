import {
  isRetiredEngineModel,
  isRetiredEngineProvider,
  type EngineModelInfo,
  type GetAntigravityAuthStatusResponseBody,
  type GetClaudeAuthStatusResponseBody,
  type GetCodexSubscriptionStatusResponseBody,
  type GetEnginesStatusResponseBody,
  type LogoutAntigravityAuthRequestBody,
  type LogoutClaudeAuthRequestBody,
  type LogoutCodexSubscriptionRequestBody,
  type SelectCodexSubscriptionRequestBody,
  type SubmitClaudeLoginCodeRequestBody,
} from "@codeflowai/shared";

import { requestJson, type ApiRequestContext } from "../request";

/** 获取引擎状态，并排除旧 Host 返回的下架模型和凭据。 */
export async function getEnginesStatus(ctx: ApiRequestContext, workspaceId?: string, opts?: { signal?: AbortSignal }) {
  const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  const result = await requestJson<GetEnginesStatusResponseBody>(ctx, { method: "GET", path: `/api/engines/status${qs}`, signal: opts?.signal });
  if (!result.ok) return result;
  const customModelsByEngine = result.customModelsByEngine
    ? Object.fromEntries(Object.entries(result.customModelsByEngine).map(([engine, models]) => [engine, models.filter(isAvailableModel)]))
    : undefined;
  return {
    ...result,
    engines: result.engines.map(status => ({
      ...status,
      models: status.models.filter(isAvailableModel),
      ...(status.providerCredentialStatus && {
        providerCredentialStatus: status.providerCredentialStatus.filter(provider => !isRetiredEngineProvider(provider.providerId)),
      }),
    })),
    ...(customModelsByEngine && { customModelsByEngine }),
  };
}

/** 保留可用模型的目录数据和排序。 */
function isAvailableModel(model: EngineModelInfo): boolean {
  return !isRetiredEngineModel(model.id, model.providerId);
}

/** 获取本机 Antigravity CLI 的 Google 登录态与登录进度。 */
export function getAntigravityAuthStatus(ctx: ApiRequestContext, workspaceId: string) {
  return requestJson<GetAntigravityAuthStatusResponseBody>(ctx, {
    method: "GET",
    path: `/api/engines/antigravity-auth/status?workspaceId=${encodeURIComponent(workspaceId)}`,
  });
}

/** 启动本机 Antigravity 浏览器 Google 登录。 */
export function startAntigravityLogin(ctx: ApiRequestContext, workspaceId: string) {
  return requestJson<GetAntigravityAuthStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/antigravity-auth/login/start?workspaceId=${encodeURIComponent(workspaceId)}`,
  });
}

/** 取消正在进行的 Antigravity 登录。 */
export function cancelAntigravityLogin(ctx: ApiRequestContext, workspaceId: string) {
  return requestJson<GetAntigravityAuthStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/antigravity-auth/login/cancel?workspaceId=${encodeURIComponent(workspaceId)}`,
  });
}

/** 退出本机 Antigravity CLI 的 Google 登录；运行中回合按确认参数停止。 */
export function logoutAntigravityAuth(ctx: ApiRequestContext, workspaceId: string, body: LogoutAntigravityAuthRequestBody = {}) {
  return requestJson<GetAntigravityAuthStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/antigravity-auth/logout?workspaceId=${encodeURIComponent(workspaceId)}`,
    body,
  });
}

/** 获取本机 Claude CLI 的账号登录态与授权码登录流程。 */
export function getClaudeAuthStatus(ctx: ApiRequestContext, workspaceId: string) {
  return requestJson<GetClaudeAuthStatusResponseBody>(ctx, {
    method: "GET",
    path: `/api/engines/claude-auth/status?workspaceId=${encodeURIComponent(workspaceId)}`,
  });
}

/** 启动本机 Claude CLI 账号登录。 */
export function startClaudeLogin(ctx: ApiRequestContext, workspaceId: string) {
  return requestJson<GetClaudeAuthStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/claude-auth/login/start?workspaceId=${encodeURIComponent(workspaceId)}`,
  });
}

/** 提交浏览器登录后显示的 Claude 授权码。 */
export function submitClaudeLoginCode(ctx: ApiRequestContext, workspaceId: string, body: SubmitClaudeLoginCodeRequestBody) {
  return requestJson<GetClaudeAuthStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/claude-auth/login/submit?workspaceId=${encodeURIComponent(workspaceId)}`,
    body,
  });
}

/** 取消正在进行的 Claude 账号登录。 */
export function cancelClaudeLogin(ctx: ApiRequestContext, workspaceId: string) {
  return requestJson<GetClaudeAuthStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/claude-auth/login/cancel?workspaceId=${encodeURIComponent(workspaceId)}`,
  });
}

/** 退出本机 Claude CLI 的账号登录；运行中回合按确认参数停止。 */
export function logoutClaudeAuth(ctx: ApiRequestContext, workspaceId: string, body: LogoutClaudeAuthRequestBody = {}) {
  return requestJson<GetClaudeAuthStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/claude-auth/logout?workspaceId=${encodeURIComponent(workspaceId)}`,
    body,
  });
}

/** 获取本机 Codex CLI 的 ChatGPT 订阅登录态与设备登录流程。 */
export function getCodexSubscriptionStatus(ctx: ApiRequestContext, workspaceId: string) {
  return requestJson<GetCodexSubscriptionStatusResponseBody>(ctx, {
    method: "GET",
    path: `/api/engines/codex-subscription/status?workspaceId=${encodeURIComponent(workspaceId)}`,
  });
}

/** 启动本机 Codex CLI 设备码登录。 */
export function startCodexSubscriptionLogin(ctx: ApiRequestContext, workspaceId: string) {
  return requestJson<GetCodexSubscriptionStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/codex-subscription/login/start?workspaceId=${encodeURIComponent(workspaceId)}`,
  });
}

/** 取消正在进行的设备码登录。 */
export function cancelCodexSubscriptionLogin(ctx: ApiRequestContext, workspaceId: string) {
  return requestJson<GetCodexSubscriptionStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/codex-subscription/login/cancel?workspaceId=${encodeURIComponent(workspaceId)}`,
  });
}

/** 退出本机 Codex CLI 的 ChatGPT 登录；运行中回合按确认参数停止。 */
export function logoutCodexSubscription(ctx: ApiRequestContext, workspaceId: string, body: LogoutCodexSubscriptionRequestBody = {}) {
  return requestJson<GetCodexSubscriptionStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/codex-subscription/logout?workspaceId=${encodeURIComponent(workspaceId)}`,
    body,
  });
}

/** 将 Codex 凭据来源切换为本机 ChatGPT 订阅。 */
export function selectCodexSubscription(ctx: ApiRequestContext, workspaceId: string, body: SelectCodexSubscriptionRequestBody = {}) {
  return requestJson<GetCodexSubscriptionStatusResponseBody>(ctx, {
    method: "POST",
    path: `/api/engines/codex-subscription/select?workspaceId=${encodeURIComponent(workspaceId)}`,
    body,
  });
}


