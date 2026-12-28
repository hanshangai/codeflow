import assert from "node:assert/strict";
import test from "node:test";
import { parseKnowledgeAssetRequest } from "../../packages/shared/src/knowledgeAssetContract.ts";

test("generate 契约拒绝已下线的来源刷新字段", () => {
  const request = {
    workspaceId: "local:workspace", requestId: "refresh-1", mode: "batch", ownerThreadId: "thread-owner",
    selectedNodeIds: ["spec"], includeDescendants: false, strategy: "all", prompt: "更新来源", treeHash: null,
    engine: "claude", model: "deepseek-flash", effort: "high", concurrency: 1,
    reviewConfig: { enabled: true, model: "deepseek-flash", effort: "high", autoRepair: true, maxRounds: 2 },
  };
  assert.deepEqual(parseKnowledgeAssetRequest("generate", request), request);
  assert.equal(parseKnowledgeAssetRequest("generate", { ...request, sourceRevisions: [{ nodeId: "spec", revisionId: "revision-old" }] }), null);
});

test("import 契约接受相对导入目录并拒绝非法目录路径", () => {
  const base = { workspaceId: "local:workspace", path: "docs/a.md", parentId: null, treeHash: null, category: "product", folderPath: "需求/2026" };
  const textRequest = { ...base, contentHash: "a".repeat(64) };
  assert.deepEqual(parseKnowledgeAssetRequest("import", textRequest), textRequest);
  assert.deepEqual(parseKnowledgeAssetRequest("import.document", base), base);
  assert.equal(parseKnowledgeAssetRequest("import", { ...textRequest, folderPath: "../outside" }), null);
  assert.equal(parseKnowledgeAssetRequest("import.document", { ...base, folderPath: "需求/" }), null);
  assert.equal(parseKnowledgeAssetRequest("import.document", { ...base, folderPath: "需求\\2026" }), null);
});

test("document.delete 契约要求节点与知识树版本", () => {
  const request = { workspaceId: "local:workspace", nodeId: "import_doc", expectedHash: "a".repeat(64) };
  assert.deepEqual(parseKnowledgeAssetRequest("document.delete", request), request);
  assert.equal(parseKnowledgeAssetRequest("document.delete", { workspaceId: "local:workspace", nodeId: "import_doc" }), null);
});
