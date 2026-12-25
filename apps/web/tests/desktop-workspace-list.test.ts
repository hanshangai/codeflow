import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadId, WorkspaceSummary } from "@codeflowai/shared";
import { listWorkspaces } from "../src/api/workspaces/index.ts";
import { isCancelledRequestError } from "../src/api/request.ts";
import { createPinia, setActivePinia } from "pinia";
import { useConfigStore } from "../src/store/config.ts";
import { useChatStore } from "../src/store/chat.ts";
import { useWorkspacesStore } from "../src/store/workspaces.ts";

const local = { id: "desktop:local", title: "Local", path: "C:/project", createdAt: 1, updatedAt: 1, kind: "local" } as WorkspaceSummary;
const shared = { id: "shared:joined", title: "Joined", path: "Joined", createdAt: 2, updatedAt: 2, kind: "shared", entryStatus: "host_offline" } as WorkspaceSummary;
const online = { serverWsOrigin: "wss://cloud.test", sessionToken: "session", webSessionId: "web", desktopClientId: "desktop" };

/** 只模拟 IPC 与 HTTP 边界；执行真实列表聚合和请求取消逻辑。 */
function fixture(t: test.TestContext, desktop = true) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: string[] = [];
  const bridge = { getState: async () => ({}), request: async () => { calls.push("local"); return { status: 200, body: { ok: true, workspaces: [local] } }; } };
  const fakeWindow = Object.assign(new EventTarget(), { location: new URL("https://cloud.test/chat"), history: { replaceState() {} } },
    desktop ? { codeflowDesktop: bridge } : {});
  Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, "window", descriptor); else Reflect.deleteProperty(globalThis, "window"); });
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(url));
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer session");
    return new Response(JSON.stringify({ ok: true, workspaces: [
      { ...local, hostedSharedCount: 1 }, shared,
    ], workspaceListAuthoritative: true, activeClientCount: 1, workspaceListSuccessCount: 1, workspaceListFailureCount: 0 }));
  });
  return { calls, bridge };
}

test("桌面联网列表合并已加入共享入口并保留本地托管标记，不重复本地条目", async t => {
  const f = fixture(t);
  const result = await listWorkspaces(online, { currentWorkspaceId: shared.id });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.workspaces.map(w => w.id), [local.id, shared.id]);
  assert.equal(result.workspaces[0]?.hostedSharedCount, 1);
  assert.equal(result.workspaces[1]?.entryStatus, "host_offline");
  assert.equal(result.workspaceListAuthoritative, true);
  assert.deepEqual(f.calls, ["local", "https://cloud.test/api/workspaces?currentWorkspaceId=shared%3Ajoined"]);
});

test("Server 权威列表移除工作区时不保留本机过期入口", async t => {
  const f = fixture(t);
  const deleted = { ...local, id: "desktop:deleted" as WorkspaceSummary["id"], title: "已删除" };
  f.bridge.request = async () => ({ status: 200, body: { ok: true, workspaces: [deleted, local] } });
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    ok: true,
    workspaces: [local],
    workspaceListAuthoritative: true,
    activeClientCount: 1,
    workspaceListSuccessCount: 1,
    workspaceListFailureCount: 0,
  })));
  const result = await listWorkspaces(online);
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.workspaces.map(workspace => workspace.id), [local.id]);
});

for (const ctx of [{ ...online, sessionToken: null }, { ...online, webSessionId: null }]) {
  test(`桌面未登录或云连接断开时仍独立读取本地：${ctx.sessionToken === null ? "logout" : "offline"}`, async t => {
    const f = fixture(t);
    const result = await listWorkspaces(ctx);
    assert.deepEqual(result, { ok: true, workspaces: [local] });
    assert.deepEqual(f.calls, ["local"]);
  });
}

test("云端没有本机投影时，合并列表仍保留 IPC 的本地工作区", async t => {
  fixture(t);
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, workspaces: [shared] })));
  const result = await listWorkspaces(online);
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.workspaces, [local, shared]);
});

test("桌面断网时只刷新本机目录，当前共享工作区的名称仍可查到", async t => {
  const f = fixture(t);
  setActivePinia(createPinia());
  const config = useConfigStore(), store = useWorkspacesStore();
  config.serverWsOrigin = online.serverWsOrigin;
  config.sessionToken = online.sessionToken;
  config.webSessionId = online.webSessionId;
  config.workspaceId = shared.id;
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true,
    workspaces: [{ ...shared, entryStatus: "available" }],
  })));
  await store.refresh(online);
  assert.equal(store.byId.get(shared.id)?.title, shared.title);

  config.setConnectionStatus("reconnecting");
  await store.refresh({ ...online, webSessionId: null });
  assert.equal(config.workspaceId, shared.id);
  assert.equal(store.byId.get(shared.id)?.title, shared.title);
  assert.equal(store.byId.get(shared.id)?.entryStatus, "host_offline");
  assert.deepEqual(f.calls, ["local", "local"]);

  config.webSessionId = "web-reconnected";
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, workspaces: [] })));
  await store.refresh({ ...online, webSessionId: config.webSessionId });
  assert.equal(store.byId.has(shared.id), false, "云端新目录缺少该条目时不保留旧缓存");
});

test("本机目录刷新不重新拼回另一台机器的本地工作区", async t => {
  fixture(t);
  setActivePinia(createPinia());
  const config = useConfigStore(), store = useWorkspacesStore();
  const remote = { ...local, id: "other:workspace" as WorkspaceSummary["id"] };
  config.serverWsOrigin = online.serverWsOrigin;
  config.sessionToken = online.sessionToken;
  config.webSessionId = online.webSessionId;
  config.workspaceId = remote.id;
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, workspaces: [remote] })));
  await store.refresh(online);

  config.setConnectionStatus("reconnecting");
  await store.refresh({ ...online, webSessionId: null });
  assert.equal(store.byId.has(remote.id), false);

  config.sessionToken = "another-session";
  await store.refresh({ ...online, sessionToken: config.sessionToken, webSessionId: null });
  assert.equal(store.byId.has(remote.id), false);
});

test("桌面掉线重连时，云端只返回其他工作区或空目录均不覆盖当前选择", async t => {
  fixture(t);
  setActivePinia(createPinia());
  const config = useConfigStore(), store = useWorkspacesStore();
  const remote = { ...local, id: "other:workspace" as WorkspaceSummary["id"] };
  config.serverWsOrigin = online.serverWsOrigin;
  config.sessionToken = online.sessionToken;
  config.webSessionId = online.webSessionId;
  config.workspaceId = remote.id;
  const counts = { workspaceListAuthoritative: true, activeClientCount: 1, workspaceListSuccessCount: 1, workspaceListFailureCount: 0 };
  let listed = [remote];
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, workspaces: listed, ...counts })));
  await store.refresh(online);
  const chat = useChatStore();
  chat.selectedThreadId = "thread_current" as ThreadId;
  config.setConnectionStatus("reconnecting");
  await store.refresh({ ...online, webSessionId: null });
  assert.equal(config.workspaceId, remote.id);
  config.setConnectionStatus("connected");
  config.webSessionId = online.webSessionId;
  for (const entries of [[local], [], [remote, local]]) {
    listed = entries;
    await store.refresh(online);
    assert.equal(config.workspaceId, remote.id);
    assert.equal(chat.selectedThreadId, "thread_current");
  }
  assert.equal(store.byId.has(remote.id), true);
});

test("仅使用针对请求中旧选择的移除确认，不能覆盖刷新期间的主动切换", async t => {
  fixture(t);
  setActivePinia(createPinia());
  const config = useConfigStore(), store = useWorkspacesStore();
  config.serverWsOrigin = online.serverWsOrigin;
  config.sessionToken = online.sessionToken;
  config.webSessionId = online.webSessionId;
  const remoteId = "other:workspace" as WorkspaceSummary["id"];
  const laterId = "other:next" as WorkspaceSummary["id"];
  config.workspaceId = remoteId;
  let start!: () => void, release!: (response: Response) => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const removed = { ok: true, workspaces: [local], currentWorkspaceRemoved: true, workspaceListAuthoritative: true,
    activeClientCount: 1, workspaceListSuccessCount: 1, workspaceListFailureCount: 0 };
  t.mock.method(globalThis, "fetch", async () => {
    start();
    return new Promise<Response>(resolve => { release = resolve; });
  });
  const refreshing = store.refresh(online);
  await started;
  config.switchWorkspace(laterId);
  release(new Response(JSON.stringify(removed)));
  await refreshing;
  assert.equal(config.workspaceId, laterId);

  config.switchWorkspace(remoteId);
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(removed)));
  await store.refresh(online);
  assert.equal(config.workspaceId, local.id);

  config.switchWorkspace(remoteId);
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ...removed, workspaces: [] })));
  await store.refresh(online);
  assert.equal(config.workspaceId, "");
});

test("收到当前共享工作区明确无权限时可以改选", async t => {
  fixture(t);
  setActivePinia(createPinia());
  const config = useConfigStore(), store = useWorkspacesStore();
  config.serverWsOrigin = online.serverWsOrigin;
  config.sessionToken = online.sessionToken;
  config.webSessionId = online.webSessionId;
  config.workspaceId = shared.id;
  const forbidden = { ...shared, entryStatus: "forbidden" as const };
  let listed: WorkspaceSummary[] = [forbidden];
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, workspaces: listed, workspaceListAuthoritative: true })));
  await store.refresh(online);
  assert.equal(config.workspaceId, "");
  assert.deepEqual(store.selectableWorkspaces, []);

  config.switchWorkspace(shared.id);
  listed = [forbidden, local];
  await store.refresh(online);
  assert.equal(config.workspaceId, local.id);
});

test("失权工作区不能通过激活稳定性检查继续作为可用选择", () => {
  setActivePinia(createPinia());
  const config = useConfigStore();
  config.workspaceId = shared.id;
  const store = useWorkspacesStore();
  store.workspaces = [{ ...shared, entryStatus: "forbidden" as const }];
  assert.equal(store.selectableWorkspaces.length, 0);
});

test("共享订阅确认失权时改选，并排除目录里的旧条目", t => {
  fixture(t);
  setActivePinia(createPinia());
  const config = useConfigStore(), store = useWorkspacesStore();
  config.workspaceId = shared.id;
  store.workspaces = [shared, local];

  assert.equal(store.applySharedWorkspaceActivationFailure(shared.id, "SHARED_WORKSPACE_HOST_UNAVAILABLE", "Offline"), false);
  assert.equal(config.workspaceId, shared.id);
  assert.equal(store.applySharedWorkspaceActivationFailure(shared.id, "SHARED_WORKSPACE_MEMBER_REQUIRED", "Revoked"), true);
  assert.equal(config.workspaceId, local.id);
  assert.deepEqual(store.selectableWorkspaces, [local]);
  assert.equal(store.applySharedWorkspaceActivationFailure(shared.id, "SHARED_WORKSPACE_FORBIDDEN", "Late denial"), false);
  assert.equal(config.workspaceId, local.id);

  config.workspaceId = shared.id;
  store.workspaces = [];
  assert.equal(store.applySharedWorkspaceActivationFailure(shared.id, "SHARED_WORKSPACE_NOT_FOUND", "Removed"), true);
  assert.equal(config.workspaceId, "");
});

test("本机目录刷新完成前切换工作区，不沿旧选择拼接缓存", async t => {
  const f = fixture(t);
  setActivePinia(createPinia());
  const config = useConfigStore(), store = useWorkspacesStore();
  config.serverWsOrigin = online.serverWsOrigin;
  config.sessionToken = online.sessionToken;
  config.webSessionId = online.webSessionId;
  config.workspaceId = shared.id;
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, workspaces: [shared] })));
  await store.refresh(online);

  let release!: (response: Awaited<ReturnType<typeof f.bridge.request>>) => void;
  f.bridge.request = () => new Promise(resolve => { release = resolve; });
  const refreshing = store.refresh({ ...online, webSessionId: null });
  config.workspaceId = local.id;
  release({ status: 200, body: { ok: true, workspaces: [local] } });
  await refreshing;
  assert.equal(store.byId.has(shared.id), false);
  assert.equal(config.workspaceId, local.id);
});

test("桌面重连时启动云端目录读取，旧的本机读取完成后不能覆盖结果", async t => {
  const f = fixture(t);
  setActivePinia(createPinia());
  const config = useConfigStore(), store = useWorkspacesStore();
  config.serverWsOrigin = online.serverWsOrigin;
  config.sessionToken = online.sessionToken;
  config.workspaceId = local.id;
  const request = f.bridge.request;
  let release!: (response: Awaited<ReturnType<typeof request>>) => void;
  f.bridge.request = () => new Promise(resolve => { release = resolve; });
  const offline = store.refresh({ ...online, webSessionId: null });
  assert.ok(release);

  f.bridge.request = request;
  config.webSessionId = online.webSessionId;
  const reconnected = store.refresh(online);
  release({ status: 200, body: { ok: true, workspaces: [local] } });
  await Promise.all([offline, reconnected]);
  assert.equal(store.byId.get(shared.id)?.title, shared.title);
  assert.equal(f.calls.filter(call => call !== "local").length, 1);
});

test("桌面重连后不复用上一条云连接发起的目录请求", async t => {
  fixture(t);
  setActivePinia(createPinia());
  const config = useConfigStore(), store = useWorkspacesStore();
  config.serverWsOrigin = online.serverWsOrigin;
  config.sessionToken = online.sessionToken;
  config.webSessionId = online.webSessionId;
  config.workspaceId = shared.id;
  let release!: (response: Response) => void, started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(globalThis, "fetch", async () => {
    started();
    return new Promise<Response>(resolve => { release = resolve; });
  });
  const old = store.refresh(online);
  await ready;

  config.setConnectionStatus("reconnecting");
  config.webSessionId = "web-reconnected";
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, workspaces: [shared] })));
  const reconnected = store.refresh({ ...online, webSessionId: config.webSessionId });
  release(new Response(JSON.stringify({ ok: true, workspaces: [] })));
  await Promise.all([old, reconnected]);
  assert.equal(store.byId.get(shared.id)?.title, shared.title);
});

test("首次启动显式仅读本机时，已有云会话也不等待账号列表", async t => {
  const f = fixture(t);
  assert.deepEqual(await listWorkspaces(online, { localOnly: true }), { ok: true, workspaces: [local] });
  assert.deepEqual(f.calls, ["local"]);
});

test("云端列表失败显式返回原失败，不能伪装成只有本地的成功列表", async t => {
  fixture(t);
  const failure = { ok: false, code: "FORBIDDEN", message: "共享工作区权限读取失败", details: { requestId: "cloud-list" } };
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(failure), { status: 403 }));
  assert.deepEqual(await listWorkspaces(online), failure);
});

test("本机列表失败时停止聚合，不继续发起云请求", async t => {
  const f = fixture(t);
  f.bridge.request = async () => { throw new Error("LOCAL_LIST_FAILED"); };
  await assert.rejects(listWorkspaces(online), /LOCAL_LIST_FAILED/);
  assert.deepEqual(f.calls, []);
});

test("取消在途云列表后不返回旧账号的合并结果", async t => {
  fixture(t);
  let release!: (response: Response) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(globalThis, "fetch", async () => { started(); return new Promise<Response>(resolve => { release = resolve; }); });
  const controller = new AbortController();
  const pending = listWorkspaces(online, { signal: controller.signal });
  const rejected = assert.rejects(pending, isCancelledRequestError);
  await ready;
  controller.abort("scope-change");
  release(new Response(JSON.stringify({ ok: true, workspaces: [shared] })));
  await rejected;
});

test("纯 Web 仅请求服务端权威列表", async t => {
  const f = fixture(t, false);
  const result = await listWorkspaces(online);
  assert.equal(result.ok, true);
  assert.deepEqual(f.calls, ["https://cloud.test/api/workspaces"]);
});

for (const [status, restore] of [[200, false], [401, false], [200, true], [401, true]] as const) {
  test(`切换账号并重置列表后，旧云响应 ${status} 不回填共享入口或清除新会话${restore ? "，即使恢复原会话值" : ""}`, async t => {
    fixture(t);
    setActivePinia(createPinia());
    const config = useConfigStore(), store = useWorkspacesStore();
    config.serverWsOrigin = online.serverWsOrigin;
    config.sessionToken = online.sessionToken;
    config.webSessionId = online.webSessionId;
    let release!: (response: Response) => void, started!: () => void, clears = 0;
    const ready = new Promise<void>(resolve => { started = resolve; });
    t.mock.method(globalThis, "fetch", async () => { started(); return new Promise<Response>(resolve => { release = resolve; }); });
    const pending = store.refresh({ ...online, clearSession: () => { clears++; } });
    await ready;
    config.sessionToken = "new-account-session";
    config.webSessionId = "new-web-session";
    if (restore) { config.sessionToken = online.sessionToken; config.webSessionId = online.webSessionId; }
    store.$reset();
    release(new Response(JSON.stringify(status === 200 ? { ok: true, workspaces: [shared] }
      : { ok: false, code: "UNAUTHORIZED", message: "旧会话已退出" }), { status }));
    await pending;
    assert.deepEqual(store.workspaces, []);
    assert.equal(store.lastError, null);
    assert.equal(config.sessionToken, restore ? online.sessionToken : "new-account-session");
    assert.equal(clears, 0);
  });
}

test("当前账号自身收到 401 时保留明确认证失败，不能当作旧账号取消", async t => {
  fixture(t);
  setActivePinia(createPinia());
  const config = useConfigStore(), store = useWorkspacesStore();
  config.serverWsOrigin = online.serverWsOrigin;
  config.sessionToken = online.sessionToken;
  config.webSessionId = online.webSessionId;
  config.authMode = "account";
  config.accountRole = "personal_normal";
  config.userSummary = { userId: "owner" } as typeof config.userSummary;
  config.sessionExpiresAt = Date.now() + 60_000;
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: false, code: "UNAUTHORIZED", message: "账号会话已过期，请重新登录" }), { status: 401 }));
  await assert.rejects(store.refresh({ ...online, ensureSession: () => config.ensureSession(), clearSession: () => config.clearSession() }),
    (error: unknown) => error instanceof Error && /账号会话已过期/u.test(error.message));
  assert.match(store.lastError ?? "", /账号会话已过期/u);
  assert.equal(config.sessionToken, null);
});
