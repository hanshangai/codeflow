import assert from "node:assert/strict";
import test from "node:test";
import { selectRoleAttemptMessages, buildSuperAgentLaunchContext, filterSuperAgentRoleDetails, hasPendingSuperAgentInteraction, resolveSuperAgentFailures, resolveSuperAgentSessionStatus, shouldCollapseSuperAgentFloat, SUPER_AGENT_START_CONFIRMATION } from "../src/features/composer/super-agent-float.ts";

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

test("Super Agent 只将精确确认语转换为完整会话启动上下文", () => {
  assert.equal(SUPER_AGENT_START_CONFIRMATION, "确认启动 Super Agent");
  const conversation = { items: [
    { kind: "message", role: "user", text: "帮我实现导出功能" },
    { kind: "message", role: "assistant", text: "导出范围是全部数据还是筛选结果？" },
    { kind: "message", role: "user", text: "仅导出当前筛选结果，需支持 CSV" },
    { kind: "message", role: "assistant", text: "验收包括权限校验和空结果处理。" },
  ] };
  assert.deepEqual(buildSuperAgentLaunchContext(conversation as never), {
    goal: "帮我实现导出功能",
    context: "用户：帮我实现导出功能\n助手：导出范围是全部数据还是筛选结果？\n用户：仅导出当前筛选结果，需支持 CSV\n助手：验收包括权限校验和空结果处理。",
  });
  assert.equal(buildSuperAgentLaunchContext({ items: [] } as never), null);
});

test("同一会话再次启动时交接新目标，来源已删除仍能识别新需求", () => {
  const original = { kind: "message", role: "user", text: "旧需求", turnId: "original-turn", createdAt: 10 };
  const background = { kind: "message", role: "assistant", text: "之前的设计约束。", createdAt: 11 };
  const next = { kind: "message", role: "user", text: "新需求", turnId: "next-turn", createdAt: 21 };
  const reply = { kind: "message", role: "assistant", text: "新需求的验收条件。", createdAt: 22 };
  const previousTask = { sourceTurnId: "original-turn", createdAt: 20 };
  assert.equal(buildSuperAgentLaunchContext({ items: [original, background, next] } as never, previousTask), null);
  assert.equal(buildSuperAgentLaunchContext({ items: [original, background, next, reply] } as never, previousTask)?.goal, "新需求");
  assert.deepEqual(buildSuperAgentLaunchContext({ items: [background, next, reply] } as never, previousTask), {
    goal: "新需求",
    context: "助手：之前的设计约束。\n用户：新需求\n助手：新需求的验收条件。",
  });
});

test("主会话只显示工作流执行和人工等待状态", () => {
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
