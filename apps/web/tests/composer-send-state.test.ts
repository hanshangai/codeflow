import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { computed, nextTick, reactive, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { useChatStore } from "../src/store/chat.ts";
import { buildSuperAgentLaunchContext, resolveSuperAgentStartPrompt, hasPendingSuperAgentInteraction, SUPER_AGENT_START_CONFIRMATION } from "../src/features/composer/super-agent-float.ts";

import { shouldAllowComposerSend } from "../src/features/composer/send-guard.ts";

/** 执行真实提交与按钮计算，仅控制传输完成时机和无关输入资源。 */
function fixture(opts: { clearFailures?: number; superAgent?: boolean; missingModel?: boolean; recoveryHandled?: boolean | Error; savePrefs?: () => Promise<void> } = {}) {
  let clearFailures = opts.clearFailures ?? 0;
  const source = readFileSync(new URL("../src/features/composer/components/chat-composer.vue", import.meta.url), "utf8");
  const script = source.slice(source.indexOf(">") + 1, source.indexOf("</script>"));
  const ast = ts.createSourceFile("composer.ts", script, ts.ScriptTarget.Latest, true);
  const names = new Set(["sending", "sendingViaQueue", "pendingSuperAgentStarts", "startingSuperAgent", "superAgentStartAction", "startSuperAgent", "sendButtonLabel", "send", "clearSubmittedDraftAfterSuccess", "clearRemoteDraftAfterSubmit"]);
  const selected = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.has(node.name?.text ?? "")
    || ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => names.has(declaration.name.getText(ast))));
  let resolve!: () => void, reject!: (error: unknown) => void;
  const pending = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  const superAgentActiveView = ref<object | null>(null);
  const startRequestIds: string[] = [];
  const superAgentSnapshot = ref<{ tasks: Array<{ task: { sourceTurnId: string; instanceId: string; workflow: { id: string } } }> }>();
  const clarifyReply = { id: "ready", kind: "message", role: "assistant", turnId: "clarify-turn", streamState: "completed",
    text: "先分析目录结构。\n\n请在主会话发送「确认启动 Super Agent」，由系统启动该团队协作。" };
  let startId = 0;
  const props = reactive({ allowQueue: true, runningTurnId: null as string | null, workspaceId: "workspace", threadId: "thread", disabled: false, workflowToggleVisible: opts.superAgent === true });
  const enqueueMode = computed(() => Boolean(props.runningTurnId));
  const draft = ref(opts.superAgent ? SUPER_AGENT_START_CONFIRMATION : "分析项目"), errors: unknown[] = [], messageErrors: unknown[] = [], calls: string[] = [], cleared: string[] = [],
    notices: string[] = [], localDrafts: Array<[string, unknown]> = [];
  const pendingDrafts: Record<string, { text: string }> = {};
  const pendingDraftEpochs: Record<string, number> = {};
  const cachedDrafts: Record<string, { text: string } | null> = {};
  const context = vm.createContext({ ref, computed, nextTick, props, enqueueMode, text: draft, Error,
    pendingReads: ref(false), draftScopeEpoch: 1, draftWorkspaceScopeToken: 1, draftEditSeq: 1,
    captureThreadPrefsSaveScope: () => ({}), flushPrefsSave: opts.savePrefs ?? (() => null),
    snapshotDraft: () => ({ text: draft.value }),
    sameThreadDraftPayloadContent: (left: { text: string }, right: { text: string }) => left.text === right.text,
    currentComposerInputSubmission: computed(() => ({ mode: "message", text: draft.value })),
    imageAttachments: ref([]), textFileAttachments: ref([]), pathReferences: ref([]), skillMentions: ref([]),
    threadQueueStore: { itemCountFor: () => 0, async append() { calls.push("enqueue"); await pending; } },
    validateComposerActionSubmission: () => null,
    flatModelOptions: ref(opts.missingModel ? ["model"] : []), model: ref(opts.missingModel ? "" : "model"), modelSelectRef: ref(null), currentModelProviderIssue: ref(null), canSend: computed(() => !context.isSending()),
    workMode: ref("general"), planMode: ref(false), accessMode: ref("full-access"), effort: ref("high"),
    resolveContextWindowForSend: () => undefined, resolveAutoCompactPctForSend: () => 80,
    resolveCodexServiceTierForSend: () => null, relayBalanceReminderRef: ref(null),
    resolvePathReferencesForSubmit: async () => [], validateInlineThreadPayload: () => ({ ok: true }),
    ensureClientItemId: () => "submission", currentClientItemId: ref("submission"), ctx: ref({}),
    chat: { async trySubmitChatWorkflowIntent() {
      if (opts.recoveryHandled === undefined) return false;
      calls.push("recovery");
      if (opts.recoveryHandled instanceof Error) throw opts.recoveryHandled;
      return opts.recoveryHandled;
    }, async sendMessage(_ctx: unknown, body: { superAgent?: { phase: string }; accessMode: string }) {
      calls.push(body.superAgent ? `${body.superAgent.phase}:${body.accessMode}` : "send"); await pending;
    },
      conversations: { thread: { items: [
        { kind: "message", role: "user", text: "分析项目", superAgentWorkflowId: "workflow", turnId: "clarify-turn" },
        clarifyReply,
      ] } },
      threadLoadMetaByThreadId: {},
      pendingThreadPrefsByThreadId: {},
      chatWorkflowSnapshotByThreadId: {},
      setChatWorkflowSnapshot(_threadId: string, value: typeof superAgentSnapshot.value) { calls.push("snapshot"); superAgentSnapshot.value = value; },
      isThreadDraftWorkspaceScopeCurrent: (token: number) => token === context.draftWorkspaceScopeToken,
      pendingLocalThreadDraftByThreadId: pendingDrafts,
      pendingLocalThreadDraftEpochByThreadId: pendingDraftEpochs,
      threadDraftByThreadId: cachedDrafts,
      clearPendingLocalThreadDraft(threadId: string, expectedEpoch?: number) {
        if (expectedEpoch != null && pendingDraftEpochs[threadId] !== expectedEpoch) return false;
        delete pendingDrafts[threadId];
        delete pendingDraftEpochs[threadId];
        return true;
      },
      setThreadDraft(threadId: string, value: unknown) { localDrafts.push([threadId, value]); },
      async clearThreadDraft(_ctx: unknown, _workspace: string, thread: string) {
        if (clearFailures > 0) { clearFailures -= 1; throw new Error("缺少 webSessionId（请先 WS 连接成功）"); }
        cleared.push(thread);
      } },
    cancelDraftSave() {}, skipNextDraftWatch: false, draftDirty: true, currentDraftVersion: ref(1),
    preserveInputContractTextMutation: false, inputKind: ref(undefined),
    closeInputActionPicker() {}, closeImagePreview() {}, closeTextFilePreview() {}, clearAttachments() {},
    isApiResultError: () => false, isCancelledRequestError: () => false, handleWorkspaceClientOffline: () => false, describeWorkflowFailure: () => ({}), settingsOpen: ref(false),
    console: { error: (...args: unknown[]) => { errors.push(args); }, warn: () => {} },
    message: { error: (error: unknown) => { errors.push(error); messageErrors.push(error); }, warning: (notice: string) => { notices.push(notice); } },
    setTimeout: (fn: () => void) => setImmediate(fn),
    config: { workspaceId: "workspace", webSessionId: null }, localChatReady: ref(true), composerConnected: ref(true),
    shouldAllowComposerSend, turnDraining: ref(false), turnSaveFailed: ref(false),
    isNodeExecutionThread: ref(false), engineCliMissing: ref(false),
    hasComposerPayload: computed(() => Boolean(draft.value)),
    canSubmitDuringTurn: computed(() => Boolean(props.allowQueue)),
    handleWorkspacePersistenceFailure: () => false,
    recommendationEnabled: ref(opts.superAgent === true),
    superAgentWorkflowId: ref(opts.superAgent ? "workflow" : null),
    superAgentActiveView, superAgentSnapshot,
    SUPER_AGENT_START_CONFIRMATION, buildSuperAgentLaunchContext, resolveSuperAgentStartPrompt, hasPendingSuperAgentInteraction,
    superAgentSelectedWorkflow: ref({ name: "需求开发" }),
    lastSuperAgentTask: ref(undefined),
    superAgentPendingInteraction: ref(false),
    composerWriteBlocked: computed(() => context.isSending()),
    createBrowserUuid: () => `start-${++startId}`,
    async actOnChatWorkflow(_ctx: unknown, body: { goal: string; workflowId: string; requestId: string }) {
      calls.push(`start:${body.workflowId}:${body.goal}`);
      startRequestIds.push(body.requestId);
      if (startRequestIds.length === 1) await pending;
      return { ok: true, view: { task: { id: "task", instanceId: "instance", sourceTurnId: "clarify-turn", workflow: { id: "workflow" } } } };
    },
    isSharedWorkspaceSelectionId: () => false,
  });
  const code = ts.transpileModule(selected.map(node => node.getText(ast)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  vm.runInContext(`${code}\nglobalThis.runSend = send; globalThis.runStart = (id) => startSuperAgent(id); globalThis.startState = () => superAgentStartAction.value; globalThis.buttonLabel = () => sendButtonLabel.value; globalThis.isSending = () => sending.value;`, context);
  return { props, draft, errors, messageErrors, calls, cleared, notices, localDrafts, pendingDrafts, pendingDraftEpochs, resolve, reject, superAgentActiveView, startRequestIds,
    send: () => context.runSend() as Promise<void>,
    click: (id = "ready") => context.runStart(id) as Promise<void>,
    startState: () => context.startState(),
    clarifyReply,
    /** 模拟既有切换 watcher 更新草稿代际，不触发任何真实传输。 */
    switchDraft(scope: "workspace" | "thread") {
      if (scope === "workspace") { props.workspaceId = "next-workspace"; context.draftWorkspaceScopeToken++; }
      else {
        pendingDraftEpochs["thread"] = 1;
        pendingDrafts["thread"] = { text: draft.value };
      }
      props.threadId = "next-thread"; context.draftScopeEpoch++;
      draft.value = "新会话草稿"; context.currentClientItemId.value = "next-submission";
    },
    reopenOriginalThread() {
      props.threadId = "thread"; context.draftScopeEpoch++;
      draft.value = "分析项目";
    },
    submissionId: () => context.currentClientItemId.value as string | null,
    label: () => context.buttonLabel() as string, sending: () => context.isSending() as boolean };
}

test("Super Agent 普通消息只启动主会话澄清回合", async () => {
  const f = fixture({ superAgent: true });
  f.draft.value = "分析项目";
  f.resolve();
  await f.send();
  assert.deepEqual(f.calls, ["clarify:read-only"]);
  assert.deepEqual(f.startRequestIds, []);
});

test("Super Agent 近似确认语仍走主会话澄清", async () => {
  const f = fixture({ superAgent: true });
  f.draft.value = "可以确认启动 Super Agent 吗？";
  f.resolve();
  await f.send();
  assert.deepEqual(f.calls, ["clarify:read-only"]);
  assert.deepEqual(f.startRequestIds, []);
});

test("Super Agent 澄清跳过旧的团队协作启动指令识别", async () => {
  setActivePinia(createPinia());
  const chat = useChatStore();
  chat.getThreadSummary = () => ({ threadType: "chat", engine: "codex" }) as ReturnType<typeof chat.getThreadSummary>;
  const previousFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    if (path === "/api/orch/chat/natural") return Response.json({ ok: true, handled: false });
    return Response.json({ ok: true, turnId: "clarify-turn" });
  };
  try {
    const ctx = { serverWsOrigin: "ws://127.0.0.1:39280", sessionToken: "test", webSessionId: "test-web" };
    await chat.sendMessage(ctx, { workspaceId: "workspace", threadId: "thread", text: "确认启动团队协作", accessMode: "read-only",
      superAgent: { phase: "clarify", workflowId: "workflow", workflowName: "需求开发" } } as Parameters<typeof chat.sendMessage>[1]);
    assert.deepEqual(requests, ["/api/threads/send"]);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Super Agent 只在启动受理后更新状态并清理草稿", async () => {
  const f = fixture({ superAgent: true }), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ["start:workflow:分析项目"]);
  assert.equal(f.draft.value, SUPER_AGENT_START_CONFIRMATION);
  await f.send();
  assert.deepEqual(f.calls, ["start:workflow:分析项目"]);
  f.resolve();
  await sending;
  assert.deepEqual(f.calls, ["start:workflow:分析项目", "snapshot"]);
  assert.equal(f.draft.value, "");
  assert.deepEqual(f.cleared, ["thread"]);
});

test("点击澄清回复确认直接启动，重复点击只提交一次并保留草稿", async () => {
  const f = fixture({ superAgent: true });
  f.draft.value = "还没发出的草稿";
  const starting = f.click();
  await f.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.startState().loading, true);
  assert.deepEqual(f.calls, ["start:workflow:分析项目"]);
  f.resolve();
  await starting;
  assert.equal(f.startState().started, true);
  assert.deepEqual(f.calls, ["start:workflow:分析项目", "snapshot"]);
  assert.equal(f.draft.value, "还没发出的草稿");
  assert.deepEqual(f.cleared, []);
});

test("空草稿可启动，失败后使用同一请求重试", async () => {
  const f = fixture({ superAgent: true });
  f.draft.value = "";
  const starting = f.click();
  await new Promise(resolve => setImmediate(resolve));
  f.reject(new Error("暂时无法连接"));
  await starting;
  assert.equal(f.startState().started, false);
  assert.equal(f.startState().loading, false);
  assert.deepEqual(f.messageErrors, ["团队协作启动失败：暂时无法连接"]);
  await f.click();
  assert.deepEqual(f.startRequestIds, ["start-1", "start-1"]);
  assert.equal(f.startState().started, true);
  assert.deepEqual(f.cleared, []);
});

test("配置保存期间回复变化时停止提交", async () => {
  let saved!: () => void;
  const save = new Promise<void>(resolve => { saved = resolve; });
  const f = fixture({ superAgent: true, savePrefs: () => save });
  f.draft.value = "";
  await f.click("stale-item");
  assert.equal(f.startRequestIds.length, 0);
  const starting = f.click();
  f.clarifyReply.text = "还有一项约束待明确。";
  saved();
  await starting;
  assert.deepEqual(f.calls, []);
  assert.ok(f.notices.some(notice => notice.includes("会话内容已更新")));
});

test("Super Agent 等主会话配置保存完成才发送启动请求", async () => {
  let saved!: () => void;
  const save = new Promise<void>(resolve => { saved = resolve; });
  const f = fixture({ superAgent: true, savePrefs: () => save });
  const sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.startRequestIds, []);
  saved();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.startRequestIds, ["start-1"]);
  f.resolve();
  await sending;
});

test("Super Agent 会话配置保存失败时保留草稿和启动状态", async () => {
  const f = fixture({ superAgent: true, savePrefs: async () => { throw new Error("模型配置保存失败"); } });
  await f.send();
  assert.deepEqual(f.startRequestIds, []);
  assert.equal(f.draft.value, SUPER_AGENT_START_CONFIRMATION);
  assert.match(String(f.messageErrors[0]), /模型配置保存失败/u);
});

test("Super Agent 启动失败保留草稿且不显示未发送的需求", async () => {
  const f = fixture({ superAgent: true }), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  f.reject(new Error("团队协作资产暂不可用"));
  await sending;
  assert.deepEqual(f.calls, ["start:workflow:分析项目"]);
  assert.equal(f.draft.value, SUPER_AGENT_START_CONFIRMATION);
  assert.deepEqual(f.cleared, []);
  assert.match(String(f.messageErrors[0]), /团队协作资产暂不可用/u);
});

test("Super Agent 回包失败后，发现进行中实例也用原请求重试", async () => {
  const f = fixture({ superAgent: true }), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  f.reject(new Error("连接中断"));
  await sending;
  f.superAgentActiveView.value = {};
  await f.send();
  assert.deepEqual(f.startRequestIds, ["start-1", "start-1"]);
  assert.equal(f.draft.value, "");
});

test("Super Agent 通过键盘触发发送时仍要求选中模型", async () => {
  const f = fixture({ superAgent: true, missingModel: true });
  await f.send();
  assert.deepEqual(f.startRequestIds, []);
  assert.deepEqual(f.notices, ["请先选择模型"]);
  assert.equal(f.draft.value, SUPER_AGENT_START_CONFIRMATION);
});

test("H5 发送中不再叠加发送图标，避免出现两个圆形按钮", () => {
  const source = readFileSync(new URL("../src/features/composer/components/chat-composer.vue", import.meta.url), "utf8");
  assert.match(source, /<StopOutlined v-if="primaryActionIsStop && !primaryActionLoading" \/>\s*<SendOutlined v-else-if="!primaryActionLoading" \/>/u);
});

test("直发等待受理期间收到运行事件，文案保持发送中，回包后才清理草稿", async () => {
  const f = fixture(), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ["send"]);
  f.props.runningTurnId = "accepted-turn";
  assert.equal(f.label(), "发送中");
  assert.equal(f.draft.value, "分析项目");
  f.resolve(); await sending;
  assert.equal(f.sending(), false);
  assert.equal(f.draft.value, "");
});

test("入队等待期间旧回合结束，文案保持入队中", async () => {
  const f = fixture(); f.props.runningTurnId = "running-turn";
  const sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ["enqueue"]);
  f.props.runningTurnId = null;
  assert.equal(f.label(), "入队中");
  f.resolve(); await sending;
  assert.equal(f.sending(), false);
});

test("排队条件下先提交继续指令，节点接续后不入队并清除草稿", async () => {
  const f = fixture({ recoveryHandled: true });
  f.props.runningTurnId = "running-turn";
  f.draft.value = "继续";
  f.resolve();
  await f.send();
  assert.deepEqual(f.calls, ["recovery"]);
  assert.equal(f.draft.value, "");
});

test("排队条件下没有可接续节点时，仍将普通继续消息入队", async () => {
  const f = fixture({ recoveryHandled: false });
  f.props.runningTurnId = "running-turn";
  f.draft.value = "继续";
  f.resolve();
  await f.send();
  assert.deepEqual(f.calls, ["recovery", "enqueue"]);
});

test("多个节点中断拒绝文字接续时保留草稿，不回落到普通队列", async () => {
  const f = fixture({ recoveryHandled: new Error("有多个节点已中断，请点击对应节点的「继续执行」") });
  f.props.runningTurnId = "running-turn";
  f.draft.value = "继续";
  f.resolve();
  await f.send();
  assert.deepEqual(f.calls, ["recovery"]);
  assert.equal(f.draft.value, "继续");
  assert.equal(f.sending(), false);
  assert.equal(f.errors.length, 2);
});

test("发送失败退出加载态并保留原草稿、错误日志与提示", async () => {
  const f = fixture(), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  f.reject(new Error("发送未受理")); await sending;
  assert.equal(f.sending(), false);
  assert.equal(f.draft.value, "分析项目");
  assert.equal(f.errors.length, 2);
});

test("发送成功后立即清本地草稿缓存，云端清理瞬时失败会重试成功", async () => {
  const f = fixture({ clearFailures: 1 }), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  f.resolve(); await sending;
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.draft.value, "");
  assert.deepEqual(f.localDrafts, [["thread", null]]);
  assert.deepEqual(f.cleared, ["thread"]);
  assert.equal(f.messageErrors.length, 0);
  assert.equal(f.notices.length, 0);
});

test("云端草稿清理持续失败只告警，不误报发送失败", async () => {
  const f = fixture({ clearFailures: 2 }), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  f.resolve(); await sending;
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.draft.value, "");
  assert.deepEqual(f.cleared, []);
  assert.equal(f.messageErrors.length, 0);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0]!, /草稿已在本机清除/u);
});

test("未收到受理回包时重复提交不会再次发送", async () => {
  const f = fixture(), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  f.props.runningTurnId = "accepted-turn";
  await f.send();
  assert.deepEqual(f.calls, ["send"]);
  assert.equal(f.draft.value, "分析项目");
  f.resolve(); await sending;
});

test("发送等待期间切换 workspace，旧回包保留新草稿和幂等键", async () => {
  const f = fixture(), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  f.switchDraft("workspace"); f.resolve(); await sending;
  assert.equal(f.draft.value, "新会话草稿");
  assert.equal(f.submissionId(), "next-submission");
  assert.equal(f.sending(), false);
  assert.deepEqual(f.cleared, []);
  assert.equal(f.notices.length, 1);
});

test("发送等待期间切换 thread 后成功清除旧草稿并保留新输入和幂等键", async () => {
  const f = fixture(), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  f.switchDraft("thread"); f.resolve(); await sending;
  assert.equal(f.draft.value, "新会话草稿");
  assert.equal(f.submissionId(), "next-submission");
  assert.equal(f.sending(), false);
  assert.deepEqual(f.localDrafts, [["thread", null]]);
  assert.deepEqual(f.cleared, ["thread"]);
  assert.equal(f.notices.length, 0);
});

test("切走后旧会话草稿被修改时，成功回包不清除新草稿", async () => {
  const f = fixture(), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  f.switchDraft("thread");
  f.pendingDrafts.thread = { text: "旧会话后来输入的新草稿" };
  f.pendingDraftEpochs.thread = 2;
  f.resolve(); await sending;
  assert.equal(f.draft.value, "新会话草稿");
  assert.deepEqual(f.localDrafts, []);
  assert.deepEqual(f.cleared, []);
  assert.equal(f.pendingDrafts.thread.text, "旧会话后来输入的新草稿");
  assert.equal(f.notices.length, 1);
});

test("发送等待期间切走又切回，只有仍是已发送内容时才清除当前输入", async () => {
  const f = fixture(), sending = f.send();
  await new Promise(resolve => setImmediate(resolve));
  f.switchDraft("thread");
  f.reopenOriginalThread();
  f.resolve(); await sending;
  assert.equal(f.draft.value, "");
  assert.deepEqual(f.localDrafts, [["thread", null]]);
  assert.deepEqual(f.cleared, ["thread"]);
});

test("输出保存失败仍可点击终止，已有保存中或断线状态保持禁用", async () => {
  const source = readFileSync(new URL("../src/features/composer/components/chat-composer.vue", import.meta.url), "utf8");
  const ast = ts.createSourceFile("composer.ts", source.slice(source.indexOf(">") + 1, source.indexOf("</script>")), ts.ScriptTarget.Latest, true);
  const names = new Set(["primaryActionDisabled", "interrupt"]);
  const selected = ast.statements.filter(node => ts.isVariableStatement(node)
    && node.declarationList.declarations.some(declaration => names.has(declaration.name.getText(ast))));
  let calls = 0;
  const context = vm.createContext({ computed, props: { runningTurnId: "turn", workspaceId: "workspace", threadId: "thread" },
    primaryActionIsStop: ref(true), composerConnected: ref(true), interrupting: ref(false), turnDraining: ref(false), turnSaveFailed: ref(true),
    canSend: ref(false), ctx: ref({}), chat: { async interruptTurn() { calls++; } },
    handleWorkspaceClientOffline: () => false,
    message: { info() {}, success() {} }, console,
  });
  vm.runInContext(ts.transpileModule(selected.map(node => node.getText(ast)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText + "\nglobalThis.disabled = () => primaryActionDisabled.value; globalThis.stop = interrupt;", context);
  assert.equal(context.disabled(), false);
  await context.stop();
  assert.equal(calls, 1);
  context.turnDraining.value = true;
  assert.equal(context.disabled(), true);
  await context.stop();
  assert.equal(calls, 1);
  context.turnDraining.value = false; context.composerConnected.value = false;
  assert.equal(context.disabled(), true);
});

test("草稿清理排在旧保存后时，切换会话不取消远端清理", async () => {
  setActivePinia(createPinia());
  const chat = useChatStore();
  const originalFetch = globalThis.fetch;
  const workspaceId = "client-a:submitted-draft" as any, threadId = "submitted-draft-thread" as any;
  const requests: string[] = [];
  let releaseSave!: () => void;
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    if (path === "/api/threads/draft/save") {
      await saveGate;
      return Response.json({ ok: true, version: 1, updatedAt: 1 });
    }
    if (path === "/api/threads/draft/clear") return Response.json({ ok: true });
    throw new Error(`Unexpected request: ${path}`);
  };
  try {
    const ctx = { serverWsOrigin: "ws://127.0.0.1:39280", sessionToken: "test", webSessionId: "test-web" };
    const saving = chat.saveThreadDraft(ctx, workspaceId, threadId, { text: "已发送", images: [], files: [] });
    const saveSettled = saving.then(() => undefined, error => error);
    await new Promise(resolve => setImmediate(resolve));
    const clearing = chat.clearThreadDraft(ctx, workspaceId, threadId);
    const clearSettled = clearing.then(() => undefined, error => error);
    chat.invalidateThreadScopes(threadId, { reason: "selection-change" });
    releaseSave();
    await saveSettled;
    await clearSettled;
    assert.deepEqual(requests, ["/api/threads/draft/save", "/api/threads/draft/clear"]);
  } finally {
    releaseSave();
    globalThis.fetch = originalFetch;
  }
});

test("清空会话会使此前排队的草稿写入失效", async () => {
  setActivePinia(createPinia());
  const chat = useChatStore();
  const originalFetch = globalThis.fetch;
  const workspaceId = "client-a:clear-draft-queue" as any, threadId = "clear-draft-queue-thread" as any;
  const requests: string[] = [];
  let releaseSave!: () => void;
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    if (path === "/api/threads/draft/save") {
      await saveGate;
      return Response.json({ ok: true, version: 1, updatedAt: 1 });
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  try {
    const ctx = { serverWsOrigin: "ws://127.0.0.1:39280", sessionToken: "test", webSessionId: "test-web" };
    const activeSave = chat.saveThreadDraft(ctx, workspaceId, threadId, { text: "在途写入", images: [], files: [] });
    const activeSettled = activeSave.then(() => undefined, error => error);
    await new Promise(resolve => setImmediate(resolve));
    const obsoleteSave = chat.saveThreadDraft(ctx, workspaceId, threadId, { text: "待清理写入", images: [], files: [] });
    const obsoleteSettled = obsoleteSave.then(() => undefined, error => error);
    chat.invalidateThreadScopes(threadId, { reason: "clear" });
    releaseSave();
    await activeSettled;
    await obsoleteSettled;
    assert.deepEqual(requests, ["/api/threads/draft/save"]);
  } finally {
    releaseSave();
    globalThis.fetch = originalFetch;
  }
});

test("rollback 失效屏障会取消此前排队的草稿写入", async () => {
  setActivePinia(createPinia());
  const chat = useChatStore();
  const originalFetch = globalThis.fetch;
  const workspaceId = "client-a:rollback-draft-queue" as any, threadId = "rollback-draft-queue-thread" as any;
  const requests: string[] = [];
  let releaseSave!: () => void;
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    if (path === "/api/threads/draft/save") {
      await saveGate;
      return Response.json({ ok: true, version: 1, updatedAt: 1 });
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  try {
    const ctx = { serverWsOrigin: "ws://127.0.0.1:39280", sessionToken: "test", webSessionId: "test-web" };
    const activeSave = chat.saveThreadDraft(ctx, workspaceId, threadId, { text: "在途写入", images: [], files: [] });
    const activeSettled = activeSave.then(() => undefined, error => error);
    await new Promise(resolve => setImmediate(resolve));
    const obsoleteSave = chat.saveThreadDraft(ctx, workspaceId, threadId, { text: "待回滚写入", images: [], files: [] });
    const obsoleteSettled = obsoleteSave.then(() => undefined, error => error);
    chat.prepareThreadRollbackHistoryReload(threadId, 1);
    releaseSave();
    await activeSettled;
    await obsoleteSettled;
    assert.deepEqual(requests, ["/api/threads/draft/save"]);
  } finally {
    releaseSave();
    globalThis.fetch = originalFetch;
  }
});

test("rollback 缺少事件屏障且本地无历史时也取消此前排队的草稿写入", async () => {
  setActivePinia(createPinia());
  const chat = useChatStore();
  const originalFetch = globalThis.fetch;
  const originalLoadThread = chat.loadThread;
  const originalRefreshFileChanges = chat.refreshThreadFileChanges;
  const workspaceId = "client-a:rollback-missing-barrier" as any, threadId = "rollback-missing-barrier-thread" as any;
  const requests: string[] = [];
  let releaseSave!: () => void;
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    if (path === "/api/threads/draft/save") {
      await saveGate;
      return Response.json({ ok: true, version: 1, updatedAt: 1 });
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  chat.loadThread = async () => undefined;
  chat.refreshThreadFileChanges = async () => undefined;
  try {
    const ctx = { serverWsOrigin: "ws://127.0.0.1:39280", sessionToken: "test", webSessionId: "test-web" };
    const activeSave = chat.saveThreadDraft(ctx, workspaceId, threadId, { text: "在途写入", images: [], files: [] });
    const activeSettled = activeSave.then(() => undefined, error => error);
    await new Promise(resolve => setImmediate(resolve));
    const obsoleteSave = chat.saveThreadDraft(ctx, workspaceId, threadId, { text: "屏障缺失前的旧写入", images: [], files: [] });
    const obsoleteSettled = obsoleteSave.then(() => undefined, error => error);
    await chat.reconcileMutationRollbackResponse(ctx, { workspaceId, threadId }, {
      rollbackReconciled: true, rollbackEventSeqBarrier: null, rollbackProjectionSyncWarning: null,
    });
    releaseSave();
    await activeSettled;
    await obsoleteSettled;
    assert.deepEqual(requests, ["/api/threads/draft/save"]);
  } finally {
    releaseSave();
    chat.loadThread = originalLoadThread;
    chat.refreshThreadFileChanges = originalRefreshFileChanges;
    globalThis.fetch = originalFetch;
  }
});
