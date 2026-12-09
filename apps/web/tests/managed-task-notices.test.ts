import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { applyEngineEventToConversation, createConversationState, type ConversationEventEnvelope, type ThreadId } from "@codeflowai/shared";
import { isDuplicateManagedTaskFailure, useManagedTaskNotices } from "../src/features/chat/managedTaskNotices";

test("仅成功任务自动隐藏，手动关闭不影响源状态或同名的新任务", async t => {
  const now = 10_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const tasks = ref([
    { noticeId: "running:1", status: "ready", exitedAt: null, succeeded: false },
    { noticeId: "success:1", status: "exited", exitedAt: now, succeeded: true },
    { noticeId: "success:2", status: "exited", exitedAt: now - 1_000, succeeded: true },
    { noticeId: "old:1", status: "exited", exitedAt: now - 4_000, succeeded: true },
    { noticeId: "failed:1", status: "exited", exitedAt: now, succeeded: false },
    { noticeId: "stopped:1", status: "stopped", exitedAt: now, succeeded: true },
  ]);
  const scope = effectScope();
  const notices = scope.run(() => useManagedTaskNotices(() => tasks.value))!;
  t.after(() => scope.stop());
  /** 读取当前可见的提示实例。 */
  const ids = () => notices.visible.value.map(item => item.noticeId);
  assert.deepEqual(ids(), ["running:1", "success:1", "success:2", "failed:1", "stopped:1"]);
  notices.dismiss("running:1");
  assert.equal(tasks.value[0]?.status, "ready");
  tasks.value = tasks.value.map(item => ({ ...item }));
  await nextTick();
  assert.deepEqual(ids(), ["success:1", "success:2", "failed:1", "stopped:1"]);
  t.mock.timers.tick(2_000);
  assert.deepEqual(ids(), ["success:1", "failed:1", "stopped:1"]);
  await nextTick();
  t.mock.timers.tick(999);
  assert.ok(ids().includes("success:1"));
  t.mock.timers.tick(1);
  assert.deepEqual(ids(), ["failed:1", "stopped:1"]);
  tasks.value.unshift({ noticeId: "running:2", status: "ready", exitedAt: null, succeeded: false });
  assert.deepEqual(ids(), ["running:2", "failed:1", "stopped:1"]);
});

test("进程提示只占一行并使用 Alert 关闭入口", () => {
  const source = readFileSync(new URL("../src/features/chat/components/chat-panel.vue", import.meta.url), "utf8");
  const alert = source.match(/v-for="task in visibleMonitoredTasks"[\s\S]*?<\/a-alert>/u)?.[0] ?? "";
  assert.match(alert, /closable[\s\S]*@close="dismissMonitoredTask\(task\.noticeId\)"/u);
  assert.match(alert, /#message/u);
  assert.doesNotMatch(alert, /#description/u);
});

test("同一回合和任务的失败已有会话错误时不重复显示任务提示", () => {
  const task = { serviceId: "task-1", status: "exited", exitedAt: 100, succeeded: false, progress: { turnId: "turn-1" } };
  const error = { kind: "systemMessage" as const, type: "error" as const, code: "MANAGED_TURN_TASK_FAILED",
    turnId: "turn-1", text: "错误：后台任务「task-1」运行失败（1）" };
  assert.equal(isDuplicateManagedTaskFailure(task, [error]), true);
  assert.equal(isDuplicateManagedTaskFailure(task, [{ ...error, turnId: "turn-2" }]), false);
  assert.equal(isDuplicateManagedTaskFailure(task, [{ ...error, text: "错误：后台任务「task-10」运行失败（1）" }]), false);
  assert.equal(isDuplicateManagedTaskFailure(task, [{ ...error, code: "OTHER_FAILURE" }]), false);
  assert.equal(isDuplicateManagedTaskFailure({ ...task, exitedAt: null }, [error]), false);
  assert.equal(isDuplicateManagedTaskFailure({ ...task, succeeded: true }, [error]), false);
  assert.equal(isDuplicateManagedTaskFailure(task, []), false);
  const state = createConversationState("thread" as ThreadId);
  applyEngineEventToConversation(state, { schema: 1, seq: 1, ts: 1, workspaceId: "workspace", threadId: "thread", engine: "codex",
    type: "turn.error", payload: { turnId: "turn-1", code: "MANAGED_TURN_TASK_FAILED",
      error: "后台任务「task-1」运行失败（1）" } } as ConversationEventEnvelope);
  assert.equal(isDuplicateManagedTaskFailure(task, state.items), true);
});

test("面板使用未过滤的会话记录识别重复，即使错误提示已关闭也不重新显示", () => {
  const source = readFileSync(new URL("../src/features/chat/components/chat-panel.vue", import.meta.url), "utf8");
  assert.match(source, /isDuplicateManagedTaskFailure\(task,\s*conversation\.value\?\.items\s*\?\?\s*\[\]\)/u);
});
