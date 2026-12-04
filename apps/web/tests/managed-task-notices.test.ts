import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { useManagedTaskNotices } from "../src/features/chat/managedTaskNotices";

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
