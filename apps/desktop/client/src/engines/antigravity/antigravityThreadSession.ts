import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MANUAL_TURN_INTERRUPT_CODE,
  type AccessMode,
  type ApprovalOption,
  type ConversationEventInput,
  type EngineType,
  type ExecutableToolRegistry,
  type ItemId,
  type ManagedServiceSnapshot,
  type SessionId,
  type ThreadId,
  type TokenUsageSnapshot,
  type TurnId,
  type WorkspaceId,
} from "@codeflowai/shared";

import { logger } from "../../logger.js";
import { buildSharedWorkspaceProviderNativeDenyMessage, evaluateSharedWorkspaceProviderNativeToolPolicy } from "../../app/sharedWorkspaceToolPolicy.js";
import { AssistantLifecycleTracker, buildAssistantCompletedEvent } from "../assistantLifecycle.js";
import { normalizeTurnTimeoutPolicy, TurnTimeoutController } from "../turnTimeoutController.js";
import { providerNativeInteractionToolsAllowed, providerNativeToolsDenied } from "../providerNativeToolPolicy.js";
import {
  createActiveTurnConflictError,
  withThreadEventFlush,
  type EngineWorkspaceLogWriter,
  type SendMessageInput,
  type ThreadDisposeOptions,
  type ThreadEngineSession,
  type ThreadEventEmitters,
  type ThreadInterruptOptions,
} from "../threadSession.js";
import { AntigravityAcpClient, AcpRpcError, type AcpRecord, type AcpSessionUpdateNotification } from "./antigravityAcpClient.js";
import { ANTIGRAVITY_PLATFORM_MCP_SERVER_NAME, createAntigravityPlatformToolBridge, type AntigravityPlatformToolBridge } from "./antigravityPlatformTools.js";
import { buildAntigravityEnv, resolveAntigravityCli, type ResolvedAntigravityCli } from "./antigravityCli.js";
import type { EngineCredentialConfig } from "../../enginesConfig.js";
import type { EngineCredentialLease } from "../../security/builtInRelayCredentialService.js";

export type AntigravityThreadSessionOptions = {
  workspacePath: string;
  workspaceId: WorkspaceId;
  threadId: ThreadId;
  initialSessionId?: SessionId | null;
  withLegacyDatabase?: <T>(requestId: string, operation: () => T) => Promise<T>;
  waitForEventCapacity?: () => Promise<void> | undefined;
  writeWorkspaceLog?: EngineWorkspaceLogWriter;
  onSessionId: (sessionId: SessionId) => void;
  onEngineProcessSnapshot?: (snapshot: ManagedServiceSnapshot) => boolean;
  acquireCredential?: (input: { model?: string | null; turnId?: string }) => EngineCredentialLease;
  resolveCli?: () => ResolvedAntigravityCli;
  modelTest?: { requestId: string; signal: AbortSignal };
};

type AcpPermissionOption = {
  optionId: string;
  name: string;
  kind: string;
};

type PendingApproval = {
  requestId: string;
  options: AcpPermissionOption[];
  resolve: (response: AcpRecord) => void;
};

type ToolCallState = {
  itemId: ItemId;
  toolName: string;
  started: boolean;
  completed: boolean;
  input: unknown;
  lastOutput: string;
};

type AcpPromptProgress = {
  startedAt: number;
  lastUpdateElapsedMs: number | null;
  lastAssistantMessageId: string | null;
  assistantMessageStarts: number;
  assistantChunks: number;
  thoughtChunks: number;
  toolUpdates: number;
  permissionRequests: number;
};

type ActiveTurn = {
  turnId: TurnId;
  input: SendMessageInput;
  emitters: ThreadEventEmitters;
  client: AntigravityAcpClient | null;
  bridge: AntigravityPlatformToolBridge | null;
  sessionId: SessionId | null;
  accessMode: AccessMode;
  planMode: boolean;
  nativeToolPolicy: SendMessageInput["providerNativeToolPolicy"];
  assistantItems: Map<string, ItemId>;
  currentAssistantMessageId: string | null;
  completedAssistantTexts: Set<string>;
  greetingOnly: boolean;
  greetingReplySeen: boolean;
  pendingAssistantMessage: { engineMessageId: string; chunks: string[]; text: string } | null;
  timeoutController: TurnTimeoutController | null;
  toolCalls: Map<string, ToolCallState>;
  pendingApprovals: Map<string, PendingApproval>;
  reasoningStarted: boolean;
  latestAssistantText: string;
  updateEmittedTypes?: Set<ConversationEventInput["type"]>;
  manualInterrupt: Error | null;
  fatalError: Error | null;
  cancelKillTimer: ReturnType<typeof setTimeout> | null;
  approvalSequence: number;
  platformTools: boolean;
  acceptingUpdates: boolean;
  promptProgress: AcpPromptProgress | null;
  contextWindowSize: number | null;
  contextUsed: number | null;
  settled: Promise<void>;
  resolveSettled: () => void;
};

const ACP_CLOSE_SESSION_TIMEOUT_MS = 10_000;
const CANCEL_KILL_DELAY_MS = 2_000;
const ACP_STOP_REASONS = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]);
const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think", "fetch"]);
const GREETING_INPUT = /^(?:hi|hello|hey|嗨|你好|您好)[!！.。]?$/iu;
const GREETING_REPLIES = [
  "你好", "你好！", "你好。", "您好", "您好！", "您好。",
  "你好！有什么我可以帮你的？",
  "你好！有什么可以帮你的？",
  "你好！有什么我可以帮你的吗？",
  "你好！有什么可以帮你的吗？",
  "你好！有什么我可以帮你的吗",
  "hi", "hi!", "hello", "hello!", "hey", "hey!",
  "hi! how can i help you?", "hello! how can i help you?",
  "hi! how can i help?", "hello! how can i help?",
];

/** Antigravity ACP 会话适配器：按轮启动 ACP 进程，通过 session/load 续接，映射为统一对话事件。 */
export class AntigravityThreadSession implements ThreadEngineSession {
  readonly engine: EngineType = "antigravity";
  readonly workspaceId: WorkspaceId;
  readonly threadId: ThreadId;
  private readonly opts: AntigravityThreadSessionOptions;
  private readonly assistantLifecycle = new AssistantLifecycleTracker();
  private sessionId: SessionId | null;
  private active: ActiveTurn | null = null;
  private credentialLease: EngineCredentialLease | undefined;
  private disposed = false;

  constructor(opts: AntigravityThreadSessionOptions) {
    this.opts = opts;
    this.workspaceId = opts.workspaceId;
    this.threadId = opts.threadId;
    this.sessionId = opts.initialSessionId ?? null;
  }

  /** 用现有 Google 登录态验证指定模型，测试事件不进入工作区会话。 */
  static async testAccountModel(input: {
    modelId: string;
    requestId: string;
    signal: AbortSignal;
    resolveCli?: AntigravityThreadSessionOptions["resolveCli"];
  }): Promise<void> {
    input.signal.throwIfAborted();
    const id = `model-test-${crypto.randomUUID()}`;
    const workspacePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), "codeflow-model-test-"));
    const session = new AntigravityThreadSession({
      workspacePath,
      workspaceId: id as WorkspaceId,
      threadId: id as ThreadId,
      onSessionId: () => {},
      resolveCli: input.resolveCli,
      modelTest: { requestId: input.requestId, signal: input.signal },
    });
    try {
      await session.sendMessage({
        turnId: id as TurnId, userItemId: `${id}-user` as ItemId,
        assistantItemId: `${id}-assistant`, reasoningItemId: `${id}-reasoning`, images: [],
        model: input.modelId, text: "Reply with OK only. Do not use tools.",
        accessMode: "read-only", providerNativeToolPolicy: "deny",
      }, { conversation: () => {}, raw: () => {} });
    } catch (error) {
      if (error instanceof AcpRpcError) {
        throw Object.assign(new Error(`Antigravity 模型测试失败（${error.requestMethod ?? "ACP"}，错误码 ${error.code}）`, { cause: error }), {
          code: "MODEL_TEST_ACP_ERROR",
        });
      }
      throw error;
    } finally {
      await session.dispose();
      await fs.promises.rm(workspacePath, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  getSessionId(): SessionId | null {
    return this.sessionId;
  }

  hasActiveTurn(): boolean {
    return this.active !== null;
  }

  getActiveTurnId(): TurnId | null {
    return this.active?.turnId ?? null;
  }

  /** ACP 首期不提供运行中回合追加输入（steer），队列需等待本轮结束后再消费。 */
  canAppendInput(): boolean {
    return false;
  }

  /** 暴露中断收口中的回合阶段，供运行态 UI 与停止校验复用。 */
  getTurnPhase(turnId: TurnId): "running" | "stopping" | "draining" | "failed" | null {
    const active = this.active;
    if (!active || active.turnId !== turnId) return null;
    return active.manualInterrupt ? "stopping" : "running";
  }

  canIdleDispose(): boolean {
    return !this.active;
  }

  /** Antigravity 平台工具通过本机 HTTP MCP bridge 注入，按平台工具链路由。 */
  resolvePlatformToolTransport(
    _toolRegistry: ExecutableToolRegistry | null,
    _requirement?: "optional" | "required",
  ): "protocol" | "native-dynamic" {
    return "native-dynamic";
  }

  async prepareAssistantTerminalEvents(input: {
    turnId: TurnId;
    outcome: "completed" | "error";
  }): Promise<{ events: ConversationEventInput[]; latestAssistantText: string | null }> {
    const pending = this.assistantLifecycle.listPendingTerminalization(input.turnId);
    const events = pending.map((record) => {
      const nextRevision = record.revision + 1;
      this.assistantLifecycle.markCompleted({
        itemId: record.itemId,
        text: record.text,
        revision: nextRevision,
        phase: record.phase,
        completionSource: "runtime_close_reconcile",
      });
      return buildAssistantCompletedEvent({
        workspaceId: this.workspaceId,
        threadId: this.threadId,
        engine: "antigravity",
        itemId: record.itemId,
        engineMessageId: record.engineMessageId,
        turnId: input.turnId,
        text: record.text,
        revision: nextRevision,
        phase: record.phase,
        completionSource: "runtime_close_reconcile",
      });
    });
    return {
      events,
      latestAssistantText: this.assistantLifecycle.latestText(input.turnId),
    };
  }

  async sendMessage(input: SendMessageInput, emitters: ThreadEventEmitters): Promise<{ responseText: string }> {
    if (this.disposed) throw new Error("Antigravity 会话已释放");
    if (this.active) throw createActiveTurnConflictError();
    if (input.requiredWorkspaceSkills?.length) {
      throw new Error("Antigravity 首期不支持工作区 Skill 注入");
    }
    this.assistantLifecycle.startTurn(input.turnId);
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
    const active: ActiveTurn = {
      turnId: input.turnId,
      input,
      emitters,
      client: null,
      bridge: null,
      sessionId: null,
      accessMode: input.accessMode ?? "current",
      planMode: Boolean(input.planMode),
      nativeToolPolicy: input.providerNativeToolPolicy ?? "allow",
      assistantItems: new Map(),
      currentAssistantMessageId: null,
      completedAssistantTexts: new Set(),
      greetingOnly: !input.images?.length && GREETING_INPUT.test((input.userMessage ?? input.text).trim()),
      greetingReplySeen: false,
      pendingAssistantMessage: null,
      timeoutController: null,
      toolCalls: new Map(),
      pendingApprovals: new Map(),
      reasoningStarted: false,
      latestAssistantText: "",
      manualInterrupt: null,
      fatalError: null,
      cancelKillTimer: null,
      approvalSequence: 0,
      platformTools: Boolean(input.toolRegistry?.tools.length),
      acceptingUpdates: false,
      promptProgress: null,
      contextWindowSize: null,
      contextUsed: null,
      settled,
      resolveSettled,
    };
    this.active = active;

    let credentialLease: EngineCredentialLease | undefined;
    try {
      credentialLease = await this.withDatabase(() => this.opts.acquireCredential?.({ model: input.model, turnId: input.turnId }));
      this.credentialLease = credentialLease;
      credentialLease?.assertCurrent();
      return await withThreadEventFlush(emitters, () => this.runTurn(active, credentialLease?.config ?? null));
    } catch (error) {
      if (active.fatalError) throw active.fatalError;
      if (active.manualInterrupt) throw active.manualInterrupt;
      throw error;
    } finally {
      if (active.cancelKillTimer) clearTimeout(active.cancelKillTimer);
      this.expirePendingApprovals(active, "Antigravity 回合已结束，审批请求已失效。");
      if (this.credentialLease === credentialLease) this.credentialLease = undefined;
      if (this.active === active) this.active = null;
      credentialLease?.release();
      active.resolveSettled();
    }
  }

  async interrupt(turnId: TurnId, options?: ThreadInterruptOptions): Promise<boolean> {
    const active = this.active;
    if (!active || active.turnId !== turnId) return false;
    active.manualInterrupt ??= createManualInterruptError();
    // 用户主动中断后，不再把等待 ACP 取消的时间计为引擎空闲超时。
    active.timeoutController?.stop();
    this.expirePendingApprovals(active, "Antigravity 回合已中断，审批请求已失效。");
    options?.onStopConfirmed?.();
    if (active.client && active.sessionId) {
      try {
        active.client.cancel(active.sessionId);
      } catch (error) {
        logger.warn("antigravity-session", "cancel notification failed; disposing process", {
          workspaceId: this.workspaceId, threadId: this.threadId, turnId, rootCause: error instanceof Error ? error.message : String(error),
        });
        void active.client.dispose();
      }
      if (!active.cancelKillTimer) {
        active.cancelKillTimer = setTimeout(() => { void active.client?.dispose(); }, CANCEL_KILL_DELAY_MS);
        active.cancelKillTimer.unref?.();
      }
    } else if (active.client) {
      // 会话尚未建立时直接终止进程，避免边启动边继续执行已被中断的回合。
      void active.client.dispose();
    }
    // 与 Claude/Codex 一致：中断返回前等待本轮 ACP 进程与事件清理收口，避免切换凭据时仍有在途回合。
    await active.settled;
    return true;
  }

  async applyPermissionPrefs(patch: { planMode?: boolean | null; accessMode?: AccessMode | null }): Promise<void> {
    const active = this.active;
    if (patch.accessMode) {
      if (active) {
        active.accessMode = patch.accessMode;
        if (active.bridge && active.input.executeHostTool) {
          active.bridge.updateExecutionContext({
            executeHostTool: active.input.executeHostTool,
            accessMode: active.accessMode,
            onFatalError: (error) => this.failActiveTurn(active, error),
          });
        }
      }
    }
    if (patch.planMode !== undefined) {
      if (active) active.planMode = Boolean(patch.planMode);
      if (active?.client && active.sessionId) {
        await active.client.setMode(active.sessionId, patch.planMode ? "plan" : "default");
      }
    }
  }

  async respondApproval(
    requestId: number | string,
    decision: "accept" | "decline",
    extra?: { choice?: string | null; note?: string | null },
  ): Promise<{ followUp?: { kind: "clearContextAndSend"; promptText: string; accessMode: "current" | "full-access" } }> {
    const active = this.active;
    const key = String(requestId);
    const pending = active?.pendingApprovals.get(key);
    if (!active || !pending) throw new Error(`审批请求不存在或已失效：${key}`);
    active.pendingApprovals.delete(key);
    const chosen = selectApprovalOption(pending.options, decision, extra?.choice);
    const response = chosen
      ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
      : { outcome: { outcome: "cancelled" } };
    pending.resolve(response);
    this.emit(active, {
      type: "approval.resolved",
      payload: {
        requestId,
        approved: decision === "accept",
        choice: chosen?.optionId ?? extra?.choice ?? undefined,
        note: extra?.note ?? undefined,
        message: decision === "accept" ? "已允许工具执行" : "已拒绝工具执行",
      },
    });
    return {};
  }

  invalidateAfterProcessTermination(): void {
    const active = this.active;
    if (!active) return;
    this.expirePendingApprovals(active, "Antigravity 会话进程已终止，审批请求已失效。");
    active.manualInterrupt ??= createManualInterruptError();
  }

  async dispose(_options?: ThreadDisposeOptions): Promise<void> {
    this.disposed = true;
    const active = this.active;
    if (!active) {
      this.assistantLifecycle.clear();
      return;
    }
    active.manualInterrupt ??= createManualInterruptError();
    this.expirePendingApprovals(active, "Antigravity 会话已释放，审批请求已失效。");
    if (active.cancelKillTimer) clearTimeout(active.cancelKillTimer);
    try {
      await active.client?.dispose();
    } finally {
      await active.bridge?.dispose().catch((error: unknown) => {
        logger.warn("antigravity-session", "platform tool bridge dispose failed", {
          workspaceId: this.workspaceId, threadId: this.threadId, rootCause: error instanceof Error ? error.message : String(error),
        });
      });
    }
    // 与 Claude/Codex 对齐：释放返回前等待本轮发送尾链结算，避免运行态与缓存换代交错。
    await active.settled;
    this.assistantLifecycle.clear();
  }

  /** 启动并认证 ACP 进程，提交 prompt 前记录脱敏的线路配置。 */
  private async runTurn(active: ActiveTurn, credentialConfig: EngineCredentialConfig | null): Promise<{ responseText: string }> {
    const testSignal = this.opts.modelTest?.signal;
    testSignal?.throwIfAborted();
    const cli = (this.opts.resolveCli ?? resolveAntigravityCli)();
    const env = buildAntigravityEnv(cli, credentialConfig);
    const input = active.input;
    const authMethod = credentialConfig?.apiKey ? "gemini-api-key" : "oauth-personal";
    const timeoutController = new TurnTimeoutController({
      workspaceId: this.workspaceId,
      threadId: this.threadId,
      engine: "antigravity",
      turnId: String(active.turnId),
      policy: normalizeTurnTimeoutPolicy(input.timeoutPolicy, input.timeoutMs),
      emitConversation: event => this.emit(active, event),
      emitRaw: event => active.emitters.raw(event),
      onTimeout: error => {
        active.fatalError ??= error;
        if (!active.client || !active.sessionId) return;
        try {
          active.client.cancel(active.sessionId);
        } catch {
          void active.client.dispose();
          return;
        }
        if (!active.cancelKillTimer) {
          active.cancelKillTimer = setTimeout(() => { void active.client?.dispose(); }, CANCEL_KILL_DELAY_MS);
          active.cancelKillTimer.unref?.();
        }
      },
    });
    active.timeoutController = timeoutController;
    const promptBody = String(input.userMessage ?? input.text ?? "");
    const cleanupErrors: unknown[] = [];
    let primaryError: unknown;
    // 测试的同一时间预算覆盖 ACP 初始化、认证、发送和关闭请求。
    const abortModelTest = () => { void active.client?.dispose(true); };
    try {
      this.throwIfTurnAborted(active);
      if (active.platformTools) {
        if (!input.executeHostTool) throw new Error("Antigravity 平台工具回合缺少 executeHostTool");
        const bridge = await createAntigravityPlatformToolBridge({
          toolRegistry: input.toolRegistry,
          executeHostTool: input.executeHostTool,
          accessMode: active.accessMode,
          onFatalError: (error) => this.failActiveTurn(active, error),
        });
        if (!bridge) throw new Error("Antigravity 平台工具 bridge 未能创建");
        active.bridge = bridge;
      }
      this.throwIfTurnAborted(active);

      const client = new AntigravityAcpClient({
        cli,
        cwd: this.opts.workspacePath,
        env,
        defaultTimeoutMs: 30_000,
        onSessionUpdate: (notification) => {
          if (testSignal && active.acceptingUpdates && ["tool_call", "tool_call_update"].includes(String(notification.update.sessionUpdate))) {
            this.failActiveTurn(active, Object.assign(new Error("模型测试触发了工具调用"), { code: "MODEL_TEST_TOOL_REQUEST" }));
            return;
          }
          this.handleSessionUpdate(active, notification);
        },
        onRequest: (method, params) => {
          if (testSignal) {
            this.failActiveTurn(active, Object.assign(new Error("模型测试触发了客户端工具或审批请求"), { code: "MODEL_TEST_TOOL_REQUEST" }));
            throw new AcpRpcError(-32601, "模型测试不允许客户端工具或审批请求");
          }
          if (method === "session/request_permission" && active.promptProgress) active.promptProgress.permissionRequests++;
          return this.handleAgentRequest(active, method, params);
        },
        onExit: ({ code, signal, error }) => {
          logger.info("antigravity-session", "ACP process exited", {
            ...this.promptLogContext(active), code: "ANTIGRAVITY_ACP_PROCESS_EXIT",
            exitCode: code, signal, spawnFailed: Boolean(error), promptPending: active.promptProgress !== null,
          });
        },
      });
      active.client = client;
      testSignal?.addEventListener("abort", abortModelTest, { once: true });
      testSignal?.throwIfAborted();

      const init = await client.initialize();
      this.throwIfTurnAborted(active);
      const agentCapabilities = asRecord(init.agentCapabilities);
      const appendSupported = asRecord(asRecord(asRecord(agentCapabilities._meta).antigravity).systemPrompt).append === true;
      const authMethods = Array.isArray(init.authMethods) ? init.authMethods.map((method) => asRecord(method)) : [];
      if (!authMethods.some((method) => method.id === authMethod)) {
        throw new Error(`当前 Antigravity CLI 不支持 ${authMethod} 登录方式`);
      }
      // 已保存的 Google 登录态仍需在每个新 ACP 进程中显式选择认证方式。
      await client.authenticate(authMethod);
      this.throwIfTurnAborted(active);

      const contextAppend = [input.systemMessage, input.developerMessage]
        .map((value) => String(value ?? "").trim())
        .filter(Boolean)
        .join("\n\n");
      if (contextAppend && !appendSupported) {
        // 旧版 CLI 没有 systemPrompt.append 时按受控前置上下文块注入，避免静默丢弃平台上下文。
        logger.warn("antigravity-session", "systemPrompt.append unsupported; using prompt context block", {
          workspaceId: this.workspaceId, threadId: this.threadId, turnId: active.turnId,
        });
      }
      const meta = contextAppend && appendSupported
        ? { antigravity: { systemPrompt: { append: contextAppend } } }
        : undefined;
      const mcpServers = active.bridge?.mcpServers ?? [];

      const existingSessionId = this.sessionId;
      const sessionMode = existingSessionId ? "resumed" : "new";
      const sessionOptions = { cwd: this.opts.workspacePath, mcpServers, ...(meta ? { meta } : {}) };
      // 恢复失败由原回合报告，保留原会话 ID 供重试。
      const sessionInfo = existingSessionId
        ? await client.loadSession({ ...sessionOptions, sessionId: existingSessionId })
        : await client.newSession(sessionOptions);
      const sessionId = requireSessionId(sessionInfo);
      active.sessionId = sessionId;
      this.throwIfTurnAborted(active);
      if (sessionId !== existingSessionId) this.setSessionId(sessionId, active);

      await this.applyRuntimeConfiguration(active, client, sessionId, sessionInfo);
      this.throwIfTurnAborted(active);

      active.bridge?.setExecutionEnabled(true);
      if (active.bridge && input.executeHostTool) {
        active.bridge.updateExecutionContext({
          executeHostTool: input.executeHostTool,
          accessMode: active.accessMode,
          onFatalError: (error) => this.failActiveTurn(active, error),
        });
      }

      const promptText = contextAppend && !appendSupported
        ? `<codeflow_context>\n${contextAppend}\n</codeflow_context>\n\n${promptBody}`
        : promptBody;
      const blocks = buildPromptBlocks(promptText, input.images);
      let result: AcpRecord;
      this.throwIfTurnAborted(active);
      const agentVersion = asRecord(init.agentInfo).version;
      logger.info("antigravity-session", "ACP prompt route configured", {
        ...this.promptLogContext(active), code: "ANTIGRAVITY_PROMPT_ROUTE", sessionMode,
        model: input.model ?? null, effort: input.effort ?? null,
        credentialSource: credentialConfig?.credentialIdentity ? "builtin_relay"
          : credentialConfig?.apiKey ? "user_configured" : "native_cli",
        geminiBaseHost: readConfiguredEndpointHost(env.GOOGLE_GEMINI_BASE_URL),
        agyGatewayHost: readConfiguredEndpointHost(env.AGY_LLM_GATEWAY_URL),
        cliVersion: typeof agentVersion === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][0-9a-z.-]{1,32})?$/iu.test(agentVersion)
          ? agentVersion : null,
      });
      const progress: AcpPromptProgress = {
        startedAt: performance.now(), lastUpdateElapsedMs: null, lastAssistantMessageId: null,
        assistantMessageStarts: 0, assistantChunks: 0, thoughtChunks: 0, toolUpdates: 0, permissionRequests: 0,
      };
      let promptResponseReceived = false;
      let stopReason: string | null = null;
      let rpcErrorCode: string | number | null = null;
      active.promptProgress = progress;
      // session/load 可能按 ACP 协议回放历史会话更新，只接收本轮 prompt 开始后的流式事件。
      active.acceptingUpdates = true;
      timeoutController.start();
      try {
        const promptResult = await client.prompt(sessionId, blocks, 0);
        result = promptResult;
        promptResponseReceived = true;
        stopReason = promptResult.stopReason;
      } catch (error) {
        rpcErrorCode = readAcpDiagnosticErrorCode(error);
        this.flushPendingAssistantMessage(active);
        if (active.fatalError) throw active.fatalError;
        if (active.manualInterrupt) throw active.manualInterrupt;
        throw error;
      } finally {
        active.acceptingUpdates = false;
        timeoutController.stop();
        active.promptProgress = null;
        logger.info("antigravity-session", "ACP prompt settled", {
          ...this.promptLogContext(active), code: "ANTIGRAVITY_ACP_PROMPT_SETTLED",
          elapsedMs: Math.round(performance.now() - progress.startedAt),
          lastUpdateElapsedMs: progress.lastUpdateElapsedMs,
          assistantMessageStarts: progress.assistantMessageStarts, assistantChunks: progress.assistantChunks,
          thoughtChunks: progress.thoughtChunks, toolUpdates: progress.toolUpdates, permissionRequests: progress.permissionRequests,
          rpcOutcome: promptResponseReceived ? "response" : "rejected",
          stopReason: stopReason && ACP_STOP_REASONS.has(stopReason) ? stopReason : stopReason === null ? null : "unknown",
          rpcErrorCode, failureCode: readAcpDiagnosticErrorCode(active.fatalError),
          manualInterrupt: active.manualInterrupt !== null,
        });
      }
      this.flushPendingAssistantMessage(active);
      if (active.fatalError) throw active.fatalError;
      this.handlePromptResultUsage(active, result);
      if (active.manualInterrupt) throw active.manualInterrupt;
      if (result.stopReason === "cancelled") throw active.manualInterrupt ?? createManualInterruptError();
      this.completeAllAssistants(active, "provider");
      if (testSignal) {
        if (stopReason !== "end_turn") {
          const reason = stopReason && ACP_STOP_REASONS.has(stopReason) ? stopReason : "unknown";
          throw Object.assign(new Error(`模型测试未正常结束（${reason}）`), { code: "MODEL_TEST_INCOMPLETE_REPLY" });
        }
        if (!active.latestAssistantText.trim()) {
          throw Object.assign(new Error("模型测试未收到有效回复"), { code: "MODEL_TEST_NO_REPLY" });
        }
      }
      return { responseText: active.latestAssistantText };
    } catch (error) {
      primaryError = authMethod === "oauth-personal" && isAuthenticationRequired(error)
        ? createLoginRequiredError(error) : error;
      throw primaryError;
    } finally {
      this.expirePendingApprovals(active, "Antigravity 回合已结束，审批请求已失效。");
      if (active.bridge) {
        active.bridge.setExecutionEnabled(false);
      }
      if (active.client) {
        if (active.sessionId && !active.client.isClosed) {
          try {
            await active.client.closeSession(active.sessionId, ACP_CLOSE_SESSION_TIMEOUT_MS);
          } catch (error) {
            cleanupErrors.push(error);
          }
        }
        try {
          await active.client.dispose();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (active.bridge) {
        try {
          await active.bridge.dispose();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      testSignal?.removeEventListener("abort", abortModelTest);
      if (cleanupErrors.length) {
        if (!primaryError) {
          throw new AggregateError(cleanupErrors, "Antigravity 会话资源释放失败");
        }
        logger.warn("antigravity-session", "session cleanup failed after turn error", {
          ...this.promptLogContext(active), phase: "session/close",
          rootCause: testSignal ? cleanupErrors.map(readAcpDiagnosticErrorCode)
            : cleanupErrors.map((error) => error instanceof Error ? error.message : String(error)).join("; ").slice(0, 500),
        });
      }
      timeoutController.stop();
      if (active.timeoutController === timeoutController) active.timeoutController = null;
    }
  }

  private async applyRuntimeConfiguration(
    active: ActiveTurn,
    client: AntigravityAcpClient,
    sessionId: SessionId,
    sessionInfo: AcpRecord,
  ): Promise<void> {
    let configOptions = Array.isArray(sessionInfo.configOptions) ? sessionInfo.configOptions.map((item) => asRecord(item)) : [];
    const model = String(active.input.model ?? "").trim();
    let modelChanged = false;
    if (model) {
      const modelOption = configOptions.find((option) => option.id === "model");
      if (!modelOption) throw new Error("当前 Antigravity CLI 不支持指定模型");
      if (modelOption.currentValue !== model) {
        if (!isSelectableOptionValue(modelOption, model)) {
          throw new Error(`Antigravity 当前不可用模型：${model}`);
        }
        const switched = await client.setConfigOption(sessionId, "model", model);
        if (Array.isArray(switched.configOptions)) {
          configOptions = switched.configOptions.map((item) => asRecord(item));
        }
        if (this.opts.modelTest && configOptions.find(option => option.id === "model")?.currentValue !== model) {
          throw Object.assign(new Error(`Antigravity 未确认切换到目标模型：${model}`), { code: "MODEL_TEST_MODEL_MISMATCH" });
        }
        modelChanged = true;
      }
    }
    const effort = String(active.input.effort ?? "").trim();
    if (effort) {
      const effortOption = configOptions.find((option) => option.id === "thought_level");
      // 模型切换后以 CLI 返回的新配置选项为准，避免沿用旧模型的思考档位集合。
      if (!effortOption) throw new Error("当前 Antigravity CLI 不支持指定思考强度");
      if (!isSelectableOptionValue(effortOption, effort)) {
        throw new Error(`Antigravity 当前模型不支持思考强度：${effort}`);
      }
      // 切换模型可能同时重置思考档位，因此模型变更后显式重放目标强度。
      if (effortOption.currentValue !== effort || modelChanged) {
        await client.setConfigOption(sessionId, "thought_level", effort);
      }
    }
    const desiredMode = active.planMode ? "plan" : "default";
    const currentMode = String(asRecord(sessionInfo.modes).currentModeId ?? "");
    if (currentMode !== desiredMode) {
      await client.setMode(sessionId, desiredMode);
    }
  }

  private setSessionId(sessionId: SessionId, active: ActiveTurn): void {
    if (this.sessionId === sessionId) return;
    this.sessionId = sessionId;
    this.opts.onSessionId(sessionId);
    this.emit(active, { type: "thread.started", payload: { sessionId } });
  }

  private async handleAgentRequest(active: ActiveTurn, method: string, params: AcpRecord): Promise<unknown> {
    if (method !== "session/request_permission") {
      throw new AcpRpcError(-32601, `Antigravity 不支持客户端方法：${method}`);
    }
    const sessionId = String(params.sessionId ?? "").trim();
    if (sessionId && active.sessionId && sessionId !== active.sessionId) {
      throw new AcpRpcError(-32602, "Antigravity 权限请求 sessionId 不匹配");
    }
    const toolCall = asRecord(params.toolCall);
    const rawInput = asRecord(toolCall.rawInput ?? toolCall.raw_input);
    const toolName = String(toolCall.title ?? toolCall.kind ?? "tool").trim() || "tool";
    const toolKind = String(toolCall.kind ?? "").trim().toLowerCase();
    const options = parsePermissionOptions(params.options);
    const isPlatformTool = isAntigravityPlatformToolCall(active.bridge, rawInput);
    if (isPlatformTool) {
      // 平台工具由 bridge 交给 Host 执行器按统一 accessMode 门禁处理，不重复走原生工具审批。
      return buildPermissionSelection(options, "accept") ?? { outcome: { outcome: "cancelled" } };
    }
    const sharedWorkspaceDecision = evaluateSharedWorkspaceProviderNativeToolPolicy({
      context: active.input.sharedWorkspaceToolContext ?? null,
      provider: "antigravity",
      toolName,
      toolInput: rawInput,
      toolKind,
    });
    if (!sharedWorkspaceDecision.allowed) {
      logger.warn("antigravity-session", "native tool denied by shared workspace policy", {
        workspaceId: this.workspaceId, threadId: this.threadId, turnId: active.turnId,
        toolName, rootCause: buildSharedWorkspaceProviderNativeDenyMessage(sharedWorkspaceDecision),
      });
      return buildPermissionSelection(options, "decline") ?? { outcome: { outcome: "cancelled" } };
    }
    const interactiveTool = /ask[_ -]?question|ask[_ -]?user|clarify/iu.test(`${String(toolCall.name ?? "")} ${String(toolCall.title ?? "")}`);
    if (providerNativeToolsDenied(active.nativeToolPolicy)
      && !(interactiveTool && providerNativeInteractionToolsAllowed(active.nativeToolPolicy))) {
      return buildPermissionSelection(options, "decline") ?? { outcome: { outcome: "cancelled" } };
    }
    if (active.accessMode === "read-only") {
      return READ_ONLY_TOOL_KINDS.has(toolKind) || interactiveTool
        ? buildPermissionSelection(options, "accept") ?? { outcome: { outcome: "cancelled" } }
        : buildPermissionSelection(options, "decline") ?? { outcome: { outcome: "cancelled" } };
    }
    if (active.accessMode === "full-access") {
      return buildPermissionSelection(options, "accept") ?? { outcome: { outcome: "cancelled" } };
    }
    if (!options.length) {
      return { outcome: { outcome: "cancelled" } };
    }
    const requestId = `antigravity_approval_${active.approvalSequence++}`;
    const uiOptions: ApprovalOption[] = options.map((option) => ({
      value: option.optionId,
      label: option.name || option.optionId,
      description: option.kind,
      intent: option.kind.startsWith("allow") ? "accept" : "decline",
    }));
    return await new Promise<AcpRecord>((resolve) => {
      active.pendingApprovals.set(requestId, { requestId, options, resolve });
      this.emit(active, {
        type: "approval.request",
        payload: {
          requestId,
          toolName,
          input: rawInput,
          message: `Antigravity 请求执行工具 ${toolName}`,
          approvalKind: "generic",
          options: uiOptions,
        },
      });
    });
  }

  /** 关联同一回合的线路、ACP 进度和进程退出记录。 */
  private promptLogContext(active: ActiveTurn) {
    return {
      requestId: this.opts.modelTest?.requestId ?? active.turnId, workspaceId: this.workspaceId, threadId: this.threadId,
      turnId: active.turnId, sessionId: active.sessionId, phase: "session/prompt",
    };
  }

  /** 按 ACP 消息边界计数，前十条及之后每十条记录一次进度。 */
  private observePromptUpdate(active: ActiveTurn, update: AcpRecord, executorFailed: boolean): void {
    const progress = active.promptProgress;
    if (!progress) return;
    progress.lastUpdateElapsedMs = Math.round(performance.now() - progress.startedAt);
    switch (update.sessionUpdate) {
      case "agent_thought_chunk":
        progress.thoughtChunks++;
        return;
      case "tool_call":
      case "tool_call_update":
        progress.toolUpdates++;
        return;
      case "agent_message_chunk": {
        if (executorFailed) return;
        progress.assistantChunks++;
        const messageId = typeof update.messageId === "string" ? update.messageId.trim() || null : null;
        if (progress.assistantMessageStarts > 0 && progress.lastAssistantMessageId === messageId) return;
        progress.lastAssistantMessageId = messageId;
        const messageNumber = ++progress.assistantMessageStarts;
        if (messageNumber <= 10 || messageNumber % 10 === 0) {
          logger.info("antigravity-session", "ACP assistant message received", {
            ...this.promptLogContext(active), code: "ANTIGRAVITY_ACP_ASSISTANT_MESSAGE",
            elapsedMs: progress.lastUpdateElapsedMs, messageNumber, thoughtChunks: progress.thoughtChunks,
            toolUpdates: progress.toolUpdates, permissionRequests: progress.permissionRequests,
          });
        }
        return;
      }
    }
  }

  /** 记录本回合 ACP 通知的进度及其产生的会话事件。 */
  private handleSessionUpdate(active: ActiveTurn, notification: AcpSessionUpdateNotification): void {
    if (!active.acceptingUpdates || notification.sessionId !== active.sessionId) return;
    const ts = Date.now();
    const { update } = notification;
    const failure = update.sessionUpdate === "agent_message_chunk"
      ? classifyAntigravityExecutorFailure(extractContentText(update.content)) : null;
    this.observePromptUpdate(active, update, failure !== null);
    const emittedTypes = new Set<ConversationEventInput["type"]>();
    let handled: boolean;
    active.updateEmittedTypes = emittedTypes;
    try {
      handled = Boolean(failure) || this.mapSessionUpdate(active, update) || emittedTypes.size > 0;
    } finally {
      active.updateEmittedTypes = undefined;
    }
    try {
      active.emitters.raw({
        ts, workspaceId: this.workspaceId, threadId: this.threadId, engine: "antigravity",
        clientTurnId: active.turnId, source: "antigravity.acp",
        data: { method: "session/update", params: notification }, handled,
        action: emittedTypes.size > 0 ? "mapped" : handled ? "ignored" : "unhandled",
        emittedTypes: [...emittedTypes],
      });
    } catch (error) {
      logger.warn("antigravity-session", "raw ACP event dropped; continuing turn", {
        code: "RAW_ENGINE_EVENT_DROPPED", workspaceId: this.workspaceId, threadId: this.threadId,
        turnId: active.turnId, source: "antigravity.acp",
        rootCause: error instanceof Error ? error.message : String(error),
      });
    }
    if (!failure) return;
    active.acceptingUpdates = false;
    active.bridge?.setExecutionEnabled(false);
    this.failActiveTurn(active, Object.assign(new Error(failure.message), { code: failure.code }));
    logger.warn("antigravity-session", "ACP executor failure reported as assistant chunk", {
      code: failure.code, requestId: active.turnId, workspaceId: this.workspaceId, threadId: this.threadId,
      turnId: active.turnId, sessionId: active.sessionId, model: active.input.model, effort: active.input.effort,
      phase: "session/prompt", rootCause: failure.rootCause, providerResponseId: failure.providerResponseId,
    });
  }

  /** 将已识别的 ACP 通知映射为会话事件，标识未支持的新类型。 */
  private mapSessionUpdate(active: ActiveTurn, update: AcpRecord): boolean {
    const kind = String(update.sessionUpdate ?? "").trim();
    if (kind === "agent_message_chunk") {
      const text = extractContentText(update.content);
      if (!text) return true;
      const engineMessageId = String(update.messageId ?? "step-1").trim() || "step-1";
      const pending = active.pendingAssistantMessage;
      if (pending) {
        if (pending.engineMessageId === engineMessageId) {
          pending.chunks.push(text);
          pending.text += text;
          if (!this.couldRepeatAssistantText(active, pending.text)) this.flushPendingAssistantMessage(active);
          return true;
        }
        this.flushPendingAssistantMessage(active);
      }
      if (active.currentAssistantMessageId && active.currentAssistantMessageId !== engineMessageId) {
        this.completeAssistant(active, active.currentAssistantMessageId, "provider");
        active.currentAssistantMessageId = null;
      }
      if (!active.currentAssistantMessageId) {
        if (this.couldRepeatAssistantText(active, text)) {
          active.pendingAssistantMessage = { engineMessageId, chunks: [text], text };
          return true;
        }
        this.startAssistantMessage(active, engineMessageId, [text]);
        return true;
      }
      active.currentAssistantMessageId = engineMessageId;
      this.appendAssistantDelta(active, engineMessageId, text);
      return true;
    }
    if (kind === "agent_thought_chunk") {
      const text = extractContentText(update.content);
      if (!text) return true;
      const itemId = active.input.reasoningItemId as ItemId;
      if (!active.reasoningStarted) {
        active.reasoningStarted = true;
        this.emit(active, { type: "item.reasoning.started", payload: { itemId } });
      }
      this.emit(active, { type: "item.reasoning.delta", payload: { itemId, delta: text } });
      return true;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      this.handleToolUpdate(active, update);
      return true;
    }
    if (kind === "usage_update") {
      this.handleUsageUpdate(active, update);
      return true;
    }
    if (kind === "plan") {
      const entries = Array.isArray(update.entries) ? update.entries.map((entry) => asRecord(entry)) : [];
      const todolistItems = entries.map((entry) => ({
        step: String(entry.content ?? entry.title ?? "").trim(),
        status: String(entry.status ?? "").trim(),
      })).filter((item) => Boolean(item.step));
      if (!todolistItems.length) return true;
      const inProgress = todolistItems.find((item) => /in[_-]?progress|doing|running/iu.test(item.status))?.step ?? "";
      this.emit(active, {
        type: "item.tool.completed",
        payload: {
          itemId: `plan_turn_${active.turnId}` as ItemId,
          toolName: "update_plan",
          output: { plan: entries, turnId: active.turnId },
          status: "completed",
          ...(inProgress ? { summary: inProgress } : {}),
          todolistItems,
        },
      });
      return true;
    }
    return false;
  }

  private handleToolUpdate(active: ActiveTurn, update: AcpRecord): void {
    const toolCallId = String(update.toolCallId ?? update.tool_call_id ?? "").trim();
    if (!toolCallId) return;
    const existing = active.toolCalls.get(toolCallId);
    const title = String(update.title ?? "").trim();
    const kind = String(update.kind ?? "").trim();
    const toolName = title || existing?.toolName || kind || "tool";
    const nextInput = update.rawInput ?? update.raw_input ?? existing?.input;
    const state: ToolCallState = existing ?? {
      itemId: toolCallId as ItemId,
      toolName,
      started: false,
      completed: false,
      input: nextInput,
      lastOutput: "",
    };
    state.toolName = toolName;
    state.input = nextInput;
    active.toolCalls.set(toolCallId, state);
    if (!state.started) {
      state.started = true;
      this.emit(active, {
        type: "item.tool.started",
        payload: { itemId: state.itemId, toolName, input: state.input, summary: toolName },
      });
    } else if (existing && nextInput !== undefined && nextInput !== existing.input) {
      this.emit(active, {
        type: "item.tool.inputUpdated",
        payload: { itemId: state.itemId, toolName, input: state.input, summary: toolName },
      });
    }
    const status = String(update.status ?? "").trim().toLowerCase();
    const contentText = extractToolContentText(update.content);
    if (status === "completed" || status === "failed" || status === "error") {
      if (state.completed) return;
      state.completed = true;
      const output = update.rawOutput ?? update.raw_output ?? (contentText || undefined);
      this.emit(active, {
        type: "item.tool.completed",
        payload: {
          itemId: state.itemId,
          toolName,
          output,
          ...(status === "completed" ? {} : { error: contentText || "工具执行失败" }),
          status: status === "completed" ? "completed" : "failed",
          summary: toolName,
        },
      });
      return;
    }
    if (contentText && contentText !== state.lastOutput) {
      const isAppend = state.lastOutput.length > 0 && contentText.startsWith(state.lastOutput);
      const delta = isAppend ? contentText.slice(state.lastOutput.length) : contentText;
      state.lastOutput = contentText;
      this.emit(active, {
        type: "item.tool.outputDelta",
        payload: { itemId: state.itemId, toolName, delta, mode: isAppend ? "append" : "replace", summary: toolName },
      });
    }
  }

  private handleUsageUpdate(active: ActiveTurn, update: AcpRecord): void {
    const used = asNullableNumber(update.used);
    const size = asNullableNumber(update.size);
    if (used === null && size === null) return;
    if (used !== null) active.contextUsed = used;
    if (size !== null) active.contextWindowSize = size;
    const tokenUsage: TokenUsageSnapshot = {
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      cacheCreationInputTokens: null,
      totalTokens: used,
      modelContextWindow: size ?? active.contextWindowSize,
    };
    this.emit(active, {
      type: "tokenUsage.updated",
      payload: { tokenUsage, source: "current" },
    });
  }

  /** 将 ACP prompt 返回的本轮 usage 汇总成明细快照，并累加到会话总计。 */
  private handlePromptResultUsage(active: ActiveTurn, result: AcpRecord): void {
    const usage = asRecord(result.usage);
    const inputTokens = asNullableNumber(usage.inputTokens ?? usage.input_tokens);
    const outputTokens = asNullableNumber(usage.outputTokens ?? usage.output_tokens);
    const cachedInputTokens = asNullableNumber(usage.cachedReadTokens ?? usage.cached_read_tokens);
    const cacheCreationInputTokens = asNullableNumber(usage.cachedWriteTokens ?? usage.cached_write_tokens);
    const reasoningOutputTokens = asNullableNumber(usage.thoughtTokens ?? usage.thought_tokens);
    const totalTokens = asNullableNumber(usage.totalTokens ?? usage.total_tokens);
    if ([inputTokens, outputTokens, cachedInputTokens, cacheCreationInputTokens, reasoningOutputTokens, totalTokens].every((value) => value === null)) return;
    const currentUsage: TokenUsageSnapshot = {
      inputTokens,
      outputTokens,
      cachedInputTokens,
      cacheCreationInputTokens,
      // prompt 返回的 totalTokens 是轮内多次模型调用累计；当前上下文占用以 usage_update.used 为准。
      totalTokens: active.contextUsed ?? totalTokens,
      reasoningOutputTokens,
      modelContextWindow: active.contextWindowSize,
    };
    this.emit(active, {
      type: "tokenUsage.updated",
      payload: { tokenUsage: currentUsage, source: "current" },
    });
    this.emit(active, {
      type: "tokenUsage.updated",
      payload: { tokenUsage: { ...currentUsage, totalTokens }, source: "cumulative", cumulativeMode: "delta" },
    });
  }

  /** 完成助手消息，并登记本轮已展示的正文供后续回复去重。 */
  private completeAssistant(active: ActiveTurn, engineMessageId: string, source: "provider" | "runtime_close_reconcile"): void {
    const itemId = active.assistantItems.get(engineMessageId);
    if (!itemId) return;
    const record = this.assistantLifecycle.get(itemId);
    if (!record || record.completed) return;
    const nextRevision = record.revision + 1;
    const completed = this.assistantLifecycle.markCompleted({
      itemId,
      text: record.text,
      revision: nextRevision,
      phase: record.phase,
      completionSource: source,
    });
    if (!completed) return;
    const text = completed.text.trim();
    active.completedAssistantTexts.add(text);
    if (active.greetingOnly && GREETING_REPLIES.includes(text.toLowerCase())) {
      active.greetingReplySeen = true;
    }
    this.emit(active, buildAssistantCompletedEvent({
      workspaceId: this.workspaceId,
      threadId: this.threadId,
      engine: "antigravity",
      itemId,
      engineMessageId,
      turnId: active.turnId,
      text: completed.text,
      revision: nextRevision,
      phase: completed.phase,
      completionSource: source,
    }));
  }

  /** 收口本轮已经产生的助手消息。 */
  private completeAllAssistants(active: ActiveTurn, source: "provider" | "runtime_close_reconcile"): void {
    for (const engineMessageId of active.assistantItems.keys()) {
      this.completeAssistant(active, engineMessageId, source);
    }
  }

  /** 仅暂存可能与本轮已有回复重复的前缀，保留原始分块用于恢复显示。 */
  private couldRepeatAssistantText(active: ActiveTurn, text: string): boolean {
    const prefix = text.trimStart();
    if (active.completedAssistantTexts.has(prefix.trimEnd())) return true;
    for (const previous of active.completedAssistantTexts) {
      if (previous.startsWith(prefix)) return true;
    }
    if (!active.greetingReplySeen) return false;
    const greetingPrefix = prefix.toLowerCase();
    return GREETING_REPLIES.some((reply) => reply.startsWith(greetingPrefix) || greetingPrefix.trimEnd() === reply);
  }

  /** 在不同消息 ID 或回合结束时过滤完整的重复正文，其余原样发出。 */
  private flushPendingAssistantMessage(active: ActiveTurn): void {
    const pending = active.pendingAssistantMessage;
    if (!pending) return;
    active.pendingAssistantMessage = null;
    const text = pending.text.trim();
    if (active.completedAssistantTexts.has(text)) return;
    if (active.greetingReplySeen && GREETING_REPLIES.includes(text.toLowerCase())) return;
    this.startAssistantMessage(active, pending.engineMessageId, pending.chunks);
  }

  /** 为新 ACP 消息创建统一 item，并按原始分块顺序发出 delta。 */
  private startAssistantMessage(active: ActiveTurn, engineMessageId: string, chunks: string[]): void {
    const itemId = active.assistantItems.get(engineMessageId)
      ?? (active.assistantItems.size === 0
        ? active.input.assistantItemId as ItemId
        : `item_assistant_${crypto.randomUUID()}` as ItemId);
    active.assistantItems.set(engineMessageId, itemId);
    active.currentAssistantMessageId = engineMessageId;
    this.assistantLifecycle.ensureStarted({ itemId, engineMessageId, turnId: active.turnId });
    this.emit(active, {
      type: "item.agentMessage.started",
      payload: { itemId, engineMessageId, turnId: active.turnId },
    });
    for (const chunk of chunks) this.appendAssistantDelta(active, engineMessageId, chunk);
  }

  /** 追加助手文本，并同步生命周期快照与 Web delta。 */
  private appendAssistantDelta(active: ActiveTurn, engineMessageId: string, delta: string): void {
    const itemId = active.assistantItems.get(engineMessageId);
    if (!itemId) throw new Error(`Antigravity assistant message is not started: ${engineMessageId}`);
    const record = this.assistantLifecycle.appendDelta(itemId, delta);
    if (!record) return;
    active.latestAssistantText = record.text;
    this.emit(active, {
      type: "item.agentMessage.delta",
      payload: { itemId, engineMessageId, turnId: active.turnId, delta },
    });
  }

  /** 在每个异步启动阶段后检查中断/致命失败，防止已停止的回合继续进入下一环节或 prompt。 */
  private throwIfTurnAborted(active: ActiveTurn): void {
    if (active.fatalError) throw active.fatalError;
    if (active.manualInterrupt) throw active.manualInterrupt;
  }

  /** 本轮发生致命失败时收口审批，并请求取消 ACP 执行。 */
  private failActiveTurn(active: ActiveTurn, error: Error): void {
    if (active.fatalError) return;
    active.fatalError = error;
    this.expirePendingApprovals(active, "Antigravity 回合失败，审批请求已失效。");
    if (active.cancelKillTimer) clearTimeout(active.cancelKillTimer);
    active.cancelKillTimer = setTimeout(() => { void active.client?.dispose(); }, CANCEL_KILL_DELAY_MS);
    active.cancelKillTimer.unref?.();
    try { if (active.client && active.sessionId) active.client.cancel(active.sessionId); } catch { /* 进程退出由 dispose 结算 */ }
  }

  private expirePendingApprovals(active: ActiveTurn, message: string): void {
    if (!active.pendingApprovals.size) return;
    const pending = [...active.pendingApprovals.values()];
    active.pendingApprovals.clear();
    for (const approval of pending) {
      this.emit(active, { type: "approval.expired", payload: { requestId: approval.requestId, message } });
      approval.resolve({ outcome: { outcome: "cancelled" } });
    }
  }

  /** 发出会话事件，并记录当前 ACP 通知的映射结果。 */
  private emit(
    active: ActiveTurn,
    event: { type: ConversationEventInput["type"] } & Record<string, unknown>,
  ): void {
    const full = {
      ts: Date.now(),
      workspaceId: this.workspaceId,
      threadId: this.threadId,
      engine: "antigravity",
      ...event,
    } as unknown as ConversationEventInput;
    active.timeoutController?.onConversationEvent(full);
    active.emitters.conversation(full);
    active.updateEmittedTypes?.add(full.type);
  }

  private async withDatabase<T>(operation: () => T): Promise<T> {
    return this.opts.withLegacyDatabase
      ? await this.opts.withLegacyDatabase(`antigravity:${this.threadId}`, operation)
      : operation();
  }
}

/** 识别 agy 以独立助手分块报告的已知执行器错误，只返回可安全展示的摘要。 */
function classifyAntigravityExecutorFailure(text: string): {
  code: string; message: string; rootCause: string; providerResponseId?: string;
} | null {
  const failureText = /^\s*\u26a0\ufe0f?\s+agent executor error: generating and executing: ([\s\S]+)$/u.exec(text)?.[1];
  if (!failureText) return null;
  if (/^iterateResponseStream: invalid stream chunk:\s*:\s*keepalive\s*$/u.test(failureText)) {
    return { code: "ANTIGRAVITY_STREAM_KEEPALIVE_INVALID", message: "Antigravity 无法解析模型连接的心跳，本轮已中断。",
      rootCause: "iterateResponseStream: invalid stream chunk: : keepalive" };
  }
  if (failureText.startsWith("mapToStruct: error unmarshalling input ")
    && /\.thoughtSignature of type \[\]uint8: illegal base64 data at input byte \d+\s*$/u.test(failureText)) {
    const providerResponseId = /"responseId"\s*:\s*"([A-Za-z0-9_-]{12,64})"/u.exec(failureText.slice(-4_096))?.[1];
    return { code: "ANTIGRAVITY_THOUGHT_SIGNATURE_INVALID", message: "Antigravity 无法解析模型工具调用的签名，本轮已中断。",
      rootCause: "mapToStruct: invalid Base64 in thoughtSignature", providerResponseId };
  }
  return { code: "ANTIGRAVITY_EXECUTOR_FAILED", message: "Antigravity 执行失败，本轮已中断。",
    rootCause: "Antigravity CLI reported an executor failure" };
}

/** 只提取 HTTP(S) 主机名，区分未设置和无法解析的地址。 */
function readConfiguredEndpointHost(value: string | undefined): string | null {
  const input = value?.trim();
  if (!input) return null;
  if (!URL.canParse(input)) return "invalid_url";
  const url = new URL(input);
  return url.protocol === "http:" || url.protocol === "https:" ? url.hostname : "invalid_url";
}

/** 仅记录 ACP 或本地回合错误码，避免把远端错误正文写入日志。 */
function readAcpDiagnosticErrorCode(error: unknown): string | number | null {
  if (error == null) return null;
  if (error instanceof AcpRpcError) return error.code;
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^(?:(?:ACP|ANTIGRAVITY)_[A-Z_]{1,48}|engine_idle_timeout|legacy_turn_timeout)$/u.test(code)
    ? code : "unknown";
}

function requireSessionId(sessionInfo: AcpRecord): SessionId {
  const id = String(sessionInfo.sessionId ?? "").trim();
  if (!id) throw new Error("Antigravity ACP session/new 未返回 sessionId");
  return id as SessionId;
}

/** 仅将明确要求登录的 ACP 错误映射为未登录提示。 */
function isAuthenticationRequired(error: unknown): boolean {
  if (!(error instanceof AcpRpcError)) return false;
  return /\b(?:authentication required|not signed in|not logged in|login required|please (?:log in|sign in))\b/iu.test(error.message);
}

function createLoginRequiredError(cause: unknown): Error {
  return Object.assign(new Error("Antigravity CLI 未登录：请先在设置中登录 Google 账号或配置 Google Gemini Key", { cause }), {
    code: "ANTIGRAVITY_LOGIN_REQUIRED",
  });
}

function createManualInterruptError(): Error {
  return Object.assign(new Error("Antigravity 回合已手动中断"), {
    code: MANUAL_TURN_INTERRUPT_CODE,
    terminationKind: "manual_interrupt" as const,
  });
}

function isSelectableOptionValue(option: AcpRecord, value: string): boolean {
  const options = Array.isArray(option.options) ? option.options.map((item) => asRecord(item)) : [];
  return options.some((item) => String(item.value ?? "") === value);
}

function parsePermissionOptions(raw: unknown): AcpPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const result: AcpPermissionOption[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const optionId = String(record.optionId ?? record.option_id ?? "").trim();
    if (!optionId) continue;
    result.push({
      optionId,
      name: String(record.name ?? "").trim(),
      kind: String(record.kind ?? "").trim().toLowerCase(),
    });
  }
  return result;
}

function buildPermissionSelection(options: readonly AcpPermissionOption[], intent: "accept" | "decline"): AcpRecord | null {
  const chosen = selectApprovalOption(options, intent, null);
  return chosen ? { outcome: { outcome: "selected", optionId: chosen.optionId } } : null;
}

function selectApprovalOption(
  options: readonly AcpPermissionOption[],
  decision: "accept" | "decline",
  explicitChoice: string | null | undefined,
): AcpPermissionOption | null {
  const choice = String(explicitChoice ?? "").trim();
  if (choice) {
    const direct = options.find((option) => option.optionId === choice || option.name === choice);
    if (direct) return direct;
  }
  const preferredKinds = decision === "accept"
    ? ["allow_once", "allow_always"]
    : ["reject_once", "reject_always"];
  for (const kind of preferredKinds) {
    const match = options.find((option) => option.kind === kind);
    if (match) return match;
  }
  const prefix = decision === "accept" ? "allow" : "reject";
  return options.find((option) => option.kind.startsWith(prefix)) ?? null;
}

function extractContentText(content: unknown): string {
  if (!content) return "";
  if (Array.isArray(content)) {
    return content.map((item) => extractContentText(item)).join("");
  }
  if (typeof content === "string") return content;
  const record = asRecord(content);
  return typeof record.text === "string" ? record.text : "";
}

function extractToolContentText(content: unknown): string {
  if (!content) return "";
  if (Array.isArray(content)) return content.map((item) => extractToolContentText(item)).join("\n");
  if (typeof content === "string") return content;
  const record = asRecord(content);
  if (typeof record.text === "string") return record.text;
  if (typeof record.content === "string") return record.content;
  if (record.content) return extractContentText(record.content);
  return "";
}

function buildPromptBlocks(text: string, images: string[]): unknown[] {
  const blocks: unknown[] = [];
  const trimmedText = String(text ?? "").trim();
  if (trimmedText) blocks.push({ type: "text", text: trimmedText });
  for (const image of images ?? []) {
    const block = buildImageBlock(image);
    if (block) blocks.push(block);
  }
  if (!blocks.length) throw new Error("Antigravity 消息内容为空：需要文本或图片");
  return blocks;
}

function buildImageBlock(raw: string): AcpRecord | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  const dataUrl = value.match(/^data:([^;,]+);base64,(.+)$/su);
  if (dataUrl) {
    return { type: "image", data: dataUrl[2], mimeType: dataUrl[1] || "image/png" };
  }
  if (value.startsWith("http://") || value.startsWith("https://")) {
    throw new Error("Antigravity 会话暂不支持通过 URL 传入图片，请改为上传本地图片");
  }
  try {
    const data = fs.readFileSync(value).toString("base64");
    return { type: "image", data, mimeType: guessImageMimeType(value) };
  } catch (error) {
    throw new Error(`无法读取图片文件：${value}`, { cause: error });
  }
}

function guessImageMimeType(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return "image/png";
  }
}

/** 识别 agy 通过 call_mcp_tool 转发的 CodeFlow 平台工具调用。 */
function isAntigravityPlatformToolCall(bridge: AntigravityPlatformToolBridge | null, rawInput: AcpRecord): boolean {
  if (!bridge) return false;
  const serverName = String(rawInput.ServerName ?? rawInput.serverName ?? rawInput.server_name ?? "").trim();
  const toolName = String(rawInput.ToolName ?? rawInput.toolName ?? rawInput.tool_name ?? "").trim();
  return serverName === ANTIGRAVITY_PLATFORM_MCP_SERVER_NAME && bridge.isPlatformToolName(toolName);
}

function asRecord(value: unknown): AcpRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as AcpRecord : {};
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
