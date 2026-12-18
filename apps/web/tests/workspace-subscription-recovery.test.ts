import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createPinia, setActivePinia } from "pinia";
import ts from "typescript";
import { effectScope, nextTick, reactive, ref, watch } from "vue";
import type { WorkspaceId } from "@codeflowai/shared";
import { createWebSocketClient } from "../src/services/ws.ts";
import { useConfigStore } from "../src/store/config.ts";
import { useChatStore } from "../src/store/chat.ts";
import { usePresenceStore } from "../src/store/presence.ts";
import { useEngineStore } from "../src/store/engine.ts";

import { workspaceSubscriptionMatchesSelection } from "../src/utils/workspaceId.ts";

const shellSource = readFileSync(new URL("../src/composables/useAppShell.ts", import.meta.url), "utf8");
const wsSource = readFileSync(new URL("../src/services/ws.ts", import.meta.url), "utf8");

test("订阅覆盖判定按共享 topic 与本地别名链分别比对", () => {
  assert.equal(workspaceSubscriptionMatchesSelection(null, "workspace-a"), false);
  assert.equal(workspaceSubscriptionMatchesSelection("", "workspace-a"), false);
  assert.equal(workspaceSubscriptionMatchesSelection("workspace-a", "workspace-a"), true);
  assert.equal(workspaceSubscriptionMatchesSelection("workspace-a", "workspace-b"), false);
  // 未选中工作区时不存在订阅要求。
  assert.equal(workspaceSubscriptionMatchesSelection(null, ""), true);
  // 共享工作区按共享 topic 比对，不参与本地别名链。
  assert.equal(workspaceSubscriptionMatchesSelection("shared:topic-1", "shared:topic-1"), true);
  assert.equal(workspaceSubscriptionMatchesSelection("shared:topic-1", "shared:topic-2"), false);
  assert.equal(workspaceSubscriptionMatchesSelection("shared:topic-1", "workspace-a"), false);
});

/** 执行工作台的真实恢复监听；用可控的在线状态和真实会话 Store 验证调度顺序。 */
function recoveryFixture(t: test.TestContext) {
  setActivePinia(createPinia());
  const chat = useChatStore();
  const config = reactive({ workspaceId: "remote:project", connected: true });
  const presence = reactive({ activeWorkspaceSnapshotReady: false, activeWorkspaceClientState: "unknown",
    /** 使用和生产 Store 一致的在线判定。 */
    get isCurrentWorkspaceClientOnline() { return this.activeWorkspaceClientState === "online"; } });
  const refreshes: string[] = [];
  const ast = ts.createSourceFile("shell.ts", shellSource, ts.ScriptTarget.Latest, true);
  const shell = ast.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "useAppShell");
  assert.ok(shell?.body);
  const watches = shell.body.statements.filter(statement => ts.isExpressionStatement(statement)
    && ts.isCallExpression(statement.expression) && statement.expression.expression.getText(ast) === "watch"
    && /chat\.requestWorkspaceHydration\(\)|startClientOnlineRecoveryRefresh\(wid\)/u.test(statement.getText(ast))
    && /presence\.activeWorkspaceSnapshotReady|presence\.isCurrentWorkspaceClientOnline/u.test(statement.getText(ast)));
  assert.equal(watches.length, 2);
  const pending = shell.body.statements.find(statement => ts.isVariableStatement(statement)
    && statement.declarationList.declarations.some(declaration => declaration.name.getText(ast) === "pendingPresenceRecoveryWorkspaceId"));
  const scope = effectScope();
  t.after(() => scope.stop());
  scope.run(() => vm.runInNewContext(ts.transpile(
    [pending?.getText(ast), ...watches.map(statement => statement.getText(ast))].join("\n"), { target: ts.ScriptTarget.ES2022 },
  ), { watch, chat, config, presence, currentWorkspaceReady: ref(true), isPaymentVerificationRoute: ref(false),
    startClientOnlineRecoveryRefresh: (workspaceId: string) => refreshes.push(workspaceId) }));

  /** 模拟当前工作区开始新一轮激活。 */
  function begin(key: string) {
    chat.beginWorkspaceActivation({ key, workspaceId: config.workspaceId as WorkspaceId, threadId: null });
  }

  /** 提交已确认的在线状态，让两个恢复监听都接收到此次变化。 */
  function online() {
    presence.activeWorkspaceSnapshotReady = true;
    presence.activeWorkspaceClientState = "online";
    return nextTick();
  }

  return { chat, config, presence, refreshes, begin, online };
}

for (const onlineBeforeSettlement of [true, false]) {
  test(`远端启动跳过首次列表后补跑激活一次，在线先于结算=${onlineBeforeSettlement}`, async t => {
    const h = recoveryFixture(t);
    h.begin("initial");
    h.chat.markWorkspacePresenceDegraded({ key: "initial" });
    if (onlineBeforeSettlement) {
      await h.online();
      assert.equal(h.chat.workspaceHydrationRequestTick, 0, "在途激活仍由原任务收口");
    }
    h.chat.completeWorkspaceActivation({ key: "initial", threadId: null, degraded: true });
    if (!onlineBeforeSettlement) await h.online();
    await nextTick();
    assert.equal(h.chat.workspaceHydrationRequestTick, 1);
    assert.deepEqual(h.refreshes, [], "补激活负责会话列表，常规在线恢复不重复读取");
    h.begin("retry");
    h.chat.completeWorkspaceActivation({ key: "retry", threadId: null, degraded: true });
    await h.online();
    assert.equal(h.chat.workspaceHydrationRequestTick, 1, "持续在线时不重试同一次通知");
  });
}

test("首次激活已成功时，即使返回空列表也不补跑", async t => {
  const h = recoveryFixture(t);
  h.begin("initial");
  await h.online();
  h.chat.completeWorkspaceActivation({ key: "initial", threadId: null, degraded: false });
  await nextTick();
  assert.equal(h.chat.threads.length, 0);
  assert.equal(h.chat.workspaceHydrationRequestTick, 0);
  assert.deepEqual(h.refreshes, []);
});

test("已完成首次激活的工作区重新在线时仍执行常规刷新", async t => {
  const h = recoveryFixture(t);
  h.begin("initial");
  h.chat.completeWorkspaceActivation({ key: "initial", threadId: null, degraded: false });
  await h.online();
  assert.equal(h.chat.workspaceHydrationRequestTick, 0);
  assert.deepEqual(h.refreshes, [h.config.workspaceId]);
});

for (const presenceConfirmed of [false, true]) {
  test(`在线通知不重试明确的激活错误，在线确认=${presenceConfirmed}`, async t => {
    const h = recoveryFixture(t);
    h.begin("initial");
    await h.online();
    if (presenceConfirmed) h.chat.markWorkspacePresenceReady({ key: "initial" });
    h.chat.completeWorkspaceActivation({ key: "initial", threadId: null, degraded: true });
    await nextTick();
    assert.equal(h.chat.workspaceHydrationRequestTick, 0);
    assert.equal(h.chat.workspaceActivation.degraded, true);
  });
}

test("云端断开时本机工作区恢复在线仍刷新会话", async t => {
  const h = recoveryFixture(t);
  h.config.connected = false;
  h.config.workspaceId = "local:project";
  h.begin("initial");
  h.chat.markWorkspacePresenceDegraded({ key: "initial" });
  h.chat.completeWorkspaceActivation({ key: "initial", threadId: null, degraded: true });
  await h.online();
  assert.equal(h.chat.workspaceHydrationRequestTick, 0);
  assert.deepEqual(h.refreshes, [h.config.workspaceId]);
});

test("切换工作区后丢弃旧工作区尚未消费的在线通知", async t => {
  const h = recoveryFixture(t);
  h.begin("initial");
  await h.online();
  h.config.workspaceId = "remote:other";
  h.presence.activeWorkspaceSnapshotReady = false;
  h.presence.activeWorkspaceClientState = "unknown";
  h.begin("other");
  h.chat.completeWorkspaceActivation({ key: "other", threadId: null, degraded: true });
  await nextTick();
  assert.equal(h.chat.workspaceHydrationRequestTick, 0);
});

test("服务端报错与本地订阅失配同时成立时触发一次重新激活", () => {
  assert.match(
    wsSource,
    /if \(msg\.t === "error"\) \{[\s\S]*?if \(!workspaceSubscriptionMatchesSelection\(currentSubscribedWorkspaceId, deps\.config\.workspaceId\)\) \{\s*deps\.chat\.requestWorkspaceHydration\(\);/u,
  );
});

test("个人和共享订阅失败按requestId拒绝，旧错误不能取消新订阅", async () => {
  setActivePinia(createPinia());
  const config = useConfigStore(), chat = useChatStore();
  Object.assign(config, { serverWsOrigin: "ws://127.0.0.1:39280", authMode: "account", accountRole: "personal_normal",
    userSummary: { userId: "owner", accountRole: "personal_normal", status: "active" }, sessionToken: "session", sessionExpiresAt: Date.now() + 60_000 });
  const original = { window: globalThis.window, socket: globalThis.WebSocket, fetch: globalThis.fetch };
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1; OPEN = 1; readyState = 1; sent: any[] = [];
    onmessage?: (event: { data: string }) => void; onclose?: (event: { code: number }) => void;
    /** 保留生产消息处理器，只替换网络边界。 */
    constructor() { sockets.push(this); }
    /** 记录真正发出的订阅请求标识。 */
    send(raw: string) { this.sent.push(JSON.parse(raw)); }
    /** 清理受控连接并通知原生命周期。 */
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
    /** 将关联失败交给原 WebSocket 处理器。 */
    emit(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
  }
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, bridgeToken: "bridge" }), { headers: { "content-type": "application/json" } })) as typeof fetch;
  (globalThis as any).window = { setTimeout, clearTimeout };
  (globalThis as any).WebSocket = Socket;
  let client: ReturnType<typeof createWebSocketClient> | undefined;
  try {
    client = createWebSocketClient({ config, chat, presence: usePresenceStore(), engine: useEngineStore() });
    await client.connect();
    const socket = sockets[0]!;
    const personal = client.replaceWorkspaceSubscription("workspace" as never);
    const personalFailure = assert.rejects(personal, /READ_BARRIER_FAILED/);
    const firstRequestId = socket.sent.at(-1).requestId;
    socket.emit({ t: "error", requestId: firstRequestId, message: "READ_BARRIER_FAILED" });
    await personalFailure;
    const shared = client.subscribeSharedWorkspace("shared-workspace");
    const sharedFailure = assert.rejects(shared, /HOST_EPOCH_STALE/);
    let settled = false;
    void shared.then(() => { settled = true; }, () => { settled = true; });
    socket.emit({ t: "error", requestId: firstRequestId, message: "OLD_FAILURE" });
    await Promise.resolve();
    assert.equal(settled, false);
    socket.emit({ t: "error", requestId: socket.sent.at(-1).message.requestId, message: "HOST_EPOCH_STALE" });
    await sharedFailure;
  } finally {
    client?.disconnect(); globalThis.fetch = original.fetch;
    (globalThis as any).window = original.window; (globalThis as any).WebSocket = original.socket;
  }
});
