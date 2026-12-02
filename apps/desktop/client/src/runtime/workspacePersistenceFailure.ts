export type WorkspacePersistenceFailureDetails = {
  workspaceId: string;
  faultId: string;
  originRequestId: string;
  requestId: string;
  phase: string;
  sqliteCode?: number;
  batchId?: string;
  sourceCode?: string;
  failureKind?: "lock-timeout" | "persistence";
};
const confirmedFailures = new WeakMap<object, Map<string, Omit<WorkspacePersistenceFailureDetails, "requestId">>>();

/** 仅原持久化owner登记真实冻结，不替换原异常或对任意业务失败推导工作区故障。 */
export function markWorkspacePersistenceFailure<T>(error: T, context: { workspaceId: string; batchId: string; requestId?: string; phase?: string }): T {
  if (error && typeof error === "object") {
    const workspaces = confirmedFailures.get(error) ?? new Map();
    if (workspaces.has(context.workspaceId)) return error;
    const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
    workspaces.set(context.workspaceId, { workspaceId: context.workspaceId, faultId: context.batchId,
      originRequestId: context.requestId ?? context.batchId, batchId: context.batchId, phase: context.phase ?? "event-pipeline",
      sourceCode: typeof code === "string" && /^[A-Za-z0-9_]{1,95}$/u.test(code) ? code : "PERSISTENCE_OPERATION_FAILED", failureKind: "persistence" });
    confirmedFailures.set(error, workspaces);
  }
  return error;
}

/** 按请求工作区投影owner确认的冻结或原锁故障，不解包任意业务异常。 */
export function describeWorkspacePersistenceFailure(error: unknown, requestId: string, requestWorkspaceId?: string): WorkspacePersistenceFailureDetails | null {
  if (!error || typeof error !== "object") return null;
  const workspaces = confirmedFailures.get(error);
  const confirmed = requestWorkspaceId ? workspaces?.get(requestWorkspaceId) : undefined;
  const field = (key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  };
  const workspaceId = field("workspaceId"), originRequestId = field("requestId"), sqliteCode = field("sqliteCode");
  if (field("code") !== "CLIENT_DB_LOCK_TIMEOUT" || field("phase") !== "exclusive-acquire"
    || typeof workspaceId !== "string" || !workspaceId || workspaceId.length > 300
    || typeof originRequestId !== "string" || !originRequestId || originRequestId.length > 300
    || !Number.isSafeInteger(sqliteCode) || ![5, 6].includes(Number(sqliteCode) & 255)) return confirmed ? { ...confirmed, requestId } : null;
  const batchId = field("batchId");
  return { workspaceId, faultId: originRequestId, originRequestId, requestId, phase: "exclusive-acquire", sqliteCode: Number(sqliteCode),
    ...(typeof batchId === "string" && batchId.length <= 200 ? { batchId } : {}) };
}
