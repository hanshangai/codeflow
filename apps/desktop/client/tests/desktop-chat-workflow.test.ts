import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDefaultRoleExecutionConfig, type ChatWorkflowView, type OrchestrationAssetRuntimeSnapshot, type ThreadId, type WorkspaceId } from "@codeflowai/shared";
import type { ApiHandlerContext, ApiRequestMessage } from "../src/app/handleApiRequest.ts";
import { executeDesktopApiRequest } from "../src/app/executeDesktopApiRequest.ts";
import { handleChatWorkflowRequest } from "../src/app/handlers/chatWorkflowHandlers.ts";
import { openClientDb } from "../src/db/clientDb.ts";
import { ClientDbWriterService } from "../src/db/clientDbWriterService.ts";
import { ChatWorkflowRepo } from "../src/db/repos/chatWorkflowRepo.ts";
import { ChatWorkflowService, buildChatSessionExecutionOverride } from "../src/orchestration/chatWorkflowService.ts";
import { shouldRecoverPersistedOrchestrationInstance } from "../src/orchestration/orchestrationEngine.ts";
import { handleOrchInstancesPause, handleOrchInstancesResume, handleOrchInstancesCancel, handleOrchInstancesFeedback,
  handleOrchInstancesRerunFromNode, handleOrchNodesStart, handleOrchNodesCancel, handleOrchNodesSkip,
  handleOrchIntakesDelete, handleOrchArtifactRevise } from "../src/app/handlers/orchestrationHandlers.ts";
import { createLocalEventPersistence } from "../src/runtime/localEventPersistence.ts";
import { buildLegacyBuiltinAssetId } from "../src/orchestration/assetBundleService.ts";

const workspaceId = "desktop:project" as WorkspaceId;
const threadId = "desktop-workflow" as ThreadId;
const actorUserId = "local:desktop";

/** 只替代引擎执行，保留真实团队协作建卡、准备、实例持久化与请求处理。 */
function fixture(t: test.TestContext, options?: { extraRole?: boolean; threadEngine?: "codex" | "antigravity" | "dsh" }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-workflow-"));
  const rootDb = openClientDb({ dbPath: path.join(directory, "test.db") });
  let writer: ClientDbWriterService | undefined;
  t.after(async () => { try { await writer?.close(); } finally { rootDb.close(); fs.rmSync(directory, { recursive: true, force: true }); } });
  rootDb.workspaces.upsert({ id: workspaceId, title: "本机", path: directory });
  const db = rootDb.forWorkspace(workspaceId);
  db.threads.create({ id: threadId, workspaceId, engine: options?.threadEngine ?? "codex", title: "本机流程" });
  const asset = {
    authorityMode: "legacy",
    workflow: { assetId: "local-workflow", assetType: "workflow", source: { authorityMode: "legacy", createdAt: 1, updatedAt: 1 }, definition: {
      id: "local-workflow", workspaceId, name: "本机流程", description: "这是流程简介，不是验收条件", family: "feature-dev", version: 1,
      nodes: [{ id: "start", type: "start", label: "开始", position: { x: 0, y: 0 } }, { id: "dev", type: "role", roleId: "developer", label: "开发", position: { x: 0, y: 50 } }, { id: "end", type: "end", label: "结束", position: { x: 0, y: 100 } }],
      edges: [{ id: "edge", sourceNodeId: "start", targetNodeId: "dev", dataMappings: [] }, { id: "edge-end", sourceNodeId: "dev", targetNodeId: "end", dataMappings: [] }],
    } }, roles: { developer: { assetId: "developer", assetType: "role", source: { authorityMode: "legacy", createdAt: 1, updatedAt: 1 }, definition: {
      id: "developer", workspaceId, name: "开发", description: "实现", responsibility: "开发", systemPrompt: "实现需求",
      inputDefinition: { instructions: "{{requirement}}", requiredFields: [] },
      outputDefinition: { instructions: "交付", deliveryMode: "direct", format: "markdown", requiredFields: [] },
      gateCriteria: [], executionConfig: createDefaultRoleExecutionConfig("codex"), toolRefs: [], kind: "custom",
    } } }, toolsets: {}, skills: {},
  } as unknown as OrchestrationAssetRuntimeSnapshot;
  if (options?.extraRole) {
    asset.workflow.definition.nodes.push({ ...asset.workflow.definition.nodes[1]!, id: "review", label: "评审", position: { x: 100, y: 50 } });
  }
  const orchEngine = {
    start: async () => {},
    /** 后台准入仍委托本夹具的原可观察引擎入口。 */
    async startInBackground() { await this.start(); },
    /** 替代引擎调度，保留动作可观察的持久化状态变更。 */
    submitFeedback: async (instanceId: string) => { db.orchInstances.updateStatus(instanceId as never, "running"); },
    /** 替代引擎停止，标记实例已取消供真实卡片服务回读。 */
    cancel: (instanceId: string) => { db.orchInstances.updateStatus(instanceId as never, "cancelled"); },
    forWorkspace() { return this; },
  };
  const persistence = createLocalEventPersistence({ db: rootDb, applyRaw() {}, applyConversation() {} });
  const ctx = {
    db, clientId: "desktop", localWorkspaceOnly: true,
    intakeWorkspaceScope: { scopeType: "local_workspace", scopeId: workspaceId },
    workspaces: new Map([[workspaceId, directory]]), sessions: { hasActiveTurn: () => false, beginThreadOperation: () => () => {} }, orchEngine,
    orchAssetLaunchSnapshot: { createFromWorkflowId: () => asset, createFromWorkflow: () => asset },
    send: (message: Parameters<ApiHandlerContext["send"]>[0]) => {
      if (message.t === "conversation.event") persistence.persist(message);
    },
  } as unknown as ApiHandlerContext;
  const service = new ChatWorkflowService(ctx);
  service.repo.setEnabled(threadId, true);
  /** 用服务内部建卡原语准备待启动任务，测试直接覆盖后续启动与动作链路。 */
  const recommend = () => service.recommend({
    workspaceId, threadId, turnId: "turn-1", actorUserId, workflowId: "local-workflow",
    title: "恢复本机团队协作", goal: "执行本机流程", context: "来源：用户消息", rationale: "用户要求使用", acceptanceCriteria: ["确认后启动"],
  });
  /** 捕获 handler 的显式成功或失败响应，不调用 Server。 */
  const request = async (method: ApiRequestMessage["method"], body: Record<string, unknown>) => {
    let response: { status: number; body: Record<string, any> } | undefined;
    await handleChatWorkflowRequest({ ...ctx, send: message => {
      if (message.t !== "api.res") return ctx.send(message);
      if (message.t === "api.res") response = { status: message.status, body: message.body as Record<string, any> };
    } }, { t: "api.req", id: "desktop-request", method, path: "/desktop", body: {
      workspaceId, threadId, actorUserId, executionProfileScope: { scopeType: "local_workspace", scopeId: workspaceId }, ...body,
    } } as ApiRequestMessage);
    assert.ok(response);
    return response;
  };
  return { ctx, db, asset, service, recommend, request,
    /** 启用真实Worker许可，保留原资产和实例仓储。 */
    async enableWriter() {
      writer = new ClientDbWriterService({ db: rootDb, dbPath: path.join(directory, "test.db"), onFatalError(error) { throw error; } });
      await writer.ready();
      ctx.withDatabase = (requestId, operation) => writer!.withLegacyDatabase(requestId, operation);
      return writer;
    },
  };
}

test("会话摘要不会把返工前的子会话轮次交给角色面板", async t => {
  const h = fixture(t);
  h.recommend();
  const started = await h.request("orch.chat.natural", { text: "确认启动团队协作", requestId: "start-attempt-view" });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const instanceId = (started.body.view as ChatWorkflowView).task.instanceId as never;
  const child = "reused-role-thread" as ThreadId;
  h.db.threads.create({ id: child, workspaceId, engine: "codex", title: "角色执行" });
  const old = h.db.orchNodeAttempts.begin({ instanceId, nodeId: "dev" });
  h.db.orchNodeAttempts.bindExecution(old.id, child, "turn-old");
  const latest = h.db.orchNodeAttempts.begin({ instanceId, nodeId: "dev" });
  const base = h.db.orchInstances.get(instanceId)!.nodeStates;
  const read = async () => {
    const response = await h.request("orch.chat.get", {});
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return (response.body.tasks[0] as ChatWorkflowView).stages.find(stage => stage.nodeId === "dev")?.attempt;
  };
  h.db.orchInstances.updateNodeStates(instanceId, { ...base, dev: { ...base.dev!, nodeExecutionId: old.id, attemptId: latest.id, threadId: child } });
  assert.deepEqual(await read(), { id: latest.id, number: 2, startedAt: latest.createdAt, threadId: null, turnIds: [] });
  h.db.orchNodeAttempts.bindExecution(latest.id, child, "turn-new");
  const expected = { id: latest.id, number: 2, startedAt: latest.createdAt, threadId: child, turnIds: ["turn-new"] };
  assert.deepEqual(await read(), expected);
  h.db.orchPromptSnapshots.create({ instanceId, nodeId: "dev", attemptNo: 2, threadId: child, turnId: "turn-new",
    engine: "claude", model: "deepseek-flash[1m]", effort: "high", purpose: "node-execution",
    promptEnvelope: { schemaVersion: "node-prompt-envelope/v1" }, systemMessage: "", userMessage: "",
    renderedInputPreview: "", runtimePolicy: {}, knowledgeCatalogs: [], artifactInput: { artifacts: [], fieldBindings: {} },
    createdAt: latest.createdAt,
  } as Parameters<typeof h.db.orchPromptSnapshots.create>[0]);
  assert.deepEqual(await read(), { ...expected, execution: { engine: "claude", model: "deepseek-flash[1m]", effort: "high" } });
});

test("角色验收结论和证据出现在节点详情与主会话验收摘要", async t => {
  const h = fixture(t);
  h.recommend();
  const started = await h.request("orch.chat.natural", { text: "确认启动团队协作", requestId: "start-acceptance-view" });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const instanceId = (started.body.view as ChatWorkflowView).task.instanceId as never;
  const states = h.db.orchInstances.get(instanceId)!.nodeStates;
  h.db.orchInstances.updateNodeStates(instanceId, { ...states, dev: { ...states.dev!, status: "completed", conclusion: {
    nextAction: "continue", reviewVerdict: "pass", decidedBy: "model", decidedAt: 1,
    acceptanceChecks: [
      { criterionId: "acceptance-1", label: "确认后启动", verdict: "pass", blocking: true, evidence: "已观察到实例进入运行状态" },
      { label: "可选环境", verdict: "not_evaluated", blocking: false },
    ],
  } } });
  const response = await h.request("orch.chat.get", {});
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const view = response.body.tasks[0] as ChatWorkflowView;
  assert.deepEqual(view.checks.filter(check => check.nodeId === "dev"), [
    { nodeId: "dev", criterion: "acceptance-1", label: "确认后启动", passed: true, message: "已观察到实例进入运行状态" },
    { nodeId: "dev", criterion: null, label: "可选环境", passed: null, message: "" },
  ]);
  assert.deepEqual(view.acceptance, [{ text: "确认后启动", status: "passed", evidence: "已观察到实例进入运行状态" }]);
});

test("平台提交回执只属于内置交付节点", t => {
  const h = fixture(t);
  const { task } = h.recommend();
  const delivery = { ...task.workflow.nodes.find(node => node.id === "dev")!, id: "delivery" };
  const unifiedId = buildLegacyBuiltinAssetId({ bundleId: "codeflow-default-assets", workspaceId,
    assetType: "workflow", sourceId: "workflow.development.unified" }) as typeof task.workflow.id;
  for (const builtin of [false, true]) {
    const workflow = { ...task.workflow, id: builtin ? unifiedId : task.workflow.id, kind: builtin ? "builtin" as const : "custom" as const,
      version: 85, nodes: [delivery], edges: [] };
    const instance = h.db.orchInstances.create({ workspaceId, workflowId: workflow.id, workflowSnapshot: workflow,
      intakeSnapshot: { id: "delivery-test", workspaceId } as never });
    const output = builtin ? "已创建本地提交 abc123" : "角色输出";
    h.db.orchInstances.updateNodeStates(instance.id, { delivery: { ...instance.nodeStates.delivery!, status: "completed", output } });
    const view = h.service.view({ ...task, workflow, instanceId: instance.id }, actorUserId);
    assert.equal(view.stages[0]?.deliveryReceipt, builtin ? output : null);
  }
});

test("会话团队协作卡片读取、设置和准备在真实Writer短许可内完成", async t => {
  const h = fixture(t), recommended = h.recommend();
  const writer = new ClientDbWriterService({ db: h.db, dbPath: path.join(h.ctx.workspaces.get(workspaceId)!, "test.db"), onFatalError(error) { assert.fail(error); } });
  try {
    await writer.ready();
    h.ctx.withDatabase = (requestId, operation) => writer.withLegacyDatabase(requestId, operation);
    assert.equal((await h.request("orch.chat.get", {})).status, 200);
    assert.equal((await h.request("orch.chat.settings", { enabled: true })).status, 200);
    assert.equal((await h.request("orch.chat.prepare", { taskId: recommended.task.id, expectedVersion: recommended.task.version })).status, 200);
  } finally { await writer.close(); }
});

test("团队协作action在真实Writer下分段落库且引擎派发不持许可", async t => {
  const h = fixture(t);
  const recommended = h.recommend();
  const prepared = h.service.prepareStart(workspaceId, threadId, recommended.task.id, recommended.task.version, actorUserId);
  const writer = await h.enableWriter();
  let dispatched = 0;
  h.ctx.orchEngine.startInBackground = async (instanceId) => {
    dispatched += 1;
    assert.throws(() => h.db.orchInstances.listByWorkspace(workspaceId), /CLIENT_DB_LEGACY_ACCESS_REQUIRED/u);
    await writer.withLegacyDatabase("verify-binding-before-dispatch", () => {
      const repo = new ChatWorkflowRepo(h.db.db);
      const binding = repo.findBindingByInstanceId(instanceId);
      assert.deepEqual(binding, { threadId, taskId: prepared.task.id });
      assert.equal(repo.get(prepared.task.id)?.state, "starting");
      const pending = h.db.orchInstances.get(instanceId)!;
      assert.equal(pending.status, "pending");
      assert.equal(shouldRecoverPersistedOrchestrationInstance(pending), false);
      assert.equal(shouldRecoverPersistedOrchestrationInstance(pending, Boolean(binding)), true);
      assert.deepEqual(repo.recoverStarts(threadId), []);
      assert.equal(repo.get(prepared.task.id)?.state, "starting");
      const receipt = h.db.db.prepare("SELECT state FROM chat_workflow_actions WHERE request_id = ?").get("writer-start") as { state: string };
      assert.equal(receipt.state, "processing");
    });
  };
  const result = await h.service.action({ workspaceId, threadId, taskId: prepared.task.id, expectedVersion: prepared.task.version,
    action: "start", requestId: "writer-start" }, actorUserId);
  assert.ok(result.task.instanceId);
  assert.equal(dispatched, 1);
  assert.equal(await writer.withLegacyDatabase("verify-action", () => h.db.orchInstances.listByWorkspace(workspaceId).length), 1);
  const repeated = await h.service.action({ workspaceId, threadId, taskId: prepared.task.id, expectedVersion: prepared.task.version,
    action: "start", requestId: "writer-start" }, actorUserId);
  assert.equal(repeated.task.instanceId, result.task.instanceId);
});

test("已绑定实例启动失败时保留待恢复回执，接管后原请求返回同一实例", async t => {
  const h = fixture(t);
  const recommended = h.recommend();
  const prepared = h.service.prepareStart(workspaceId, threadId, recommended.task.id, recommended.task.version, actorUserId);
  const input = { workspaceId, threadId, taskId: prepared.task.id, expectedVersion: prepared.task.version,
    action: "start" as const, requestId: "interrupted-start" };
  h.ctx.orchEngine.startInBackground = async () => { throw new Error("启动许可暂不可用"); };
  await assert.rejects(h.service.action(input, actorUserId), /启动许可暂不可用/u);
  const repo = new ChatWorkflowRepo(h.db.db);
  const task = repo.get(prepared.task.id)!;
  assert.equal(task.state, "starting");
  assert.ok(task.instanceId);
  const receipt = h.db.db.prepare("SELECT state FROM chat_workflow_actions WHERE request_id = ?");
  assert.equal((receipt.get(input.requestId) as { state: string }).state, "processing");

  h.db.orchInstances.updateStatus(task.instanceId as never, "running");
  assert.equal(repo.recoverStarts(threadId)[0]?.instanceId, task.instanceId);
  assert.equal((receipt.get(input.requestId) as { state: string }).state, "completed");
  assert.equal((await h.service.action(input, actorUserId)).task.instanceId, task.instanceId);
});

test("会话续跑通知被拒绝时显式失败并停止派发，原请求重试不重复入队", async t => {
  const h = fixture(t), recommended = h.recommend();
  const writer = await h.enableWriter();
  let kicks = 0;
  h.ctx.queueDispatcher = { kickIfIdle() { kicks += 1; } } as never;
  h.ctx.send = () => ({ accepted: false, reason: "offline" } as never);
  const input = { workspaceId, threadId, taskId: recommended.task.id, expectedVersion: recommended.task.version,
    action: "dismiss" as const, requestId: "writer-dismiss" };
  await assert.rejects(h.service.action(input, actorUserId), error => (error as any).code === "CHAT_WORKFLOW_CONTINUATION_NOTIFY_FAILED");
  assert.equal(kicks, 0);
  h.ctx.send = () => ({ accepted: true, bytes: 1 });
  await h.service.action(input, actorUserId);
  assert.equal(kicks, 1);
  assert.equal(await writer.withLegacyDatabase("verify-continuation", () => h.db.threadMessageQueue.listActiveByThread(threadId).length), 1);
});

test("实例及节点控制在真实Writer下分段读取，异步Engine控制不持许可", async t => {
  const h = fixture(t), recommendation = h.recommend();
  const prepared = h.service.prepareStart(workspaceId, threadId, recommendation.task.id, recommendation.task.version, actorUserId);
  const writer = await h.enableWriter();
  const started = await h.service.action({ workspaceId, threadId, taskId: prepared.task.id, expectedVersion: prepared.task.version,
    action: "start", requestId: "control-start" }, actorUserId);
  const instanceId = started.task.instanceId!;
  let controls = 0;
  /** 真实仓储只在模拟Engine自己的短许可内访问。 */
  const control = async () => {
    assert.throws(() => h.db.orchInstances.get(instanceId as never), /CLIENT_DB_LEGACY_ACCESS_REQUIRED/u);
    controls += 1;
  };
  Object.assign(h.ctx.orchEngine, { pause: control, resumeInBackground: control, startWaitingNode: control,
    cancelNode: control, skipWaitingNode: control, submitFeedback: control, rerunFromNode: control,
    ensureAssetRuntimeSnapshotForExecution: () => writer.withLegacyDatabase("engine-snapshot", () => h.db.orchInstances.get(instanceId as never)),
    validateRerunFromNodeScope: () => { assert.ok(h.db.orchInstances.get(instanceId as never)); },
  });
  for (const handler of [handleOrchInstancesPause, handleOrchInstancesResume, handleOrchNodesStart, handleOrchNodesCancel,
    handleOrchNodesSkip, handleOrchInstancesFeedback, handleOrchInstancesRerunFromNode, handleOrchInstancesCancel]) {
    const responses: any[] = [];
    await handler({ ...h.ctx, send: message => { responses.push(message); } }, {
      t: "api.req", id: handler.name, method: handler.name, path: "/control", body: {
        workspaceId, instanceId, nodeId: handler === handleOrchInstancesResume ? null : "dev", targetNodeId: "dev",
        action: "resume_with_input", feedback: "继续执行",
      },
    } as ApiRequestMessage);
    assert.equal(responses.find(message => message.t === "api.res")?.status, 200, handler.name);
  }
  assert.equal(controls, 7);
});

test("需求级联删除在真实Writer下等待取消后删除原需求提案及实例", async t => {
  const h = fixture(t), recommended = h.recommend();
  const prepared = h.service.prepareStart(workspaceId, threadId, recommended.task.id, recommended.task.version, actorUserId);
  const writer = await h.enableWriter();
  const started = await h.service.action({ workspaceId, threadId, taskId: prepared.task.id, expectedVersion: prepared.task.version,
    action: "start", requestId: "delete-start" }, actorUserId);
  let cancelled = 0;
  (h.ctx.orchEngine as any).cancelAndWait = async () => {
    assert.throws(() => h.db.orchInstances.get(started.task.instanceId as never), /CLIENT_DB_LEGACY_ACCESS_REQUIRED/u);
    cancelled += 1;
  };
  const responses: any[] = [];
  await handleOrchIntakesDelete({ ...h.ctx, send: message => { responses.push(message); } }, {
    t: "api.req", id: "delete-intake", method: "orch.intakes.delete", path: "/delete", body: {
      workspaceId, intakeId: started.task.intakeId, forceDeleteRunning: true,
    },
  });
  assert.equal(responses.find(message => message.t === "api.res")?.status, 200);
  assert.equal(cancelled, 1);
  assert.equal(await writer.withLegacyDatabase("verify-intake-deleted", () => h.db.orchIntakes.get(started.task.intakeId as never)), null);
  assert.equal(await writer.withLegacyDatabase("verify-instance-deleted", () => h.db.orchInstances.get(started.task.instanceId as never)), null);
});

test("工件修订在真实Writer下等待资产恢复后读取写入并回读", async t => {
  const h = fixture(t), recommended = h.recommend();
  const prepared = h.service.prepareStart(workspaceId, threadId, recommended.task.id, recommended.task.version, actorUserId);
  const started = await h.service.action({ workspaceId, threadId, taskId: prepared.task.id, expectedVersion: prepared.task.version,
    action: "start", requestId: "artifact-start" }, actorUserId);
  const instanceId = started.task.instanceId as never;
  const artifact = h.db.orchArtifacts.create({ instanceId, nodeId: "dev", kind: "result", version: 1,
    title: "修订", schemaRef: null, status: "draft", contentJson: "{}" } as never);
  const writer = await h.enableWriter();
  Object.assign(h.ctx.orchEngine, {
    ensureAssetRuntimeSnapshotForExecution: async () => {
      assert.throws(() => h.db.orchArtifacts.get(artifact.id), /CLIENT_DB_LEGACY_ACCESS_REQUIRED/u);
      return await writer.withLegacyDatabase("artifact-asset-ready", () => h.db.orchInstances.get(instanceId));
    },
    reviseArtifact: () => { assert.ok(h.db.orchArtifacts.get(artifact.id)); return artifact; },
  });
  const responses: any[] = [];
  await handleOrchArtifactRevise({ ...h.ctx, send: message => { responses.push(message); } }, {
    t: "api.req", id: "revise-artifact", method: "orch.artifacts.revise", path: "/revise", body: {
      workspaceId, instanceId, nodeId: "dev", artifactId: artifact.id, answer: { mode: "text", summary: "修订结果", text: "正文" },
    },
  });
  assert.equal(responses.find(message => message.t === "api.res")?.status, 200, JSON.stringify(responses));
});

test("本机自然确认先准备需求和提案，再启动且重复确认不创建第二个实例", async t => {
  const h = fixture(t);
  const recommended = h.recommend();
  assert.equal(h.db.orchInstances.listByWorkspace(workspaceId).length, 0);
  const result = await h.request("orch.chat.natural" as ApiRequestMessage["method"], { text: "确认启动团队协作", requestId: "natural-start" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.handled, true);
  assert.equal(result.body.action, "start");
  const view = result.body.view as ChatWorkflowView;
  assert.ok(view.task.intakeId && view.task.proposalId && view.task.instanceId);
  assert.equal(h.db.orchIntakes.get(view.task.intakeId as never)?.workspaceScope?.scopeType, "local_workspace");
  const repeated = await h.request("orch.chat.action", { taskId: recommended.task.id, expectedVersion: recommended.task.version, action: "start", requestId: "retry-start" });
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.view.task.instanceId, view.task.instanceId);
  assert.equal(h.db.orchInstances.listByWorkspace(workspaceId).length, 1);
});

test("本机卡片直接启动自动准备，远程入口仍要求 Server 已完成准备", async t => {
  for (const local of [true, false]) {
    const h = fixture(t);
    h.ctx.localWorkspaceOnly = local;
    const recommended = h.recommend();
    const result = await h.request("orch.chat.action", { taskId: recommended.task.id, expectedVersion: recommended.task.version, action: "start", requestId: `start-${local}` });
    assert.equal(result.status, local ? 200 : 409, JSON.stringify(result.body));
    assert.equal(h.db.orchInstances.listByWorkspace(workspaceId).length, local ? 1 : 0);
    if (local) {
      const [instance] = h.db.orchInstances.listByWorkspace(workspaceId);
      assert.equal(instance.runtimeConfig?.executionEngineStrategy, "force-codex", "会话启动应强制会话引擎");
      assert.equal(instance.runtimeConfig?.roleExecutionOverrides?.developer?.engine, "codex", "角色覆盖应继承会话引擎");
    } else {
      assert.equal(result.body.code, "CHAT_WORKFLOW_START_INVALID");
    }
  }
});

test("会话团队协作使用主会话模型启动，即使角色旧模型已不可用", async t => {
  const h = fixture(t);
  const developer = h.asset.roles.developer!.definition;
  developer.executionConfig.engineProfiles.codex = {
    enabled: true,
    mode: "custom",
    customConfig: { model: "removed-role-model", effort: "medium", accessMode: "current" },
  };
  const recommended = h.recommend();
  const expected = buildChatSessionExecutionOverride(h.db.threads.get(threadId), recommended.task.workflow.nodes)
    .roleExecutionOverrides?.developer?.model;
  assert.ok(expected);
  const result = await h.request("orch.chat.action", {
    taskId: recommended.task.id, expectedVersion: recommended.task.version, action: "start", requestId: "start-with-session-model",
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const [instance] = h.db.orchInstances.listByWorkspace(workspaceId);
  assert.equal(instance.runtimeConfig?.roleExecutionOverrides?.developer?.model, expected);
});

test("Server 转发的 Super Agent 直达启动由本机建卡并启动", async t => {
  const h = fixture(t);
  // 模拟经 Server 转发到本机 Host 的请求：没有卡片，也没有 localWorkspaceOnly 标记。
  h.ctx.localWorkspaceOnly = false;
  const result = await h.request("orch.chat.action", {
    taskId: "", action: "start", expectedVersion: 0, workflowId: "local-workflow",
    goal: "执行本机流程", context: "用户：执行本机流程\n助手：范围只包括当前筛选结果。", requestId: "remote-direct-start",
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.view.task.context, "用户：执行本机流程\n助手：范围只包括当前筛选结果。");
  const instances = h.db.orchInstances.listByWorkspace(workspaceId);
  assert.equal(instances.length, 1);
  assert.ok(result.body.view.task.instanceId);
  assert.deepEqual(result.body.view.task.acceptanceCriteria, []);
  assert.deepEqual(instances[0]!.intakeSnapshot.acceptanceCriteria ?? [], []);
  // 同一 requestId 重试复用已有任务，不再创建第二个实例。
  const retried = await h.request("orch.chat.action", {
    taskId: "", action: "start", expectedVersion: 0, workflowId: "local-workflow",
    goal: "执行本机流程", context: "用户：执行本机流程\n助手：范围只包括当前筛选结果。", requestId: "remote-direct-start",
  });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.view.task.instanceId, result.body.view.task.instanceId);
  assert.equal(h.db.orchInstances.listByWorkspace(workspaceId).length, 1);
  const retriedWithoutContext = await h.request("orch.chat.action", {
    taskId: "", action: "start", expectedVersion: 0, workflowId: "local-workflow",
    goal: "执行本机流程", requestId: "remote-direct-start",
  });
  assert.equal(retriedWithoutContext.status, 200, JSON.stringify(retriedWithoutContext.body));
  const changedContext = await h.request("orch.chat.action", {
    taskId: "", action: "start", expectedVersion: 0, workflowId: "local-workflow",
    goal: "执行本机流程", context: "不同的澄清记录", requestId: "remote-direct-start",
  });
  assert.equal(changedContext.body.code, "CHAT_WORKFLOW_REQUEST_CONFLICT");
  const messages = h.db.conversationEvents.listByThreadType(threadId, "item.userMessage.created");
  assert.deepEqual(messages.map(event => event.payload), [], "会话已有完整澄清记录时不重复插入合成用户消息");
  assert.deepEqual(h.db.conversationEvents.listByThreadType(threadId, "turn.started"), []);
});

test("其他会话已占用启动请求标识时，不创建任务或需求", async t => {
  const h = fixture(t);
  const command = { taskId: "", action: "start", expectedVersion: 0, workflowId: "local-workflow",
    goal: "启动一次", context: "用户：启动一次", requestId: "shared-start-id" };
  const otherThreadId = "other-thread" as ThreadId;
  h.db.threads.create({ id: otherThreadId, workspaceId, engine: "codex", title: "另一会话" });
  assert.equal((await h.request("orch.chat.action", { ...command, threadId: otherThreadId })).status, 200);
  const conflict = await h.request("orch.chat.action", command);
  assert.equal(conflict.body.code, "CHAT_WORKFLOW_REQUEST_CONFLICT");
  assert.deepEqual(h.service.repo.list(threadId), []);
  assert.equal(h.db.orchInstances.listByWorkspace(workspaceId).length, 1);
});

test("Super Agent 落库失败后重试原启动请求，且不会重现已清理的需求", async t => {
  const h = fixture(t);
  const command = { taskId: "", action: "start", expectedVersion: 0, workflowId: "local-workflow",
    goal: "只启动一次", requestId: "interrupted-direct-start" };
  const send = h.ctx.send;
  h.ctx.send = message => {
    if (message.t === "conversation.event") throw new Error("SOURCE_MESSAGE_WRITE_FAILED");
    return send(message);
  };
  const failed = await h.request("orch.chat.action", command);
  assert.equal(failed.status, 500);
  assert.deepEqual(h.db.conversationEvents.listByThreadType(threadId, "item.userMessage.created"), []);
  const [instance] = h.db.orchInstances.listByWorkspace(workspaceId);
  assert.ok(instance);
  h.ctx.send = send;
  const changed = await h.request("orch.chat.action", { ...command, goal: "改过的需求" });
  assert.equal(changed.body.code, "CHAT_WORKFLOW_REQUEST_CONFLICT");
  h.ctx.flushLocalEvents = async () => { throw new Error("SOURCE_MESSAGE_RETURN_FAILED"); };
  const interrupted = await h.request("orch.chat.action", command);
  assert.equal(interrupted.status, 500);
  assert.equal(h.db.orchInstances.listByWorkspace(workspaceId)[0]?.id, instance.id);
  const [event] = h.db.conversationEvents.listByThreadType(threadId, "item.userMessage.created");
  assert.ok(event);
  h.db.conversationEvents.deleteByThreadThroughSeq(threadId, event.seq, 50);
  delete h.ctx.flushLocalEvents;
  const retry = await h.request("orch.chat.action", command);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.view.task.instanceId, instance.id);
  assert.deepEqual(h.db.conversationEvents.listByThreadType(threadId, "item.userMessage.created"), []);
  assert.equal(h.db.orchInstances.listByWorkspace(workspaceId).length, 1);
});

test("Super Agent 中断且没有实例时返回可重新提交的原因", async t => {
  const h = fixture(t);
  const command = { taskId: "", action: "start", expectedVersion: 0, workflowId: "local-workflow",
    goal: "恢复后继续开发", requestId: "startup-interrupted" };
  const task = h.service.prepareDirectStart(workspaceId, threadId, command, actorUserId);
  h.service.repo.update({ ...task, state: "starting" }, task.version);
  h.db.db.prepare(`INSERT INTO chat_workflow_actions
    (request_id, task_id, actor_user_id, input_hash, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'processing', ?, ?)`)
    .run(command.requestId, task.id, actorUserId, "original-hash", Date.now(), Date.now());
  const failed = await h.request("orch.chat.action", command);
  assert.equal(failed.body.code, "CHAT_WORKFLOW_START_INTERRUPTED");
  assert.equal(h.db.orchInstances.listByWorkspace(workspaceId).length, 0);
  const retry = await h.request("orch.chat.action", { ...command, requestId: "startup-fresh" });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.ok(retry.body.view.task.instanceId);
});

test("桌面 Super Agent 请求筛选后仍能启动指定团队协作并写入源会话", async t => {
  const h = fixture(t);
  const result = await executeDesktopApiRequest(h.ctx, {
    method: "orch.chat.action", body: { workspaceId, threadId, taskId: "", action: "start",
      expectedVersion: 0, workflowId: "local-workflow", goal: "本机原始需求", requestId: "local-direct-start" },
  }, { requestId: "local-desktop-bridge", clientVersion: null, startedAt: Date.now() });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { view } = result.body as { view: ChatWorkflowView };
  assert.equal(view.task.workflow.id, "local-workflow");
  assert.equal(view.task.title, "本机原始需求", "直达启动的需求标题应取用户需求文本，而非团队协作名称");
  assert.equal(view.task.initiatorUserId, actorUserId);
  assert.ok(view.task.instanceId);
  assert.deepEqual(h.db.conversationEvents.listByThreadType(threadId, "item.userMessage.created").map(event => event.payload), [{
    itemId: `item_super_agent_${view.task.id}`, text: "本机原始需求",
  }]);
});

test("桌面桥转发澄清记录，启动后保留原会话消息", async t => {
  const h = fixture(t);
  const context = "用户：导出筛选结果\n助手：交付须支持 CSV。";
  const result = await executeDesktopApiRequest(h.ctx, {
    method: "orch.chat.action", body: { workspaceId, threadId, taskId: "", action: "start",
      expectedVersion: 0, workflowId: "local-workflow", goal: "导出筛选结果", context, requestId: "local-clarified-start" },
  }, { requestId: "local-desktop-bridge-clarified", clientVersion: null, startedAt: Date.now() });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { view } = result.body as { view: ChatWorkflowView };
  assert.equal(view.task.context, context);
  assert.ok(view.task.instanceId);
  assert.deepEqual(h.db.conversationEvents.listByThreadType(threadId, "item.userMessage.created"), []);
});

test("会话启动的团队协作继承当前会话的引擎/模型/思考强度", () => {
  const nodes = [
    { id: "start", type: "start", label: "开始", position: { x: 0, y: 0 } },
    { id: "dev", type: "role", roleId: "developer", label: "开发", position: { x: 0, y: 50 } },
    { id: "review", type: "role", roleId: "reviewer", label: "审核", position: { x: 0, y: 100 } },
  ] as never;
  const overrides = buildChatSessionExecutionOverride({
    engine: "claude", model: "deepseek-v4-pro[1m]", effort: "high",
    autoCompactPct: 80, contextWindow: 1_000_000, serviceTier: null,
  }, nodes);
  assert.equal(overrides.executionEngineStrategy, "force-claude");
  assert.deepEqual(Object.keys(overrides.roleExecutionOverrides ?? {}).sort(), ["developer", "reviewer"]);
  assert.deepEqual(overrides.roleExecutionOverrides?.developer, {
    engine: "claude", model: "deepseek-v4-pro[1m]", effort: "high",
    autoCompactPct: 80, contextWindow: 1_000_000, serviceTier: null,
  });
  const defaults = buildChatSessionExecutionOverride({ engine: "claude", model: null, effort: null }, nodes);
  assert.ok(defaults.roleExecutionOverrides?.developer?.model, "未显式选模型时应使用会话目录的默认模型");
  assert.deepEqual(defaults.roleExecutionOverrides?.developer, defaults.roleExecutionOverrides?.reviewer);
  assert.deepEqual(buildChatSessionExecutionOverride(null, nodes), {});
  const antigravity = buildChatSessionExecutionOverride({ engine: "antigravity", model: "gemini-4-carbon", effort: "high" }, nodes);
  assert.equal(antigravity.executionEngineStrategy, "force-antigravity");
  assert.equal(antigravity.roleExecutionOverrides?.developer?.engine, "antigravity");
  assert.equal(antigravity.roleExecutionOverrides?.developer?.model, "gemini-4-carbon");
  const dsh = buildChatSessionExecutionOverride({ engine: "dsh", model: "deepseek-flash", effort: "high" }, nodes);
  assert.equal(dsh.executionEngineStrategy, "force-dsh");
  assert.equal(dsh.roleExecutionOverrides?.reviewer?.engine, "dsh");
  assert.equal(dsh.roleExecutionOverrides?.reviewer?.model, "deepseek-flash");
});

for (const [engine, strategy] of [["antigravity", "force-antigravity"], ["dsh", "force-dsh"]] as const) {
  test(`会话启动的团队协作支持 ${engine} 引擎并启用角色 profile`, async t => {
    const h = fixture(t, { threadEngine: engine });
    h.recommend();
    const started = await h.request("orch.chat.natural", { text: "确认启动团队协作", requestId: `start-${engine}` });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const view = started.body.view as ChatWorkflowView;
    const instance = h.db.orchInstances.get(view.task.instanceId as never);
    assert.ok(instance);
    assert.equal(instance.runtimeConfig?.executionEngineStrategy, strategy);
    assert.equal(instance.runtimeConfig?.roleExecutionOverrides?.developer?.engine, engine);
    assert.equal(instance.roleSnapshots?.developer?.executionConfig.engineProfiles[engine].enabled, true);
  });
}

test("主会话按钮和继续文字都把中断的节点交给同一个重试动作", async t => {
  const h = fixture(t);
  h.recommend();
  const started = await h.request("orch.chat.natural", { text: "确认启动团队协作", requestId: "start-interrupted-node" });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const startedView = started.body.view as ChatWorkflowView;
  const instanceId = startedView.task.instanceId as never;
  const states = h.db.orchInstances.get(instanceId)!.nodeStates;
  states.start = { ...states.start!, status: "completed" };
  states.dev = { ...states.dev!, status: "waiting-feedback", humanActionSource: "execution", errorCode: "client_restarted", error: "Client 已重启" };
  h.db.orchInstances.updateNodeStates(instanceId, states);
  h.db.orchInstances.updateStatus(instanceId, "waiting-feedback");
  const calls: unknown[][] = [];
  let reportDispatch!: () => void;
  const dispatchEntered = new Promise<void>(resolve => { reportDispatch = resolve; });
  let releaseDispatch!: () => void;
  const dispatchBlocked = new Promise<void>(resolve => { releaseDispatch = resolve; });
  Object.assign(h.ctx.orchEngine, { async submitFeedback(...args: unknown[]) {
    calls.push(args.slice(0, 3));
    if (calls.length === 1) {
      reportDispatch();
      await dispatchBlocked;
    } else {
      h.db.orchInstances.updateNodeStates(instanceId, { ...states, dev: { ...states.dev!, status: "ready" } });
      h.db.orchInstances.updateStatus(instanceId, "running");
    }
  } });

  const snapshot = await h.request("orch.chat.get", {});
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
  const view = snapshot.body.tasks[0] as ChatWorkflowView;
  const todo = view.todos[0]!;
  assert.deepEqual(todo.actions.map(a => a.action), ["retry"]);
  const command = { taskId: view.task.id, expectedVersion: view.task.version,
    requestId: "resume-by-button", action: "feedback", nodeId: todo.nodeId, nodeVersion: todo.version, feedbackAction: "retry" };
  const pending = h.request("orch.chat.natural", { text: "继续。", requestId: "resume-by-text" });
  assert.equal(await Promise.race([dispatchEntered.then(() => "dispatched"), pending.then(() => "returned")]), "dispatched");
  try {
    const outdated = await h.request("orch.chat.action", command);
    assert.equal(outdated.body.code, "CHAT_WORKFLOW_VERSION_CONFLICT");
    const latest = await h.request("orch.chat.get", {});
    const concurrent = await h.request("orch.chat.action", { ...command, expectedVersion: latest.body.tasks[0].task.version });
    assert.equal(concurrent.body.code, "CHAT_WORKFLOW_ACTION_BUSY");
    assert.equal(calls.length, 1);
  } finally {
    releaseDispatch();
  }
  const natural = await pending;
  assert.equal(natural.status, 200, JSON.stringify(natural.body));
  assert.equal(natural.body.handled, true);
  const refreshed = natural.body.view as ChatWorkflowView;
  const clickedCommand = { ...command, expectedVersion: refreshed.task.version };
  const clicked = await h.request("orch.chat.action", clickedCommand);
  assert.equal(clicked.status, 200, JSON.stringify(clicked.body));
  const repeated = await h.request("orch.chat.action", clickedCommand);
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
  const current = clicked.body.view as ChatWorkflowView;
  const stale = await h.request("orch.chat.action", { ...clickedCommand, expectedVersion: current.task.version, requestId: "expired-recovery" });
  assert.equal(stale.body.code, "CHAT_WORKFLOW_TODO_EXPIRED");
  assert.deepEqual(calls, [[instanceId, "dev", "resume_with_input"], [instanceId, "dev", "resume_with_input"]]);
  assert.equal(h.db.orchInstances.get(instanceId)?.nodeStates.start?.status, "completed");
});

test("多个中断节点由服务端明确拒绝文字恢复，流程终止后收起待办", async t => {
  const h = fixture(t, { extraRole: true });
  h.recommend();
  const started = await h.request("orch.chat.natural", { text: "确认启动团队协作", requestId: "start-two-interruptions" });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const instanceId = (started.body.view as ChatWorkflowView).task.instanceId as never;
  const states = h.db.orchInstances.get(instanceId)!.nodeStates;
  states.dev = { ...states.dev!, status: "waiting-feedback", humanActionSource: "execution", errorCode: "client_restarted" };
  states.review = { ...states.dev, nodeId: "review", errorCode: null, error: "用户已停止节点执行" };
  h.db.orchInstances.updateNodeStates(instanceId, states);
  h.db.orchInstances.updateStatus(instanceId, "waiting-feedback");
  const snapshot = await h.request("orch.chat.get", {});
  const view = snapshot.body.tasks[0] as ChatWorkflowView;
  const conflict = await h.request("orch.chat.natural", { text: "继续", requestId: "ambiguous-continue" });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, "CHAT_WORKFLOW_RECOVERY_AMBIGUOUS");
  assert.deepEqual(view.todos.map(todo => todo.actions[0]?.action), ["retry", "retry"]);
  assert.equal(h.db.orchInstances.get(instanceId)?.status, "waiting-feedback");

  h.db.orchInstances.updateStatus(instanceId, "failed");
  const ended = await h.request("orch.chat.get", {});
  assert.deepEqual(ended.body.tasks[0].todos, []);
  const stale = await h.request("orch.chat.action", {
    taskId: view.task.id, expectedVersion: view.task.version, requestId: "stale-recovery", action: "feedback",
    nodeId: view.todos[0]!.nodeId, nodeVersion: view.todos[0]!.version, feedbackAction: "retry",
  });
  assert.equal(stale.body.code, "CHAT_WORKFLOW_TODO_EXPIRED");
  assert.equal(h.db.orchInstances.get(instanceId)?.status, "failed");
});

test("自然意图未命中返回未处理，准备失败则显式失败且没有实例副作用", async t => {
  const h = fixture(t);
  const unmatched = await h.request("orch.chat.natural" as ApiRequestMessage["method"], { text: "继续讨论需求", requestId: "unmatched" });
  assert.equal(unmatched.status, 200);
  assert.equal(unmatched.body.handled, false);
  h.recommend();
  const failed = await h.request("orch.chat.natural" as ApiRequestMessage["method"], { text: "确认启动团队协作", requestId: "wrong-actor", actorUserId: "local:other" });
  assert.equal(failed.status, 403);
  assert.equal(failed.body.code, "CHAT_WORKFLOW_INITIATOR_REQUIRED");
  assert.equal(h.db.orchInstances.listByWorkspace(workspaceId).length, 0);
  assert.equal(h.db.orchIntakes.listByWorkspace(workspaceId).length, 0);
});

test("更新暂停期间自然启动在准备前拒绝，需求、提案、实例与动作回执均不新增", async t => {
  const h = fixture(t);
  const recommended = h.recommend();
  h.ctx.isTaskAdmissionPaused = () => true;
  const result = await h.request("orch.chat.natural", { text: "确认启动团队协作", requestId: "paused-start" });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "DESKTOP_UPDATE_TASKS_PAUSED");
  assert.equal(h.db.orchIntakes.listByWorkspace(workspaceId).length, 0);
  assert.equal(h.db.db.prepare("SELECT count(*) AS total FROM orch_proposals").get()?.total, 0);
  assert.equal(h.db.orchInstances.listByWorkspace(workspaceId).length, 0);
  assert.equal(h.db.db.prepare("SELECT count(*) AS total FROM chat_workflow_actions").get()?.total, 0);
  assert.equal(h.service.repo.get(recommended.task.id)?.version, recommended.task.version);
});

test("更新暂停期间自然补充拒绝且不消费待办，终止团队协作仍可执行", async t => {
  const h = fixture(t);
  h.recommend();
  const started = await h.request("orch.chat.natural", { text: "确认启动团队协作", requestId: "start-before-pause" });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const view = started.body.view as ChatWorkflowView;
  const instanceId = view.task.instanceId as never;
  h.db.orchInstances.updateNodeStates(instanceId, {
    dev: { nodeId: "dev", status: "waiting-feedback", retryCount: 0, assigneeUserIds: [], completedAt: null, humanActionSource: "human_input" },
  } as never);
  h.db.orchInstances.updateStatus(instanceId, "waiting-feedback");
  const before = h.db.orchInstances.get(instanceId)!;
  h.ctx.isTaskAdmissionPaused = () => true;
  const rejected = await h.request("orch.chat.natural", { text: "补充：保留现有数据库", requestId: "paused-feedback" });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, "DESKTOP_UPDATE_TASKS_PAUSED");
  assert.deepEqual(h.db.orchInstances.get(instanceId)?.nodeStates, before.nodeStates);
  assert.equal(h.db.orchInstances.get(instanceId)?.status, "waiting-feedback");
  assert.equal(h.db.db.prepare("SELECT 1 FROM chat_workflow_actions WHERE request_id = ?").get("paused-feedback"), undefined);
  const cancelled = await h.request("orch.chat.natural", { text: "终止团队协作", requestId: "cancel-during-pause" });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.action, "cancel");
  assert.equal(h.db.orchInstances.get(instanceId)?.status, "cancelled");
});
