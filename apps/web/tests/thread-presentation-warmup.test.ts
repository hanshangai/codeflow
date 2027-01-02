import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import type { ThreadId, WorkspaceId } from "@codeflowai/shared";
import type { ApiRequestContext } from "../src/api/request.ts";
import {
  cancelThreadPresentationWarmupHover,
  resetThreadPresentationWarmup,
  scheduleThreadPresentationWarmup,
  warmThreadPresentationOnHover,
} from "../src/features/threads/threadPresentationWarmup.ts";

const ctx: ApiRequestContext = { serverWsOrigin: "http://127.0.0.1:39280", sessionToken: "test", webSessionId: "test-web" };

function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

test("会话列表空闲预热仅取最近三条并串行请求 warmOnly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetThreadPresentationWarmup();
  const calls: Array<Record<string, unknown>> = [];
  const gates: Array<() => void> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input, init) => {
    calls.push(JSON.parse(String(init?.body ?? "{}")));
    await new Promise<void>(resolve => gates.push(resolve));
    return Response.json({ ok: true });
  }) as typeof fetch;
  t.after(() => { resetThreadPresentationWarmup(); globalThis.fetch = originalFetch; });
  const workspaceId = "ws-idle" as WorkspaceId;
  scheduleThreadPresentationWarmup(ctx, workspaceId, ["t1", "t2", "t3", "t4"] as ThreadId[]);
  t.mock.timers.tick(800);
  await flush();
  assert.deepEqual(calls, [{ workspaceId: "ws-idle", threadId: "t1", warmOnly: true }]);
  gates.shift()!();
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.threadId, "t2");
  gates.shift()!();
  await flush();
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.threadId, "t3");
  gates.shift()!();
  await flush();
  assert.equal(calls.some(call => call.threadId === "t4"), false, "第 4 条不参与空闲预热");
  scheduleThreadPresentationWarmup(ctx, workspaceId, ["t1"] as ThreadId[]);
  t.mock.timers.tick(800);
  await flush();
  assert.equal(calls.length, 3, "已完成预热的会话不重复请求");
});

test("悬停 150ms 后才预热，移出取消且共享空间跳过", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetThreadPresentationWarmup();
  const calls: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input, init) => {
    calls.push(JSON.parse(String(init?.body ?? "{}")));
    return Response.json({ ok: true });
  }) as typeof fetch;
  t.after(() => { resetThreadPresentationWarmup(); globalThis.fetch = originalFetch; });
  const workspaceId = "ws-hover" as WorkspaceId;
  const threadId = "hover-thread" as ThreadId;
  warmThreadPresentationOnHover(ctx, workspaceId, threadId);
  t.mock.timers.tick(149);
  await flush();
  assert.equal(calls.length, 0);
  cancelThreadPresentationWarmupHover(threadId);
  t.mock.timers.tick(10);
  await flush();
  assert.equal(calls.length, 0);
  warmThreadPresentationOnHover(ctx, workspaceId, threadId);
  t.mock.timers.tick(150);
  await flush();
  assert.deepEqual(calls, [{ workspaceId: "ws-hover", threadId: "hover-thread", warmOnly: true }]);
  warmThreadPresentationOnHover(ctx, "shared:ws" as WorkspaceId, "shared-thread" as ThreadId);
  t.mock.timers.tick(150);
  await flush();
  assert.equal(calls.length, 1);
});

test("切换工作区会中止在途预热并丢弃旧工作区任务", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetThreadPresentationWarmup();
  const calls: Array<Record<string, unknown>> = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  const gates: Array<() => void> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input, init) => {
    calls.push(JSON.parse(String(init?.body ?? "{}")));
    signals.push(init?.signal);
    await new Promise<void>(resolve => gates.push(resolve));
    return Response.json({ ok: true });
  }) as typeof fetch;
  t.after(() => { resetThreadPresentationWarmup(); globalThis.fetch = originalFetch; });
  scheduleThreadPresentationWarmup(ctx, "ws-old" as WorkspaceId, ["old-1", "old-2"] as ThreadId[]);
  t.mock.timers.tick(800);
  await flush();
  assert.equal(calls.length, 1);
  resetThreadPresentationWarmup("ws-new");
  assert.equal(signals[0]?.aborted, true, "旧工作区的在途预热应被中止");
  scheduleThreadPresentationWarmup(ctx, "ws-new" as WorkspaceId, ["new-1", "new-2"] as ThreadId[]);
  t.mock.timers.tick(800);
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.threadId, "new-1");
  gates.shift()!();
  await flush();
  assert.equal(calls.length, 2, "旧任务收尾不能释放新工作区的运行槽，新队列仍保持单飞");
  gates.shift()!();
  await flush();
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.threadId, "new-2");
  gates.shift()!();
  await flush();
});

test("会话列表接入空闲与悬停预热，且跳过已加载与非普通会话", () => {
  const source = fs.readFileSync(new URL("../src/features/threads/components/thread-list.vue", import.meta.url), "utf8");
  assert.match(source, /scheduleThreadPresentationWarmup\(ctx\.value, workspaceId as WorkspaceId, threadIds as ThreadId\[\]\)/u);
  assert.match(source, /warmThreadPresentationOnHover\(ctx\.value, config\.workspaceId, item\.id\)/u);
  assert.match(source, /@mouseenter="onThreadItemHover\(item\)"/u);
  assert.match(source, /@mouseleave="onThreadItemLeave\(item\)"/u);
  assert.match(source, /chat\.loadedThreads\[String\(item\.id\)\]/u);
  assert.match(source, /\(item\.threadType \?\? "chat"\) === "chat"/u);
});

test("H5 首页会话列表同样在空闲时预热最近普通会话", () => {
  const source = fs.readFileSync(new URL("../src/features/office-h5/components/H5WorkbenchHome.vue", import.meta.url), "utf8");
  assert.match(source, /scheduleThreadPresentationWarmup\(ctx\.value, workspaceId as WorkspaceId, threadIds as ThreadId\[\]\)/u);
  assert.match(source, /resetThreadPresentationWarmup\(workspaceId\)/u);
  assert.match(source, /resetThreadPresentationWarmup\(\);/u);
  assert.match(source, /chat\.loadedThreads\[String\(thread\.id\)\]/u);
  assert.match(source, /activeFilter\.value !== "current"/u);
});
