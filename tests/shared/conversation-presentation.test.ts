import assert from "node:assert/strict";
import test from "node:test";
import * as shared from "../../packages/shared/src/index.ts";

test("正文流复用长历史数组，仍清理实时及恢复出的空推理占位", () => {
  const state = shared.createConversationState("thread" as shared.ThreadId);
  let seq = 0;
  const apply = (target: typeof state, type: string, payload: object) => shared.applyEngineEventToConversation(target,
    { schema: 1, seq: ++seq, ts: seq, workspaceId: "workspace", threadId: "thread", engine: "codex", type, payload } as shared.ConversationEventEnvelope);
  for (let index = 0; index < 2000; index++) {
    state.items.push({ kind: "message", id: `history-${index}` as shared.ItemId, role: "user", text: "历史" });
  }
  apply(state, "item.agentMessage.started", { itemId: "answer", turnId: "turn" });
  apply(state, "item.agentMessage.delta", { itemId: "answer", turnId: "turn", delta: "a" });
  const history = state.items;
  for (let index = 0; index < 100; index++) apply(state, "item.agentMessage.delta", { itemId: "answer", turnId: "turn", delta: "b" });
  assert.equal(state.items, history, "无占位的正文增量不应重新过滤完整历史");
  apply(state, "item.reasoning.started", { itemId: "empty" });
  apply(state, "item.reasoning.started", { itemId: "filled" });
  apply(state, "item.reasoning.summaryDelta", { itemId: "filled", delta: "有内容" });
  const restored = shared.restoreConversationState(shared.snapshotConversationState(state), [...state.items]);
  for (const target of [state, restored]) {
    apply(target, "item.agentMessage.delta", { itemId: "answer", turnId: "turn", delta: "c" });
    assert.equal(target._indexById.has("empty"), false);
    assert.ok(target.items.some(item => item.id === "filled"));
    assert.equal(target.items.some(item => item.id === "empty"), false);
  }
  apply(state, "item.reasoning.delta", { itemId: "reopened", delta: "" });
  apply(state, "item.agentMessage.delta", { itemId: "answer", turnId: "turn", delta: "d" });
  assert.equal(state._indexById.has("reopened"), true);
  apply(state, "item.reasoning.started", { itemId: "reopened" });
  apply(state, "item.agentMessage.delta", { itemId: "answer", turnId: "turn", delta: "e" });
  assert.equal(state._indexById.has("reopened"), false, "同一个条目重新变为占位时应使已核对结果失效");
});

test("工具输入已有展示正文时跳过大段输出解析，仍保留缺省字段的来源优先级", t => {
  const output = JSON.stringify({ command: "cat output.ts", review: "输出审查", padding: "x".repeat(128 * 1024) });
  const parse = JSON.parse;
  let outputParses = 0;
  t.mock.method(JSON, "parse", (text: string) => {
    if (text === output) outputParses++;
    return parse(text);
  });
  const tool = (toolType: string, detail: string): shared.ConversationTool => ({
    kind: "tool", id: "tool" as shared.ItemId, toolType, title: toolType, status: "completed", detail, output,
  });
  const command = shared.prepareConversationItemsForDisplay([tool("commandExecution", '{"command":"cat input.ts"}')])[0];
  assert.equal(command?.kind === "explore" && command.entries[0]?.label, "input.ts");
  const review = shared.prepareConversationItemsForDisplay([tool("exitedReviewMode", '{"review":"输入审查"}')])[0];
  assert.equal(review?.kind === "review" && review.text, "输入审查");
  assert.equal(outputParses, 0);
  const fallback = shared.prepareConversationItemsForDisplay([tool("commandExecution", '{"args":{"command":"cat nested.ts"}}')])[0];
  assert.equal(fallback?.kind === "explore" && fallback.entries[0]?.label, "output.ts");
  assert.equal(outputParses, 1);
});

test("会话展示快照隔离过程正文，保留正文和单条过程入口", () => {
  assert.equal(typeof shared.buildThreadPresentation, "function");
  const state = shared.createConversationState("thread" as shared.ThreadId);
  state.items.push(
    { kind: "message", id: "user" as shared.ItemId, role: "user", text: "查看项目", format: "plain" },
    { kind: "reasoning", id: "reasoning" as shared.ItemId, content: "secret-detail-".repeat(100) },
    { kind: "message", id: "assistant" as shared.ItemId, role: "assistant", text: "正在检查", format: "plain" },
  );
  const result = shared.buildThreadPresentation(state, 12);
  assert.deepEqual(result.items.map(item => item.kind), ["message", "process", "message"]);
  const process = result.items[1] as shared.ConversationProcess;
  assert.equal(process.id, "process:reasoning");
  assert.equal(process.itemCount, 1);
  assert.ok(process.preview.length <= 160);
  assert.ok(!JSON.stringify(result).includes("secret-detail-".repeat(20)));
  assert.equal((result.items[2] as shared.ConversationMessage).text, "正在检查");
});

test("过程分组复用工具展示规则，任务清单和审批不折叠", () => {
  const state = shared.createConversationState("thread" as shared.ThreadId);
  state.items.push(
    { kind: "tool", id: "read1" as shared.ItemId, toolType: "Read", title: "Read", detail: '{"path":"src/a.ts"}', status: "completed" },
    { kind: "tool", id: "read2" as shared.ItemId, toolType: "Read", title: "Read", detail: '{"path":"src/b.ts"}', status: "completed" },
    { kind: "tool", id: "plan" as shared.ItemId, toolType: "update_plan", title: "plan", detail: "任务清单", status: "completed" },
    { kind: "approvalRequest", id: "approval" as shared.ItemId, requestId: "request" as any, state: "pending" } as shared.ConversationApprovalRequest,
  );
  const result = shared.buildThreadPresentation(state, 20);
  assert.deepEqual(result.items.map(item => item.kind), ["process", "tool", "approvalRequest"]);
  const process = result.items[0] as shared.ConversationProcess;
  assert.equal(process.id, "process:read1");
  assert.equal(process.itemCount, 1);
  assert.deepEqual(process.statusCounts, { done: 1, running: 0, warning: 0, failed: 0 });
});

test("过程版本通知不携带推理和工具正文，任务状态事件保持直接可见", () => {
  const event = { schema: 1, seq: 27, ts: 1, workspaceId: "workspace", threadId: "thread", engine: "codex",
    type: "item.reasoning.delta", payload: { itemId: "reasoning", delta: "private reasoning" } } as shared.ConversationEventEnvelope;
  assert.deepEqual(shared.toConversationDisplayMessage(event), { t: "conversation.changed", workspaceId: "workspace", threadId: "thread", version: 27 });
  const terminal = { ...event, type: "turn.completed", payload: { turnId: "turn" } } as shared.ConversationEventEnvelope;
  assert.deepEqual(shared.toConversationDisplayMessage(terminal), { t: "conversation.event", event: terminal });
});

test("工具完成通知保留资源刷新信号并剥离输出和diff正文", () => {
  const event = { schema: 1, seq: 28, ts: 1, workspaceId: "workspace", threadId: "thread", engine: "codex",
    type: "item.tool.completed", payload: { itemId: "tool", toolName: "Write", status: "completed", output: "private output",
      changes: [{ path: "a.ts", diff: "private diff" }] } } as shared.ConversationEventEnvelope;
  assert.deepEqual(shared.toConversationDisplayMessage(event), { t: "conversation.changed", workspaceId: "workspace", threadId: "thread", version: 28,
    toolCompleted: { seq: 28, toolName: "Write", hasFileChanges: true, managedServicesChanged: false } });
  assert.ok(!JSON.stringify(shared.toConversationDisplayMessage(event)).includes("private"));
});

test("Claude 进程工具的文本结果仍通知面板刷新，并省略结果正文", () => {
  for (const toolName of ["mcp__codeflow__manageBackgroundService", "mcp__aidt_runtime__aidt_runtime_manageBackgroundService"]) {
    const event = { schema: 1, seq: 29, ts: 1, workspaceId: "workspace", threadId: "thread", engine: "claude",
      type: "item.tool.completed", payload: { itemId: "tool", toolName, status: "completed",
        output: '{"ok":true,"output":{"serviceId":"demo","action":"ensure","status":"ready"}}' } } as shared.ConversationEventEnvelope;
    assert.deepEqual(shared.toConversationDisplayMessage(event), {
      t: "conversation.changed", workspaceId: "workspace", threadId: "thread", version: 29,
      toolCompleted: { seq: 29, toolName, hasFileChanges: false, managedServicesChanged: true },
    });
  }
});

test("没有toolName的任务清单状态仍独立直达", () => {
  const event = { schema: 1, seq: 29, ts: 1, workspaceId: "workspace", threadId: "thread", engine: "codex",
    type: "item.tool.inputUpdated", payload: { itemId: "plan", todolistItems: [{ step: "检查", status: "in_progress" }] } } as shared.ConversationEventEnvelope;
  assert.deepEqual(shared.toConversationDisplayMessage(event), { t: "conversation.event", event });
});
