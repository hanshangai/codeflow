import assert from "node:assert/strict";
import test from "node:test";
import { createPinia, setActivePinia } from "pinia";
import type { DesktopApiRequest, DesktopApiResponse, DesktopBridgeApi } from "@codeflowai/shared";
import { requestDesktopApi } from "../src/services/desktop.ts";
import { requestJson } from "../src/api/request.ts";
import { useChatStore } from "../src/store/chat.ts";
import {
  activateWorkspacePersistenceScope, checkWorkspacePersistenceRecovery, getWorkspacePersistenceFailure,
  captureWorkspacePersistenceRequest, rememberWorkspacePersistenceFailure, handleWorkspacePersistenceFailure, retireWorkspacePersistenceRequests, isWorkspacePersistenceFailure,
} from "../src/utils/workspacePersistenceFailure.ts";

/** 真实请求入口只替换 preload；保留返回失败、短路和恢复的全部状态转换。 */
function fixture(t: test.TestContext) {
  activateWorkspacePersistenceScope(`account:${Math.random()}`);
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: DesktopApiRequest[] = [];
  let respond = (_request: DesktopApiRequest): DesktopApiResponse | Promise<DesktopApiResponse> => failure();
  const bridge = { request(request: DesktopApiRequest) { calls.push(structuredClone(request)); return Promise.resolve(respond(request)); },
    getState: async () => ({ status: "ready" }) } as unknown as DesktopBridgeApi;
  Object.defineProperty(globalThis, "window", { configurable: true, value: { codeflowDesktop: bridge } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "window", original); else Reflect.deleteProperty(globalThis, "window"); activateWorkspacePersistenceScope(`after:${Math.random()}`); });
  return { calls, bridge, respond(value: typeof respond) { respond = value; } };
}

/** 同一个根因可被不同API请求重复返回，故障身份不能使用各次请求ID。 */
function failure(faultId = "event-effects:batch-1", workspaceId = "local:ws", requestId = "read-1"): DesktopApiResponse {
  return { status: 503, body: { ok: false, code: "CLIENT_DB_LOCK_TIMEOUT", message: "等待工作区数据库锁超时",
    details: { workspaceId, faultId, originRequestId: faultId, requestId, phase: "exclusive-acquire", sqliteCode: 5 } } };
}

test("同工作区十一类请求合并为一处故障，后续不发桥且仍返回失败", async t => {
  const f = fixture(t);
  const methods = ["threads.load", "threads.presentation", "threads.queue.list", "threads.prefs", "threads.draft.get", "threads.fileChanges.list", "threads.managedServices.list", "orch.chat.get", "reminders.items", "threads.list", "threads.groups.list"];
  for (const method of methods) {
    const result = await requestDesktopApi({ method, body: { workspaceId: "local:ws", threadId: "thread" } } as DesktopApiRequest);
    assert.equal(result.ok, false);
  }
  assert.equal(f.calls.length, 1);
  const state = getWorkspacePersistenceFailure("local:ws");
  assert.equal(state?.faultId, "event-effects:batch-1");
  assert.equal(state?.operations.length, 11);
  assert.equal(state?.requests[0]?.requestId, "read-1");
});

test("owner确认的普通写入故障同样暂停重复查询，未知Writer业务错误不误判冻结", async t => {
  const f = fixture(t);
  f.respond(() => ({ status: 503, body: { ok: false, code: "WORKSPACE_PERSISTENCE_FAILED",
    message: "工作区数据保存失败", details: { workspaceId: "local:ws", faultId: "batch-36", requestId: "read-1", sourceCode: "CLIENT_DB_WRITER_OPERATION_FAILED" } } }));
  await requestDesktopApi({ method: "threads.load", body: { workspaceId: "local:ws", threadId: "thread" } });
  const result = await requestDesktopApi({ method: "threads.draft.get", body: { workspaceId: "local:ws", threadId: "thread" } });
  assert.equal(result.ok, false);
  assert.equal(f.calls.length, 1);
  assert.equal(getWorkspacePersistenceFailure("local:ws")?.code, "WORKSPACE_PERSISTENCE_FAILED");
  assert.equal(rememberWorkspacePersistenceFailure({ code: "CLIENT_DB_WRITER_OPERATION_FAILED", message: "business request failed" }, "local:other", "test"), false);
});

test("HTTP映射本机入口与直接桥接共用故障状态，其他工作区不受影响", async t => {
  const f = fixture(t);
  await requestDesktopApi({ method: "threads.load", body: { workspaceId: "local:ws", threadId: "thread" } });
  const result = await requestJson({ serverWsOrigin: "", sessionToken: null, webSessionId: null, desktopClientId: "local" },
    { method: "GET", path: "/api/threads/draft?workspaceId=local%3Aws&threadId=thread" });
  assert.equal(result.ok, false);
  assert.equal(f.calls.length, 1);
  f.respond(() => ({ status: 200, body: { ok: true } }));
  assert.equal((await requestDesktopApi({ method: "threads.list", body: { workspaceId: "local:other" } })).ok, true);
  assert.equal(f.calls.length, 2);
});

test("恢复检查失败保留故障，明确ready后才清除且停止请求可穿过屏障", async t => {
  const f = fixture(t);
  await requestDesktopApi({ method: "threads.load", body: { workspaceId: "local:ws", threadId: "thread" } });
  const state = getWorkspacePersistenceFailure("local:ws")!;
  assert.equal(await checkWorkspacePersistenceRecovery(state, requestDesktopApi), false);
  assert.ok(getWorkspacePersistenceFailure("local:ws"));
  assert.equal(f.calls.at(-1)?.method, "runtime.persistence.status");
  f.respond(() => ({ status: 200, body: { ok: true, workspaceId: "local:ws", status: "ready" } }));
  await requestDesktopApi({ method: "turns.interrupt", body: { workspaceId: "local:ws", threadId: "thread", turnId: "turn" } });
  assert.equal(f.calls.at(-1)?.method, "turns.interrupt");
  for (const method of ["threads.rollback", "threads.rollback.preview", "threads.delete", "threads.summary"] as const) {
    await requestDesktopApi({ method, body: { workspaceId: "local:ws", threadId: "thread" } });
    assert.equal(f.calls.at(-1)?.method, method);
  }
  assert.equal(await checkWorkspacePersistenceRecovery(state, requestDesktopApi), true);
  assert.equal(getWorkspacePersistenceFailure("local:ws"), null);
});

test("旧恢复响应不能清除新故障或新登录的故障状态", async t => {
  const f = fixture(t);
  await requestDesktopApi({ method: "threads.load", body: { workspaceId: "local:ws", threadId: "thread" } });
  const old = getWorkspacePersistenceFailure("local:ws")!;
  let resolve!: (value: DesktopApiResponse) => void;
  f.respond(() => new Promise(done => { resolve = done; }));
  const pending = checkWorkspacePersistenceRecovery(old, requestDesktopApi);
  rememberWorkspacePersistenceFailure(failure("new-fault").body, "local:ws", "threads.load");
  resolve({ status: 200, body: { ok: true, workspaceId: "local:ws", status: "ready" } });
  assert.equal(await pending, false);
  assert.equal(getWorkspacePersistenceFailure("local:ws")?.faultId, "new-fault");
  const epoch = captureWorkspacePersistenceRequest("local:ws");
  activateWorkspacePersistenceScope("new-account");
  rememberWorkspacePersistenceFailure(failure().body, "local:ws", "threads.load", epoch);
  assert.equal(getWorkspacePersistenceFailure("local:ws"), null);
});

test("未知错误不误判为数据库故障，旧通用错误只兼容精确消息", t => {
  fixture(t);
  assert.equal(handleWorkspacePersistenceFailure(new Error("等待工作区数据库锁超时"), { workspaceId: "local:ws" }), false);
  assert.equal(rememberWorkspacePersistenceFailure({ ok: false, code: "CONFLICT", message: "等待工作区数据库锁超时" }, "local:ws", "threads.load"), false);
  assert.equal(rememberWorkspacePersistenceFailure({ ok: false, code: "DESKTOP_API_REQUEST_FAILED", message: "等待工作区数据库锁超时" }, "local:ws", "threads.load"), true);
  assert.ok(getWorkspacePersistenceFailure("local:ws"));
  assert.equal(handleWorkspacePersistenceFailure(Object.assign(new Error("等待工作区数据库锁超时"), { code: "CLIENT_DB_LOCK_DIAGNOSTIC_FAILED" }), { workspaceId: "local:ws" }), false);
  assert.equal(handleWorkspacePersistenceFailure(new Error("等待工作区数据库锁超时"), { workspaceId: "local:ws" }), true);
});

test("运行时换代保留故障且拒绝旧响应，必须由新运行时明确检查恢复", async t => {
  const f = fixture(t);
  await requestDesktopApi({ method: "threads.load", body: { workspaceId: "local:ws", threadId: "thread" } });
  const epoch = captureWorkspacePersistenceRequest("local:ws"), previous = getWorkspacePersistenceFailure("local:ws")!;
  retireWorkspacePersistenceRequests();
  assert.ok(getWorkspacePersistenceFailure("local:ws"));
  rememberWorkspacePersistenceFailure(failure("stale-process").body, "local:ws", "threads.load", epoch);
  assert.equal(getWorkspacePersistenceFailure("local:ws")?.faultId, previous.faultId);
  f.respond(() => ({ status: 200, body: { ok: true, workspaceId: "local:ws", status: "ready" } }));
  assert.equal(await checkWorkspacePersistenceRecovery(previous, requestDesktopApi), false);
  assert.ok(getWorkspacePersistenceFailure("local:ws"));
  assert.equal(await checkWorkspacePersistenceRecovery(getWorkspacePersistenceFailure("local:ws")!, requestDesktopApi), true);
});

test("健康检查成功退休该工作区在途失败，旧响应不能重新建立故障", async t => {
  const f = fixture(t);
  const waiting: Array<(response: DesktopApiResponse) => void> = [];
  f.respond(() => new Promise(resolve => waiting.push(resolve)));
  const first = requestDesktopApi({ method: "threads.load", body: { workspaceId: "local:ws", threadId: "first" } });
  const late = requestDesktopApi({ method: "threads.load", body: { workspaceId: "local:ws", threadId: "late" } });
  waiting[0]!(failure()); await first;
  f.respond(() => ({ status: 200, body: { ok: true, workspaceId: "local:ws", status: "ready" } }));
  assert.equal(await checkWorkspacePersistenceRecovery(getWorkspacePersistenceFailure("local:ws")!, requestDesktopApi), true);
  waiting[1]!(failure()); await late;
  assert.equal(getWorkspacePersistenceFailure("local:ws"), null);
});

test("旧故障晚响应不能覆盖新故障，其他工作区在途失败仍能登记", async t => {
  const f = fixture(t);
  const waiting: Array<(response: DesktopApiResponse) => void> = [];
  f.respond(() => new Promise(resolve => waiting.push(resolve)));
  const first = requestDesktopApi({ method: "threads.load", body: { workspaceId: "local:ws", threadId: "first" } });
  const late = requestDesktopApi({ method: "threads.load", body: { workspaceId: "local:ws", threadId: "late" } });
  const other = requestDesktopApi({ method: "threads.load", body: { workspaceId: "local:other", threadId: "other" } });
  waiting[0]!(failure("fault-a")); await first;
  f.respond(() => failure("fault-b"));
  await checkWorkspacePersistenceRecovery(getWorkspacePersistenceFailure("local:ws")!, requestDesktopApi);
  waiting[1]!(failure("fault-a")); await late;
  assert.equal(getWorkspacePersistenceFailure("local:ws")?.faultId, "fault-b");
  waiting[2]!(failure("other-fault", "local:other")); await other;
  assert.equal(getWorkspacePersistenceFailure("local:other")?.faultId, "other-fault");
});

test("资源失败保留原错误码，同文案的其他错误不能被统一故障隐藏", async t => {
  fixture(t);
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
  setActivePinia(createPinia());
  const chat = useChatStore();
  const workspaceId = "server-workspace", threadId = "thread";
  rememberWorkspacePersistenceFailure(failure("known", workspaceId).body, workspaceId, "threads.load");
  const ctx = { serverWsOrigin: "ws://server", sessionToken: "test", webSessionId: "web" };
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: false, code: "INTERNAL_ERROR", message: "等待工作区数据库锁超时" })));
  await assert.rejects(chat.refreshThreadFileChanges(ctx, { workspaceId, threadId, force: true }));
  const fileCause = chat.fileChangesByThreadId[threadId]?.errorCause as { code: string };
  assert.equal(fileCause.code, "INTERNAL_ERROR");
  assert.equal(isWorkspacePersistenceFailure(fileCause, workspaceId), false);
  chat.setThreadManagedServicesScope(threadId, { visible: true, threadId });
  await assert.rejects(chat.refreshThreadManagedServices(ctx, { workspaceId, threadId, force: true }));
  const serviceCause = chat.managedServicesByThreadId[threadId]?.errorCause as { code: string };
  assert.equal(serviceCause.code, "INTERNAL_ERROR");
  assert.equal(isWorkspacePersistenceFailure(serviceCause, workspaceId), false);
  chat.loadedThreads[threadId] = true;
  chat.threadPresentationVersionByThreadId[threadId] = 1;
  await assert.rejects(chat.refreshThreadPresentation(ctx, { workspaceId, threadId, version: 2 }));
  const presentationCause = chat.threadPresentationErrorCauseByThreadId[threadId] as { code: string };
  assert.equal(presentationCause.code, "INTERNAL_ERROR");
  assert.equal(isWorkspacePersistenceFailure(presentationCause, workspaceId), false);
  chat.clearThreadReplayState(threadId);
  assert.equal(chat.threadPresentationErrorCauseByThreadId[threadId], undefined);
});
