import crypto from "node:crypto";
import fs from "node:fs";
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
import { DshAcpClient, DshAcpRpcError, type DshAcpRecord, type DshAcpSessionUpdateNotification } from "./dshAcpClient.js";
import { ANTIGRAVITY_PLATFORM_MCP_SERVER_NAME, createAntigravityPlatformToolBridge, type AntigravityPlatformToolBridge } from "../antigravity/antigravityPlatformTools.js";
import { buildDshEnv, prepareDshAcpImagePatch, resolveDshCli, type ResolvedDshCli } from "./dshCli.js";
import type { EngineCredentialConfig } from "../../enginesConfig.js";
import type { EngineCredentialLease } from "../../security/builtInRelayCredentialService.js";

export type DshThreadSessionOptions = {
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
  resolveCli?: () => ResolvedDshCli;
};

type DshPermissionOption = {
  optionId: string;
  name: string;
  kind: string;
};

type PendingApproval = {
  requestId: string;
  options: DshPermissionOption[];
  resolve: (response: DshAcpRecord) => void;
};

type ToolCallState = {
  itemId: ItemId;
  toolName: string;
  started: boolean;
  completed: boolean;
  input: unknown;
  lastOutput: string;
};

type DshPromptProgress = {
  startedAt: number;
  lastUpdateElapsedMs: number | null;
  assistantChunks: number;
  thoughtChunks: number;
  toolUpdates: number;
  permissionRequests: number;
};

type ActiveTurn = {
  turnId: TurnId;
  input: SendMessageInput;
  emitters: ThreadEventEmitters;
  client: DshAcpClient | null;
  bridge: AntigravityPlatformToolBridge | null;
  sessionId: SessionId | null;
  accessMode: AccessMode;
  nativeToolPolicy: SendMessageInput["providerNativeToolPolicy"];
  assistantItems: Map<string, ItemId>;
  currentAssistantMessageId: string | null;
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
  promptProgress: DshPromptProgress | null;
  contextWindowSize: number | null;
  contextUsed: number | null;
  settled: Promise<void>;
  resolveSettled: () => void;
};

const ACP_CLOSE_SESSION_TIMEOUT_MS = 10_000;
const CANCEL_KILL_DELAY_MS = 2_000;
const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think", "fetch"]);

/** DSH 目录思考强度到 ACP reasoning_effort 选项值的映射；off 对应目录中的 none。 */
const DSH_EFFORT_VALUES: Readonly<Record<string, string>> = {
  none: "off",
  low: "low",
  high: "high",
  max: "max",
};

/** DSH ACP 会话适配器：按轮启动 `dsh --profile acp`，通过 session/resume 续接，映射为统一对话事件。 */
export class DshThreadSession implements ThreadEngineSession {
  readonly engine: EngineType = "dsh";
  readonly workspaceId: WorkspaceId;
  readonly threadId: ThreadId;
  private readonly opts: DshThreadSessionOptions;
  private readonly assistantLifecycle = new AssistantLifecycleTracker();
  private sessionId: SessionId | null;
  private active: ActiveTurn | null = null;
  private credentialLease: EngineCredentialLease | undefined;
  private disposed = false;

  constructor(opts: DshThreadSessionOptions) {
    this.opts = opts;
    this.workspaceId = opts.workspaceId;
    this.threadId = opts.threadId;
    this.sessionId = opts.initialSessionId ?? null;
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

  /** DSH ACP 首期不提供运行中回合追加输入（steer），队列需等待本轮结束后再消费。 */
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

  /** DSH 平台工具通过本机 HTTP MCP bridge 注入，按平台工具链路由。 */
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
        engine: "dsh",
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
    if (this.disposed) throw new Error("DSH 会话已释放");
    if (this.active) throw createActiveTurnConflictError();
    if (input.requiredWorkspaceSkills?.length) {
      throw new Error("DSH 首期不支持工作区 Skill 注入");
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
      nativeToolPolicy: input.providerNativeToolPolicy ?? "allow",
      assistantItems: new Map(),
      currentAssistantMessageId: null,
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
      this.expirePendingApprovals(active, "DSH 回合已结束，审批请求已失效。");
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
    this.expirePendingApprovals(active, "DSH 回合已中断，审批请求已失效。");
    options?.onStopConfirmed?.();
    if (active.client && active.sessionId) {
      try {
        active.client.cancel(active.sessionId);
      } catch (error) {
        logger.warn("dsh-session", "cancel notification failed; disposing process", {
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

  /** DSH ACP 不提供 mode；仅更新运行中回合的访问模式，计划模式显式拒绝。 */
  async applyPermissionPrefs(patch: { planMode?: boolean | null; accessMode?: AccessMode | null }): Promise<void> {
    if (patch.planMode) {
      throw Object.assign(new Error("DSH 引擎暂不支持计划模式"), { code: "DSH_PLAN_MODE_UNSUPPORTED" });
    }
    const active = this.active;
    if (patch.accessMode && active) {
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
    this.expirePendingApprovals(active, "DSH 会话进程已终止，审批请求已失效。");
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
    this.expirePendingApprovals(active, "DSH 会话已释放，审批请求已失效。");
    if (active.cancelKillTimer) clearTimeout(active.cancelKillTimer);
    try {
      await active.client?.dispose();
    } finally {
      await active.bridge?.dispose().catch((error: unknown) => {
        logger.warn("dsh-session", "platform tool bridge dispose failed", {
          workspaceId: this.workspaceId, threadId: this.threadId, rootCause: error instanceof Error ? error.message : String(error),
        });
      });
    }
    // 与 Claude/Codex 对齐：释放返回前等待本轮发送尾链结算，避免运行态与缓存换代交错。
    await active.settled;
    this.assistantLifecycle.clear();
  }

  /** 启动 DSH ACP 进程，注入托管凭据，提交 prompt 并映射事件。 */
  private async runTurn(active: ActiveTurn, credentialConfig: EngineCredentialConfig | null): Promise<{ responseText: string }> {
    this.throwIfTurnAborted(active);
    if (!credentialConfig?.apiKey) {
      throw Object.assign(
        new Error("DSH 引擎尚未启用 DeepSeek Key：请在模型配置中添加并启用 DeepSeek Key 或内置中转"),
        { code: "DSH_CREDENTIAL_REQUIRED" },
      );
    }
    const cli = (this.opts.resolveCli ?? resolveDshCli)();
    const env = buildDshEnv(cli, credentialConfig);
    const acpPatchFile = prepareDshAcpImagePatch(env);
    const input = active.input;
    const timeoutController = new TurnTimeoutController({
      workspaceId: this.workspaceId,
      threadId: this.threadId,
      engine: "dsh",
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
    try {
      this.throwIfTurnAborted(active);
      if (active.platformTools) {
        if (!input.executeHostTool) throw new Error("DSH 平台工具回合缺少 executeHostTool");
        const bridge = await createAntigravityPlatformToolBridge({
          toolRegistry: input.toolRegistry,
          executeHostTool: input.executeHostTool,
          accessMode: active.accessMode,
          onFatalError: (error) => this.failActiveTurn(active, error),
          engineLabel: "DSH",
        });
        if (!bridge) throw new Error("DSH 平台工具 bridge 未能创建");
        active.bridge = bridge;
      }
      this.throwIfTurnAborted(active);

      const client = new DshAcpClient({
        cli,
        cwd: this.opts.workspacePath,
        env,
        acpPatchFiles: [acpPatchFile],
        defaultTimeoutMs: 30_000,
        onSessionUpdate: (notification) => this.handleSessionUpdate(active, notification),
        onRequest: (method, params) => {
          if (method === "session/request_permission" && active.promptProgress) active.promptProgress.permissionRequests++;
          return this.handleAgentRequest(active, method, params);
        },
        onExit: ({ code, signal, error }) => {
          logger.info("dsh-session", "ACP process exited", {
            ...this.promptLogContext(active), code: "DSH_ACP_PROCESS_EXIT",
            exitCode: code, signal, spawnFailed: Boolean(error), promptPending: active.promptProgress !== null,
          });
        },
      });
      active.client = client;

      const init = await client.initialize();
      this.throwIfTurnAborted(active);
      const promptCapabilities = asRecord(asRecord(init.agentCapabilities).promptCapabilities);
      const imageSupported = promptCapabilities.image === true;
      const images = input.images ?? [];
      if (images.length > 0 && !imageSupported) {
        throw Object.assign(new Error("DSH 当前模型不支持图片输入"), { code: "DSH_IMAGE_UNSUPPORTED" });
      }

      const contextAppend = [input.systemMessage, input.developerMessage]
        .map((value) => String(value ?? "").trim())
        .filter(Boolean)
        .join("\n\n");
      // DSH ACP 不提供私有 _meta 扩展，平台上下文按受控前置块注入。
      const promptText = contextAppend
        ? `<codeflow_context>\n${contextAppend}\n</codeflow_context>\n\n${promptBody}`
        : promptBody;
      const mcpServers = active.bridge?.mcpServers ?? [];

      const existingSessionId = this.sessionId;
      const sessionMode = existingSessionId ? "resumed" : "new";
      const sessionOptions = { cwd: this.opts.workspacePath, mcpServers };
      // DSH ACP 不提供 session/load；续接使用基于持久化会话的 session/resume。
      const sessionInfo = existingSessionId
        ? await client.resumeSession({ ...sessionOptions, sessionId: existingSessionId })
        : await client.newSession(sessionOptions);
      const sessionId = existingSessionId ?? requireSessionId(sessionInfo);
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

      const blocks = buildPromptBlocks(promptText, images);
      this.throwIfTurnAborted(active);
      logger.info("dsh-session", "ACP prompt route configured", {
        ...this.promptLogContext(active), code: "DSH_PROMPT_ROUTE", sessionMode,
        model: input.model ?? null, effort: input.effort ?? null,
        credentialSource: credentialConfig.credentialIdentity ? "builtin_relay"
          : credentialConfig.apiKey ? "user_configured" : "native_cli",
        dshHome: env.DSH_HOME ?? null,
        deepseekBaseHost: readConfiguredEndpointHost(env.DEEPSEEK_BASE_URL),
      });
      const progress: DshPromptProgress = {
        startedAt: performance.now(), lastUpdateElapsedMs: null,
        assistantChunks: 0, thoughtChunks: 0, toolUpdates: 0, permissionRequests: 0,
      };
      let promptResponseReceived = false;
      let stopReason: string | null = null;
      let rpcErrorCode: string | number | null = null;
      active.promptProgress = progress;
      active.acceptingUpdates = true;
      timeoutController.start();
      try {
        const promptResult = await client.prompt(sessionId, blocks, 0);
        promptResponseReceived = true;
        stopReason = promptResult.stopReason;
      } catch (error) {
        rpcErrorCode = readAcpDiagnosticErrorCode(error);
        if (active.fatalError) throw active.fatalError;
        if (active.manualInterrupt) throw active.manualInterrupt;
        throw error;
      } finally {
        active.acceptingUpdates = false;
        timeoutController.stop();
        active.promptProgress = null;
        logger.info("dsh-session", "ACP prompt settled", {
          ...this.promptLogContext(active), code: "DSH_ACP_PROMPT_SETTLED",
          elapsedMs: Math.round(performance.now() - progress.startedAt),
          lastUpdateElapsedMs: progress.lastUpdateElapsedMs,
          assistantChunks: progress.assistantChunks, thoughtChunks: progress.thoughtChunks,
          toolUpdates: progress.toolUpdates, permissionRequests: progress.permissionRequests,
          rpcOutcome: promptResponseReceived ? "response" : "rejected",
          stopReason,
          rpcErrorCode, failureCode: readAcpDiagnosticErrorCode(active.fatalError),
          manualInterrupt: active.manualInterrupt !== null,
        });
      }
      if (active.fatalError) throw active.fatalError;
      if (active.manualInterrupt) throw active.manualInterrupt;
      if (stopReason === "cancelled") throw active.manualInterrupt ?? createManualInterruptError();
      this.completeAllAssistants(active, "provider");
      return { responseText: active.latestAssistantText };
    } catch (error) {
      primaryError = error;
      throw primaryError;
    } finally {
      this.expirePendingApprovals(active, "DSH 回合已结束，审批请求已失效。");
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
      if (cleanupErrors.length) {
        if (!primaryError) {
          throw new AggregateError(cleanupErrors, "DSH 会话资源释放失败");
        }
        logger.warn("dsh-session", "session cleanup failed after turn error", {
          ...this.promptLogContext(active), phase: "session/close",
          rootCause: cleanupErrors.map((error) => (error instanceof Error ? error.message : String(error))).join("; ").slice(0, 500),
        });
      }
      timeoutController.stop();
      if (active.timeoutController === timeoutController) active.timeoutController = null;
    }
  }

  /** 按会话返回的 configOptions 设置模型与思考强度；值均为不透明选择项，必须来自返回列表。 */
  private async applyRuntimeConfiguration(
    active: ActiveTurn,
    client: DshAcpClient,
    sessionId: SessionId,
    sessionInfo: DshAcpRecord,
  ): Promise<void> {
    let configOptions = arrayOfRecords(sessionInfo.configOptions);
    const model = String(active.input.model ?? "").trim();
    let modelChanged = false;
    if (model) {
      const modelOption = configOptions.find((option) => option.id === "model");
      if (!modelOption) throw new Error("当前 DSH 运行时未返回模型配置选项");
      const target = findDshModelOptionValue(modelOption, model);
      if (!target) throw new Error(`DSH 当前不可用模型：${model}`);
      if (modelOption.currentValue !== target) {
        const switched = await client.setConfigOption(sessionId, "model", target);
        if (Array.isArray(switched.configOptions)) configOptions = arrayOfRecords(switched.configOptions);
        modelChanged = true;
      }
    }
    const effort = String(active.input.effort ?? "").trim();
    if (effort) {
      const effortValue = DSH_EFFORT_VALUES[effort];
      if (!effortValue) throw new Error(`DSH 当前模型不支持思考强度：${effort}`);
      const effortOption = configOptions.find((option) => option.id === "reasoning_effort");
      if (!effortOption) throw new Error("当前 DSH 运行时未返回思考强度配置选项");
      const values = collectSelectableOptionValues(effortOption).map((item) => item.value);
      if (!values.includes(effortValue)) throw new Error(`DSH 当前模型不支持思考强度：${effort}`);
      // 切换模型可能重置思考档位，因此模型变更后显式重放目标强度。
      if (effortOption.currentValue !== effortValue || modelChanged) {
        await client.setConfigOption(sessionId, "reasoning_effort", effortValue);
      }
    }
  }

  private setSessionId(sessionId: SessionId, active: ActiveTurn): void {
    if (this.sessionId === sessionId) return;
    this.sessionId = sessionId;
    this.opts.onSessionId(sessionId);
    this.emit(active, { type: "thread.started", payload: { sessionId } });
  }

  /** 处理 DSH ACP 的 session/request_permission：一次性允许/拒绝选择。 */
  private async handleAgentRequest(active: ActiveTurn, method: string, params: DshAcpRecord): Promise<unknown> {
    if (method !== "session/request_permission") {
      throw new DshAcpRpcError(-32601, `DSH 不支持客户端方法：${method}`);
    }
    const sessionId = String(params.sessionId ?? "").trim();
    if (sessionId && active.sessionId && sessionId !== active.sessionId) {
      throw new DshAcpRpcError(-32602, "DSH 权限请求 sessionId 不匹配");
    }
    const toolCall = asRecord(params.toolCall);
    const toolCallId = String(toolCall.toolCallId ?? toolCall.tool_call_id ?? "").trim();
    const toolState = toolCallId ? active.toolCalls.get(toolCallId) : undefined;
    const toolName = toolState?.toolName || toolCallId || "tool";
    const toolInput = toolState?.input ?? {};
    const toolKind = String(toolCall.kind ?? "").trim().toLowerCase();
    const options = parsePermissionOptions(params.options);
    if (isDshPlatformToolCall(active.bridge, toolName)) {
      // 平台工具由 bridge 交给 Host 执行器按统一 accessMode 门禁处理，不重复走原生工具审批。
      return buildPermissionSelection(options, "accept") ?? { outcome: { outcome: "cancelled" } };
    }
    const sharedWorkspaceDecision = evaluateSharedWorkspaceProviderNativeToolPolicy({
      context: active.input.sharedWorkspaceToolContext ?? null,
      provider: "dsh",
      toolName,
      toolInput,
      toolKind,
    });
    if (!sharedWorkspaceDecision.allowed) {
      logger.warn("dsh-session", "native tool denied by shared workspace policy", {
        workspaceId: this.workspaceId, threadId: this.threadId, turnId: active.turnId,
        toolName, rootCause: buildSharedWorkspaceProviderNativeDenyMessage(sharedWorkspaceDecision),
      });
      return buildPermissionSelection(options, "decline") ?? { outcome: { outcome: "cancelled" } };
    }
    const interactiveTool = /ask[_ -]?question|ask[_ -]?user|clarify/iu.test(toolName);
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
    const requestId = `dsh_approval_${active.approvalSequence++}`;
    const uiOptions: ApprovalOption[] = options.map((option) => ({
      value: option.optionId,
      label: option.name || option.optionId,
      description: option.kind,
      intent: option.kind.startsWith("allow") ? "accept" : "decline",
    }));
    return await new Promise<DshAcpRecord>((resolve) => {
      active.pendingApprovals.set(requestId, { requestId, options, resolve });
      this.emit(active, {
        type: "approval.request",
        payload: {
          requestId,
          toolName,
          input: toolInput,
          message: `DSH 请求执行工具 ${toolName}`,
          approvalKind: "generic",
          options: uiOptions,
        },
      });
    });
  }

  /** 关联同一回合的线路、ACP 进度和进程退出记录。 */
  private promptLogContext(active: ActiveTurn) {
    return {
      requestId: active.turnId, workspaceId: this.workspaceId, threadId: this.threadId,
      turnId: active.turnId, sessionId: active.sessionId, phase: "session/prompt",
    };
  }

  /** 按 ACP 消息边界计数，前十条及之后每十条记录一次进度。 */
  private observePromptUpdate(active: ActiveTurn, update: DshAcpRecord): void {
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
        progress.assistantChunks++;
        const messageNumber = progress.assistantChunks;
        if (messageNumber <= 10 || messageNumber % 10 === 0) {
          logger.info("dsh-session", "ACP assistant message received", {
            ...this.promptLogContext(active), code: "DSH_ACP_ASSISTANT_MESSAGE",
            elapsedMs: progress.lastUpdateElapsedMs, messageNumber, thoughtChunks: progress.thoughtChunks,
            toolUpdates: progress.toolUpdates, permissionRequests: progress.permissionRequests,
          });
        }
        return;
      }
    }
  }

  /** 记录本回合 ACP 通知的进度及其产生的会话事件。 */
  private handleSessionUpdate(active: ActiveTurn, notification: DshAcpSessionUpdateNotification): void {
    if (!active.acceptingUpdates || notification.sessionId !== active.sessionId) return;
    const ts = Date.now();
    const { update } = notification;
    this.observePromptUpdate(active, update);
    const emittedTypes = new Set<ConversationEventInput["type"]>();
    active.updateEmittedTypes = emittedTypes;
    let handled: boolean;
    try {
      handled = this.mapSessionUpdate(active, update) || emittedTypes.size > 0;
    } finally {
      active.updateEmittedTypes = undefined;
    }
    try {
      active.emitters.raw({
        ts, workspaceId: this.workspaceId, threadId: this.threadId, engine: "dsh",
        clientTurnId: active.turnId, source: "dsh.acp",
        data: { method: "session/update", params: notification }, handled,
        action: emittedTypes.size > 0 ? "mapped" : handled ? "ignored" : "unhandled",
        emittedTypes: [...emittedTypes],
      });
    } catch (error) {
      logger.warn("dsh-session", "raw ACP event dropped; continuing turn", {
        code: "RAW_ENGINE_EVENT_DROPPED", workspaceId: this.workspaceId, threadId: this.threadId,
        turnId: active.turnId, source: "dsh.acp",
        rootCause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 将已识别的 DSH ACP 通知映射为会话事件，标识未支持的新类型。 */
  private mapSessionUpdate(active: ActiveTurn, update: DshAcpRecord): boolean {
    const kind = String(update.sessionUpdate ?? "").trim();
    if (kind === "agent_message_chunk") {
      const text = extractContentText(update.content);
      if (!text) return true;
      const engineMessageId = String(update.messageId ?? "step-1").trim() || "step-1";
      if (active.currentAssistantMessageId && active.currentAssistantMessageId !== engineMessageId) {
        this.completeAssistant(active, active.currentAssistantMessageId, "provider");
        active.currentAssistantMessageId = null;
      }
      if (!active.currentAssistantMessageId) {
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
    if (kind === "config_option_update") {
      // 配置变化由本轮显式 set_config_option 驱动，目录刷新不改变本地会话偏好。
      return true;
    }
    return false;
  }

  private handleToolUpdate(active: ActiveTurn, update: DshAcpRecord): void {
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

  private handleUsageUpdate(active: ActiveTurn, update: DshAcpRecord): void {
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

  /** 完成助手消息；DSH 会话更新已提交且不回放，不做正文去重。 */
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
    this.emit(active, buildAssistantCompletedEvent({
      workspaceId: this.workspaceId,
      threadId: this.threadId,
      engine: "dsh",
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
    if (!itemId) throw new Error(`DSH assistant message is not started: ${engineMessageId}`);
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
    this.expirePendingApprovals(active, "DSH 回合失败，审批请求已失效。");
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
      engine: "dsh",
      ...event,
    } as unknown as ConversationEventInput;
    active.timeoutController?.onConversationEvent(full);
    active.emitters.conversation(full);
    active.updateEmittedTypes?.add(full.type);
  }

  private async withDatabase<T>(operation: () => T): Promise<T> {
    return this.opts.withLegacyDatabase
      ? await this.opts.withLegacyDatabase(`dsh:${this.threadId}`, operation)
      : operation();
  }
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
  if (error instanceof DshAcpRpcError) return error.code;
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^(?:(?:DSH_ACP|DSH)_[A-Z_]{1,48}|engine_idle_timeout|legacy_turn_timeout)$/u.test(code)
    ? code : "unknown";
}

function requireSessionId(sessionInfo: DshAcpRecord): SessionId {
  const id = String(sessionInfo.sessionId ?? "").trim();
  if (!id) throw new Error("DSH ACP session/new 未返回 sessionId");
  return id as SessionId;
}

function createManualInterruptError(): Error {
  return Object.assign(new Error("DSH 回合已手动中断"), {
    code: MANUAL_TURN_INTERRUPT_CODE,
    terminationKind: "manual_interrupt" as const,
  });
}

/** 收集 select 选项的可选值；兼容扁平列表与分组列表（DSH model 选项按 provider 分组）。 */
export function collectSelectableOptionValues(option: DshAcpRecord): Array<{ value: string; name: string }> {
  const result: Array<{ value: string; name: string }> = [];
  const visit = (raw: unknown): void => {
    if (!Array.isArray(raw)) return;
    for (const entry of raw) {
      const record = asRecord(entry);
      if (Array.isArray(record.options)) {
        visit(record.options);
        continue;
      }
      const value = typeof record.value === "string" ? record.value : "";
      if (!value) continue;
      result.push({ value, name: String(record.name ?? "").trim() });
    }
  };
  visit(option.options);
  return result;
}

/** 在 DSH model 选项中找到目录模型对应的不透明值；优先 deepseek-official 路由。 */
export function findDshModelOptionValue(modelOption: DshAcpRecord, modelId: string): string | null {
  const entries = collectSelectableOptionValues(modelOption);
  let fallback: string | null = null;
  for (const entry of entries) {
    let provider = "";
    let model = "";
    try {
      const parsed = JSON.parse(entry.value);
      if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
        provider = parsed[0];
        model = parsed[1];
      }
    } catch {
      // 非 JSON 选项值按名称匹配，保持对 DSH 选项编码变化的兼容。
    }
    if (model === modelId || entry.name === modelId) {
      if (!provider || provider === "deepseek-official") return entry.value;
      fallback ??= entry.value;
    }
  }
  return fallback;
}

function parsePermissionOptions(raw: unknown): DshPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const result: DshPermissionOption[] = [];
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

function buildPermissionSelection(options: readonly DshPermissionOption[], intent: "accept" | "decline"): DshAcpRecord | null {
  const chosen = selectApprovalOption(options, intent, null);
  return chosen ? { outcome: { outcome: "selected", optionId: chosen.optionId } } : null;
}

function selectApprovalOption(
  options: readonly DshPermissionOption[],
  decision: "accept" | "decline",
  explicitChoice: string | null | undefined,
): DshPermissionOption | null {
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
  if (!blocks.length) throw new Error("DSH 消息内容为空：需要文本或图片");
  return blocks;
}

function buildImageBlock(raw: string): DshAcpRecord | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  const dataUrl = value.match(/^data:([^;,]+);base64,(.+)$/su);
  if (dataUrl) {
    return { type: "image", data: dataUrl[2], mimeType: dataUrl[1] || "image/png" };
  }
  if (value.startsWith("http://") || value.startsWith("https://")) {
    throw new Error("DSH 会话暂不支持通过 URL 传入图片，请改为上传本地图片");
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

/** 识别 DSH 通过 MCP 转发的 CodeFlow 平台工具调用（工具名包含平台工具名或服务器名）。 */
function isDshPlatformToolCall(bridge: AntigravityPlatformToolBridge | null, toolName: string): boolean {
  if (!bridge) return false;
  const normalized = String(toolName ?? "").trim();
  if (!normalized) return false;
  if (bridge.isPlatformToolName(normalized)) return true;
  return bridge.toolNames.some((name) => normalized === name || normalized.endsWith(`__${name}`) || normalized.endsWith(`_${name}`))
    && normalized.toLowerCase().includes(ANTIGRAVITY_PLATFORM_MCP_SERVER_NAME);
}

function asRecord(value: unknown): DshAcpRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as DshAcpRecord : {};
}

function arrayOfRecords(value: unknown): DshAcpRecord[] {
  return Array.isArray(value) ? value.map((item) => asRecord(item)) : [];
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
