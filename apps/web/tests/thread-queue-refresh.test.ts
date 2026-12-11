import assert from "node:assert/strict";
import test from "node:test";

import { createPinia, setActivePinia } from "pinia";
import type { ThreadId, ThreadMessageQueueItem, ThreadQueueState, WorkspaceId } from "@codeflowai/shared";
import type { ApiRequestContext } from "../src/api/request.ts";
import { useThreadQueueStore } from "../src/store/threadQueue.ts";

const workspaceId = "client-test:queue" as WorkspaceId;
const threadId = "thread-queue" as ThreadId;
const ctx: ApiRequestContext = {
  serverWsOrigin: "ws://127.0.0.1:39280",
  sessionToken: "test-token",
  webSessionId: "test-web",
  ensureSession: async () => "test-token",
  clearSession() {},
};
const state: ThreadQueueState = {
  workspaceId, threadId, paused: false, pausedAt: null, pausedReason: null,
  lastConsumedQueueId: null, lastConsumedTurnId: null,
};
const messageInput = {
  text: "继续", images: [], files: [], pathReferences: [],
  sendOptions: { workMode: null, planMode: false, accessMode: null, model: null, effort: null, contextWindow: null, autoCompactPct: null, serviceTier: null },
};
const item: ThreadMessageQueueItem = {
  ...messageInput,
  id: "queue-item", workspaceId, threadId, position: 0, status: "pending",
  originWebSessionId: null, clientItemId: null, enqueuedAt: 1, updatedAt: 1,
  sentTurnId: null, failureReason: null, failureCode: null, attemptCount: 0,
};

test("收到已投递的幂等回执时，从当前队列移除同一项", async t => {
  setActivePinia(createPinia());
  const store = useThreadQueueStore();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const route = new URL(url).pathname;
    if (route === "/api/threads/queue/list") return Response.json({ ok: true, items: [item], state });
    assert.equal(route, "/api/threads/queue/append");
    return Response.json({ ok: true, item: { ...item, status: "sent" }, idempotent: true });
  });
  await store.refresh(ctx, workspaceId, threadId);
  assert.equal(store.itemCountFor(threadId), 1);

  await store.append(ctx, workspaceId, threadId, messageInput);
  assert.equal(store.itemCountFor(threadId), 0);
});

test("没有推送时，重新读取 Client 空快照会清掉旧队列计数", async t => {
  setActivePinia(createPinia());
  const store = useThreadQueueStore();
  let snapshotItems = [item];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(new URL(url).pathname, "/api/threads/queue/list");
    return Response.json({ ok: true, items: snapshotItems, state });
  });
  await store.refresh(ctx, workspaceId, threadId);
  assert.equal(store.itemCountFor(threadId), 1);

  snapshotItems = [];
  await store.refresh(ctx, workspaceId, threadId);
  assert.equal(store.itemCountFor(threadId), 0);
});

for (const status of ["pending", "sent"] as const) {
  test(`迟到的列表响应不能覆盖 ${status} 入队回执`, async t => {
    setActivePinia(createPinia());
    const store = useThreadQueueStore();
    const listStarted = Promise.withResolvers<void>();
    const oldSnapshot = Promise.withResolvers<Response>();
    const activeItems = status === "pending" ? [item] : [];
    let listCalls = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const route = new URL(url).pathname;
      if (route === "/api/threads/queue/append") return Response.json({ ok: true, item: { ...item, status } });
      assert.equal(route, "/api/threads/queue/list");
      if (++listCalls === 1) {
        listStarted.resolve();
        return oldSnapshot.promise;
      }
      return Response.json({ ok: true, items: activeItems, state });
    });

    const refresh = store.refresh(ctx, workspaceId, threadId);
    await listStarted.promise;
    await store.append(ctx, workspaceId, threadId, messageInput);
    oldSnapshot.resolve(Response.json({ ok: true, items: status === "pending" ? [] : [item], state }));
    await refresh;

    assert.deepEqual(store.itemsFor(threadId), activeItems);
    assert.equal(listCalls, 2);
  });
}

test("入队尚未收到回执时，列表读取等回执收口后再确认队列", async t => {
  setActivePinia(createPinia());
  const store = useThreadQueueStore();
  const appendStarted = Promise.withResolvers<void>();
  const appendAck = Promise.withResolvers<Response>();
  let listCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const route = new URL(url).pathname;
    if (route === "/api/threads/queue/append") {
      appendStarted.resolve();
      return appendAck.promise;
    }
    assert.equal(route, "/api/threads/queue/list");
    listCalls++;
    return Response.json({ ok: true, items: [], state });
  });

  const append = store.append(ctx, workspaceId, threadId, messageInput);
  await appendStarted.promise;
  const refresh = store.refresh(ctx, workspaceId, threadId);
  await new Promise<void>(resolve => setImmediate(resolve));
  const listCallsBeforeAck = listCalls;
  appendAck.resolve(Response.json({ ok: true, item }));
  await Promise.all([append, refresh]);

  assert.equal(listCallsBeforeAck, 0);
  assert.equal(listCalls, 1);
  assert.equal(store.itemCountFor(threadId), 0);
});

test("迟到的队列快照不能把手动移除的消息加回来", async t => {
  setActivePinia(createPinia());
  const store = useThreadQueueStore();
  const listStarted = Promise.withResolvers<void>();
  const oldSnapshot = Promise.withResolvers<Response>();
  let listCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const route = new URL(url).pathname;
    if (route === "/api/threads/queue/remove") return Response.json({ ok: true });
    assert.equal(route, "/api/threads/queue/list");
    if (++listCalls === 1) {
      listStarted.resolve();
      return oldSnapshot.promise;
    }
    return Response.json({ ok: true, items: [], state });
  });

  const refresh = store.refresh(ctx, workspaceId, threadId);
  await listStarted.promise;
  await store.remove(ctx, workspaceId, threadId, item.id);
  oldSnapshot.resolve(Response.json({ ok: true, items: [item], state }));
  await refresh;

  assert.equal(store.itemCountFor(threadId), 0);
  assert.equal(listCalls, 2);
});

test("在途列表读取失败后，仍执行同期合并进来的刷新", async t => {
  setActivePinia(createPinia());
  const store = useThreadQueueStore();
  const listStarted = Promise.withResolvers<void>();
  const oldResponse = Promise.withResolvers<Response>();
  let listCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(new URL(url).pathname, "/api/threads/queue/list");
    if (++listCalls === 1) {
      listStarted.resolve();
      return oldResponse.promise;
    }
    return Response.json({ ok: true, items: [item], state });
  });

  const original = assert.rejects(store.refresh(ctx, workspaceId, threadId), /队列读取失败/u);
  await listStarted.promise;
  const trailing = store.ingestServerEvent(ctx, workspaceId, threadId);
  const alsoTrailing = store.refresh(ctx, workspaceId, threadId);
  const allRefreshes = Promise.all([original, trailing, alsoTrailing]);
  oldResponse.resolve(Response.json({ ok: false, code: "CLIENT_ERROR", message: "队列读取失败" }, { status: 503 }));
  await allRefreshes;

  assert.equal(listCalls, 2);
  assert.deepEqual(store.itemsFor(threadId), [item]);
});
