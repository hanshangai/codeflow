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
