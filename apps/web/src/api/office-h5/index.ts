import type {
  ApiResult,
  OrchArtifactsListResponseBody,
  OrchInstancesGetResponseBody,
  OrchPendingMineListResponseBody,
  WorkspaceId,
} from "@codeflowai/shared";

import type { ApiRequestContext } from "../request";
import { throwIfRequestCancelled, wsOriginToHttpOrigin } from "../request";

export type AccountH5HttpMeta = {
  entryChannel: "h5";
  requestId: string;
};

export type OfficeH5HttpMeta = AccountH5HttpMeta;

type OfficeH5JsonOptions = {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  meta?: OfficeH5HttpMeta | null;
  auth?: boolean;
  signal?: AbortSignal;
};

function normalizeApiResult<T extends object>(value: unknown): ApiResult<T> {
  if (value && typeof value === "object" && "ok" in value) return value as ApiResult<T>;
  return { ok: false, code: "INTERNAL_ERROR", message: "Invalid Office H5 API response" };
}

/** 发送 H5 API 请求，并携带当前标签页会话标识供服务端校验。 */
async function requestOfficeH5Json<T extends object>(ctx: ApiRequestContext, opts: OfficeH5JsonOptions): Promise<ApiResult<T>> {
  throwIfRequestCancelled(opts.signal);
  const headers: Record<string, string> = {};
  const webSessionId = String(ctx.webSessionId ?? "").trim();
  if (webSessionId) headers["x-web-session-id"] = webSessionId;
  const needsAuth = opts.auth !== false;
  if (needsAuth) {
    const sessionToken = ctx.ensureSession ? await ctx.ensureSession(opts.signal) : String(ctx.sessionToken ?? "").trim();
    if (!sessionToken) return { ok: false, code: "UNAUTHORIZED", message: "Missing session token" };
    headers.Authorization = `Bearer ${sessionToken}`;
  }
  const init: RequestInit = { method: opts.method, headers, signal: opts.signal };
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${wsOriginToHttpOrigin(ctx.serverWsOrigin)}${opts.path}`, init);
  throwIfRequestCancelled(opts.signal);
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : { ok: false, code: "INTERNAL_ERROR", message: `Empty response: ${res.status}` };
  } catch {
    parsed = { ok: false, code: "INTERNAL_ERROR", message: text || `HTTP ${res.status}` };
  }
  const result = normalizeApiResult<T>(parsed);
  if (!result.ok && (res.status === 401 || result.code === "UNAUTHORIZED")) ctx.clearSession?.();
  return result;
}

export function createOfficeH5RequestId(prefix = "oh5_web"): string {
  const random = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  return `${prefix}_${random}`;
}

export function listOfficeH5PendingMine(ctx: ApiRequestContext, meta: OfficeH5HttpMeta, workspaceId: WorkspaceId, signal?: AbortSignal) {
  const params = new URLSearchParams({ workspaceId: String(workspaceId), onlyRelatedToMe: "true", limit: "20" });
  return requestOfficeH5Json<OrchPendingMineListResponseBody>(ctx, { method: "GET", path: `/api/orch/pending-mine?${params.toString()}`, meta, signal });
}

export function getOfficeH5OrchInstance(ctx: ApiRequestContext, meta: OfficeH5HttpMeta, body: Record<string, unknown>, signal?: AbortSignal) {
  return requestOfficeH5Json<OrchInstancesGetResponseBody>(ctx, { method: "POST", path: "/api/orch/instances/get", body, meta, signal });
}

export function listOfficeH5OrchArtifacts(ctx: ApiRequestContext, meta: OfficeH5HttpMeta, body: Record<string, unknown>, signal?: AbortSignal) {
  return requestOfficeH5Json<OrchArtifactsListResponseBody>(ctx, { method: "POST", path: "/api/orch/artifacts/list", body, meta, signal });
}

export function resumeOfficeH5OrchInstance(ctx: ApiRequestContext, meta: OfficeH5HttpMeta, body: Record<string, unknown>, signal?: AbortSignal) {
  return requestOfficeH5Json<{}>(ctx, { method: "POST", path: "/api/orch/instances/resume", body, meta, signal });
}

export function startOfficeH5OrchNode(ctx: ApiRequestContext, meta: OfficeH5HttpMeta, body: Record<string, unknown>, signal?: AbortSignal) {
  return requestOfficeH5Json<{}>(ctx, { method: "POST", path: "/api/orch/nodes/start", body, meta, signal });
}

export function skipOfficeH5OrchNode(ctx: ApiRequestContext, meta: OfficeH5HttpMeta, body: Record<string, unknown>, signal?: AbortSignal) {
  return requestOfficeH5Json<{}>(ctx, { method: "POST", path: "/api/orch/nodes/skip", body, meta, signal });
}

export function submitOfficeH5OrchFeedback(ctx: ApiRequestContext, meta: OfficeH5HttpMeta, body: Record<string, unknown>, signal?: AbortSignal) {
  return requestOfficeH5Json<{}>(ctx, { method: "POST", path: "/api/orch/instances/feedback", body, meta, signal });
}
