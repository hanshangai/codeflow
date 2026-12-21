/** 历史数据库清理：剥离已下线的自定义知识库绑定字段，避免旧行把废弃字段带回新合约。 */
export function stripLegacyRoleKnowledgeBindings<T>(value: T): T {
  if (!isRecord(value)) return value;
  const { defaultKnowledgeBundleIds: _legacy, ...current } = value;
  return current as T;
}

/** 剥离旧流程定义及节点中的自定义知识库绑定字段，保留其他字段原样。 */
export function stripLegacyWorkflowKnowledgeBindings<T>(value: T): T {
  if (!isRecord(value)) return value;
  const current: Record<string, unknown> = { ...value };
  delete current.workflowKnowledgeBundleIds;
  if (Array.isArray(current.nodes)) {
    current.nodes = current.nodes.map((node) => {
      if (!isRecord(node)) return node;
      const { knowledgeOverrideBundleIds: _legacyNode, ...nodeFields } = node;
      return nodeFields;
    });
  }
  return current as T;
}

/** 判断普通对象，避免数组和 null 被当成可剥离字段的容器。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
