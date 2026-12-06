import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { renderWorkspaceKnowledgeChatPrompt, resolveWorkspaceKnowledgeChatContext, resolveWorkspaceKnowledgeReadiness } from "../src/app/workspaceKnowledgeChatContext.ts";
import { KnowledgeAssetStore, knowledgeCategoryNodes } from "../src/knowledge/knowledgeAssetStore.ts";
import { executeKnowledgeAssetReadTool } from "../src/knowledge/knowledgeAssetTools.js";
import { defaultCodeflowaiConfig, writeCodeflowaiConfig } from "../src/codeflowai/codeflowaiConfig.js";

test("普通会话知识入口和提示词随文档根配置变化", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-context-config-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeCodeflowaiConfig(root, { ...defaultCodeflowaiConfig(), paths: { workflowDocsRoot: "项目资料" } });
  adoptSpecification(new KnowledgeAssetStore(root));
  const context = createContext(root);
  assert.equal(context.status, "ready");
  assert.equal(context.knowledgeRoot, "项目资料");
  assert.equal(context.knowledgeEntryPath, "项目资料/规格知识库");
  assert.match(context.systemRule!, /项目资料\/规格知识库/);
  assert.doesNotMatch(context.systemRule!, /codeflow-docs/);
});

function createContext(workspacePath: string) {
  return resolveWorkspaceKnowledgeChatContext({ workspacePath, engine: "codex" });
}

/** 写入一份已采用的正式规格，作为普通会话自动启用的最小夹具。 */
function adoptSpecification(store: KnowledgeAssetStore, content = "已采用规格：按项目约束实现与验证。") {
  store.saveTree({ schemaVersion: 3, instructions: "", nodes: [...knowledgeCategoryNodes(), {
    id: "spec-global", parentId: "knowledge-specifications", title: "全局规格", orderKey: "0", summary: "", tags: [], instructions: "", sourceScope: [], contentMode: "generated",
  }] }, null);
  store.saveDocument({ nodeId: "spec-global", content, sources: [], origin: "manual", expectedHash: null, adopt: true });
}

test("未初始化项目不注入知识工具", () => {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-knowledge-context-empty-"));
  try {
    const context = createContext(workspacePath);
    assert.equal(context.status, "not_initialized");
    assert.match(context.systemRule ?? "", /历史回合中的项目规格不再适用/);
    assert.equal(context.reasonCode, "KNOWLEDGE_NOT_INITIALIZED");
    assert.deepEqual(context.requiredWorkspaceSkills, []);
    assert.equal(context.knowledgeAssetTools, undefined);
  } finally {
    fs.rmSync(workspacePath, { recursive: true, force: true });
  }
});

test("存在已采用规格时，普通会话自动注册资产读取和修改提案工具", () => {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-knowledge-context-ready-"));
  try {
    const store = new KnowledgeAssetStore(workspacePath);
    adoptSpecification(store);
    const context = createContext(workspacePath);
    assert.equal(context.status, "ready");
    assert.equal(context.runtimeMode, "project_assets_v1");
    assert.deepEqual(context.requiredWorkspaceSkills, []);
    assert.doesNotMatch(context.systemRule!, /已采用规格：按项目约束实现与验证/);
    assert.match(context.systemRule!, /knowledge\.rules\.read/);
    const toolIds = context.knowledgeAssetTools?.tools.map(tool => tool.toolId) ?? [];
    assert.ok(toolIds.includes("knowledge.search"));
    assert.ok(toolIds.includes("knowledge.change.propose"));
  } finally {
    fs.rmSync(workspacePath, { recursive: true, force: true });
  }
});

test("资产树就绪但没有已采用知识文档时不自动注入知识工具", () => {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-knowledge-context-disabled-"));
  try {
    const store = new KnowledgeAssetStore(workspacePath);
    store.saveTree({ schemaVersion: 3, instructions: "", nodes: [...knowledgeCategoryNodes(), {
      id: "spec-draft", parentId: "knowledge-specifications", title: "未采用规格", orderKey: "0", summary: "", tags: [], instructions: "", sourceScope: [], contentMode: "generated",
    }] }, null);
    const context = createContext(workspacePath);
    assert.equal(context.status, "ready");
    assert.match(context.systemRule ?? "", /历史回合中的项目规格不再适用/);
    assert.equal(context.knowledgeAssetTools, undefined);
  } finally {
    fs.rmSync(workspacePath, { recursive: true, force: true });
  }
});

test("项目资产文件损坏时知识上下文显式失败", () => {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-knowledge-context-broken-"));
  try {
    const knowledgeRoot = path.join(workspacePath, "codeflow-docs", "规格知识库");
    fs.mkdirSync(knowledgeRoot, { recursive: true });
    fs.writeFileSync(path.join(knowledgeRoot, "knowledge.json"), "{\"schemaVersion\":1,\"id\":\"kb_test\"}", "utf8");
    fs.writeFileSync(path.join(knowledgeRoot, "tree.json"), "不是有效 JSON", "utf8");
    const readiness = resolveWorkspaceKnowledgeReadiness({ workspacePath, engine: "codex" });
    assert.equal(readiness.status, "unavailable");
    assert.equal(readiness.reasonCode, "KNOWLEDGE_READINESS_UNAVAILABLE");
    assert.throws(() => renderWorkspaceKnowledgeChatPrompt(readiness), /项目规格知识状态读取失败/);
    assert.throws(() => createContext(workspacePath), /项目规格知识状态读取失败/);
  } finally {
    fs.rmSync(workspacePath, { recursive: true, force: true });
  }
});

test("文件引用只提供目标提示，按需读取后返回正式局部规格", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-design-scope-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new KnowledgeAssetStore(root);
  store.saveTree({ schemaVersion: 3, instructions: "", nodes: [...knowledgeCategoryNodes(), {
    id: "backend-rules", parentId: "knowledge-specifications", title: "后端边界", orderKey: "0", summary: "", tags: [], instructions: "", sourceScope: [], appliesTo: ["src/server"], contentMode: "generated",
  }] }, null);
  const revision = store.saveDocument({ nodeId: "backend-rules", content: "前置失败时不得继续入账。", sources: [], origin: "manual", expectedHash: null, adopt: true });
  const context = resolveWorkspaceKnowledgeChatContext({ workspacePath: root, engine: "codex", paths: ["src/server"] });
  assert.doesNotMatch(context.systemRule!, /前置失败时不得继续入账/);
  assert.match(context.systemRule!, /src\/server/);
  const output = executeKnowledgeAssetReadTool(store, "knowledge.rules.read", { paths: ["src/server"] }).output as ReturnType<KnowledgeAssetStore["rules"]>;
  assert.equal(output.rules[0]?.revisionId, revision.id);
  assert.equal(output.rules[0]?.contentHash, revision.contentHash);
  assert.ok(context.knowledgeAssetTools?.tools.some(tool => tool.toolId === "knowledge.acceptance.record"));
});

test("超过五万字符的工作区仍可开场，需要规格时才校验长度", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-many-scopes-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new KnowledgeAssetStore(root);
  const update = (length: number) => store.saveDocument({ nodeId: "spec-global", content: "规".repeat(length), sources: [], origin: "manual", expectedHash: store.currentHash("spec-global"), adopt: true });
  adoptSpecification(store, "规".repeat(50_000));
  assert.equal(store.rules().rules[0]?.content.length, 50_000);
  update(50_001);
  assert.equal(createContext(root).status, "ready");
  assert.throws(() => executeKnowledgeAssetReadTool(store, "knowledge.rules.read", {}), /本次适用规格超过 50000 字符/);
});

test("确认已超限后不再读取剩余规格正文", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-stop-at-limit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new KnowledgeAssetStore(root);
  adoptSpecification(store, "规".repeat(50_001));
  const tree = store.readTree();
  store.saveTree({ ...tree.tree, nodes: [...tree.tree.nodes, {
    id: "spec-later", parentId: "knowledge-specifications", title: "后续规格", orderKey: "1", summary: "",
    instructions: "", tags: [], sourceScope: [], contentMode: "generated",
  }] }, tree.hash);
  store.saveDocument({ nodeId: "spec-later", content: "后续规则", sources: [], origin: "manual", expectedHash: null, adopt: true });
  const readRevision = store.readRevision.bind(store);
  const observed = t.mock.method(store, "readRevision", readRevision);

  assert.throws(() => store.rules(), { code: "KNOWLEDGE_SPECIFICATION_LIMIT_EXCEEDED" });
  assert.deepEqual(observed.mock.calls.map(call => call.arguments[0]), ["spec-global"]);
});
