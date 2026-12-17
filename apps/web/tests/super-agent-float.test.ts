import assert from "node:assert/strict";
import test from "node:test";
import { applyEngineEventToConversation, createConversationState } from "@codeflowai/shared";
import { roleAvatarShortName } from "../src/shared/roleAvatar.ts";
import { resolveSuperAgentReport, selectRoleAttemptMessages, buildSuperAgentLaunchContext, resolveSuperAgentStartPrompt, filterSuperAgentRoleDetails, hasPendingSuperAgentInteraction, resolveSuperAgentFailures, resolveSuperAgentSessionStatus, shouldCollapseSuperAgentFloat, SUPER_AGENT_START_CONFIRMATION } from "../src/features/composer/super-agent-float.ts";

const pendingAsyncQuestion = { id: "question", kind: "userInputRequest", state: "pending", delivery: "async" } as never;
const pendingApproval = { id: "approval", kind: "approvalRequest", state: "pending" } as never;

test("Super Agent 浮窗在待补充输入或待确认时折叠，其余状态保持展示", () => {
  assert.equal(shouldCollapseSuperAgentFloat(0, { items: [pendingAsyncQuestion] } as never), false, "没有角色时不展示入口");
  assert.equal(shouldCollapseSuperAgentFloat(3, null), false);
  assert.equal(shouldCollapseSuperAgentFloat(3, { items: [] } as never), false);
  assert.equal(shouldCollapseSuperAgentFloat(3, { items: [pendingAsyncQuestion] } as never), true, "异步待补充输入应让浮窗折叠");
  assert.equal(shouldCollapseSuperAgentFloat(3, { items: [{ id: "done", kind: "userInputRequest", state: "completed", delivery: "async" }] } as never), false);
  assert.equal(shouldCollapseSuperAgentFloat(3, { items: [pendingApproval] } as never), false, "非运行回合的同步审批不算待办");
  assert.equal(shouldCollapseSuperAgentFloat(3, { runningTurnId: "turn", items: [pendingApproval] } as never), true, "运行回合内的待确认应让浮窗折叠");
  assert.equal(hasPendingSuperAgentInteraction({ items: [pendingAsyncQuestion] } as never), true);
  assert.equal(hasPendingSuperAgentInteraction({ items: [] } as never), false);
});

test("旧会话中首次启动使用本次澄清的首条需求和后续补充", () => {
  assert.equal(SUPER_AGENT_START_CONFIRMATION, "确认启动 Super Agent");
  const conversation = createConversationState("thread" as never);
  const messages = [
    { text: "删除当前工作区的项目文件", role: "user", turnId: "old" },
    { text: "旧任务已结束。", role: "assistant", turnId: "old" },
    { text: "创建一个 Node.js 登录演示", role: "user", turnId: "start", superAgentWorkflowId: "dev" },
    { text: "是否需要界面？", role: "assistant", turnId: "start" },
    { text: "仅提供登录接口。", role: "user", turnId: "follow-up", superAgentWorkflowId: "dev" },
    { text: "旧任务的迟到回复。", role: "assistant", turnId: "old" },
    { text: "只验收登录接口。", role: "assistant", turnId: "follow-up" },
  ];
  messages.forEach((message, index) => {
    const itemId = `item-${index}`;
    applyEngineEventToConversation(conversation, {
      threadId: "thread", ts: index + 1,
      ...(message.role === "user"
        ? { type: "item.userMessage.created", payload: { itemId, turnId: message.turnId, text: message.text, superAgentWorkflowId: message.superAgentWorkflowId } }
        : { type: "item.agentMessage.completed", payload: { itemId, turnId: message.turnId, text: message.text, revision: 1 } }),
    } as never);
  });
  assert.deepEqual(buildSuperAgentLaunchContext(conversation, "dev"), {
    goal: "创建一个 Node.js 登录演示",
    context: "用户：创建一个 Node.js 登录演示\n助手：是否需要界面？\n用户：仅提供登录接口。\n助手：只验收登录接口。",
  });
  assert.equal(buildSuperAgentLaunchContext({ ...conversation, items: conversation.items.slice(0, -1) }, "dev"), null);
  assert.equal(buildSuperAgentLaunchContext(conversation, "other-workflow"), null);
  assert.equal(buildSuperAgentLaunchContext({ ...conversation, items: conversation.items.slice(0, 2) }, "dev"), null);
});

test("只从当前澄清回合最后一条已完成回复提取启动入口", () => {
  const user = { id: "user", kind: "message", role: "user", text: "分析项目", turnId: "turn", superAgentWorkflowId: "dev" };
  const reply = { id: "reply", kind: "message", role: "assistant", turnId: "turn", streamState: "completed",
    text: "已确认范围。\n\n请在主会话发送「确认启动 Super Agent」，由系统启动团队协作。" };
  const resolve = (...items: unknown[]) => resolveSuperAgentStartPrompt({ items } as never, "dev");
  assert.deepEqual(resolve(user, reply), { itemId: "reply", turnId: "turn", summary: "已确认范围。" });
  assert.equal(resolve(user, { ...reply, streamState: "streaming" }), null);
  assert.equal(resolve(user, { ...reply, phase: "commentary" }), null);
  assert.equal(resolve(user, { ...reply, text: reply.text + "\n还有一个问题。" }), null);
  assert.equal(resolve(user, reply, { ...reply, id: "follow-up", text: "还需要哪些约束？" }), null);
  assert.equal(resolve(user, reply, { ...user, id: "later", turnId: "next" }), null);
  assert.equal(resolve(user, { ...reply, turnId: "old" }), null);
  assert.equal(resolve(user, { ...reply, actor: { roleId: "role" } }), null);
});

test("同一会话再次启动只交接新需求，旧来源已删除时仍能划出边界", () => {
  const original = { kind: "message", role: "user", text: "旧需求", turnId: "original-turn", createdAt: 10, superAgentWorkflowId: "dev" };
  const oldClarification = { kind: "message", role: "assistant", text: "之前的设计约束。", createdAt: 11 };
  const next = { kind: "message", role: "user", text: "新需求", turnId: "next-turn", createdAt: 21, superAgentWorkflowId: "dev" };
  const reply = { kind: "message", role: "assistant", text: "新需求的验收条件。", turnId: "next-turn", createdAt: 22 };
  const previousTask = { sourceTurnId: "original-turn", createdAt: 20 };
  assert.equal(buildSuperAgentLaunchContext({ items: [original, oldClarification, next] } as never, "dev", previousTask), null);
  const expected = { goal: "新需求", context: "用户：新需求\n助手：新需求的验收条件。" };
  assert.deepEqual(buildSuperAgentLaunchContext({ items: [original, oldClarification, next, reply] } as never, "dev", previousTask), expected);
  assert.deepEqual(buildSuperAgentLaunchContext({ items: [oldClarification, next, reply] } as never, "dev", previousTask), expected);
});

test("主会话只显示团队协作执行和人工等待状态", () => {
  const view = { task: { state: "linked", title: "需求开发", updatedAt: 20 }, status: "running", todos: [], updates: [{ text: "开发角色：阶段完成" }] };
  assert.deepEqual(resolveSuperAgentSessionStatus({ tasks: [view] } as never), { kind: "running", summary: "开发角色：阶段完成" });
  assert.deepEqual(resolveSuperAgentSessionStatus({ tasks: [{ ...view, status: "waiting-approval", todos: [{ label: "请确认变更范围" }] }] } as never), { kind: "waiting", summary: "请确认变更范围" });
  assert.equal(resolveSuperAgentSessionStatus({ tasks: [{ ...view, status: "paused" }] } as never), null);
  assert.equal(resolveSuperAgentSessionStatus({ tasks: [{ ...view, status: "completed" }] } as never), null);
});

test("失败反馈保留节点原因，按角色隔离，重试时移除旧错误", () => {
  const view = {
    task: { title: "需求开发", workflow: { nodes: [
      { id: "analysis", type: "role", roleId: "analyst" },
      { id: "dev", type: "role", roleId: "developer" },
    ] } },
    status: "failed",
    stages: [
      { nodeId: "analysis", label: "需求分析师", status: "failed", error: "模型请求超时" },
      { nodeId: "dev", label: "开发工程师", status: "cancelled", error: "用户取消" },
    ],
    artifacts: [], updates: [], checks: [],
  };
  const failures = [{ nodeId: "analysis", label: "需求分析师", reason: "模型请求超时" }];
  assert.deepEqual(resolveSuperAgentFailures(view as never), failures);
  assert.deepEqual(resolveSuperAgentFailures(view as never, "analyst"), failures);
  assert.deepEqual(resolveSuperAgentFailures(view as never, "developer"), []);
  assert.deepEqual(resolveSuperAgentFailures({ ...view, status: "running", stages: [
    { ...view.stages[0], status: "running" },
  ] } as never), []);
  assert.equal(resolveSuperAgentFailures({ ...view, stages: [
    { ...view.stages[0], error: null },
  ] } as never)[0]?.reason, "未记录失败原因");
});

test("主会话显示流程级失败原因，角色详情只保留节点归属的错误", () => {
  const view = {
    task: { title: "需求开发", workflow: { nodes: [{ id: "analysis", type: "role", roleId: "analyst" }] } },
    status: "failed", stages: [], artifacts: [], checks: [], updates: [
      { id: "start", text: "流程启动", nodeId: null },
      { id: "failure", text: "需求开发：后台续跑失败", nodeId: null, error: "后台续跑失败" },
      { id: "node-failure", text: "节点曾失败", nodeId: "analysis", error: "节点曾失败" },
    ],
  };
  assert.deepEqual(resolveSuperAgentFailures(view as never), [{ nodeId: null, label: "需求开发", reason: "后台续跑失败" }]);
  assert.deepEqual(resolveSuperAgentFailures(view as never, "analyst"), []);
  assert.deepEqual(filterSuperAgentRoleDetails(view as never, "analyst").updates.map(update => update.id), ["start", "node-failure"]);
});

test("角色详情只保留该角色的阶段、成果、验证和节点记录", () => {
  const view = {
    task: { workflow: { nodes: [
      { id: "analysis", type: "role", roleId: "analyst" },
      { id: "development", type: "role", roleId: "developer" },
    ] } },
    stages: [{ nodeId: "analysis" }, { nodeId: "development" }],
    artifacts: [{ id: "a", nodeId: "analysis" }, { id: "d", nodeId: "development" }],
    updates: [{ id: "u0", text: "流程启动" }, { id: "u1", nodeId: "analysis", text: "需求已澄清" }, { id: "u2", nodeId: "development", text: "实现完成" }],
    checks: [{ nodeId: "analysis" }, { nodeId: "development" }],
  };
  assert.deepEqual(filterSuperAgentRoleDetails(view as never, "analyst"), {
    stages: [{ nodeId: "analysis" }], artifacts: [{ id: "a", nodeId: "analysis" }],
    updates: [{ id: "u0", text: "流程启动" }, { id: "u1", nodeId: "analysis", text: "需求已澄清" }],
    checks: [{ nodeId: "analysis" }],
  });
});


test("主会话汇报只展示当前轮的过程和产物，旧快照不会挡住新的汇报", () => {
  const artifact = { id: "file-new", title: "需求分析 v2", version: 2, summary: "最新需求" };
  const attempt = { id: "new", number: 2, startedAt: 10, threadId: "child", turnIds: ["turn-new"] };
  const stage = { nodeId: "req", status: "running", attempt };
  const snapshot = { tasks: [{ task: { instanceId: "run" }, stages: [stage], artifacts: [
    { ...artifact, id: "file-old", nodeId: "req", attemptId: "old" },
    { ...artifact, nodeId: "req", attemptId: "new" },
    { ...artifact, id: "updated", title: "需求分析 v3", version: 3, nodeId: "req", attemptId: "new" },
    { ...artifact, id: "other-node", nodeId: "dev", attemptId: "new" },
  ] }] } as never;
  const message = { id: "item_orch_report_new", actor: { workflowReport: {
    instanceId: "run", nodeId: "req", nodeLabel: "需求分析", attemptId: "new", attemptNo: 2, artifact,
  } } } as never;
  const result = resolveSuperAgentReport(message, snapshot);
  assert.equal(result?.stage?.attempt, attempt);
  assert.deepEqual(result?.artifacts.map(item => item.id), ["updated"]);
  assert.equal(resolveSuperAgentReport({ id: "item_orch_report_old", actor: {} } as never, snapshot)?.superseded, true);
  assert.equal(resolveSuperAgentReport({ id: "item_orch_report_future", actor: { workflowReport: {
    instanceId: "run", nodeId: "req", nodeLabel: "需求分析", attemptId: "future", attemptNo: 3,
  } } } as never, snapshot)?.superseded, false);
  assert.deepEqual(resolveSuperAgentReport(message, undefined)?.artifacts, [artifact]);
  const withoutAttempt = (status: string) => ({ tasks: [{ task: { instanceId: "run" },
    stages: [{ nodeId: "req", status, attemptNo: 2 }], artifacts: [],
  }] }) as never;
  assert.equal(resolveSuperAgentReport(message, withoutAttempt("pending"))?.superseded, true);
  assert.equal(resolveSuperAgentReport(message, withoutAttempt("cancelled"))?.stage?.status, "cancelled");
  assert.equal(resolveSuperAgentReport(message, withoutAttempt("waiting-feedback"))?.stage?.status, "waiting-feedback");
});

test("返工复用线程时只显示最新一轮的对话与过程", () => {
  const items = [
    { id: "old-input", kind: "message", role: "user", turnId: "old" },
    { id: "old-process", kind: "process" },
    { id: "new-input", kind: "message", role: "user", turnId: "new-1" },
    { id: "new-process", kind: "process" },
    { id: "new-followup", kind: "message", role: "user", turnId: "new-2" },
    { id: "new-reply", kind: "message", role: "assistant", turnId: "new-2" },
    { id: "other-input", kind: "message", role: "user", turnId: "other" },
    { id: "other-process", kind: "process" },
  ] as never;
  assert.deepEqual(selectRoleAttemptMessages(items, ["new-1", "new-2"]).map(item => item.id), [
    "new-input", "new-process", "new-followup", "new-reply",
  ]);
  assert.deepEqual(selectRoleAttemptMessages(items, ["pending"]), []);
  const tail = (items as Array<{ id: string }>).slice(5);
  assert.deepEqual(selectRoleAttemptMessages(tail as never, ["new-2"]).map(item => item.id), ["new-reply"]);
});


test("内置评审与测试专家保留头像英文简称", () => {
  assert.equal(roleAvatarShortName("评审专家"), "Review");
  assert.equal(roleAvatarShortName("测试专家"), "E2E");
  assert.equal(roleAvatarShortName("role.dev-review", "role.dev-review"), "Review");
  assert.equal(roleAvatarShortName("role.e2e", "role.e2e"), "E2E");
});
