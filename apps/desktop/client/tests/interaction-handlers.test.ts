import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ClientToServerMessage, ConversationEventInput, ThreadId, TurnId, WorkspaceId } from "@codeflowai/shared";

import { handleApprovalsRespond, handleUserInputRespond } from "../src/app/handlers/interactionHandlers.ts";
import type { ApiHandlerContext, ApiRequestMessage } from "../src/app/handleApiRequest.ts";
import { openClientDb } from "../src/db/clientDb.ts";
import { ThreadStore } from "../src/threads/threadStore.ts";
import { KnowledgeAssetStore, knowledgeCategoryNodes } from "../src/knowledge/knowledgeAssetStore.ts";
import type { SendMessageInput } from "../src/engines/threadSession.ts";
import { resetEngineModelCatalogRuntimeForTest, setEngineModelCatalogCustomModels } from "../src/engines/engineModelCatalogRuntime.ts";
import { trackOrdinaryTurnExecution, waitForOrdinaryTurnExecution } from "../src/app/ordinaryTurnExecution.ts";

const WORKSPACE_ID = "client-test:approval-follow-up" as WorkspaceId;
const THREAD_ID = "thread-approval-follow-up" as ThreadId;
const OLD_TURN_ID = "turn-approval-follow-up-old" as TurnId;

test("审批续跑按同步短段取得数据库许可，清理前关闭准入并排空", async () => {
  const harness = setupApprovalFollowUpHarness();
  let permitted = false, fenced = false, approvalActive = false, flushed = 0;
  harness.ctx.withDatabase = async (_requestId, operation) => {
    assert.equal(permitted, false); permitted = true;
    try { const result = operation(); assert.equal(Boolean(result && typeof (result as any).then === "function"), false); return result; }
    finally { permitted = false; }
  };
  (harness.ctx.sessions as any).beginThreadOperation = () => { approvalActive = true; return () => { approvalActive = false; }; };
  (harness.ctx.sessions as any).beginThreadDeletion = () => { assert.equal(approvalActive, false); fenced = true; return () => { fenced = false; }; };
  harness.ctx.flushLocalEvents = async () => { assert.equal(permitted, false); flushed++; };
  const originalClear = harness.db.conversationEvents.deleteByThread.bind(harness.db.conversationEvents);
  harness.db.conversationEvents.deleteByThread = threadId => {
    assert.equal(permitted, true); assert.equal(fenced, true); assert.ok(flushed > 0);
    return originalClear(threadId);
  };
  const originalPrefs = harness.db.threads.updatePrefs.bind(harness.db.threads);
  harness.db.threads.updatePrefs = (threadId, prefs) => { assert.equal(permitted, true); return originalPrefs(threadId, prefs); };
  try {
    await handleApprovalsRespond(harness.ctx, { t: "api.req", id: "approval-lease", method: "approvals.respond", path: "/test", body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval", decision: "accept" } });
    assert.equal(fenced, false);
    assert.ok(flushed > 1);
    harness.completeFollowUp();
    await waitForOrdinaryTurnExecution(harness.ctx.sessions, { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, turnId: harness.followUpTurnId! });
  } finally { harness.cleanup(); }
});

/** 等待异步 follow-up 到达指定状态，超时即明确失败。 */
async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

/** 构造审批续跑的真实 SQLite 夹具，并同步模拟 canonical 事件索引。 */
function setupApprovalFollowUpHarness(options: {
  adoptedSpecifications?: boolean;
  toolTransport?: "native-dynamic" | "protocol";
  staleDynamicBinding?: boolean;
  retryBindingMismatch?: boolean;
  bindingRotation?: "reset" | "reject" | "throw";
  stopDuringRotation?: boolean;
  emitFollowUpEvent?: boolean;
} = {}) {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "codeflowai-approval-follow-up-"));
  const application = openClientDb({ dbPath: path.join(workspacePath, "client.db") });
  application.workspaces.upsert({ id: WORKSPACE_ID, title: "审批续跑测试", path: workspacePath });
  const db = application.forWorkspace(WORKSPACE_ID);
  const threads = new ThreadStore();
  const sent: ClientToServerMessage[] = [];
  let seq = 100;
  let disposed = 0;
  let followUpTurnId: TurnId | null = null;
  let resolveFollowUp: ((result: { responseText: string }) => void) | null = null;
  let followUpInput: SendMessageInput | null = null;
  let followUpAttempts = 0;
  let bindingResets = 0;
  const transportRequirements: SendMessageInput["platformToolTransportRequirement"][] = [];
  const engine = options.staleDynamicBinding ? "codex" : "claude";

  db.threads.create({ id: THREAD_ID, workspaceId: WORKSPACE_ID, engine, title: "审批续跑", prefs: {} });
  if (options.adoptedSpecifications) {
    const store = new KnowledgeAssetStore(workspacePath);
    store.saveTree({ schemaVersion: 3, instructions: "", nodes: [...knowledgeCategoryNodes(), {
      id: "spec-global", parentId: "knowledge-specifications", title: "全局规格", orderKey: "0", summary: "", tags: [], instructions: "", sourceScope: [], contentMode: "generated",
    }] }, null);
    store.saveDocument({ nodeId: "spec-global", content: "已采用规格：按项目约束实现与验证。", sources: [], origin: "manual", expectedHash: null });
  }
  db.engineCustomModels.insert({
    engine,
    providerId: engine === "codex" ? "openai" : "anthropic",
    modelId: "claude-approval-follow-up-test",
    displayName: "审批续跑测试模型",
    contextWindow: 200_000,
    supportedReasoningEfforts: ["high"],
    defaultReasoningEffort: "high",
    enabled: true,
  });
  db.threads.updatePrefs(THREAD_ID, { model: "claude-approval-follow-up-test", effort: "high" });
  /** 夹具自包含：自定义模型必须同步到运行时目录，否则独立运行测试时会按已移除模型拒绝。 */
  setEngineModelCatalogCustomModels(db.engineCustomModels.list());
  db.turns.insertStarted({
    workspaceId: WORKSPACE_ID,
    threadId: THREAD_ID,
    engine,
    turnId: OLD_TURN_ID,
    startedAt: Date.now() - 1_000,
    startEventSeq: 1,
  });
  db.conversationEvents.appendEnvelope({
    schema: 1,
    seq: 1,
    ts: Date.now() - 1_000,
    workspaceId: WORKSPACE_ID,
    threadId: THREAD_ID,
    engine,
    type: "turn.started",
    payload: { turnId: OLD_TURN_ID },
  } as any);
  db.rawEvents.appendEnvelope({
    schema: 1,
    seq: 2,
    ts: Date.now() - 900,
    workspaceId: WORKSPACE_ID,
    threadId: THREAD_ID,
    engine,
    source: "claude.stream-json.stdout",
    data: { type: "assistant" },
    handled: true,
    action: "mapped",
    emittedTypes: [],
  } as any);
  threads.create({ threadId: THREAD_ID, workspaceId: WORKSPACE_ID, engine, title: "审批续跑" });

  const approvalSession = {
    async respondApproval() {
      return {
        followUp: {
          kind: "clearContextAndSend" as const,
          promptText: "继续实现",
          accessMode: "current" as const,
        },
      };
    },
  };
  const followUpSession = {
    getSessionId() { return "follow-up-provider-session"; },
    resolvePlatformToolTransport(_registry: SendMessageInput["toolRegistry"], requirement: SendMessageInput["platformToolTransportRequirement"]) {
      transportRequirements.push(requirement);
      return options.toolTransport ?? "native-dynamic";
    },
    resetDynamicToolBinding() {
      bindingResets += 1;
      if (options.stopDuringRotation && followUpTurnId) {
        db.turns.setEnded(followUpTurnId, { status: "error", endedAt: Date.now(), endEventSeq: seq + 1 });
      }
      if (options.bindingRotation === "throw") throw new Error("rotation-failed");
      return options.bindingRotation !== "reject";
    },
    async sendMessage(input: SendMessageInput, emitters: { conversation(event: ConversationEventInput): void }) {
      followUpTurnId = input.turnId;
      followUpInput = input;
      followUpAttempts += 1;
      if ((options.staleDynamicBinding && followUpAttempts === 1) || options.retryBindingMismatch) {
        throw Object.assign(new Error("动态工具绑定不一致"), { code: "codex_thread_capability_incompatible" });
      }
      if (options.emitFollowUpEvent) emitters.conversation({
        ts: Date.now(), workspaceId: WORKSPACE_ID, threadId: THREAD_ID, engine,
        type: "item.tool.started", payload: { itemId: "follow-up-command", toolName: "exec_command", input: { cmd: "test" } },
      });
      return await new Promise<{ responseText: string }>((resolve) => {
        resolveFollowUp = resolve;
      });
    },
    async prepareAssistantTerminalEvents() {
      return { events: [], latestAssistantText: null };
    },
  };
  let getOrCreateCalls = 0;
  const ctx = {
    db,
    workspaces: new Map([[WORKSPACE_ID, workspacePath]]),
    clientId: "client-test",
    timeoutPolicy: { mode: "activity", startupTimeoutMs: 1_000, engineIdleTimeoutMs: 1_000 },
    threads,
    sessions: {
      /** 单请求夹具只隔离引擎；专项测试覆盖清理门禁时序。 */
      beginThreadDeletion() { return () => {}; },
      /** provider 等待期保留普通写租约，续跑清理前释放。 */
      beginThreadOperation() { return () => {}; },
      getActiveTurnId() { return null; },
      async interrupt() { return true; },
      getOrCreate() {
        getOrCreateCalls += 1;
        return getOrCreateCalls === 1 ? approvalSession : followUpSession;
      },
      async disposeThreadWithOptions() {
        disposed += 1;
      },
      assertThreadAvailable() {},
    },
    orchEngine: {},
    send(message: ClientToServerMessage) {
      sent.push(message);
    },
    onBeforeEmitConversationEvent(event: ConversationEventInput) {
      const envelope = { ...event, seq: ++seq } as any;
      db.conversationEvents.appendEnvelope(envelope);
      const turnId = String((event.payload as any)?.turnId ?? "").trim() as TurnId;
      if (!turnId) return;
      if (event.type === "turn.started") {
        db.turns.insertStarted({
          workspaceId: event.workspaceId,
          threadId: event.threadId,
          engine: event.engine,
          turnId,
          startedAt: Number(event.ts),
          startEventSeq: envelope.seq,
        });
      }
      if (event.type === "turn.error") {
        db.turns.setEnded(turnId, { status: "error", endedAt: Number(event.ts), endEventSeq: envelope.seq });
      }
      if (event.type === "turn.completed") {
        db.turns.setEnded(turnId, { status: "completed", endedAt: Number(event.ts), endEventSeq: envelope.seq });
      }
    },
  } as unknown as ApiHandlerContext;

  return {
    db,
    ctx,
    sent,
    transportRequirements,
    get followUpInput() { return followUpInput; },
    get disposed() {
      return disposed;
    },
    get followUpTurnId() {
      return followUpTurnId;
    },
    get followUpAttempts() {
      return followUpAttempts;
    },
    get bindingResets() {
      return bindingResets;
    },
    completeFollowUp() {
      if (!resolveFollowUp) throw new Error("follow-up 尚未启动");
      resolveFollowUp({ responseText: "已完成后续实现" });
    },
    cleanup() {
      resetEngineModelCatalogRuntimeForTest();
      application.close();
      fs.rmSync(workspacePath, { recursive: true, force: true });
    },
  };
}

test("审批 clearContextAndSend 先收口旧 turn，再启动 follow-up", async () => {
  const harness = setupApprovalFollowUpHarness();
  try {
    await handleApprovalsRespond(harness.ctx, {
      t: "api.req",
      id: "req-approval-follow-up",
      method: "approvals.respond",
      path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-1", decision: "accept" },
    } as ApiRequestMessage);

    const response = harness.sent.find((message) => message.t === "api.res" && message.id === "req-approval-follow-up") as any;
    const oldTerminal = harness.sent.find(
      (message) => message.t === "conversation.event"
        && message.event.type === "turn.error"
        && message.event.payload.turnId === OLD_TURN_ID,
    ) as any;
    assert.equal(response?.status, 200);
    assert.equal(response?.body?.threadChangedKind, "cleared");
    assert.equal(harness.db.turns.get(OLD_TURN_ID)?.status, "error");
    assert.ok(harness.db.turns.get(OLD_TURN_ID)?.endedAt);
    assert.notEqual(harness.db.turns.listRunningByWorkspace(WORKSPACE_ID)[THREAD_ID]?.runningTurnId, OLD_TURN_ID);
    assert.equal(oldTerminal?.event?.payload?.code, "approval_context_cleared");
    assert.equal(oldTerminal?.event?.payload?.terminationKind, "transient_cleanup");
    assert.equal(harness.db.conversationEvents.listByThread(THREAD_ID).some(event => (event.payload as { turnId?: string }).turnId === OLD_TURN_ID), false);
    assert.ok(harness.sent.indexOf(oldTerminal) < harness.sent.findIndex(message => message.t === "conversation.event"
      && message.event.type === "turn.started" && message.event.payload.turnId === harness.followUpTurnId));
    assert.equal(Number(harness.db.db.prepare("SELECT COUNT(*) AS count FROM raw_engine_events WHERE thread_id = ?").get(THREAD_ID).count), 0);
    assert.equal(harness.disposed, 1);

    await waitFor(() => harness.followUpTurnId !== null, "follow-up 未启动");
    const followUpTurnId = harness.followUpTurnId!;
    assert.equal(harness.db.turns.get(followUpTurnId)?.status, "started");

    harness.completeFollowUp();
    await waitFor(() => harness.db.turns.get(followUpTurnId)?.status === "completed", "follow-up 未完成");
  } finally {
    harness.cleanup();
  }
});

test("审批清空上下文先停止并等待原回合写租约释放，再取删除门禁", async () => {
  const harness = setupApprovalFollowUpHarness();
  const events: string[] = [];
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>(resolve => { releaseTurn = resolve; });
  trackOrdinaryTurnExecution(harness.ctx.sessions, { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, turnId: OLD_TURN_ID }, async () => {
    events.push("turn-start");
    await turnGate;
    events.push("turn-end");
  });
  await waitFor(() => events.includes("turn-start"), "原回合未开始");
  (harness.ctx.sessions as any).getActiveTurnId = () => OLD_TURN_ID;
  (harness.ctx.sessions as any).interrupt = async (threadId: ThreadId, turnId: TurnId) => {
    assert.equal(threadId, THREAD_ID); assert.equal(turnId, OLD_TURN_ID);
    events.push("interrupt"); return true;
  };
  (harness.ctx.sessions as any).beginThreadDeletion = () => { events.push("delete"); return () => {}; };
  try {
    const pending = handleApprovalsRespond(harness.ctx, {
      t: "api.req", id: "req-approval-settle", method: "approvals.respond", path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-settle", decision: "accept" },
    } as ApiRequestMessage);
    await waitFor(() => events.includes("interrupt"), "未停止原回合");
    assert.equal(events.includes("delete"), false, "原回合未收口前不得开始删除");
    releaseTurn();
    await pending;
    assert.deepEqual(events, ["turn-start", "interrupt", "turn-end", "delete"]);
    await waitFor(() => harness.followUpTurnId !== null, "follow-up 未启动");
    harness.completeFollowUp();
    await waitFor(() => harness.db.turns.get(harness.followUpTurnId!)?.status === "completed", "follow-up 未完成");
  } finally { harness.cleanup(); }
});

test("审批清空上下文在无可报告回合时仍等待在途执行 owner", async () => {
  const harness = setupApprovalFollowUpHarness();
  const events: string[] = [];
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>(resolve => { releaseTurn = resolve; });
  trackOrdinaryTurnExecution(harness.ctx.sessions, { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, turnId: OLD_TURN_ID }, async () => {
    events.push("turn-start");
    await turnGate;
    events.push("turn-end");
  });
  await waitFor(() => events.includes("turn-start"), "原回合未开始");
  (harness.ctx.sessions as any).getActiveTurnId = () => null;
  (harness.ctx.sessions as any).interrupt = async () => { events.push("interrupt"); return true; };
  (harness.ctx.sessions as any).beginThreadDeletion = () => { events.push("delete"); return () => {}; };
  try {
    const pending = handleApprovalsRespond(harness.ctx, {
      t: "api.req", id: "req-approval-owner", method: "approvals.respond", path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-owner", decision: "accept" },
    } as ApiRequestMessage);
    assert.equal(events.includes("interrupt"), false);
    assert.equal(events.includes("delete"), false);
    releaseTurn();
    await pending;
    assert.deepEqual(events, ["turn-start", "turn-end", "delete"]);
    await waitFor(() => harness.followUpTurnId !== null, "follow-up 未启动");
    harness.completeFollowUp();
    await waitFor(() => harness.db.turns.get(harness.followUpTurnId!)?.status === "completed", "follow-up 未完成");
  } finally { harness.cleanup(); }
});

test("审批清空上下文在原回合自身失败后仍继续清理", async () => {
  const harness = setupApprovalFollowUpHarness();
  const events: string[] = [];
  let failTurn!: (error: unknown) => void;
  const turnGate = new Promise<void>((_resolve, reject) => { failTurn = reject; });
  trackOrdinaryTurnExecution(harness.ctx.sessions, { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, turnId: OLD_TURN_ID }, async () => {
    events.push("turn-start");
    await turnGate;
  });
  await waitFor(() => events.includes("turn-start"), "原回合未开始");
  (harness.ctx.sessions as any).getActiveTurnId = () => null;
  (harness.ctx.sessions as any).interrupt = async () => true;
  (harness.ctx.sessions as any).beginThreadDeletion = () => { events.push("delete"); return () => {}; };
  try {
    const pending = handleApprovalsRespond(harness.ctx, {
      t: "api.req", id: "req-approval-failed-turn", method: "approvals.respond", path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-failed-turn", decision: "accept" },
    } as ApiRequestMessage);
    failTurn(Object.assign(new Error("turn failed"), { code: "TURN_FAILED" }));
    await pending;
    assert.equal(events.includes("delete"), true, "原回合失败后租约已释放，应继续清理");
    await waitFor(() => harness.followUpTurnId !== null, "follow-up 未启动");
    harness.completeFollowUp();
    await waitFor(() => harness.db.turns.get(harness.followUpTurnId!)?.status === "completed", "follow-up 未完成");
  } finally { harness.cleanup(); }
});

test("审批清空上下文停止原回合失败时显式失败且不删除", async () => {
  const harness = setupApprovalFollowUpHarness();
  const events: string[] = [];
  (harness.ctx.sessions as any).getActiveTurnId = () => OLD_TURN_ID;
  (harness.ctx.sessions as any).interrupt = async () => {
    throw Object.assign(new Error("interrupt failed"), { code: "claude_interrupt_unconfirmed" });
  };
  (harness.ctx.sessions as any).beginThreadDeletion = () => { events.push("delete"); return () => {}; };
  try {
    await assert.rejects(handleApprovalsRespond(harness.ctx, {
      t: "api.req", id: "req-approval-interrupt", method: "approvals.respond", path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-interrupt", decision: "accept" },
    } as ApiRequestMessage), { code: "APPROVAL_CLEAR_CONTEXT_INTERRUPT_FAILED" });
    assert.equal(events.includes("delete"), false);
  } finally { harness.cleanup(); }
});

test("普通会话审批后续跑注册按需读取工具，实际读取后记录规格", async () => {
  const harness = setupApprovalFollowUpHarness({ adoptedSpecifications: true });
  try {
    await handleApprovalsRespond(harness.ctx, {
      t: "api.req", id: "req-approval-knowledge", method: "approvals.respond", path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-knowledge", decision: "accept" },
    } as ApiRequestMessage);
    await waitFor(() => harness.followUpInput !== null, "知识续跑未启动");
    const input = harness.followUpInput!;
    assert.deepEqual(harness.transportRequirements, ["required"]);
    assert.equal(input.platformToolTransportRequirement, "required");
    assert.match(input.systemMessage ?? "", /knowledge\.tree\.read/);
    assert.ok(input.toolRegistry?.tools.some(tool => tool.toolId === "knowledge.tree.read"));
    assert.ok(input.toolRegistry?.tools.some(tool => tool.toolId === "knowledge.change.propose"));
    assert.ok(input.toolRegistry?.tools.some(tool => tool.toolId === "knowledge.acceptance.record"));
    assert.ok(!harness.sent.some(message => message.t === "conversation.event" && message.event.type === "item.tool.completed" && message.event.payload.toolName === "项目规格已提供"));
    assert.equal((await input.executeHostTool!({ toolId: "knowledge.rules.read" as any, accessMode: "read-only", toolInput: {} })).ok, true);
    harness.completeFollowUp();
    await waitFor(() => harness.db.turns.get(input.turnId)?.status === "completed", "知识续跑未完成");
    assert.ok(harness.sent.some(message => message.t === "conversation.event" && message.event.type === "item.tool.completed" && message.event.payload.toolName === "项目规格已提供"));
  } finally { harness.cleanup(); }
});

test("普通会话审批后知识工具不可用时回合明确失败，不发送提示词", async () => {
  const harness = setupApprovalFollowUpHarness({ adoptedSpecifications: true, toolTransport: "protocol" });
  try {
    await assert.rejects(handleApprovalsRespond(harness.ctx, {
      t: "api.req", id: "req-approval-unavailable", method: "approvals.respond", path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-unavailable", decision: "accept" },
    } as ApiRequestMessage));
    await waitFor(() => harness.db.conversationEvents.listByThread(THREAD_ID).some(event => event.type === "turn.error"), "续跑缺少错误终态");
    assert.deepEqual(harness.transportRequirements, ["required"]);
    assert.equal(harness.followUpInput, null);
    const error = harness.db.conversationEvents.listByThread(THREAD_ID).find(event => event.type === "turn.error")!;
    assert.equal((error.payload as { code?: string }).code, "KNOWLEDGE_TOOL_TRANSPORT_UNAVAILABLE");
  } finally { harness.cleanup(); }
});

test("普通 Codex 审批续跑缺少知识工具绑定时自动重建并继续", async () => {
  const harness = setupApprovalFollowUpHarness({ adoptedSpecifications: true, staleDynamicBinding: true });
  try {
    await handleApprovalsRespond(harness.ctx, {
      t: "api.req", id: "req-approval-stale", method: "approvals.respond", path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-stale", decision: "accept" },
    } as ApiRequestMessage);
    await waitFor(() => harness.followUpAttempts === 2, "续跑未完成自动重建重试");
    assert.equal(harness.bindingResets, 1);
    assert.equal(harness.sent.some(message => message.t === "conversation.event" && message.event.type === "system.notice"), false);
    harness.completeFollowUp();
    await waitFor(() => harness.db.turns.get(harness.followUpTurnId!)?.status === "completed", "自动重建后的续跑未完成");
  } finally { harness.cleanup(); }
});

for (const rotation of ["reject", "throw"] as const) {
  test(`普通 Codex 审批续跑自动重建${rotation === "reject" ? "不可用" : "抛错"}时回退新建会话`, async () => {
    const harness = setupApprovalFollowUpHarness({ adoptedSpecifications: true, staleDynamicBinding: true, bindingRotation: rotation });
    try {
      await handleApprovalsRespond(harness.ctx, {
        t: "api.req", id: `req-approval-stale-${rotation}`, method: "approvals.respond", path: "/approvals/respond",
        body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: `approval-stale-${rotation}`, decision: "accept" },
      } as ApiRequestMessage);
      await waitFor(() => harness.followUpTurnId !== null && harness.db.turns.get(harness.followUpTurnId)?.status === "error", "自动重建失败缺少错误终态");
      assert.equal(harness.followUpAttempts, 1);
      assert.equal(harness.bindingResets, 1);
      const error = harness.db.conversationEvents.listByThread(THREAD_ID).find(event => event.type === "turn.error")!;
      const payload = error.payload as { code?: string; error?: string; preserveBinding?: boolean };
      assert.equal(payload.code, "KNOWLEDGE_TOOLS_REQUIRE_NEW_SESSION");
      assert.match(payload.error ?? "", /自动重建引擎会话失败/u);
      assert.equal(payload.preserveBinding, true);
      assert.equal(harness.db.conversationEvents.listByThread(THREAD_ID).some(event => event.type === "system.notice"), false);
    } finally { harness.cleanup(); }
  });
}

test("普通 Codex 审批续跑重建成功后停止，不再第二次派发", async () => {
  const harness = setupApprovalFollowUpHarness({ adoptedSpecifications: true, staleDynamicBinding: true, stopDuringRotation: true });
  try {
    await handleApprovalsRespond(harness.ctx, {
      t: "api.req", id: "req-approval-stale-stop", method: "approvals.respond", path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-stale-stop", decision: "accept" },
    } as ApiRequestMessage);
    await waitFor(() => harness.followUpAttempts === 1 && harness.db.turns.get(harness.followUpTurnId!)?.status === "error", "停止后仍发生第二次派发");
    assert.equal(harness.followUpAttempts, 1);
    assert.equal(harness.bindingResets, 1);
  } finally { harness.cleanup(); }
});

test("Codex 审批重建后规格事件使用运行态，provider 回调无须数据库许可", async t => {
  const harness = setupApprovalFollowUpHarness({ adoptedSpecifications: true, staleDynamicBinding: true, emitFollowUpEvent: true });
  let permitted = false;
  harness.ctx.withDatabase = async (_requestId, operation) => {
    permitted = true;
    try { return operation(); }
    finally { permitted = false; }
  };
  harness.ctx.getActiveThreadTurn = ({ includeDb }) => {
    assert.equal(includeDb, false);
    return harness.followUpTurnId ? { turnId: harness.followUpTurnId, startedAt: 1 } : null;
  };
  const getTurn = harness.db.turns.get.bind(harness.db.turns);
  t.mock.method(harness.db.turns, "get", (turnId: TurnId) => {
    if (!permitted) throw new Error("CLIENT_DB_LEGACY_ACCESS_REQUIRED");
    return getTurn(turnId);
  });
  try {
    await handleApprovalsRespond(harness.ctx, {
      t: "api.req", id: "req-approval-writer-specs", method: "approvals.respond", path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-writer-specs", decision: "accept" },
    });
    await waitFor(() => harness.db.conversationEvents.listByThread(THREAD_ID).some(event => event.type === "item.tool.started"), "未收到续跑的工具事件");
    harness.completeFollowUp();
    const turnId = harness.followUpTurnId!;
    await waitForOrdinaryTurnExecution(harness.ctx.sessions, { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, turnId });
    assert.equal(getTurn(turnId)?.status, "completed");
    assert.equal(harness.bindingResets, 1);
  } finally { harness.cleanup(); }
});

test("普通 Codex 审批续跑自动重试仍不兼容时只旋转一次并回退新建会话", async () => {
  const harness = setupApprovalFollowUpHarness({ adoptedSpecifications: true, staleDynamicBinding: true, retryBindingMismatch: true });
  try {
    await handleApprovalsRespond(harness.ctx, {
      t: "api.req", id: "req-approval-stale-retry", method: "approvals.respond", path: "/approvals/respond",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: "approval-stale-retry", decision: "accept" },
    } as ApiRequestMessage);
    await waitFor(() => harness.followUpAttempts === 2 && harness.db.turns.get(harness.followUpTurnId!)?.status === "error", "重试不兼容缺少错误终态");
    assert.equal(harness.bindingResets, 1);
    const error = harness.db.conversationEvents.listByThread(THREAD_ID).find(event => event.type === "turn.error")!;
    const payload = error.payload as { code?: string; error?: string; preserveBinding?: boolean };
    assert.equal(payload.code, "KNOWLEDGE_TOOLS_REQUIRE_NEW_SESSION");
    assert.match(payload.error ?? "", /自动重建引擎会话失败/u);
    assert.equal(payload.preserveBinding, true);
    assert.equal(harness.db.conversationEvents.listByThread(THREAD_ID).some(event => event.type === "system.notice"), false);
  } finally { harness.cleanup(); }
});

test("交互固定日志失败保留falsy业务原值且不发送第二条响应", async t => {
  const harness = setupApprovalFollowUpHarness(), writerFailure = { reason: "writer-failed" };
  try {
    (harness.ctx.sessions as any).getOrCreate = () => ({ async respondUserInput() { throw undefined; } });
    let writerWorkspace: WorkspaceId | null = null;
    t.mock.method(harness.db, "writeWorkspaceLog", (workspaceId) => { writerWorkspace = workspaceId; throw writerFailure; });
    await assert.rejects(handleUserInputRespond(harness.ctx, { t: "api.req", id: "input-log-failure", method: "userInput.respond", path: "/test",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: 7, answers: {} } }), error => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors, [undefined, writerFailure]);
        return true;
      });
    assert.equal(writerWorkspace, WORKSPACE_ID);
    assert.equal(harness.sent.filter(message => message.t === "api.res").length, 0);
  } finally { harness.cleanup(); }
});

test("交互日志描述不调用未知getter或toString且投递再失败保留业务原对象", async t => {
  const harness = setupApprovalFollowUpHarness(), deliveryFailure = new Error("delivery-failed");
  let getterReads = 0;
  const business = Object.create(null, { message: { get() { getterReads += 1; throw new Error("must not read"); } },
    toString: { get() { getterReads += 1; throw new Error("must not convert"); } } });
  try {
    (harness.ctx.sessions as any).getOrCreate = () => ({ async respondUserInput() { throw business; } });
    const logs: unknown[] = [];
    t.mock.method(harness.db, "writeWorkspaceLog", (_workspaceId, entry) => { logs.push(entry); });
    harness.ctx.send = () => { throw deliveryFailure; };
    await assert.rejects(handleUserInputRespond(harness.ctx, { t: "api.req", id: "input-delivery-failure", method: "userInput.respond", path: "/test",
      body: { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, requestId: 7, answers: {} } }), error => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors, [business, deliveryFailure]);
        return true;
      });
    assert.equal(getterReads, 0);
    assert.equal(logs.length, 1);
  } finally { harness.cleanup(); }
});
