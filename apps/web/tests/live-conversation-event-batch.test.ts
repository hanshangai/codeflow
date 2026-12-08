import assert from "node:assert/strict";
import test from "node:test";

import { coalesceLiveConversationEvents } from "../src/services/liveConversationEventBatch.ts";
import type { EngineEventEnvelope } from "@codeflowai/shared";
import { createWebSocketClient } from "../src/services/ws.ts";

/** 用可控时钟运行真实 adapter，避免计时波动掩盖事件丢失或跨帧合并。 */
function liveClient(t: test.TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let timerId = 0;
  let now = 0;
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    setTimeout(callback: () => void, delay: number) { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout(id: number) { timers.delete(id); },
  } });
  t.mock.method(performance, "now", () => now);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const applied: EngineEventEnvelope[] = [];
  const presentation: Record<string, number> = {};
  const invalidated: string[] = [];
  const refreshes: number[] = [];
  const installed: number[] = [];
  let visible = false;
  let eventCost = 0;
  let gitError: Error | undefined;
  let onApply: (() => void) | undefined;
  const workspaceId = "local-client:workspace";
  const config = { workspaceId, localRuntimeReady: true,
    desktopClient: { clientId: "local-client", workspaceIds: [workspaceId, "local-client:next"] } };
  const client = createWebSocketClient({
    config,
    chat: { threadPresentationVersionByThreadId: presentation, threadRollbackEventSeqBarrierByThreadId: {},
      requireThreadPresentationVersion() {}, isThreadPresentationVisible: () => visible,
      async refreshThreadPresentation(_ctx: unknown, change: { version: number }, options?: {
        beforeApply?(version: number, signal: AbortSignal): Promise<void> | undefined;
      }) {
        refreshes.push(change.version);
        try {
          await options?.beforeApply?.(change.version, new AbortController().signal);
          installed.push(change.version);
        } catch (error) {
          if (!(error instanceof Error) || error.name !== "CancelledRequestError") throw error;
        }
      },
      markWorkspaceSubscribed() {}, applyEngineEvent(event: EngineEventEnvelope) { applied.push(event); now += eventCost; onApply?.(); } },
    presence: {}, engine: {}, explorer: { invalidateGitStatus(_ctx: unknown, id: string) {
      invalidated.push(id);
      if (gitError) throw gitError;
    } },
  } as any);
  client.replaceLocalWorkspaceSubscription(workspaceId as any);
  return { client, config, applied, presentation, timers, invalidated, refreshes, installed,
    showPresentation() { visible = true; },
    setCost(cost: number) { eventCost = cost; },
    setOnApply(callback: () => void) { onApply = callback; },
    setGitError(error?: Error) { gitError = error; },
    enqueue(event: EngineEventEnvelope, target = workspaceId) {
      client.receiveDesktopEvent({ t: "conversation.event", event: { ...event, workspaceId: target as any } });
    },
    flush() { const [id, timer] = timers.entries().next().value!; timers.delete(id); now += timer.delay; timer.callback(); },
  };
}

test("本机可见过程首个刷新下一拍发出，持续通知合并且有读取间隔", async t => {
  const f = liveClient(t);
  f.showPresentation();
  const change = (version: number) => f.client.receiveDesktopEvent({ t: "conversation.changed", workspaceId: f.config.workspaceId,
    threadId: "thread-1", version } as any);
  change(5);
  change(6);
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0]!.delay, 0);
  f.flush();
  assert.deepEqual(f.refreshes, [6]);
  change(7);
  change(8);
  assert.equal(f.timers.size, 0, "单会话已有读取时等待当前流水线");
  await new Promise(setImmediate);
  assert.equal(f.timers.size, 1);
  assert.ok([...f.timers.values()][0]!.delay >= 100);
  f.flush();
  assert.deepEqual(f.refreshes, [6, 8]);
  await new Promise(setImmediate);
});

test("本机快照等待已收事件跨批次消费，较新尾部继续按原预算处理", async t => {
  const f = liveClient(t);
  f.showPresentation();
  f.setCost(5);
  f.presentation["thread-1"] = 0;
  f.client.receiveDesktopEvent({ t: "conversation.changed", workspaceId: f.config.workspaceId,
    threadId: "thread-1", version: 4 } as any);
  for (let seq = 1; seq <= 5; seq++) f.enqueue(reasoningDelta(seq, "a"));
  f.flush();
  await new Promise(setImmediate);
  assert.deepEqual(f.refreshes, [4]);
  assert.deepEqual(f.installed, []);
  f.flush();
  await new Promise(setImmediate);
  assert.deepEqual(f.applied.map(event => event.seq), [1, 2]);
  assert.deepEqual(f.installed, []);
  f.enqueue(reasoningDelta(6, "new"));
  f.flush();
  await new Promise(setImmediate);
  assert.deepEqual(f.applied.map(event => event.seq), [1, 2, 3, 4]);
  assert.deepEqual(f.installed, [4]);
  f.flush();
  assert.deepEqual(f.applied.map(event => event.seq), [1, 2, 3, 4, 5, 6]);
});

test("旧工作区等待中的快照随原事件队列取消", async t => {
  const f = liveClient(t);
  f.showPresentation();
  f.client.receiveDesktopEvent({ t: "conversation.changed", workspaceId: f.config.workspaceId,
    threadId: "thread-1", version: 2 } as any);
  f.enqueue(reasoningDelta(1, "old"));
  f.flush();
  assert.deepEqual(f.refreshes, [2]);
  f.config.workspaceId = "local-client:next";
  f.client.replaceLocalWorkspaceSubscription("local-client:next" as any);
  f.enqueue(reasoningDelta(3, "new"), "local-client:next");
  await new Promise(setImmediate);
  assert.deepEqual(f.installed, []);
  f.flush();
  assert.deepEqual(f.applied.map(event => event.seq), [3]);
});

test("本机快照等待时唤醒同步失败后尚未消费的原队列尾部", async t => {
  const f = liveClient(t);
  f.showPresentation();
  f.presentation["thread-1"] = 0;
  const failure = new Error("canonical consumer failed");
  f.setOnApply(() => { throw failure; });
  f.enqueue(reasoningDelta(1, "failed"));
  f.enqueue(reasoningDelta(2, "pending"));
  assert.throws(() => f.flush(), error => error === failure);
  assert.equal(f.timers.size, 0);
  f.setOnApply(() => {});
  f.client.receiveDesktopEvent({ t: "conversation.changed", workspaceId: f.config.workspaceId,
    threadId: "thread-1", version: 2 } as any);
  f.flush();
  assert.deepEqual(f.installed, []);
  assert.equal(f.timers.size, 1, "快照等待触发原队列继续消费，不等待下一条外部事件");
  f.flush();
  await new Promise(setImmediate);
  assert.deepEqual(f.applied.map(event => event.seq), [1, 2]);
  assert.deepEqual(f.installed, [2]);
});

test("需保序线程仅隔开自己的边界，不连带禁止其他连续线程的合并", t => {
  const f = liveClient(t);
  f.presentation["preserved"] = 0;
  const events = [
    { ...reasoningDelta(1, "p"), threadId: "preserved" },
    reasoningDelta(2, "a"), reasoningDelta(3, "b"),
    { ...reasoningDelta(4, "q"), threadId: "preserved" },
    reasoningDelta(5, "c"), reasoningDelta(6, "d"),
  ] as EngineEventEnvelope[];
  events.forEach(event => f.enqueue(event));
  f.flush();
  assert.deepEqual(f.applied.map(event => event.seq), [1, 3, 4, 6]);
  assert.deepEqual(f.applied.map(event => (event.payload as { delta: string }).delta), ["p", "ab", "q", "cd"]);
});

test("8ms预算让出后保留原始剩余序号，下一帧建立展示快照仍逐条处理", t => {
  const f = liveClient(t);
  f.setCost(3);
  for (let seq = 1; seq <= 3; seq++) f.enqueue({ ...reasoningDelta(seq, "a"), threadId: `other-${seq}` as any });
  for (let seq = 4; seq <= 10; seq++) f.enqueue(reasoningDelta(seq, "b"));
  f.flush();
  assert.deepEqual(f.applied.map(event => event.seq), [1, 2, 3]);
  f.presentation["thread-1"] = 3;
  while (f.timers.size) f.flush();
  assert.deepEqual(f.applied.map(event => event.seq), Array.from({ length: 10 }, (_, index) => index + 1));
});

test("耗时未超预算仍保留250条原始事件上限", t => {
  const f = liveClient(t);
  f.presentation["thread-1"] = 0;
  for (let seq = 1; seq <= 260; seq++) f.enqueue(reasoningDelta(seq, "x"));
  f.flush();
  assert.equal(f.applied.length, 250);
  f.flush();
  assert.equal(f.applied.length, 260);
});

test("真实adapter不跨token、审批或终态合并，缺少itemId保留独立事件", t => {
  const f = liveClient(t);
  const events = [reasoningDelta(1, "a"), tokenUsage(2), reasoningDelta(3, "b"),
    { ...baseEvent(4), type: "approval.request", payload: { requestId: "approval-1", toolName: "shell" } },
    reasoningDelta(5, "c"), { ...baseEvent(6), type: "turn.completed", payload: { turnId: "turn-1" } },
    { ...baseEvent(7), type: "item.reasoning.delta", payload: { delta: "d" } },
    { ...baseEvent(8), type: "item.reasoning.delta", payload: { delta: "e" } },
  ] as EngineEventEnvelope[];
  events.forEach(event => f.enqueue(event));
  f.flush();
  assert.deepEqual(f.applied.map(event => event.seq), events.map(event => event.seq));
});

test("同步消费回调取消订阅后停止旧队列，不再读取已清理的事件", t => {
  const f = liveClient(t);
  f.presentation["thread-1"] = 0;
  f.setOnApply(() => f.client.replaceLocalWorkspaceSubscription(null));
  f.enqueue(reasoningDelta(1, "a"));
  f.enqueue(reasoningDelta(2, "b"));
  f.flush();
  assert.deepEqual(f.applied.map(event => event.seq), [1]);
  assert.equal(f.timers.size, 0);
});

test("同步切换作用域后旧消费不删除新事件、不重复排定时器或刷新新工作区Git", t => {
  const f = liveClient(t);
  f.presentation["thread-1"] = 0;
  f.setOnApply(() => {
    if (f.applied.length !== 1) return;
    f.client.replaceLocalWorkspaceSubscription(null);
    f.config.workspaceId = "local-client:next";
    f.client.replaceLocalWorkspaceSubscription("local-client:next" as any);
    f.enqueue(reasoningDelta(3, "new"), "local-client:next");
  });
  f.enqueue({ ...baseEvent(1), type: "turn.completed", payload: { turnId: "turn-1" } } as EngineEventEnvelope);
  f.enqueue(reasoningDelta(2, "old"));
  f.flush();
  assert.deepEqual(f.applied.map(event => event.seq), [1]);
  assert.deepEqual(f.invalidated, []);
  assert.equal(f.timers.size, 1);
  f.flush();
  assert.deepEqual(f.applied.map(event => event.seq), [1, 3]);
  assert.equal(f.timers.size, 0);
});

for (const failureBoundary of ["apply", "refresh"] as const) {
  test(`${failureBoundary}同步失败显式抛出且不重放已消费前缀，独立唤醒仍保留未消费原始尾部`, t => {
    const f = liveClient(t);
    f.presentation["thread-1"] = 0;
    const failure = new Error(`${failureBoundary} failure`);
    if (failureBoundary === "apply") f.setOnApply(() => { if (f.applied.length === 2) throw failure; });
    else f.setGitError(failure);
    f.enqueue(reasoningDelta(1, "a"));
    f.enqueue({ ...baseEvent(2), type: "item.tool.completed", payload: { itemId: "tool-1", toolName: "Write" } } as EngineEventEnvelope);
    f.enqueue(reasoningDelta(3, "b"));
    assert.throws(() => f.flush(), error => error === failure);
    assert.deepEqual(f.applied.map(event => event.seq), [1, 2]);
    f.setOnApply(() => {});
    f.setGitError();
    f.enqueue(reasoningDelta(4, "c"));
    f.flush();
    assert.deepEqual(f.applied.map(event => event.seq), [1, 2, 3, 4]);
  });
}

test("合并同一 item 的 reasoning delta，减少高频响应式更新", () => {
  const events = [
    reasoningDelta(1, "a"),
    tokenUsage(2),
    reasoningDelta(3, "b"),
    reasoningDelta(4, "c"),
  ];

  const merged = coalesceLiveConversationEvents(events);

  assert.deepEqual(merged.map((event) => event.type), ["tokenUsage.updated", "item.reasoning.delta"]);
  assert.equal((merged[1] as any).payload.delta, "abc");
  assert.equal(merged[1]?.seq, 4);
});

test("终态和用户交互事件保序且不被增量合并吞掉", () => {
  const events = [
    reasoningDelta(1, "thinking"),
    {
      ...baseEvent(2),
      type: "userInput.requested",
      payload: {
        request: {
          requestId: "request-1",
          params: {
            workspaceId: "workspace-1",
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "input-1",
            questions: [],
          },
        },
      },
    },
    reasoningDelta(3, "after"),
    { ...baseEvent(4), type: "turn.completed", payload: { turnId: "turn-1", result: { responseText: "done" } } },
  ] as EngineEventEnvelope[];

  const merged = coalesceLiveConversationEvents(events);

  assert.deepEqual(merged.map((event) => event.type), [
    "item.reasoning.delta",
    "userInput.requested",
    "item.reasoning.delta",
    "turn.completed",
  ]);
  assert.equal((merged[2] as any).payload.delta, "after");
});

test("缺少 itemId 的增量不跨事件合并", () => {
  const events = [
    { ...baseEvent(1), type: "item.reasoning.delta", payload: { delta: "a" } },
    { ...baseEvent(2), type: "item.reasoning.delta", payload: { delta: "b" } },
  ] as EngineEventEnvelope[];

  const merged = coalesceLiveConversationEvents(events);

  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((event) => (event.payload as { delta?: string }).delta), ["a", "b"]);
});

function baseEvent(seq: number) {
  return {
    schema: 1 as const,
    seq,
    ts: seq,
    workspaceId: "workspace-1",
    threadId: "thread-1",
    engine: "claude" as const,
  };
}

function reasoningDelta(seq: number, delta: string): EngineEventEnvelope {
  return {
    ...baseEvent(seq),
    type: "item.reasoning.delta",
    payload: { itemId: "reasoning-1", delta },
  };
}

function tokenUsage(seq: number): EngineEventEnvelope {
  return {
    ...baseEvent(seq),
    type: "tokenUsage.updated",
    payload: { tokenUsage: { inputTokens: seq } },
  } as EngineEventEnvelope;
}
