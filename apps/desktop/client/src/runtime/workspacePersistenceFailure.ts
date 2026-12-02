export type WorkspacePersistenceFailureDetails = {
  workspaceId: string;
  faultId: string;
  originRequestId: string;
  requestId: string;
  phase: "exclusive-acquire";
  sqliteCode: number;
  batchId?: string;
};

/** 仅投影持久化owner产生的锁故障；不解包清理聚合错误或任意业务异常。 */
export function describeWorkspacePersistenceFailure(error: unknown, requestId: string): WorkspacePersistenceFailureDetails | null {
  if (!error || typeof error !== "object") return null;
  const field = (key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  };
  const workspaceId = field("workspaceId"), originRequestId = field("requestId"), sqliteCode = field("sqliteCode");
  if (field("code") !== "CLIENT_DB_LOCK_TIMEOUT" || field("phase") !== "exclusive-acquire"
    || typeof workspaceId !== "string" || !workspaceId || workspaceId.length > 300
    || typeof originRequestId !== "string" || !originRequestId || originRequestId.length > 300
    || !Number.isSafeInteger(sqliteCode) || ![5, 6].includes(Number(sqliteCode) & 255)) return null;
  const batchId = field("batchId");
  return { workspaceId, faultId: originRequestId, originRequestId, requestId, phase: "exclusive-acquire", sqliteCode: Number(sqliteCode),
    ...(typeof batchId === "string" && batchId.length <= 200 ? { batchId } : {}) };
}
