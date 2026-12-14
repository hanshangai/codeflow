import test from "node:test";
import assert from "node:assert/strict";
import { applyEngineEventToConversation, createConversationState, type ConversationEventEnvelope, type ThreadId } from "@codeflowai/shared";

import { applyClaudeStreamLine, createClaudeStreamProcessorState } from "../../apps/desktop/client/src/engines/claude/claudeStreamProcessor.ts";
import { AssistantLifecycleTracker } from "../../apps/desktop/client/src/engines/assistantLifecycle.ts";
import { createToolState } from "../../apps/desktop/client/src/engines/claude/claudeTools.ts";
import { ClaudeStdinLifecycle } from "../../apps/desktop/client/src/engines/claude/claudeStdinLifecycle.ts";

for (const scenario of [
  { outcome: "completed", status: "completed", result: "service ready", output: /service ready/u },
  { outcome: "failed", status: "failed", result: "ready timeout", output: /ready timeout/u },
  { outcome: "empty failure", status: "failed", result: "", output: /tool_result\.is_error/u },
  { outcome: "cancelled", status: "failed", result: null, output: /300s[\s\S]*轮次已异常结束/u },
]) test(`Claude 托管进程的进度与终态使用同一张卡片 (${scenario.outcome})`, () => {
  const tool = createToolState();
  const state = createClaudeStreamProcessorState();
  const assistantLifecycle = new AssistantLifecycleTracker();
  const toolName = "mcp__codeflow__manageBackgroundService";
  const toolUseId = "call_00_desktop_local";
  const conversation = createConversationState("thread" as ThreadId);
  let seq = 0;
  const envelope = { schema: 1, ts: Date.now(), engine: "claude", workspaceId: "test:ws", threadId: "thread" } as const;
  applyEngineEventToConversation(conversation, {
    ...envelope, seq: ++seq, type: "turn.started", payload: { turnId: "turn" },
  } as ConversationEventEnvelope);
  const updates: string[] = [];
  for (const parsed of [
    { type: "assistant", message: { id: "msg-start", content: [{ type: "tool_use", id: toolUseId, name: toolName, input: { action: "ensure" } }] } },
    ...Array.from({ length: 10 }, (_, index) => ({
      type: "tool_progress", tool_use_id: `${toolUseId}-heartbeat-${index}`, tool_name: toolName,
      heartbeat: true, elapsed_time_seconds: (index + 1) * 30,
    })),
    { type: "tool_progress", tool_use_id: "unknown-heartbeat-0", tool_name: toolName, heartbeat: true, elapsed_time_seconds: 30 },
    ...(scenario.result === null ? [] : [
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content: scenario.result, is_error: scenario.status === "failed" }] } },
      { type: "tool_progress", tool_use_id: `${toolUseId}-heartbeat-10`, tool_name: toolName, heartbeat: true, elapsed_time_seconds: 330 },
    ]),
  ]) applyClaudeStreamLine({
    line: "", parsed, workspacePath: "Z:/test", workspaceId: "test:ws" as any, threadId: "thread",
    input: { turnId: "turn", userItemId: "user", text: "", images: [], assistantItemId: "assistant", reasoningItemId: "reasoning" } as any,
    tool, state, assistantLifecycle, onSessionId() {},
    emit(event) {
      applyEngineEventToConversation(conversation, { ...event, schema: 1, seq: ++seq });
      if (event.type === "item.tool.started" || event.type === "item.tool.outputDelta" || event.type === "item.tool.completed") {
        updates.push(String(event.payload.itemId));
      }
    },
  });
  if (scenario.result === null) {
    applyEngineEventToConversation(conversation, {
      ...envelope, seq: ++seq, type: "turn.error",
      payload: { turnId: "turn", error: "user cancelled" },
    } as ConversationEventEnvelope);
  }
  assert.equal(updates.length, scenario.result === null ? 11 : 12);
  assert.deepEqual([...new Set(updates)], [toolUseId]);
  const cards = conversation.items.filter(item => item.kind === "tool");
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.status, scenario.status);
  assert.match(cards[0]?.output ?? "", scenario.output);
});

test("已登记的 Claude Bash 后台任务可由 task_updated 提供终态", () => {
  const tool = createToolState(), state = createClaudeStreamProcessorState(), assistantLifecycle = new AssistantLifecycleTracker();
  const started: string[] = [], completed: string[] = [];
  tool.toolNameById.set("tool-bash", "Bash");
  tool.toolInputById.set("tool-bash", JSON.stringify({ command: "build", run_in_background: true }));
  for (const parsed of [
    { type: "system", subtype: "task_started", task_id: "task-bg", tool_use_id: "tool-bash", task_type: "local_bash" },
    { type: "system", subtype: "task_updated", task_id: "task-bg", status: "running" },
    { type: "system", subtype: "task_updated", task_id: "other-task", status: "completed" },
    { type: "system", subtype: "task_updated", task_id: "task-bg", status: "completed" },
  ]) applyClaudeStreamLine({ line: "", parsed, workspacePath: "Z:/test", workspaceId: "test:ws" as any, threadId: "thread",
    input: { turnId: "turn", userItemId: "user", text: "", images: [], assistantItemId: "assistant", reasoningItemId: "reasoning" } as any,
    tool, state, assistantLifecycle, emit() {}, onSessionId() {},
    onBackgroundShellTaskStarted(meta) { started.push(meta.taskId); },
    onBackgroundShellTaskCompleted(meta) { completed.push(`${meta.taskId}:${meta.status}`); },
  });
  assert.deepEqual(started, ["task-bg"]);
  assert.deepEqual(completed, ["task-bg:completed"]);
});

test("Claude 根回复完成后仍等原生后台命令的精确终态", () => {
  const lifecycle = new ClaudeStdinLifecycle();
  lifecycle.startMonitoredShell("build");
  assert.equal(lifecycle.observe({ type: "result", subtype: "success", is_error: false }), true);
  assert.equal(lifecycle.hasPendingWork, true);
  lifecycle.finishMonitoredShell("another-task", "completed");
  assert.equal(lifecycle.hasPendingWork, true);
  lifecycle.finishMonitoredShell("build", "failed");
  assert.equal(lifecycle.hasPendingWork, false);
  assert.deepEqual(lifecycle.failedMonitoredShell, { taskId: "build", status: "failed" });
});

test("Claude local_bash task_notification can bootstrap background process without falling into subagent flow", () => {
  const tool = createToolState();
  const state = createClaudeStreamProcessorState();
  const assistantLifecycle = new AssistantLifecycleTracker();
  const events: Array<{ type: string }> = [];
  const started: Array<{ taskId: string; command: string }> = [];
  const completed: Array<{ taskId: string; status: string; summary: string }> = [];

  tool.toolNameById.set("tool-bash", "Bash");
  tool.toolInputById.set("tool-bash", JSON.stringify({
    command: "python -m http.server 40421",
    run_in_background: true,
  }));

  applyClaudeStreamLine({
    line: "",
    parsed: {
      type: "system",
      subtype: "task_notification",
      task_id: "task-bg-1",
      tool_use_id: "tool-bash",
      status: "completed",
      summary: "done",
    },
    workspacePath: "Z:/code/aidt-code",
    workspaceId: "client-a:ws-demo" as any,
    threadId: "thread-demo",
    input: {
      turnId: "turn-demo" as any,
      userItemId: "item-user" as any,
      text: "",
      images: [],
      assistantItemId: "item-assistant",
      reasoningItemId: "item-reasoning",
    } as any,
    tool,
    state,
    assistantLifecycle,
    emit: (event) => events.push({ type: event.type }),
    onSessionId() {},
    onBackgroundShellTaskStarted(meta) {
      started.push({ taskId: meta.taskId, command: meta.command });
    },
    onBackgroundShellTaskCompleted(meta) {
      completed.push({ taskId: meta.taskId, status: meta.status, summary: meta.summary });
    },
  });

  assert.deepEqual(started, [{ taskId: "task-bg-1", command: "python -m http.server 40421" }]);
  assert.deepEqual(completed, [{ taskId: "task-bg-1", status: "completed", summary: "done" }]);
  assert.equal(events.some((event) => event.type.startsWith("item.subagent.")), false);
  assert.equal(tool.backgroundShellMetaByTaskId.get("task-bg-1")?.taskId, "task-bg-1");

  applyClaudeStreamLine({
    line: "",
    parsed: {
      type: "system",
      subtype: "task_started",
      task_id: "task-bg-1",
      task_type: "local_bash",
      tool_use_id: "tool-bash",
      description: "python -m http.server 40421",
    },
    workspacePath: "Z:/code/aidt-code",
    workspaceId: "client-a:ws-demo" as any,
    threadId: "thread-demo",
    input: {
      turnId: "turn-demo" as any,
      userItemId: "item-user" as any,
      text: "",
      images: [],
      assistantItemId: "item-assistant",
      reasoningItemId: "item-reasoning",
    } as any,
    tool,
    state,
    assistantLifecycle,
    emit: (event) => events.push({ type: event.type }),
    onSessionId() {},
    onBackgroundShellTaskStarted(meta) {
      started.push({ taskId: meta.taskId, command: meta.command });
    },
    onBackgroundShellTaskCompleted(meta) {
      completed.push({ taskId: meta.taskId, status: meta.status, summary: meta.summary });
    },
  });

  assert.equal(started.length, 1);
  assert.equal(completed.length, 1);
  assert.equal(events.some((event) => event.type.startsWith("item.subagent.")), false);
});

test("Claude local_bash task without explicit run_in_background should not enter process tracking", () => {
  const tool = createToolState();
  const state = createClaudeStreamProcessorState();
  const assistantLifecycle = new AssistantLifecycleTracker();
  const started: Array<{ taskId: string; command: string }> = [];
  const completed: Array<{ taskId: string; status: string; summary: string }> = [];

  tool.toolNameById.set("tool-bash", "Bash");
  tool.toolInputById.set("tool-bash", JSON.stringify({
    command: "python -m http.server 40422",
  }));

  applyClaudeStreamLine({
    line: "",
    parsed: {
      type: "system",
      subtype: "task_started",
      task_id: "task-fg-1",
      task_type: "local_bash",
      tool_use_id: "tool-bash",
      description: "python -m http.server 40422",
    },
    workspacePath: "Z:/code/aidt-code",
    workspaceId: "client-a:ws-demo" as any,
    threadId: "thread-demo",
    input: {
      turnId: "turn-demo" as any,
      userItemId: "item-user" as any,
      text: "",
      images: [],
      assistantItemId: "item-assistant",
      reasoningItemId: "item-reasoning",
    } as any,
    tool,
    state,
    assistantLifecycle,
    emit() {},
    onSessionId() {},
    onBackgroundShellTaskStarted(meta) {
      started.push({ taskId: meta.taskId, command: meta.command });
    },
    onBackgroundShellTaskCompleted(meta) {
      completed.push({ taskId: meta.taskId, status: meta.status, summary: meta.summary });
    },
  });

  applyClaudeStreamLine({
    line: "",
    parsed: {
      type: "system",
      subtype: "task_notification",
      task_id: "task-fg-1",
      task_type: "local_bash",
      tool_use_id: "tool-bash",
      status: "completed",
      summary: "done",
    },
    workspacePath: "Z:/code/aidt-code",
    workspaceId: "client-a:ws-demo" as any,
    threadId: "thread-demo",
    input: {
      turnId: "turn-demo" as any,
      userItemId: "item-user" as any,
      text: "",
      images: [],
      assistantItemId: "item-assistant",
      reasoningItemId: "item-reasoning",
    } as any,
    tool,
    state,
    assistantLifecycle,
    emit() {},
    onSessionId() {},
    onBackgroundShellTaskStarted(meta) {
      started.push({ taskId: meta.taskId, command: meta.command });
    },
    onBackgroundShellTaskCompleted(meta) {
      completed.push({ taskId: meta.taskId, status: meta.status, summary: meta.summary });
    },
  });

  assert.deepEqual(started, []);
  assert.deepEqual(completed, []);
  assert.equal(tool.backgroundShellMetaByTaskId.has("task-fg-1"), false);
});
