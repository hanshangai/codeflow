import assert from "node:assert/strict";
import test from "node:test";
import { TurnTimeoutController } from "../src/engines/turnTimeoutController.js";

/** 使用真实控制器与测试时钟验证计时边界。 */
function controller(policy: { mode: "legacy-turn"; timeoutMs: number; startupTimeoutMs: number } | {
  mode: "activity"; engineIdleTimeoutMs: number; startupTimeoutMs: number;
}, onTimeout: () => void) {
  return new TurnTimeoutController({ workspaceId: "workspace", threadId: "thread", engine: "claude", turnId: "turn",
    policy, emitConversation() {}, emitRaw() {}, onTimeout });
}

test("legacy turn timeout preserves remaining time across a pause", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let timeouts = 0;
  const timeout = controller({ mode: "legacy-turn", timeoutMs: 1_000, startupTimeoutMs: 500 }, () => timeouts++);
  timeout.start();
  t.mock.timers.tick(400);
  assert.equal(timeout.pause("managed-task"), true);
  t.mock.timers.tick(5_000);
  assert.equal(timeouts, 0);
  assert.equal(timeout.resume("managed-task"), true);
  t.mock.timers.tick(599);
  assert.equal(timeouts, 0);
  t.mock.timers.tick(1);
  assert.equal(timeouts, 1);
});

test("activity watchdog preserves its remaining budget, ignores the suspended interval and remains stopped after disposal", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let timeouts = 0;
  const timeout = controller({ mode: "activity", engineIdleTimeoutMs: 1_000, startupTimeoutMs: 500 }, () => timeouts++);
  timeout.start();
  t.mock.timers.tick(400);
  assert.equal(timeout.pause("managed-task"), true);
  t.mock.timers.tick(10_000);
  assert.equal(timeouts, 0);
  assert.equal(timeout.resume("managed-task"), true);
  t.mock.timers.tick(599);
  assert.equal(timeouts, 0);
  t.mock.timers.tick(1);
  assert.equal(timeouts, 1);
  timeout.stop();
  assert.equal(timeout.pause("late"), false);
  assert.equal(timeout.resume("managed-task"), false);
});

test("timeout pauses are idempotent per owner and wait for every owner to resume", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let timeouts = 0;
  const timeout = controller({ mode: "legacy-turn", timeoutMs: 1_000, startupTimeoutMs: 500 }, () => timeouts++);
  timeout.start();
  t.mock.timers.tick(100);
  assert.equal(timeout.pause("managed-task"), true);
  assert.equal(timeout.pause("managed-task"), false);
  assert.equal(timeout.pause("native-task"), true);
  assert.equal(timeout.resume("managed-task"), true);
  t.mock.timers.tick(5_000);
  assert.equal(timeouts, 0);
  assert.equal(timeout.resume("native-task"), true);
  t.mock.timers.tick(899);
  assert.equal(timeouts, 0);
  t.mock.timers.tick(1);
  assert.equal(timeouts, 1);
});

test("repeated start keeps the original timer and does not leak a timer across pause", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let timeouts = 0;
  const timeout = controller({ mode: "legacy-turn", timeoutMs: 1_000, startupTimeoutMs: 500 }, () => timeouts++);
  timeout.start();
  t.mock.timers.tick(400);
  timeout.start();
  timeout.pause("managed-task");
  t.mock.timers.tick(5_000);
  assert.equal(timeouts, 0);
  timeout.resume("managed-task");
  t.mock.timers.tick(600);
  assert.equal(timeouts, 1);
});

for (const policy of [
  { mode: "legacy-turn", timeoutMs: 1_000, startupTimeoutMs: 500 },
  { mode: "activity", engineIdleTimeoutMs: 1_000, startupTimeoutMs: 500 },
] as const) {
  test(`${policy.mode} start while paused waits for resume`, t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let timeouts = 0;
    const timeout = controller(policy, () => timeouts++);
    timeout.pause("managed-task");
    timeout.start();
    t.mock.timers.tick(5_000);
    assert.equal(timeouts, 0);
    timeout.resume("managed-task");
    t.mock.timers.tick(999);
    assert.equal(timeouts, 0);
    t.mock.timers.tick(1);
    assert.equal(timeouts, 1);
  });

  test(`${policy.mode} pause and resume before start does not start monitoring`, t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let timeouts = 0;
    const timeout = controller(policy, () => timeouts++);
    timeout.pause("managed-task");
    timeout.resume("managed-task");
    t.mock.timers.tick(5_000);
    assert.equal(timeouts, 0);
    timeout.start();
    t.mock.timers.tick(1_000);
    assert.equal(timeouts, 1);
  });
}

test("activity received while paused restores a full idle budget", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let timeouts = 0;
  const timeout = controller({ mode: "activity", engineIdleTimeoutMs: 1_000, startupTimeoutMs: 500 }, () => timeouts++);
  timeout.start();
  t.mock.timers.tick(900);
  timeout.pause("managed-task");
  timeout.onRawEvent({ source: "claude.stdout", data: { type: "system" } } as any);
  t.mock.timers.tick(5_000);
  assert.equal(timeouts, 0);
  timeout.resume("managed-task");
  t.mock.timers.tick(999);
  assert.equal(timeouts, 0);
  t.mock.timers.tick(1);
  assert.equal(timeouts, 1);
});

test("stop while paused prevents late start and resume from arming a timer", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let timeouts = 0;
  const timeout = controller({ mode: "legacy-turn", timeoutMs: 1_000, startupTimeoutMs: 500 }, () => timeouts++);
  timeout.start();
  timeout.pause("managed-task");
  timeout.stop();
  assert.equal(timeout.resume("managed-task"), false);
  timeout.start();
  t.mock.timers.tick(5_000);
  assert.equal(timeouts, 0);
});

for (const taskEndsBeforeRecovery of [false, true]) {
  test(`activity timeout recovery retains managed task pause, task ended=${taskEndsBeforeRecovery}`, t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let timeouts = 0;
    const timeout = controller({ mode: "activity", engineIdleTimeoutMs: 1_000, startupTimeoutMs: 500 }, () => timeouts++);
    timeout.start();
    t.mock.timers.tick(1_000);
    assert.equal(timeouts, 1);
    assert.equal(timeout.pause("managed-task"), true);
    if (taskEndsBeforeRecovery) assert.equal(timeout.resume("managed-task"), true);
    assert.equal(timeout.resumeAfterTimeout("provider_running"), true);
    if (!taskEndsBeforeRecovery) {
      t.mock.timers.tick(5_000);
      assert.equal(timeouts, 1);
      assert.equal(timeout.resume("managed-task"), true);
    }
    t.mock.timers.tick(999);
    assert.equal(timeouts, 1);
    t.mock.timers.tick(1);
    assert.equal(timeouts, 2);
    timeout.stop();
  });
}
