import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ConversationItem, ManagedServiceSnapshot } from "@codeflowai/shared";
import { buildExecutionProcess } from "../src/features/chat/executionProcessPresentation";

test("运行中的回合将工具步骤按条目身份映射到时间线且不重复", () => {
  const items = [
    { kind: "tool", id: "tool-1", title: "读取文件", toolType: "read", status: "started" },
    { kind: "tool", id: "tool-1", title: "读取文件", toolType: "read", status: "completed", durationMs: 1200 },
  ] as ConversationItem[];

  const process = buildExecutionProcess(items, [], true, 5000);

  assert.equal(process.summary, "AI 正在处理");
  assert.equal(process.status, "running");
  assert.deepEqual(process.steps.map(step => [step.id, step.label, step.status]), [
    ["tool-1", "读取文件", "completed"],
  ]);
});

test("进程时间线包含启动、运行和失败退出信息，不包含命令输入", () => {
  const service = {
    serviceId: "build-task",
    displayName: "构建任务",
    status: "exited",
    startedAt: 1000,
    exitedAt: 7000,
    exitCode: 2,
    exitSignal: null,
    startupFailure: null,
    progress: null,
    stopDispatched: false,
    readySummary: null,
    command: "private command arguments",
  } as unknown as ManagedServiceSnapshot;

  const process = buildExecutionProcess([], [service], true, 9000);

  assert.equal(process.status, "failed");
  assert.equal(process.summary, "构建任务失败 · 耗时 6 秒 · 运行失败 · 退出码 2");
  assert.deepEqual(process.steps.map(step => [step.label, step.detail, step.status]), [
    ["构建任务", "耗时 6 秒 · 运行失败 · 退出码 2", "failed"],
  ]);
  assert.equal(JSON.stringify(process).includes("private command arguments"), false);
});

test("回合错误自动标为失败，回合结束保留完成摘要", () => {
  const failed = buildExecutionProcess([
    { kind: "systemMessage", id: "error-1", type: "error", code: "TURN_FAILED", text: "敏感错误原文" },
  ] as ConversationItem[], [], false, 1000);
  const completed = buildExecutionProcess([
    { kind: "tool", id: "tool-2", title: "验证", toolType: "command", status: "completed", durationMs: 400 },
  ] as ConversationItem[], [], false, 1000);

  assert.equal(failed.status, "failed");
  assert.equal(failed.summary, "执行失败 · TURN_FAILED");
  assert.equal(JSON.stringify(failed).includes("敏感错误原文"), false);
  assert.equal(completed.status, "completed");
  assert.equal(completed.summary, "执行完成");
});

test("只展示最近用户回合，历史错误不会覆盖后续完成状态", () => {
  const process = buildExecutionProcess([
    { kind: "message", id: "user-1", role: "user", text: "旧任务" },
    { kind: "systemMessage", id: "error-old", type: "error", code: "OLD_FAILURE", text: "旧错误" },
    { kind: "message", id: "user-2", role: "user", text: "新任务" },
    { kind: "tool", id: "tool-new", title: "运行", toolType: "commandExecution", status: "completed" },
  ] as ConversationItem[], [], false, 1000);

  assert.equal(process.status, "completed");
  assert.equal(process.summary, "执行完成");
  assert.deepEqual(process.steps.map(step => step.id), ["tool-new"]);
});

test("手动中断保留明确的停止状态", () => {
  const process = buildExecutionProcess([
    { kind: "message", id: "user-1", role: "user", text: "停止任务" },
    { kind: "systemMessage", id: "stopped-1", type: "warning", code: "turn_interrupted", text: "已停止" },
  ] as ConversationItem[], [], false, 1000);

  assert.equal(process.status, "stopped");
  assert.equal(process.summary, "执行已停止");
});

test("缺少完成收尾的工具步骤显示异常终态", () => {
  const process = buildExecutionProcess([
    { kind: "message", id: "user-1", role: "user", text: "执行任务" },
    { kind: "tool", id: "tool-open", title: "运行", toolType: "commandExecution", status: "incomplete" },
  ] as ConversationItem[], [], false, 1000);

  assert.equal(process.steps[0]?.status, "failed");
  assert.equal(process.steps[0]?.detail, "未正常结束");
});

test("异步提问不会把仍在运行的回合误报为等待", () => {
  const process = buildExecutionProcess([
    { kind: "message", id: "user-1", role: "user", text: "执行任务" },
    { kind: "userInputRequest", id: "question-1", delivery: "async", requestId: "1", header: "补充信息", prompt: "", questions: [], state: "pending" },
  ] as ConversationItem[], [], true, 1000);

  assert.equal(process.status, "running");
  assert.deepEqual(process.steps, []);
});

test("新回合不继承旧回合已退出进程的失败状态", () => {
  const oldFailure = {
    serviceId: "old-task",
    displayName: "旧任务",
    status: "exited",
    startedAt: 100,
    exitedAt: 150,
    exitCode: 1,
    exitSignal: null,
    startupFailure: null,
    progress: null,
    stopDispatched: false,
    readySummary: null,
  } as unknown as ManagedServiceSnapshot;
  const process = buildExecutionProcess([
    { kind: "message", id: "user-new", role: "user", text: "新任务", createdAt: 200 },
  ] as ConversationItem[], [oldFailure], true, 300);

  assert.equal(process.status, "running");
  assert.equal(process.summary, "AI 正在处理");
  assert.deepEqual(process.steps, []);
});

test("执行摘要条按内容收缩，并为右侧 Super Agent 头像预留安全宽度", () => {
  const source = readFileSync(new URL("../src/features/chat/components/execution-process-panel.vue", import.meta.url), "utf8");
  assert.match(source, /\.execution-process \{[^}]*width: fit-content;[^}]*max-width: min\(100%, max\(240px, calc\(100% - 300px\)\)\);/su);
  assert.doesNotMatch(source, /\.execution-process__summary \{[^}]*width:\s*100%;/su);
  assert.match(source, /\.execution-process__summary-text \{[^}]*flex: 0 1 auto;[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;/su);
});

test("执行摘要条中部展示当前步骤，并收紧与会话输入框的垂直间距", () => {
  const source = readFileSync(new URL("../src/features/chat/components/execution-process-panel.vue", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/styles/chat-panel.css", import.meta.url), "utf8");
  assert.match(source, /const currentStep = computed\(\(\) =>[\s\S]*?props\.process\.steps\.at\(-1\)[\s\S]*?const currentStepText = computed/u);
  assert.match(source, /<span v-if="currentStepText" class="execution-process__current-step" :title="currentStepText">\{\{ currentStepText \}\}<\/span>/u);
  assert.match(source, /\.execution-process__current-step \{[^}]*flex: 1 1 auto;[^}]*min-width: 0;[^}]*text-overflow: ellipsis;/su);
  assert.match(css, /\.chat-panel__body:has\(\.execution-process\) > \.chat-panel__messages \{[^}]*padding-bottom: 4px;/su);
});

test("执行过程条仅在本轮运行期间显示，结束后即使存在失败步骤也收起", () => {
  const source = readFileSync(new URL("../src/features/chat/components/chat-panel.vue", import.meta.url), "utf8");
  assert.match(source, /const showExecutionProcess = computed\(\(\) => !workspaceClientOffline\.value && isConversationRunning\(displayConversation\.value\)\);/u);
  assert.doesNotMatch(source, /const showExecutionProcess = computed\(\(\) => showTypingIndicator\.value \|\| executionProcess\.value\.steps\.length > 0\)/u);
});
