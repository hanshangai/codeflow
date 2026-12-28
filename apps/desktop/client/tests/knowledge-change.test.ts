import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ConversationEventInput } from "@codeflowai/shared";
import { KnowledgeAssetStore, knowledgeCategoryNodes } from "../src/knowledge/knowledgeAssetStore.js";
import { KnowledgeChangeStore } from "../src/knowledge/knowledgeChangeStore.js";
import { createKnowledgeSuggestionTurn } from "../src/knowledge/knowledgeChangeTools.js";
import { KnowledgeReviewStore } from "../src/knowledge/knowledgeReviewStore.js";
import { executeKnowledgeChangeRecheck } from "../src/knowledge/knowledgeReviewExecution.js";

function project(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-change-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "source.ts"), "export const retries = 3;\n");
  const store = new KnowledgeAssetStore(root);
  store.saveTree({ schemaVersion: 1, instructions: "", nodes: [{ id: "retry", title: "重试策略", parentId: null, orderKey: "1", instructions: "", summary: "", tags: [], sourceScope: [] }] }, null);
  store.saveDocument({ nodeId: "retry", content: "# 重试\n重试 2 次。", expectedHash: null, origin: "manual", sources: [] });
  const sources = [{ kind: "code", path: "source.ts", contentHash: store.readSource("source.ts").contentHash, relation: "重试次数定义" }];
  return { root, store, changes: new KnowledgeChangeStore(store), proposal: { nodeId: "retry", expectedHash: store.currentHash("retry"), summary: "依据源码将 2 次改为 3 次", content: "# 重试\n重试 3 次。", sources } };
}
test("普通会话立即保存修改建议并提示审核入口，无审批阻塞事件，跨 Client 可读取", t => {
  const { root, store, proposal } = project(t);
  const events: ConversationEventInput[] = [];
  let active = true;
  const turn = createKnowledgeSuggestionTurn({ store, workspaceId: "ws-test", threadId: "chat-test", turnId: "turn-test", engine: "codex", origin: "chat", canPropose: true, isActive: () => active, emit: e => events.push(e) });
  const result = turn.execute("knowledge.change.propose", proposal);
  assert.equal(result.ok, true);
  const other = new KnowledgeChangeStore(new KnowledgeAssetStore(root));
  assert.equal(other.list().items.length, 1);
  assert.equal(other.list().items[0]?.status, "pending");
  assert.equal(store.detail("retry").current?.content, "# 重试\n重试 2 次。");
  assert.equal(store.detail("retry").drafts.length, 0);
  assert.deepEqual(events.map(e => e.type), ["item.agentMessage.completed"]);
  assert.match(JSON.stringify(events), /规格知识库 → 待确认更新.*view=approvals/);
  turn.execute("knowledge.change.propose", { ...proposal, content: "# 重试\n最多重试 3 次。" });
  assert.equal(other.list().items.length, 1);
  active = false;
  assert.throws(() => turn.execute("knowledge.change.propose", proposal), /回合已停止/);
});
test("人工批准切换正式版本，拒绝保持原文，重复审核与并发覆盖被拒绝", t => {
  const { store, changes, proposal } = project(t);
  const a = changes.submit(proposal, { threadId: "chat", turnId: "a", origin: "chat" });
  const b = changes.submit(proposal, { threadId: "workflow", turnId: "b", origin: "workflow" });
  const rejected = changes.review({ id: a.id, expectedHash: a.hash, decision: "reject", note: "不采用", userId: "reviewer" });
  assert.equal(rejected.status, "rejected");
  assert.equal(store.currentHash("retry"), proposal.expectedHash);
  assert.throws(() => changes.review({ id: b.id, expectedHash: b.hash, decision: "approve", note: "x".repeat(4001), userId: "reviewer" }), /文本为空、过长或格式无效/);
  assert.equal(store.currentHash("retry"), proposal.expectedHash);
  assert.equal(changes.detail(b.id).status, "pending");
  const approved = changes.review({ id: b.id, expectedHash: b.hash, decision: "approve", note: "已核对源码", userId: "reviewer" });
  assert.equal(approved.status, "approved");
  assert.equal(approved.reviewedBy, "reviewer");
  assert.equal(store.detail("retry").current?.content, proposal.content);
  assert.throws(() => changes.review({ id: b.id, expectedHash: b.hash, decision: "approve", note: "", userId: "reviewer" }), /已变化或已被审核/);
});

test("人工批准的规格提案可追溯要求并复检，不把提案 ID 当生成任务", t => {
  const { store, changes, proposal } = project(t);
  const requirement = "发布前必须人工确认适用范围。";
  const evidence = { kind: "requirement" as const, requirement, relation: "人工批准的项目要求" };
  store.saveTree({ schemaVersion: 3, instructions: "", nodes: [...knowledgeCategoryNodes(), { ...store.node("retry"), parentId: "knowledge-specifications" }] }, store.readTree().hash);
  const pending = changes.submit({ ...proposal, content: `# 发布约束\n${requirement}`, sources: [evidence] }, { threadId: "chat", turnId: "specification", origin: "chat" });
  const approved = changes.review({ id: pending.id, expectedHash: pending.hash, decision: "approve", note: "确认保存为项目约束", userId: "reviewer" });
  assert.equal(approved.status, "approved");
  assert.equal(store.detail("retry").current?.revision.runId, approved.id);
  const reviews = new KnowledgeReviewStore(store), snapshot = reviews.snapshot("retry", approved.revisionId!);
  assert.equal(reviews.requirementEvidence(snapshot, evidence).requirement, requirement);
  const report = reviews.save(snapshot, { runId: "run_spec_review", engine: "codex", model: null, effort: null, outcome: "passed", summary: "已核对人工批准的要求", issues: [], sources: [evidence] });
  assert.equal(reviews.list("retry").find(item => item.id === report.id)?.stale, false);
});
test("来源或正式版本漂移后不能批准；修改建议更改后旧预览不能审核", t => {
  const { root, store, changes, proposal } = project(t);
  const input = { threadId: "chat", turnId: "a", origin: "chat" as const };
  const first = changes.submit(proposal, input);
  const updated = changes.submit({ ...proposal, summary: "更新理由" }, input);
  assert.throws(() => changes.review({ id: first.id, expectedHash: first.hash, decision: "approve", note: "", userId: "u" }), /已变化/);
  fs.writeFileSync(path.join(root, "source.ts"), "export const retries = 4;");
  assert.equal(changes.detail(updated.id).stale, true);
  assert.throws(() => changes.review({ id: updated.id, expectedHash: updated.hash, decision: "approve", note: "", userId: "u" }), /重新核对/);
  assert.equal(store.currentHash("retry"), proposal.expectedHash);
});

test("来源变化时核对一次并更新同一待采用提案，人工采用前不写正文", async t => {
  const { root, store, changes, proposal } = project(t);
  fs.writeFileSync(path.join(root, "unchanged.md"), "保留已有的重试限制。\n");
  const unchanged = { kind: "document", path: "unchanged.md", contentHash: store.readSource("unchanged.md").contentHash, relation: "不受变化影响的依据" };
  const pending = changes.submit({ ...proposal, sources: [...proposal.sources, unchanged] }, { threadId: "chat", turnId: "refresh", origin: "chat" });
  fs.writeFileSync(path.join(root, "source.ts"), "export const retries = 4;\n");
  const stale = changes.detail(pending.id);
  const expected = stale.sourceRecheck!.fingerprint;
  let submits = 0;
  const first = changes.startSourceRecheck(pending.id, expected, "req-1", change => executeKnowledgeChangeRecheck({
    store, change, workspaceId: "ws", owner: { threadId: "thread", nodeId: null, createdByUserId: "reviewer", title: "规格核对", engine: "codex", model: null, effort: null, active: true, createdAt: 1, updatedAt: 1 },
    assertOwner: async () => {},
    execute: async ({ execute }) => {
      submits++;
      const toolInput = { content: "# 重试\n重试 4 次。", summary: "按最新代码更新", sources: [{ ...proposal.sources[0]!, contentHash: store.readSource("source.ts").contentHash }] };
      await execute({ toolId: "knowledge.source.read", toolInput: { path: "source.ts" }, accessMode: "read-only" });
      await assert.rejects(execute({ toolId: "knowledge.change.recheck.submit", toolInput, accessMode: "read-only" }), /先分页读完原提案/u);
      const original = await execute({ toolId: "knowledge.change.read", toolInput: {}, accessMode: "read-only" });
      assert.equal((original.output as { content: string }).content, proposal.content);
      await execute({ toolId: "knowledge.change.recheck.submit", toolInput, accessMode: "read-only" });
    },
  }));
  const duplicate = changes.startSourceRecheck(pending.id, expected, "req-2", async () => { throw new Error("重复启动"); });
  assert.equal(duplicate.detail.sourceRecheck?.status, "running");
  await first.completion;
  const ready = changes.detail(pending.id);
  assert.equal(submits, 1);
  assert.equal(ready.content, "# 重试\n重试 4 次。");
  assert.equal(ready.status, "pending");
  assert.equal(ready.stale, false);
  assert.deepEqual(ready.sources.find(source => source.path === unchanged.path), unchanged);
  assert.equal(store.detail("retry").current?.content, "# 重试\n重试 2 次。");
  changes.review({ id: pending.id, expectedHash: ready.hash, decision: "approve", note: "", userId: "reviewer" });
  assert.equal(store.detail("retry").current?.content, ready.content);
});

test("AI 核对失败后可人工确认，来源再次变化时必须重新确认", async t => {
  const { root, store, changes, proposal } = project(t);
  const pending = changes.submit(proposal, { threadId: "chat", turnId: "manual", origin: "chat" });
  const updateSource = (value: number) => fs.writeFileSync(path.join(root, "source.ts"), `export const retries = ${value};\n`);
  updateSource(4);
  const old = changes.detail(pending.id).sourceRecheck!.fingerprint;
  await assert.rejects(changes.startSourceRecheck(pending.id, old, "req-1", async () => { throw new Error("AI 暂不可用"); }).completion!, /AI 暂不可用/u);
  assert.equal(changes.detail(pending.id).sourceRecheck?.status, "failed");
  const input = { id: pending.id, expectedHash: pending.hash, decision: "approve" as const, note: "已核对最新来源", userId: "maintainer" };
  updateSource(5);
  assert.throws(() => changes.review({ ...input, sourceFingerprint: old }), /来源已变化/u);
  const latest = changes.detail(pending.id).sourceRecheck!.fingerprint;
  const adopted = changes.review({ ...input, sourceFingerprint: latest });
  assert.equal(adopted.status, "approved");
  assert.equal(adopted.reviewedBy, "maintainer");
  assert.equal(adopted.sources[0]?.contentHash, store.readSource("source.ts").contentHash);
  assert.equal(store.detail("retry").current?.content, proposal.content);
});

test("来源变化没有影响时保留提案正文，只更新经核对的来源", async t => {
  const { root, store, changes, proposal } = project(t);
  const pending = changes.submit(proposal, { threadId: "chat", turnId: "unchanged", origin: "chat" });
  fs.appendFileSync(path.join(root, "source.ts"), "// 仅更新注释\n");
  const stale = changes.detail(pending.id);
  await changes.startSourceRecheck(pending.id, stale.sourceRecheck!.fingerprint, "req-1", async () => ({
    content: pending.content, summary: "来源变更不影响提案", sources: [{ ...proposal.sources[0]!, contentHash: store.readSource("source.ts").contentHash }],
  })).completion;
  const current = changes.detail(pending.id);
  assert.equal(current.content, pending.content);
  assert.equal(current.stale, false);
  assert.equal(current.sourceRecheck, undefined);
  assert.equal(current.status, "pending");
  assert.equal(changes.list().items.length, 1);
});

test("来源指纹回到已核对失败的版本时保留原失败与人工确认入口", async t => {
  const { root, store, changes, proposal } = project(t);
  const pending = changes.submit(proposal, { threadId: "chat", turnId: "reverted-source", origin: "chat" });
  for (const retries of [4, 5]) {
    fs.writeFileSync(path.join(root, "source.ts"), `export const retries = ${retries};\n`);
    const fingerprint = changes.detail(pending.id).sourceRecheck!.fingerprint;
    const failure = new Error(`来源 ${retries} 核对失败`);
    await assert.rejects(changes.startSourceRecheck(pending.id, fingerprint, `request-${retries}`, async () => { throw failure; }).completion!, failure);
  }
  fs.writeFileSync(path.join(root, "source.ts"), "export const retries = 4;\n");
  const reopened = new KnowledgeChangeStore(new KnowledgeAssetStore(store.files.root));
  const source = reopened.detail(pending.id).sourceRecheck!;
  assert.equal(source.status, "failed");
  assert.equal(source.failure?.requestId, "request-4");
});

test("后台核对中断后重进保留人工确认，旧结果不能覆盖提案", async t => {
  const { root, store, changes, proposal } = project(t);
  const pending = changes.submit(proposal, { threadId: "chat", turnId: "interrupted-source", origin: "chat" });
  fs.writeFileSync(path.join(root, "source.ts"), "export const retries = 4;\n");
  const fingerprint = changes.detail(pending.id).sourceRecheck!.fingerprint;
  const claim = store.claimRunExecution.bind(store);
  let release!: () => void;
  t.mock.method(store, "claimRunExecution", (id: string) => (release = claim(id)));
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const task = changes.startSourceRecheck(pending.id, fingerprint, "interrupted-request", async () => {
    await gate;
    return { ...proposal, content: "过期的核对结果", sources: [{ ...proposal.sources[0]!, contentHash: store.readSource("source.ts").contentHash }] };
  });
  try {
    release();
    const reopened = new KnowledgeChangeStore(new KnowledgeAssetStore(root));
    const source = reopened.detail(pending.id).sourceRecheck!;
    assert.equal(source.status, "failed");
    assert.equal(source.failure?.requestId, "interrupted-request");
  } finally {
    finish();
    await assert.rejects(task.completion!, /核对期间/u);
  }
  assert.equal(changes.detail(pending.id).content, proposal.content);
});

test("重新整理的版本采用后，原提案退出待办并保留历史，其他提案仍待确认", t => {
  const { root, store, changes, proposal } = project(t);
  const original = changes.submit(proposal, { threadId: "chat", turnId: "original", origin: "chat" });
  const independent = changes.submit({ ...proposal, summary: "另一个独立建议" }, { threadId: "chat", turnId: "independent", origin: "chat" });
  const prompt = [
    "请对照最新正式正文重新核对以下已过期的规格修改建议，保留用户原始要求和其他人的正确修改。",
    `节点：${original.nodeId}；原提案：${original.id}；摘要：${original.summary}`,
    "过期原因：来源已变化",
    "原建议正文：", original.content,
  ].join("\n\n");
  const runId = "run_reorganized";
  fs.writeFileSync(path.join(root, "source.ts"), "export const retries = 4;\n");
  assert.equal(changes.detail(original.id).stale, true);
  const revision = store.saveDocument({ ...proposal, content: "# 重试\n重试 4 次。", sources: [{ ...proposal.sources[0]!, contentHash: store.readSource("source.ts").contentHash }], origin: "ai", instructions: prompt, userInstructions: prompt, runId, adopt: false });
  store.saveRun({ schemaVersion: 1, id: runId, mode: "conversation", nodeId: null, createdAt: revision.createdAt, prompt, engine: "codex", model: null, effort: null, treeHash: store.readTree().hash, proposedTree: null, rationale: "", gaps: [], items: [], phase: "completed", error: null });
  assert.deepEqual(changes.list(0, { status: "pending" }).items.map(item => item.id).sort(), [original.id, independent.id].sort());

  store.adopt("retry", revision.id, proposal.expectedHash);
  const reopened = new KnowledgeChangeStore(new KnowledgeAssetStore(root));
  assert.deepEqual(reopened.list(0, { status: "pending" }).items.map(item => item.id), [independent.id]);
  assert.equal(reopened.list().pendingNodes[0]?.count, 1);
  const history = reopened.detail(original.id);
  assert.equal(history.status, "superseded");
  assert.equal(history.revisionId, revision.id);
  assert.equal(history.stale, false);
  assert.throws(() => reopened.review({ id: original.id, expectedHash: history.hash, decision: "reject", note: "", userId: "reviewer" }), /已变化或已被审核/);
  store.saveDocument({ nodeId: "retry", content: `${store.detail("retry").current!.content}\n补充说明。`, expectedHash: store.currentHash("retry"), sources: [], origin: "manual", adopt: true });
  assert.equal(reopened.detail(original.id).status, "superseded");
  assert.equal(reopened.list(0, { status: "superseded" }).items[0]?.revisionId, revision.id);
});

for (const edited of [false, true]) test(`重新整理按提案指纹确认替代（提案${edited ? "已更新" : "未更新"}）`, t => {
  const { store, changes, proposal } = project(t);
  const context = { threadId: "chat", turnId: "original", origin: "chat" as const };
  const original = changes.submit(proposal, context);
  if (edited) changes.submit({ ...proposal, content: "# 重试\n更新后的建议。" }, context);
  const prompt = [
    "请对照最新正式正文重新核对以下已过期的规格修改建议，保留用户原始要求和其他人的正确修改。",
    `节点：${original.nodeId}；原提案：${original.id}；摘要：${original.summary}`,
    `原提案指纹：${original.hash}`, "过期原因：来源已变化",
    "原建议正文：", original.content,
  ].join("\n\n");
  const runId = "run_reorganized";
  const revision = store.saveDocument({ ...proposal, origin: "ai", instructions: prompt, runId, adopt: false });
  store.saveRun({ schemaVersion: 1, id: runId, mode: "conversation", nodeId: null, createdAt: revision.createdAt, prompt, engine: "codex", model: null, effort: null, treeHash: store.readTree().hash, proposedTree: null, rationale: "", gaps: [], items: [], phase: "completed", error: null });
  store.adopt("retry", revision.id, proposal.expectedHash);
  assert.equal(changes.detail(original.id).status, edited ? "pending" : "superseded");
  assert.equal(changes.list(0, { status: "pending" }).items.length, edited ? 1 : 0);
});

test("产品分类拒绝新修改建议，旧建议不能批准但可拒绝清理", t => {
  const { store, changes, proposal } = project(t);
  const pending = changes.submit(proposal, { threadId: "chat", turnId: "before-move", origin: "chat" });
  store.saveTree({ schemaVersion: 3, instructions: "", nodes: [...knowledgeCategoryNodes(), { ...store.node("retry"), parentId: "knowledge-product" }] }, store.readTree().hash);
  const hash = store.currentHash("retry");
  for (const origin of ["chat", "workflow"] as const) {
    assert.throws(() => changes.submit(proposal, { threadId: origin, turnId: "after-move", origin }), /产品文档/);
  }
  const stale = changes.detail(pending.id);
  assert.equal(stale.stale, true);
  assert.match(stale.staleReasons.join("；"), /产品文档/);
  assert.throws(() => changes.review({ id: pending.id, expectedHash: stale.hash, decision: "approve", note: "", userId: "reviewer" }), /产品文档/);
  assert.equal(store.currentHash("retry"), hash);
  assert.equal(store.revisions("retry").length, 1);
  assert.equal(changes.review({ id: pending.id, expectedHash: stale.hash, decision: "reject", note: "保留原文", userId: "reviewer" }).status, "rejected");
});
test("缺少可信身份不能提交，首份文档的建议也不能提前成为正式知识", t => {
  const { store, changes } = project(t);
  store.saveTree({ ...store.readTree().tree, nodes: [...store.readTree().tree.nodes, { id: "empty", title: "新资产", parentId: null, orderKey: "2", summary: "", tags: [], instructions: "", sourceScope: [] }] }, store.readTree().hash);
  const input = { nodeId: "empty", expectedHash: null, content: "# 新说明", summary: "补齐空白", sources: [{ kind: "requirement", requirement: "已确认需求", relation: "需求依据" }] };
  const turn = createKnowledgeSuggestionTurn({ store, workspaceId: "ws", threadId: "t", turnId: "turn", engine: "codex", origin: "chat", canPropose: false, isActive: () => true, emit: () => {} });
  assert.throws(() => turn.execute("knowledge.change.propose", input), /可信身份/);
  const result = changes.submit(input, { threadId: "t", turnId: "turn", origin: "workflow" });
  assert.equal(result.status, "pending");
  assert.equal(store.detail("empty").current, null);
});

test("审批树索引覆盖分页后的全部待审批资产，目录筛选包含后代且不读取正文", t => {
  const { store, changes, proposal } = project(t);
  store.saveTree({ ...store.readTree().tree, nodes: [...store.readTree().tree.nodes,
    { id: "child", parentId: "retry", title: "子资产", orderKey: "1", instructions: "", summary: "", tags: [], sourceScope: [] },
    { id: "other", parentId: null, title: "其他资产", orderKey: "2", instructions: "", summary: "", tags: [], sourceScope: [] },
  ] }, store.readTree().hash);
  changes.submit(proposal, { threadId: "t", turnId: "turn", origin: "chat" });
  const summary = changes.list().items[0]!;
  for (let i = 0; i < 52; i++) {
    const id = `indexed_${i}`, nodeId = i === 51 ? "other" : "child";
    store.files.write(`${store.root}/changes/${id}/summary.json`, JSON.stringify({ ...summary, id, nodeId, title: nodeId }));
  }
  store.files.write(`${store.root}/changes/rejected/summary.json`, JSON.stringify({ ...summary, id: "rejected", nodeId: "other", status: "rejected" }));
  const first = changes.list(0, { nodeId: "retry", status: "pending" });
  assert.equal(first.items.length, 50);
  assert.equal(first.nextOffset, 50);
  assert.equal(changes.list(50, { nodeId: "retry", status: "pending" }).items.length, 2);
  assert.deepEqual(new Map(first.pendingNodes.map(node => [node.nodeId, node.count])), new Map([["retry", 1], ["child", 51], ["other", 1]]));
  assert.deepEqual(changes.list(0, { nodeId: "other", status: "rejected" }).items.map(item => item.id), ["rejected"]);
  assert.throws(() => changes.list(0, { status: "invalid" }), /审批状态无效/);
});

test("AI修改建议同样遵守规格正文精简预算", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-change-budget-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "source.ts"), "export const retries = 3;\n");
  const store = new KnowledgeAssetStore(root);
  store.saveTree({ schemaVersion: 3, instructions: "", nodes: [...knowledgeCategoryNodes(), {
    id: "rule", parentId: "knowledge-specifications", title: "项目约定", orderKey: "0", summary: "", instructions: "", tags: [], sourceScope: [], contentMode: "generated",
  }] }, null);
  store.saveDocument({ nodeId: "rule", expectedHash: null, content: "# 规则\n旧规则。", origin: "manual", sources: [{ kind: "requirement", requirement: "人工维护", relation: "人工" }], adopt: true });
  const changes = new KnowledgeChangeStore(store);
  const proposal = { nodeId: "rule", expectedHash: store.currentHash("rule"), summary: "补充规则", content: "规".repeat(8001),
    sources: [{ kind: "code", path: "source.ts", contentHash: store.readSource("source.ts").contentHash, relation: "规则依据" }] };
  assert.throws(() => changes.submit(proposal, { threadId: "chat", turnId: "budget", origin: "chat" }), /8000 字符以内/u);
});
