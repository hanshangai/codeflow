/** 标记从资产所在数据行确认的无效定义，不包含原始配置内容。 */
export class OrchAssetDefinitionError extends Error {
  readonly code = "ORCH_ASSET_DEFINITION_INVALID";

  /** 保留可信工作区、资产主键和校验原因。 */
  constructor(readonly workspaceId: string, readonly assetId: string, reason: string) {
    super(`${reason}：${assetId}`);
  }
}

/** 仅把 JSON 语法错误归到资产数据行，其他异常原样抛出。 */
export function parseOrchAssetDefinition<T>(row: { id: string; workspace_id: string; definition_json: string }): T {
  try { return JSON.parse(row.definition_json) as T; }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // JSON.parse 的异常可能带有原文片段，不写入诊断。
    throw new OrchAssetDefinitionError(row.workspace_id, row.id, "资产定义 JSON 格式非法");
  }
}
