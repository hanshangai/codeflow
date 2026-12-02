import { shallowReactive } from "vue";
import type { ApiErr, ApiResult, DesktopApiRequest } from "@codeflowai/shared";

export type WorkspacePersistenceFailure = {
  workspaceId: string;
  faultId: string;
  originRequestId: string | null;
  code: string;
  message: string;
  firstObservedAt: number;
  operations: string[];
  requests: Array<{ operation: string; requestId: string | null }>;
  response: ApiErr;
  epoch: number;
  revision: number;
};

export type WorkspacePersistenceRequest = { workspaceId: string; epoch: number; revision: number };
const states = shallowReactive(new Map<string, { failure: WorkspacePersistenceFailure | null; revision: number }>());
const LOCK_TIMEOUT_MESSAGE = "等待工作区数据库锁超时";
let activeScope: string | symbol | null = null;
let epoch = 0;

/** 账号或本机身份切换即退休旧故障；不保存账号凭据或跨账号诊断。 */
export function activateWorkspacePersistenceScope(scope: string | symbol): void {
  if (scope === activeScope) return;
  activeScope = scope;
  epoch++;
  states.clear();
}

/** 实际派发前冻结工作区水位，恢复或新故障接受后旧响应只能补同一故障。 */
export function captureWorkspacePersistenceRequest(workspaceId: string): WorkspacePersistenceRequest {
  return { workspaceId, epoch, revision: states.get(workspaceId)?.revision ?? 0 };
}

/** 本机运行代次变化仅退休在途响应；故障仍须由新宿主明确健康检查解除。 */
export function retireWorkspacePersistenceRequests(): void {
  epoch++;
  for (const [workspaceId, state] of states) states.set(workspaceId, { ...state,
    failure: state.failure ? { ...state.failure, epoch } : null });
}

/** 工作区只读取自己的故障；切换会话不清除同工作区的持久故障。 */
export function getWorkspacePersistenceFailure(workspaceId: string): WorkspacePersistenceFailure | null {
  return states.get(workspaceId)?.failure ?? null;
}

/** 只接受明确故障码，旧桌面通用包装仅兼容精确中文，不匹配其他错误。 */
function describeFailure(value: unknown): { code: string; message: string; details: Record<string, unknown> } | null {
  if (!value || typeof value !== "object") return null;
  const result = value as { code?: unknown; message?: unknown; details?: unknown };
  if (typeof result.message !== "string" || typeof result.code !== "string") return null;
  if (result.code !== "CLIENT_DB_LOCK_TIMEOUT" && result.code !== "WORKSPACE_PERSISTENCE_FAILED"
    && !(result.code === "DESKTOP_API_REQUEST_FAILED" && result.message === LOCK_TIMEOUT_MESSAGE)) return null;
  return { code: result.code, message: result.message,
    details: result.details && typeof result.details === "object" && !Array.isArray(result.details) ? result.details as Record<string, unknown> : {} };
}

/** 同一故障累积有界操作明细；原失败仍交调用方处理，不能标成成功。 */
export function rememberWorkspacePersistenceFailure(
  value: unknown, workspaceId: string, operation: string, request = captureWorkspacePersistenceRequest(workspaceId),
): boolean {
  if (request.epoch !== epoch || request.workspaceId !== workspaceId || !workspaceId) return false;
  const failure = describeFailure(value);
  if (!failure || typeof failure.details.workspaceId === "string" && failure.details.workspaceId !== workspaceId) return false;
  const origin = typeof failure.details.originRequestId === "string" ? failure.details.originRequestId : null;
  const id = typeof failure.details.faultId === "string" ? failure.details.faultId : origin ?? `legacy:${workspaceId}`;
  const requestId = typeof failure.details.requestId === "string" ? failure.details.requestId : null;
  const state = states.get(workspaceId);
  const current = state?.failure;
  const same = current?.faultId === id && current.epoch === epoch;
  if (request.revision !== (state?.revision ?? 0) && !same) return false;
  const revision = same ? state!.revision : (state?.revision ?? 0) + 1;
  const operations = same ? [...current.operations] : [];
  if (!operations.includes(operation) && operations.length < 24) operations.push(operation);
  const requests = same ? [...current.requests] : [];
  if (!requests.some(request => request.requestId === requestId && request.operation === operation)) {
    requests.push({ operation, requestId });
    if (requests.length > 24) requests.shift();
  }
  states.set(workspaceId, { revision, failure: { workspaceId, faultId: id, originRequestId: origin, code: failure.code,
    message: failure.message, firstObservedAt: same ? current.firstObservedAt : Date.now(), operations, requests,
    response: { ok: false, code: failure.code as ApiErr["code"], message: failure.message, details: failure.details }, epoch, revision } });
  return true;
}

/** 统一提示已经承接的同源错误不再弹第二处；未知错误继续原展示路径。 */
export function isWorkspacePersistenceFailure(error: unknown, workspaceId: string): boolean {
  const current = getWorkspacePersistenceFailure(workspaceId);
  if (!current) return false;
  const failure = describeFailure(error);
  if (failure) {
    const id = typeof failure.details.faultId === "string" ? failure.details.faultId
      : typeof failure.details.originRequestId === "string" ? failure.details.originRequestId : null;
    return (failure.details.workspaceId === undefined || failure.details.workspaceId === workspaceId)
      && (id === null || id === current.faultId);
  }
  if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") return false;
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return text === current.message;
}

/** 展示层只处理已经登记的故障，不能把任意同文案错误升格成工作区故障。 */
export function handleWorkspacePersistenceFailure(error: unknown, context: { workspaceId?: unknown; operation?: string } = {}): boolean {
  const workspaceId = typeof context.workspaceId === "string" ? context.workspaceId : "";
  const current = getWorkspacePersistenceFailure(workspaceId);
  if (!current || !isWorkspacePersistenceFailure(error, workspaceId)) return false;
  const failure = describeFailure(error);
  if (failure) {
    console.warn("[workspace.persistence.unavailable]", { workspaceId, operation: context.operation,
      code: failure.code, requestId: failure.details.requestId ?? null, faultId: current.faultId });
  }
  return true;
}

/** 故障期间停止重复访问持久化入口，停止及显式恢复检查仍可请求宿主。 */
export function cachedWorkspacePersistenceFailure(request: DesktopApiRequest): ApiErr | null {
  if (request.method === "turns.interrupt" || request.method === "runtime.persistence.status"
    || request.method === "threads.summary" || request.method === "threads.rollback"
    || request.method === "threads.rollback.preview" || request.method === "threads.delete") return null;
  if (!/^(?:threads\.|orch\.|reminders\.|knowledge\.|approvals\.|userInput\.)/u.test(request.method)) return null;
  const workspaceId = typeof request.body?.workspaceId === "string" ? request.body.workspaceId : "";
  const current = getWorkspacePersistenceFailure(workspaceId);
  if (!current) return null;
  const operations = current.operations.includes(request.method) || current.operations.length >= 24
    ? current.operations : [...current.operations, request.method];
  const requests = current.requests.some(item => item.operation === request.method && item.requestId === null)
    ? current.requests : [...current.requests, { operation: request.method, requestId: null }].slice(-24);
  states.set(workspaceId, { revision: current.revision, failure: { ...current, operations, requests } });
  return current.response;
}

/** 只在宿主完成原批次恢复并确认相同工作区ready后清除，晚结果不能清新故障。 */
export async function checkWorkspacePersistenceRecovery(
  expected: WorkspacePersistenceFailure,
  request: (input: DesktopApiRequest) => Promise<ApiResult<object>>,
): Promise<boolean> {
  const requestEpoch = epoch;
  const result = await request({ method: "runtime.persistence.status", body: { workspaceId: expected.workspaceId } });
  if (!result.ok) return false;
  const ready = result as { workspaceId?: unknown; status?: unknown };
  if (ready.workspaceId !== expected.workspaceId || ready.status !== "ready") throw new Error("WORKSPACE_PERSISTENCE_STATUS_INVALID");
  const current = getWorkspacePersistenceFailure(expected.workspaceId);
  if (requestEpoch !== epoch || expected.epoch !== epoch || current?.faultId !== expected.faultId || current.revision !== expected.revision) return false;
  states.set(expected.workspaceId, { failure: null, revision: current.revision + 1 });
  return true;
}
