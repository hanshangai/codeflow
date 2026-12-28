import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";

import type { WorkspaceId } from "@codeflowai/shared";

import type { WorkspaceLogEntry } from "../../logger.js";
import { createEngineWorkspaceLogFailure, engineDiagnosticCause, engineDiagnosticField, engineProtocolIdentifier, isEngineWorkspaceLogFailure, logEngineInteraction, writeEngineWorkspaceLog, type EngineWorkspaceLogWriter } from "../threadSession.js";
import { redactClientStartupText } from "../../startup/clientStartupStatus.js";
import {
  readCodexThreadHistory,
  readCodexTurnHistoryPage,
  type CodexHistoryProjection,
} from "./codexAppServerHistory.js";
import { type CodexAppServerLineLimitError } from "./codexAppServerLineReader.js";
import { CodexAppServerProtocolReader, parseCodexProtocolLine } from "./codexAppServerProtocolReader.js";
import { resolveCodexCli } from "./codexAppServerCli.js";
import {
  buildCodexAppServerConfigArgs,
  CODEFLOWAI_CODEX_API_KEY_ENV,
  readEngineConfig,
  type CodexRuntimeConfig,
} from "../../enginesConfig.js";
import { buildClientChildProcessEnv } from "../../runtime/clientProcessEnv.js";
import {
  excludeTurnsFromThreadResume,
  resolveCodexAppServerModelProvider,
} from "./codexAppServerProtocol.js";

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timeout: NodeJS.Timeout;
  method: string;
  processGeneration: number;
};

type TimedOutPending = {
  resolve: (settlement: CodexAppServerLateSettlement) => void;
  method: string;
  processGeneration: number;
  expiryTimer: NodeJS.Timeout;
};

type ProcessTermination = {
  child: ChildProcessWithoutNullStreams;
  processGeneration: number;
  promise: Promise<void>;
};

export type CodexProcessTreeTerminationCompletion =
  | { status: "confirmed" }
  | { status: "unconfirmed"; reason: string }
  | { status: "failed"; error: Error; helperExited?: boolean };

export type CodexProcessTreeTerminationHandle = {
  outcome: Promise<void>;
  completion: Promise<CodexProcessTreeTerminationCompletion>;
};

export type CodexProcessTreeTerminationOptions = {
  platform?: NodeJS.Platform;
  systemRoot?: string;
  spawnProcess?: typeof spawn;
  timeoutMs?: number;
  stopGraceMs?: number;
  /** 进程存活探针；测试注入替身，默认读取操作系统进程表。 */
  isProcessAlive?: (pid: number) => boolean;
};

const PROCESS_TREE_TERMINATION_TIMEOUT_MS = 15_000;
const TASKKILL_STOP_GRACE_MS = 1_000;
/** taskkill 报告子进程已不存在后，等待根进程退出同步的最长复核预算。 */
const BENIGN_ALREADY_EXITED_CONFIRM_TIMEOUT_MS = 500;
const BENIGN_ALREADY_EXITED_CONFIRM_POLL_MS = 25;
const CODEX_APP_SERVER_LATE_SETTLEMENT_TTL_MS = 10 * 60_000;

export type CodexAppServerMessage = Record<string, unknown>;

type ThreadHandlerRegistration = {
  owner: CodexAppServerWorkspace;
  handler: (msg: CodexAppServerMessage) => void;
};

/** 恢复类 RPC 的默认预算；覆盖大历史 thread/resume 的实际耗时。 */
export const CODEX_APP_SERVER_RECOVERY_REQUEST_TIMEOUT_MS = 180_000;

/** 识别旧调用点的 10 秒预算；其它显式预算按调用方意图保留。 */
const CODEX_APP_SERVER_LEGACY_RECOVERY_TIMEOUT_MS = 10_000;

/** 需要长预算和迟到结算追踪的恢复/控制 RPC。 */
function isCodexRecoveryRpcMethod(method: string): boolean {
  return method === "thread/resume"
    || method === "thread/read"
    || method === "thread/turns/list"
    || method === "turn/interrupt";
}

/** 为未经过协议构造器的 thread/start|resume 调用补上当前运行时 provider。 */
function addCurrentCodexModelProvider(
  method: string,
  params: unknown,
  resolveRuntimeConfig?: () => CodexRuntimeConfig | null,
): unknown {
  if (method !== "thread/start" && method !== "thread/resume") return params;
  if (!resolveRuntimeConfig || !params || typeof params !== "object" || Array.isArray(params)) return params;
  const record = params as Record<string, unknown>;
  if (String(record.modelProvider ?? "").trim()) return params;
  const modelProvider = resolveCodexAppServerModelProvider(resolveRuntimeConfig());
  return modelProvider ? { ...record, modelProvider } : params;
}

export type CodexAppServerLateSettlement =
  | { status: "fulfilled"; value: unknown }
  | { status: "rejected"; kind: "rpc_error" | "process_fault"; reason: Error };
export type CodexAppServerFaultCode =
  | "codex_app_server_closed"
  | "codex_app_server_fatal"
  | "codex_app_server_process_error"
  | "codex_app_server_process_tree_termination_failed"
  | "codex_app_server_protocol_line_too_large"
  | "codex_app_server_thread_handler_error"
  | "codex_app_server_generation_changed"
  | "codex_app_server_request_timeout";

export type CodexAppServerRequestTimeout = {
  requestId: number;
  method: string;
  elapsedMs: number;
  timeoutMs: number;
  processGeneration: number;
  pendingMethods: string[];
};

export type CodexAppServerRequestOptions = {
  timeoutMs?: number;
  trackLateSettlement?: boolean;
  expectedProcessGeneration?: number;
  /** Local projection for paginated history reads; never sent to the provider. */
  history?: CodexHistoryProjection;
};

/**
 * Codex `app-server` 进程会话（由上层按 CodeFlow thread 隔离）。
 * - 通过 stdin/stdout 逐行 JSON-RPC 通信
 * - 将通知/请求分发给对应 thread（按 params.threadId）
 */
export class CodexAppServerWorkspace {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private termination: ProcessTermination | null = null;
  private terminationFailure: (Error & Partial<Pick<CodexAppServerRuntimeError, "requestId" | "processTreeHelperExited">>) | null = null;
  private releaseRequested = false;
  private processGeneration = 0;

  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly timedOutPending = new Map<number, TimedOutPending>();
  /** 同一进程代的相同恢复请求只保留一个在途 RPC，避免超时后继续堆叠。 */
  private readonly inFlightRecoveryRequests = new Map<string, Promise<unknown>>();
  private readonly threadHandlers = new Map<string, ThreadHandlerRegistration>();
  private readonly faultedChildren = new WeakSet<ChildProcessWithoutNullStreams>();
  /** 回收请求可能早于实际退出完成，等原进程退出后才交付回合失败。 */
  private pendingHandlerFaultExit: { child: ChildProcessWithoutNullStreams; error: CodexAppServerRuntimeError } | null = null;
  private readonly outputReaders = new Map<ChildProcessWithoutNullStreams, { stdout: CodexAppServerProtocolReader; stderr: CodexAppServerProtocolReader; closing?: Promise<void> }>();

  constructor(
    private readonly opts: {
      workspaceId: WorkspaceId;
      localThreadId: string;
      writeWorkspaceLog: EngineWorkspaceLogWriter;
      workspacePath: string;
      clientInfo: { name: string; title: string; version: string };
      /** 从 Client DB 读取当前活动 Key；返回 null 表示使用 Codex 本机配置。 */
      resolveCodexRuntimeConfig?: () => CodexRuntimeConfig | null | Promise<CodexRuntimeConfig | null>;
      onOrphanMessage?: (msg: CodexAppServerMessage) => void;
      onStderrLine?: (line: string) => void;
      onRequestTimeout?: (timeout: CodexAppServerRequestTimeout) => void;
      onProcessFault?: (fault: {
        code: CodexAppServerFaultCode;
        message: string;
        method?: string;
        requestId?: string | number;
        cause?: unknown;
        pid?: number;
        processGeneration?: number;
        stream?: "stdout" | "stderr";
        phase?: string;
      }) => void;
      terminateProcessTree?: (
        child: ChildProcessWithoutNullStreams,
      ) => Promise<void> | CodexProcessTreeTerminationHandle;
      scheduleThreadMessage?: (task: {
        run: () => void;
        onFailure?: (cause: unknown) => void;
        bytes: number;
        pause?: () => void;
        resume?: () => void;
        canPause?: () => boolean;
      }) => void;
      /** 控制 RPC 发出前恢复被背压暂停的 stdout。 */
      resumeStdout?: () => void;
    },
  ) {}

  /** 确保 app-server 已启动并完成 initialize/initialized。 */
  async ensureStarted(): Promise<void> {
    if (this.terminationFailure) throw this.terminationFailure;
    if (this.termination || this.pendingHandlerFaultExit) {
      throw createCodexAppServerError(
        "codex_app_server_closed",
        "Codex app-server process tree termination is in progress",
      );
    }
    if (this.releaseRequested) {
      throw createCodexAppServerError(
        "codex_app_server_closed",
        "Codex app-server workspace has been released",
      );
    }
    // 必须先等待已有 startPromise；spawn 后到 initialize 完成之间 child 已存在但尚未 ready。
    if (!this.startPromise && this.child) return;
    if (!this.startPromise) this.startPromise = this.start();
    try {
      await this.startPromise;
    } catch (e) {
      // 允许下次重试启动（避免 startPromise 永久处于 rejected）。
      this.startPromise = null;
      throw e;
    }
  }

  /** 判断当前 workspace app-server 子进程是否仍在运行。 */
  isRunning(): boolean {
    return this.child != null;
  }

  /** 仅物理回收已结束才允许退役；诊断失败仍由本次释放拒绝返回，不阻塞后续显式重建。 */
  isReleaseComplete(): boolean {
    return this.releaseRequested
      && this.child == null
      && this.termination == null
      && this.pendingHandlerFaultExit == null
      && (this.terminationFailure == null || isEngineWorkspaceLogFailure(this.terminationFailure));
  }

  /** Atomically snapshots the live child generation for prepared Skill fencing. */
  getProcessSnapshot(): { running: boolean; generation: number } {
    return {
      running: this.child != null,
      generation: this.processGeneration,
    };
  }

  /** Checks that a prepared input still targets the same live app-server child. */
  isCurrentProcessGeneration(expectedGeneration: number): boolean {
    return this.child != null && this.processGeneration === expectedGeneration;
  }

  /** 发送 JSON-RPC request；副作用请求可选择保留超时后的迟到结算。 */
  async request(
    method: string,
    params: unknown,
    opts?: CodexAppServerRequestOptions,
  ): Promise<unknown> {
    await this.ensureStarted();
    const needsProvider = (method === "thread/start" || method === "thread/resume")
      && params && typeof params === "object" && !Array.isArray(params) && !String((params as Record<string, unknown>).modelProvider ?? "").trim();
    const runtimeConfig = needsProvider && this.opts.resolveCodexRuntimeConfig ? await this.opts.resolveCodexRuntimeConfig() : null;
    const child = this.child;
    if (!child) throw new Error("Codex app-server not started");
    if (
      opts?.expectedProcessGeneration != null
      && this.processGeneration !== opts.expectedProcessGeneration
    ) {
      throw createCodexAppServerError(
        "codex_app_server_generation_changed",
        `Codex app-server process generation changed before ${method}`,
        method,
        { processGeneration: this.processGeneration },
      );
    }
    const providerParams = addCurrentCodexModelProvider(
      method,
      params,
      this.opts.resolveCodexRuntimeConfig ? () => runtimeConfig : undefined,
    );
    const effectiveParams = excludeTurnsFromThreadResume(method, providerParams);
    const processGeneration = this.processGeneration;
    const requestedTimeoutMs = Number(opts?.timeoutMs ?? 20_000);
    const normalizedTimeoutMs = Number.isFinite(requestedTimeoutMs)
      ? Math.max(500, requestedTimeoutMs)
      : 20_000;
    const isRecoveryRpc = isCodexRecoveryRpcMethod(method);
    const useLegacyRecoveryPolicy = isRecoveryRpc
      && (opts?.timeoutMs == null || normalizedTimeoutMs === CODEX_APP_SERVER_LEGACY_RECOVERY_TIMEOUT_MS);
    const timeoutMs = useLegacyRecoveryPolicy
      ? CODEX_APP_SERVER_RECOVERY_REQUEST_TIMEOUT_MS
      : normalizedTimeoutMs;
    const trackLateSettlement = opts?.trackLateSettlement ?? useLegacyRecoveryPolicy;
    const recoveryKey = isRecoveryRpc && trackLateSettlement
      ? `${processGeneration}:${method}:${safeStableJson(effectiveParams)}:${safeStableJson(opts?.history ?? null)}`
      : null;
    const existingRecovery = recoveryKey ? this.inFlightRecoveryRequests.get(recoveryKey) : null;
    if (existingRecovery) return existingRecovery;

    let request!: Promise<unknown>;
    const clearRecoveryRequest = () => {
      if (recoveryKey && this.inFlightRecoveryRequests.get(recoveryKey) === request) {
        this.inFlightRecoveryRequests.delete(recoveryKey);
      }
    };
    const record = effectiveParams as Record<string, unknown> | null;
    const paginatedHistory = record && typeof record === "object" && (
      (method === "thread/read" && record.includeTurns === true)
      || (method === "thread/turns/list" && record.itemsView === "full")
    );
    request = paginatedHistory
      ? this.requestHistory(method, record, { ...opts, timeoutMs, expectedProcessGeneration: processGeneration })
        .finally(clearRecoveryRequest)
      : this.requestStarted(method, effectiveParams, { ...opts, timeoutMs, trackLateSettlement }, clearRecoveryRequest);
    if (recoveryKey) {
      this.inFlightRecoveryRequests.set(recoveryKey, request);
      void request.then(
        clearRecoveryRequest,
        (error) => {
          const lateSettlement = (error as any)?.lateSettlement;
          if (lateSettlement && typeof lateSettlement.then === "function") {
            // 超时只结束本地等待；等真实响应/进程故障后再允许下一次同请求。
            void lateSettlement.then(clearRecoveryRequest, clearRecoveryRequest);
            return;
          }
          clearRecoveryRequest?.();
        },
      );
    }
    return request;
  }

  /** Keeps all pages within the original RPC timeout and child generation. */
  private async requestHistory(
    method: string,
    params: Record<string, unknown>,
    options: CodexAppServerRequestOptions,
  ): Promise<unknown> {
    const deadline = Date.now() + (options.timeoutMs ?? CODEX_APP_SERVER_RECOVERY_REQUEST_TIMEOUT_MS);
    const request = async (pageMethod: string, pageParams: Record<string, unknown>): Promise<unknown> => {
      await this.ensureStarted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw createCodexAppServerError("codex_app_server_request_timeout", "Codex paginated history read timed out", method);
      }
      return this.requestStarted(pageMethod, pageParams, {
        timeoutMs: remaining,
        expectedProcessGeneration: options.expectedProcessGeneration,
        trackLateSettlement: true,
      });
    };
    return method === "thread/read"
      ? readCodexThreadHistory(request, params, options.history)
      : readCodexTurnHistoryPage(request, params, options.history);
  }

  /** 在已完成 initialize 的当前进程代发送一次 RPC；禁止递归进入 ensureStarted。 */
  private requestStarted(
    method: string,
    params: unknown,
    opts: CodexAppServerRequestOptions,
    onLateSettlementReleased?: () => void,
  ): Promise<unknown> {
    const child = this.child;
    if (!child) throw new Error("Codex app-server not started");
    if (
      opts.expectedProcessGeneration != null
      && this.processGeneration !== opts.expectedProcessGeneration
    ) {
      throw createCodexAppServerError(
        "codex_app_server_generation_changed",
        `Codex app-server process generation changed before ${method}`,
        method,
        { processGeneration: this.processGeneration },
      );
    }
    const id = this.nextId++;
    const payload = { id, method, params };
    const processGeneration = this.processGeneration;
    const startedAt = Date.now();
    const requestedTimeoutMs = Number(opts.timeoutMs ?? 20_000);
    const timeoutMs = Number.isFinite(requestedTimeoutMs)
      ? Math.max(500, requestedTimeoutMs)
      : 20_000;
    let resolveLateSettlement: ((settlement: CodexAppServerLateSettlement) => void) | null = null;
    const lateSettlement = opts.trackLateSettlement
      ? new Promise<CodexAppServerLateSettlement>((resolve) => {
          resolveLateSettlement = resolve;
        })
      : null;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const pendingMethods = Array.from(this.pending.values(), (pending) => pending.method).sort();
        this.pending.delete(id);
        if (resolveLateSettlement) {
          let timedOut!: TimedOutPending;
          const expiryTimer = setTimeout(() => {
            if (this.timedOutPending.get(id) !== timedOut) return;
            this.timedOutPending.delete(id);
            const reason = createCodexAppServerError(
              "codex_app_server_request_timeout",
              `Codex app-server late settlement expired: ${method}`,
              method,
              { requestId: id, processGeneration },
            );
            try {
              this.log("warn", "late settlement expired", () => ({
                code: "codex_app_server_late_settlement_expired",
                workspaceId: this.opts.workspaceId,
                requestId: id,
                method,
                processGeneration,
                ttlMs: CODEX_APP_SERVER_LATE_SETTLEMENT_TTL_MS,
              }), { reason });
            } catch (diagnosticError) {
              const failure = this.retainDiagnosticFailure(diagnosticError);
              timedOut.resolve({ status: "rejected", kind: "process_fault", reason: failure });
              onLateSettlementReleased?.();
              return;
            }
            timedOut.resolve({ status: "rejected", kind: "process_fault", reason });
            onLateSettlementReleased?.();
          }, CODEX_APP_SERVER_LATE_SETTLEMENT_TTL_MS);
          expiryTimer.unref?.();
          timedOut = { resolve: resolveLateSettlement, method, processGeneration, expiryTimer };
          this.timedOutPending.set(id, timedOut);
        }
        const err = createCodexAppServerError(
          "codex_app_server_request_timeout",
          `Codex app-server request timeout: ${method}`,
          method,
          { requestId: id, processGeneration },
        );
        if (lateSettlement) {
          err.lateSettlement = lateSettlement;
          err.releaseLateSettlement = () => {
            const timedOut = this.timedOutPending.get(id);
            if (timedOut) clearTimeout(timedOut.expiryTimer);
            this.timedOutPending.delete(id);
            onLateSettlementReleased?.();
          };
        }
        let diagnosticError: { reason: unknown } | null = null;
        try {
          logEngineInteraction("codex", this.opts.workspaceId, "rpc.timeout", () => ({
            pid: child.pid, processGeneration, threadId: this.opts.localThreadId, engineRequestId: id, method,
            elapsedMs: Date.now() - startedAt, timeoutMs,
          }));
          this.opts.onRequestTimeout?.({
            requestId: id,
            method,
            elapsedMs: Date.now() - startedAt,
            timeoutMs,
            processGeneration,
            pendingMethods,
          });
        } catch (cause) { diagnosticError = { reason: cause }; }
        if (diagnosticError) {
          const aggregate = this.retainDiagnosticFailure(new AggregateError([err, diagnosticError.reason], err.message, { cause: err }));
          Object.assign(aggregate, { requestId: id, method, processGeneration,
            lateSettlement: err.lateSettlement, releaseLateSettlement: err.releaseLateSettlement });
          reject(aggregate);
        } else reject(err);
        if (method === "initialize" && this.child === child && this.processGeneration === processGeneration) {
          this.failWorkspace(err, {
            child,
            processGeneration,
            notifyThreads: true,
            killChild: true,
          });
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timeout, method, processGeneration });
      try {
        // stdout 与 RPC response 共用一条管道；控制请求在途时必须先解除通知背压。
        this.opts.resumeStdout?.();
        this.writeLine(payload);
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(id);
        const requestError = error instanceof Error ? error : new Error(String(error));
        // 尚未写出即已知传输失败，不保留永远无法结算的 late promise。
        if (resolveLateSettlement) {
          resolveLateSettlement({ status: "rejected", kind: "process_fault", reason: requestError });
          onLateSettlementReleased?.();
        }
        reject(requestError);
      }
    });
  }

  /** 发送 JSON-RPC notification（无返回）。 */
  async notify(method: string, params?: unknown): Promise<void> {
    await this.ensureStarted();
    this.notifyStarted(method, params);
  }

  /** 发送 JSON-RPC 回应，托管命令可等待当前 stdin 完成本帧写入。 */
  async respond(id: unknown, result: unknown, options?: { expectedProcessGeneration: number }): Promise<void> {
    if (options) {
      if (!this.isCurrentProcessGeneration(options.expectedProcessGeneration)) {
        throw createCodexAppServerError("codex_app_server_closed", "Codex tool response lost its process generation");
      }
      await new Promise<void>((resolve, reject) => this.respondStarted(id, result, error => error ? reject(error) : resolve()));
      return;
    }
    await this.ensureStarted();
    this.respondStarted(id, result);
  }

  /** 在 ready 进程代直接写出 notification。 */
  private notifyStarted(method: string, params?: unknown): void {
    const payload = params === undefined ? { method } : { method, params };
    this.opts.resumeStdout?.();
    this.writeLine(payload);
  }

  /** 在 ready 进程代直接回写 JSON-RPC response。 */
  private respondStarted(id: unknown, result: unknown, onWritten?: (error?: Error | null) => void): void {
    this.opts.resumeStdout?.();
    this.writeLine({ id, result }, onWritten);
  }

  /** 注册某 codex threadId 的消息处理器；旧注销句柄不得删除后注册的处理器。 */
  registerThread(threadId: string, onMessage: (msg: CodexAppServerMessage) => void): () => void {
    const tid = String(threadId ?? "").trim();
    if (!tid) throw new Error("Invalid threadId");
    const registration: ThreadHandlerRegistration = { owner: this, handler: onMessage };
    this.threadHandlers.set(tid, registration);
    return () => {
      const owner = registration.owner;
      if (owner.threadHandlers.get(tid) !== registration) return;
      owner.threadHandlers.delete(tid);
    };
  }

  /** 将现有 thread handler 迁移到替代 Workspace，避免单 thread 重启后丢失事件路由。 */
  transferThreadHandlersTo(target: CodexAppServerWorkspace): void {
    if (target === this) return;
    for (const [threadId, registration] of this.threadHandlers) {
      this.threadHandlers.delete(threadId);
      registration.owner = target;
      target.threadHandlers.set(threadId, registration);
    }
  }

  /** 异步请求终止 app-server 进程树并释放 Workspace；并发调用复用同一回收结果。 */
  kill(): Promise<void> {
    // 显式释放即永久封存旧 Workspace；即使复用故障回收也不能再次拉起进程。
    this.releaseRequested = true;
    const activeTermination = this.termination;
    if (activeTermination) return this.confirmReleaseAfterTermination(activeTermination.promise);
    const child = this.child;
    if (!child) {
      return this.terminationFailure
        ? Promise.reject(this.terminationFailure)
        : Promise.resolve();
    }
    const processGeneration = this.processGeneration;
    const error = createCodexAppServerError(
      "codex_app_server_closed",
      "Codex app-server stopped by CodeFlow",
    );
    const termination = this.terminateChild(
      child,
      processGeneration,
      "Codex app-server process tree termination failed",
    );
    this.settleWorkspaceFault(error, {
      child,
      processGeneration,
      notifyThreads: true,
      reportFault: false,
    });
    return this.confirmReleaseAfterTermination(termination);
  }

  /** 显式释放复用进程树回收结果，并校验故障根进程确实退出。 */
  private confirmReleaseAfterTermination(termination: Promise<void>): Promise<void> {
    const pending = this.pendingHandlerFaultExit;
    if (!pending) return termination;
    return termination.then(() => {
      const { child, error } = pending;
      if (this.pendingHandlerFaultExit !== pending) return;
      if (childHasExited(child)) {
        this.confirmHandlerFaultExit(child, this.processGeneration, child.exitCode, child.signalCode);
        return;
      }
      throw createCodexAppServerError(
        "codex_app_server_process_tree_termination_failed",
        "Codex app-server 根进程退出尚未确认，请重试重启。",
        error.method,
        { requestId: error.requestId, processGeneration: this.processGeneration, cause: error },
      );
    });
  }

  /** 按实际 CLI 命令构造环境并启动工作区唯一的 app-server。 */
  private async start(): Promise<void> {
    const cli = resolveCodexCli();

    // 运行时配置以 Client DB 为准：Key 只注入当前子进程，provider/Base URL
    // 通过本次 app-server 的 -c 覆盖传入，避免启动时改写多个进程共享的 config.toml。
    // 没有运行时 resolver 时直接使用 Codex 原生 config/auth，保留独立运行能力。
    const runtimeConfig = this.opts.resolveCodexRuntimeConfig ? await this.opts.resolveCodexRuntimeConfig() : null;
    if (this.releaseRequested || this.termination) throw createCodexAppServerError("codex_app_server_closed", "Codex app-server stopped during runtime configuration");
    if (runtimeConfig?.credentialIdentity && !runtimeConfig.apiKey) throw Object.assign(new Error('内置中转凭据材料缺失'), { code: 'BUILT_IN_RELAY_REVALIDATION_REQUIRED' });
    const hasRuntimeResolver = Boolean(this.opts.resolveCodexRuntimeConfig);
    const codexCreds = hasRuntimeResolver ? (runtimeConfig ?? {}) : readEngineConfig("codex");
    const providerConfigArgs = hasRuntimeResolver
      ? buildCodexAppServerConfigArgs(runtimeConfig)
      : [];
    const env = buildClientChildProcessEnv(process.env, cli.command);
    // 清掉可能来自父进程的旧运行时 Key，避免跨 app-server 串 Key。
    delete env[CODEFLOWAI_CODEX_API_KEY_ENV];
    const nativeSubscription = hasRuntimeResolver && runtimeConfig?.nativeSubscription === true;
    if (nativeSubscription) {
      // 显式订阅模式只读 Codex 本机 ChatGPT OAuth，禁止公共 API Key / 自定义 Base URL 环境变量覆盖。
      for (const envName of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL"]) delete env[envName];
    } else if (providerConfigArgs.length > 0) {
      // 托管 provider 明确只接受专用运行时变量，不回退到公共环境变量。
      delete env.OPENAI_API_KEY;
      if (codexCreds.apiKey) env[CODEFLOWAI_CODEX_API_KEY_ENV] = codexCreds.apiKey;
    }

    const child = spawn(cli.command, [...cli.argsPrefix, "app-server", ...providerConfigArgs], {
      cwd: this.opts.workspacePath,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.processGeneration += 1;
    const processGeneration = this.processGeneration;
    this.attachOutputReaders(child, processGeneration);
    logEngineInteraction("codex", this.opts.workspaceId, "process.spawn", () => ({ pid: child.pid, processGeneration }));

    // 初始化必须在流owner安装后写出，不能等待自身startPromise。
    await this.requestStarted("initialize", {
      clientInfo: this.opts.clientInfo,
      capabilities: { experimentalApi: true },
    }, { timeoutMs: 15_000 });
    this.notifyStarted("initialized");
  }

  /** 每个进程代拥有独立解码与背压，EOF排空后才结算进程关闭。 */
  private attachOutputReaders(child: ChildProcessWithoutNullStreams, processGeneration: number): void {
    let decoderPaused = false, dispatcherPaused = false;
    /** 原始解码与业务通知分别拥有背压，任一未释放都不能擅自恢复管道。 */
    const syncStdoutFlow = (): void => { if (decoderPaused || dispatcherPaused) child.stdout.pause(); else child.stdout.resume(); };
    const stdoutFlow = { pause() { dispatcherPaused = true; syncStdoutFlow(); return child.stdout; }, resume() { dispatcherPaused = false; syncStdoutFlow(); return child.stdout; } };
    /** 保留原超长帧故障码，其余解码失败由原流owner收口。 */
    const outputFailure = (stream: "stdout" | "stderr", cause: unknown): void => {
      const limit = cause as Error & CodexAppServerLineLimitError;
      if (limit?.message === "codex_app_server_protocol_line_too_large" && typeof limit.lineBytes === "number") this.failOversizedLine(child, processGeneration, stream, limit);
      else this.failOutputReader(child, processGeneration, stream, cause);
    };
    const stdoutReader = new CodexAppServerProtocolReader({
      onMessage: (message, bytes) => {
        if (this.child !== child || this.processGeneration !== processGeneration || this.faultedChildren.has(child)) return;
        this.onStdoutMessage(message, bytes, stdoutFlow, child, processGeneration);
      },
      onFailure: cause => outputFailure("stdout", cause),
      onBackpressure: paused => { decoderPaused = paused; syncStdoutFlow(); },
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.child !== child || this.processGeneration !== processGeneration) return;
      if (this.faultedChildren.has(child)) {
        return;
      }
      try {
        stdoutReader.push(chunk);
      } catch (cause) {
        this.failOutputReader(child, processGeneration, "stdout", cause);
      }
    });
    const stderrReader = new CodexAppServerProtocolReader({
      onText: (line) => {
        if (
          this.child !== child
          || this.processGeneration !== processGeneration
          || this.faultedChildren.has(child)
        ) return;
        const text = String(line ?? "");
        logEngineInteraction("codex", this.opts.workspaceId, "stderr.line", () => ({
          pid: child.pid, processGeneration, bytes: Buffer.byteLength(text),
        }));
        this.opts.onStderrLine?.(text);
        if (isFatalCodexAppServerStderrLine(text)) {
          const err = createCodexAppServerError(
            "codex_app_server_fatal",
            `Codex app-server fatal stderr: ${text.trim()}`,
          );
          this.failWorkspace(err, {
            child,
            processGeneration,
            notifyThreads: true,
            killChild: true,
          });
        }
      },
      onFailure: cause => outputFailure("stderr", cause),
      onBackpressure: paused => { if (paused) child.stderr.pause(); else child.stderr.resume(); },
    });
    this.outputReaders.set(child, { stdout: stdoutReader, stderr: stderrReader });
    child.stderr.on("data", (chunk: Buffer) => {
      if (this.child !== child || this.processGeneration !== processGeneration) return;
      if (this.faultedChildren.has(child)) {
        return;
      }
      try {
        stderrReader.push(chunk);
      } catch (cause) {
        this.failOutputReader(child, processGeneration, "stderr", cause);
      }
    });

    child.on("close", (code, signal) => {
      void (async () => {
        // EOF排空先于进程关闭结算，最后一个在途RPC响应不能被异步解码超车。
        try { await Promise.all([stdoutReader.end(), stderrReader.end()]); }
        catch (cause) { this.retainDiagnosticFailure(cause, false); }
        try { this.handleChildClose(child, processGeneration, code, signal); }
        catch (cause) { this.retainDiagnosticFailure(cause); }
        try { await this.closeOutputReaders(child); }
        catch (cause) { this.retainDiagnosticFailure(cause); }
      })();
    });
    child.once("exit", (code, signal) => {
      try { logEngineInteraction("codex", this.opts.workspaceId, "process.exit", () => ({
        pid: child.pid, processGeneration, exitCode: code, signal,
      })); }
      catch (cause) { this.retainDiagnosticFailure(cause); }
      this.confirmHandlerFaultExit(child, processGeneration, code, signal);
    });
    child.stdout.on("end", () => {
      void stdoutReader.end().then(() => stdoutReader.close(), () => stdoutReader.close()).catch(cause => this.retainDiagnosticFailure(cause));
    });
    child.stderr.on("end", () => {
      void stderrReader.end().then(() => stderrReader.close(), () => stderrReader.close()).catch(cause => this.retainDiagnosticFailure(cause));
    });

    child.on("error", (error) => {
      if (
        this.child !== child
        || this.processGeneration !== processGeneration
        || this.faultedChildren.has(child)
      ) return;
      const processError = createCodexAppServerError(
        "codex_app_server_process_error",
        `Codex app-server process error: ${error.message}`,
      );
      this.failWorkspace(processError, {
        child,
        processGeneration,
        notifyThreads: true,
        killChild: false,
      });
    });

  }

  /** Fails only the owning CodeFlow thread when the provider sends an unbounded JSON-RPC line. */
  private failOversizedLine(
    child: ChildProcessWithoutNullStreams,
    processGeneration: number,
    stream: "stdout" | "stderr",
    limit: CodexAppServerLineLimitError,
  ): void {
    const requestId = `codex-app-server:${child.pid ?? "unknown"}:${processGeneration}:${stream}`;
    const error = createCodexAppServerError(
      "codex_app_server_protocol_line_too_large",
      `Codex app-server ${stream} line exceeds limit: requestId=${requestId}, lineBytes=${limit.lineBytes}, maxLineBytes=${limit.maxLineBytes}`,
      "protocol-line",
      { requestId, processGeneration },
    );
    this.failWorkspace(error, {
      child,
      processGeneration,
      notifyThreads: true,
      killChild: true,
    });
  }

  /** 收口输出读取或通知分发异常；阶段单独记录，避免把持久化失败误报为解析失败。 */
  private failOutputReader(
    child: ChildProcessWithoutNullStreams,
    processGeneration: number,
    stream: "stdout" | "stderr",
    cause: unknown,
    context: { phase: "notification-dispatch"; method: string } | undefined = undefined,
  ): void {
    const requestId = `codex-app-server:${child.pid ?? "unknown"}:${processGeneration}:${stream}`;
    const error = createCodexAppServerError(
      "codex_app_server_process_error",
      context ? `Codex app-server notification dispatch failed: requestId=${requestId}`
        : `Codex app-server ${stream} stream parsing failed: requestId=${requestId}`,
      context?.method ?? "protocol-line",
      { requestId, processGeneration, cause, stream, phase: context?.phase ?? "protocol-line" },
    );
    this.failWorkspace(error, {
      child,
      processGeneration,
      notifyThreads: true,
      killChild: true,
    });
  }

  /** 立即结算响应；thread 消息交给共享公平调度器，避免 stdout 洪峰占满主线程。 */
  private onStdoutLine(
    line: string,
    stdout?: Pick<NodeJS.ReadableStream, "pause" | "resume">,
    sourceChild: ChildProcessWithoutNullStreams | null = this.child,
    sourceGeneration: number = this.processGeneration,
  ): void {
    const msg = parseCodexProtocolLine(line);
    if (!msg) return;
    this.onStdoutMessage(msg, Buffer.byteLength(line), stdout, sourceChild, sourceGeneration);
  }

  /** 解码后的帧保留原线序和字节预算，RPC即时结算，通知沿原公平调度器。 */
  private onStdoutMessage(msg: CodexAppServerMessage, bytes: number, stdout?: Pick<NodeJS.ReadableStream, "pause" | "resume">,
    sourceChild: ChildProcessWithoutNullStreams | null = this.child, sourceGeneration = this.processGeneration): void {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : null;
    const hasResultOrError = "result" in msg || "error" in msg;
    logEngineInteraction("codex", this.opts.workspaceId, "stdout.frame", () => ({
      ...this.protocolFields(msg, bytes, sourceChild, sourceGeneration),
      method: engineProtocolIdentifier(method ?? (typeof id === "number" ? (this.pending.get(id) ?? this.timedOutPending.get(id))?.method : undefined)),
    }));

    if (typeof id === "number" && hasResultOrError) {
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pending.delete(id);
        if ("error" in msg && msg.error) {
          pending.reject(createCodexAppServerRpcError(msg.error, pending.method, id));
        } else {
          pending.resolve((msg as any).result);
        }
        return;
      }
      const timedOut = this.timedOutPending.get(id);
      if (!timedOut) return;
      clearTimeout(timedOut.expiryTimer);
      this.timedOutPending.delete(id);
      if ("error" in msg && msg.error) {
        timedOut.resolve({
          status: "rejected",
          kind: "rpc_error",
          reason: createCodexAppServerRpcError(msg.error, timedOut.method, id),
        });
      } else {
        timedOut.resolve({ status: "fulfilled", value: (msg as any).result });
      }
      return;
    }

    if (!method) return;
    const run = () => this.dispatchThreadMessage(msg, method, sourceChild, sourceGeneration);
    if (!this.opts.scheduleThreadMessage) {
      run();
      return;
    }
    this.opts.scheduleThreadMessage({
      run,
      onFailure: cause => {
        this.retainDiagnosticFailure(cause, false);
        this.failOutputReader(sourceChild!, sourceGeneration, "stdout", cause, { phase: "notification-dispatch", method });
      },
      bytes,
      ...(stdout
        ? {
            pause: () => stdout.pause(),
            resume: () => stdout.resume(),
            canPause: () => this.canPauseStdout(sourceChild, sourceGeneration),
          }
        : {}),
    });
  }

  /** 只有当前代没有控制 RPC 在途时才允许暂停 stdout 通知读取。 */
  private canPauseStdout(
    sourceChild: ChildProcessWithoutNullStreams | null,
    sourceGeneration: number,
  ): boolean {
    if (
      !sourceChild
      || this.child !== sourceChild
      || this.processGeneration !== sourceGeneration
    ) return false;
    for (const pending of this.pending.values()) {
      if (pending.processGeneration === sourceGeneration) return false;
    }
    // timeout 只结束本地等待；迟到响应仍需从同一 stdout 管道读出。
    for (const pending of this.timedOutPending.values()) {
      if (pending.processGeneration === sourceGeneration) return false;
    }
    return true;
  }

  /** 将当前进程代际的一条 thread 消息交给 handler；过期队列项不得影响新进程。 */
  private dispatchThreadMessage(
    msg: CodexAppServerMessage,
    method: string,
    sourceChild: ChildProcessWithoutNullStreams | null,
    sourceGeneration: number,
  ): void {
    if (
      !sourceChild
      || this.child !== sourceChild
      || this.processGeneration !== sourceGeneration
      || this.faultedChildren.has(sourceChild)
    ) return;
    const threadId = extractThreadId(msg);
    const registration = threadId ? this.threadHandlers.get(threadId) ?? null : null;
    if (!registration) {
      this.opts.onOrphanMessage?.(msg);
      return;
    }
    try {
      registration.handler(msg);
    } catch (cause) {
      const error = createCodexAppServerError(
        "codex_app_server_thread_handler_error",
        `Codex app-server thread handler failed: threadId=${threadId}, method=${method}`,
        method,
        { requestId: `codex-app-server:${sourceChild.pid ?? "unknown"}:${sourceGeneration}:handler`, processGeneration: sourceGeneration, cause },
      );
      this.pendingHandlerFaultExit = { child: sourceChild, error };
      try {
        logEngineInteraction("codex", this.opts.workspaceId, "process.thread_handler_fault", () => {
          const params = msg.params as { turnId?: unknown; turn?: { id?: unknown }; item?: { type?: unknown; id?: unknown } } | undefined;
          return {
            code: error.code, requestId: error.requestId, pid: sourceChild.pid, processGeneration: sourceGeneration,
            threadId: this.opts.localThreadId, engineThreadId: engineProtocolIdentifier(threadId),
            turnId: engineProtocolIdentifier(params?.turnId ?? params?.turn?.id),
            method: engineProtocolIdentifier(method), engineRequestId: engineProtocolIdentifier(msg.id),
            itemType: engineProtocolIdentifier(params?.item?.type), itemId: engineProtocolIdentifier(params?.item?.id),
            rootCause: engineDiagnosticCause(cause), locations: handlerFaultLocations(cause),
          };
        });
      } catch (diagnosticError) {
        this.retainDiagnosticFailure(new AggregateError([error, diagnosticError], "Codex 消息处理与调试日志均失败", { cause: error }));
      }
      this.failWorkspace(error, {
        child: sourceChild,
        processGeneration: sourceGeneration,
        notifyThreads: true,
        killChild: true,
      });
      if (childHasExited(sourceChild)) {
        this.confirmHandlerFaultExit(sourceChild, sourceGeneration, sourceChild.exitCode, sourceChild.signalCode);
      }
    }
  }

  /** 记录 RPC 发送元数据，沿原写入口发出一帧。 */
  private writeLine(value: unknown, onWritten?: (error?: Error | null) => void): void {
    if (this.terminationFailure) throw this.terminationFailure;
    const child = this.child;
    if (!child || this.termination || this.releaseRequested || this.faultedChildren.has(child)) {
      throw createCodexAppServerError(
        "codex_app_server_closed",
        "Codex app-server is not writable while stopping or faulted",
      );
    }
    const line = `${JSON.stringify(value)}\n`;
    logEngineInteraction("codex", this.opts.workspaceId, "stdin.write", () =>
      this.protocolFields(value as CodexAppServerMessage, Buffer.byteLength(line), child, this.processGeneration));
    child.stdin.write(line, onWritten);
  }

  /** 只提取 RPC 路由标识和信封类型，不读参数或结果正文。 */
  private protocolFields(message: CodexAppServerMessage, bytes: number, child: ChildProcessWithoutNullStreams | null,
    processGeneration: number): Record<string, unknown> {
    const params = message.params as Record<string, unknown> | null | undefined;
    return { pid: child?.pid, processGeneration, bytes, threadId: this.opts.localThreadId,
      engineThreadId: engineProtocolIdentifier(params?.threadId), turnId: engineProtocolIdentifier(params?.turnId),
      engineRequestId: engineProtocolIdentifier(message.id), method: engineProtocolIdentifier(message.method),
      frameType: "error" in message ? "error" : "result" in message ? "result" : "id" in message ? "request" : "notification" };
  }

  /** 结算 root 自行退出的当前代运行态；未发现真实终止失败时允许后续重新拉起。 */
  private handleChildClose(
    child: ChildProcessWithoutNullStreams,
    processGeneration: number,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    this.confirmHandlerFaultExit(child, processGeneration, code, signal);
    const alreadyFaulted = this.faultedChildren.has(child);
    const isCurrent = this.child === child && this.processGeneration === processGeneration;
    if (!isCurrent) return;
    logEngineInteraction("codex", this.opts.workspaceId, "process.close", () => ({ pid: child.pid, processGeneration, exitCode: code, signal }));
    if (alreadyFaulted) {
      this.releaseExitedProcessAfterTerminationFailure(child, processGeneration);
      return;
    }

    // 通知所有 thread：让 active turn 立即失败（避免只靠 turnTimeout 才收口）。
    const reason = signal ? `signal=${signal}` : `code=${code}`;
    const closeErr = createCodexAppServerError(
      "codex_app_server_closed",
      `Codex app-server closed (${reason})`,
      undefined,
      {
        requestId: `codex-app-server:${child.pid ?? "unknown"}:${processGeneration}:close`,
        processGeneration,
        processExit: { exitCode: code, signal, processGeneration, pid: child.pid },
      },
    );
    this.failWorkspace(closeErr, {
      child,
      processGeneration,
      notifyThreads: true,
      killChild: false,
    });
  }

  /** 故障通知先报告异常，根进程退出后再把退出事实交给原会话的收尾入口。 */
  private confirmHandlerFaultExit(
    child: ChildProcessWithoutNullStreams,
    processGeneration: number,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const pending = this.pendingHandlerFaultExit;
    if (pending?.child !== child || this.processGeneration !== processGeneration || (exitCode == null && signal == null)) return;
    this.pendingHandlerFaultExit = null;
    if (!this.isTerminating(child, processGeneration)
      && (!this.terminationFailure || isEngineWorkspaceLogFailure(this.terminationFailure))) {
      this.clearCurrentProcess(child, processGeneration);
    }
    const error = pending.error;
    error.processExit = { exitCode, signal, processGeneration, pid: child.pid };
    this.notifyWorkspaceFaultThreads(error, child, processGeneration);
  }

  /** 同步收口 app-server 故障；需要时异步回收当前进程树并记录失败。 */
  private failWorkspace(
    error: CodexAppServerRuntimeError,
    opts: {
      child: ChildProcessWithoutNullStreams | null;
      processGeneration: number;
      notifyThreads: boolean;
      killChild: boolean;
      reportFault?: boolean;
    },
  ): void {
    const isCurrent = this.child === opts.child && this.processGeneration === opts.processGeneration;
    if (!isCurrent) return;
    if (!opts.child || !opts.killChild) {
      this.settleWorkspaceFault(error, opts);
      if (!this.isTerminating(opts.child, opts.processGeneration)) {
        this.clearCurrentProcess(opts.child, opts.processGeneration);
      }
      return;
    }
    const termination = this.terminateChild(
      opts.child,
      opts.processGeneration,
      "Codex app-server process tree termination failed after fault",
    );
    this.settleWorkspaceFault(error, opts);
    // 同一拒绝仍保留在 termination.promise/terminationFailure，供 kill 与后续准入显式消费。
    void termination.then(() => undefined, () => undefined);
  }

  /** 结算指定进程代际的请求与 thread handler，不执行进程终止。 */
  private settleWorkspaceFault(
    error: CodexAppServerRuntimeError,
    opts: {
      child: ChildProcessWithoutNullStreams | null;
      processGeneration: number;
      notifyThreads: boolean;
      reportFault?: boolean;
    },
  ): void {
    if (opts.child && this.faultedChildren.has(opts.child)) return;
    let diagnosticFailure: Error | null = null;
    if (opts.reportFault !== false) {
      try {
        this.opts.onProcessFault?.({
          code: error.code,
          message: error.message,
          method: error.method,
          requestId: error.requestId,
          cause: error,
          pid: opts.child?.pid,
          processGeneration: opts.processGeneration,
          stream: error.stream,
          phase: error.phase ?? error.method,
        });
      } catch (cause) { diagnosticFailure = this.retainDiagnosticFailure(new AggregateError([error, cause], error.message, { cause: error })); }
    }
    if (opts.child) this.faultedChildren.add(opts.child);

    for (const [requestId, p] of this.pending.entries()) {
      if (p.processGeneration !== opts.processGeneration) continue;
      clearTimeout(p.timeout);
      const requestError = createCodexAppServerError(error.code, error.message, p.method, {
        requestId,
        processGeneration: p.processGeneration,
        processExit: error.processExit,
        cause: error,
        stream: error.stream,
        phase: error.phase,
      });
      requestError.requestOutcomeUnknown = true;
      p.reject(diagnosticFailure ?? requestError);
      this.pending.delete(requestId);
    }
    for (const [requestId, pending] of this.timedOutPending.entries()) {
      if (pending.processGeneration !== opts.processGeneration) continue;
      clearTimeout(pending.expiryTimer);
      pending.resolve({ status: "rejected", kind: "process_fault", reason: diagnosticFailure ?? cloneCodexAppServerError(error) });
      this.timedOutPending.delete(requestId);
    }

    if (opts.notifyThreads) this.notifyWorkspaceFaultThreads(error, opts.child, opts.processGeneration);
  }

  /** 将同代故障或已确认退出事实投递给当前注册的会话。 */
  private notifyWorkspaceFaultThreads(
    error: CodexAppServerRuntimeError,
    child: ChildProcessWithoutNullStreams | null,
    processGeneration: number,
  ): void {
    const msg = buildCodexAppServerFaultMessage(error);
    for (const registration of this.threadHandlers.values()) {
      try {
        registration.handler(msg);
      } catch (handlerError) {
        let failure: unknown = handlerError;
        try {
          this.opts.onProcessFault?.({
            code: error.code,
            message: "Codex app-server fault handler failed",
            method: error.method,
            requestId: error.requestId,
            cause: new AggregateError([error, handlerError], "Codex fault handler failed", { cause: error }),
            pid: child?.pid,
            processGeneration,
            stream: error.stream,
            phase: "fault-handler",
          });
        } catch (cause) { failure = new AggregateError([handlerError, cause], "Codex fault handler 与诊断均失败", { cause: handlerError }); }
        this.retainDiagnosticFailure(failure);
      }
    }
  }

  /** 为当前 child 建立异步回收 singleflight；真实失败保留运行记录，root 已退出则释放旧代。 */
  private terminateChild(
    child: ChildProcessWithoutNullStreams,
    processGeneration: number,
    failureMessage: string,
  ): Promise<void> {
    const activeTermination = this.termination;
    if (
      activeTermination
      && activeTermination.child === child
      && activeTermination.processGeneration === processGeneration
    ) return activeTermination.promise;

    let resolveOperation!: () => void;
    let rejectOperation!: (error: Error) => void;
    const operation = new Promise<void>((resolve, reject) => {
      resolveOperation = resolve;
      rejectOperation = reject;
    });
    this.termination = { child, processGeneration, promise: operation };
    // 立即退休旧解码，即便后代仍持有stdout而没有EOF，回收也不会遗留Worker。
    const outputCleanup = this.closeOutputReaders(child).then(() => null, error => ({ error }));
    let processTermination: CodexProcessTreeTerminationHandle;
    try {
      // 终止门禁已建立；在同一调用栈启动异步回收，避免旧进程继续接收请求。
      processTermination = this.terminateProcessTree(child);
    } catch (cause) {
      processTermination = completedTermination(Promise.reject(cause));
    }
    let operationSettled = false;
    // 保留根因和显式恢复入口；调用方只序列化 message 时仍能定位回收失败。
    const buildFailure = (cause: unknown): CodexAppServerRuntimeError => {
      let reason = "process termination failed", rootCause = cause;
      try {
        const message = engineDiagnosticField(cause, "message");
        if (typeof message === "string") reason = redactClientStartupText(message);
        else if (typeof cause === "string") reason = redactClientStartupText(cause);
      } catch (descriptionError) { rootCause = new AggregateError([cause, descriptionError], "Codex 回收失败及描述均失败", { cause }); }
      return Object.assign(new Error(
        `${failureMessage}: pid=${Number(child.pid ?? 0) || "unknown"}; ${reason}。请在会话菜单选择“重启 Codex”后重试。`,
        { cause: rootCause },
      ), {
        code: "codex_app_server_process_tree_termination_failed" as const,
        requestId: `codex-app-server:${child.pid ?? "unknown"}:${processGeneration}:termination`,
        processGeneration,
        terminationKind: "error" as const,
      });
    };
    void processTermination.outcome.then(
      () => undefined,
      (cause) => {
        const outcomeFailure = buildFailure(cause);
        if (this.termination?.promise === operation) {
          this.terminationFailure = this.terminationFailure && isEngineWorkspaceLogFailure(this.terminationFailure)
            ? this.retainDiagnosticFailure(outcomeFailure) : outcomeFailure;
        }
        if (operationSettled) return;
        operationSettled = true;
        rejectOperation(this.reportTerminationFailure(this.terminationFailure ?? outcomeFailure));
      },
    );
    const settleCompletion = (completion: CodexProcessTreeTerminationCompletion) => {
      if (completion.status === "confirmed" || completion.status === "unconfirmed") {
        if (completion.status === "unconfirmed") {
          try { this.log("warn", "process tree termination unconfirmed", () => ({
            code: "codex_app_server_process_tree_termination_unconfirmed",
            workspaceId: this.opts.workspaceId,
            pid: Number(child.pid ?? 0) || null,
            processGeneration,
            exitCode: child.exitCode ?? null,
            signalCode: child.signalCode ?? null,
            reason: completion.reason,
          })); } catch (cause) { this.retainDiagnosticFailure(cause); }
        }
        if (this.termination?.promise === operation) {
          this.termination = null;
          if (!isEngineWorkspaceLogFailure(this.terminationFailure)) this.terminationFailure = null;
          // 回收辅助程序可能早于根进程的退出事件返回，保留原句柄供确认或重试。
          if (this.pendingHandlerFaultExit?.child !== child) this.clearCurrentProcess(child, processGeneration);
        }
        if (!operationSettled) {
          operationSettled = true;
          if (this.terminationFailure) rejectOperation(this.terminationFailure);
          else resolveOperation();
        }
        return;
      }
      // completion 是 helper 生命周期的最终真相；迟到失败应保留 code/signal/output。
      const failure = buildFailure(completion.error);
      failure.processTreeHelperExited = completion.helperExited === true;
      if (this.termination?.promise === operation) {
        this.termination = null;
        if (isEngineWorkspaceLogFailure(this.terminationFailure)) this.retainDiagnosticFailure(failure);
        else this.terminationFailure = failure;
        try { this.releaseExitedProcessAfterTerminationFailure(child, processGeneration); }
        catch (cause) { this.retainDiagnosticFailure(cause); }
      }
      if (!operationSettled) {
        operationSettled = true;
        rejectOperation(this.reportTerminationFailure(this.terminationFailure ?? failure));
      }
    };
    void processTermination.completion.then(
      completion => completion,
      cause => ({ status: "failed" as const, error: cause instanceof Error ? cause : new Error(String(cause)) }),
    ).then(async completion => {
      const cleanupFailure = await outputCleanup;
      if (!cleanupFailure) { settleCompletion(completion); return; }
      const error = completion.status === "failed"
        ? new AggregateError([completion.error, cleanupFailure.error], "Codex process and decoder cleanup failed", { cause: completion.error })
        : new Error("Codex decoder cleanup failed", { cause: cleanupFailure.error });
      settleCompletion({ status: "failed", error });
    });
    return operation;
  }

  /** 用户已确认：helper 与原 child 均退出后允许下一轮续聊；子树未确认保留日志供人工排查清理，禁止重杀旧 PID。 */
  private releaseExitedProcessAfterTerminationFailure(
    child: ChildProcessWithoutNullStreams,
    processGeneration: number,
  ): void {
    const failure = this.terminationFailure;
    if (this.child !== child || this.processGeneration !== processGeneration || this.termination
      || !failure?.processTreeHelperExited || !childHasExited(child)) return;
    this.log("warn", "process tree termination unconfirmed after root exit", () => ({
      code: "codex_app_server_process_tree_termination_unconfirmed",
      requestId: failure.requestId,
      workspaceId: this.opts.workspaceId,
      pid: child.pid,
      processGeneration,
      exitCode: child.exitCode,
      signalCode: child.signalCode,
      rootCause: engineDiagnosticCause(failure.cause),
      recovery: "allow_next_request_after_root_exit",
      descendantsTermination: "unconfirmed",
    }), { reason: failure });
    this.terminationFailure = null;
    this.clearCurrentProcess(child, processGeneration);
  }

  /** 判断当前代 child 是否仍由异步终止器持有。 */
  private isTerminating(
    child: ChildProcessWithoutNullStreams | null,
    processGeneration: number,
  ): boolean {
    return Boolean(
      child
      && this.termination?.child === child
      && this.termination.processGeneration === processGeneration,
    );
  }

  /** 仅在 child 与进程代际仍匹配时清理当前运行态。 */
  private clearCurrentProcess(child: ChildProcessWithoutNullStreams | null, processGeneration: number): void {
    if (this.child !== child || this.processGeneration !== processGeneration) return;
    if (child) void this.closeOutputReaders(child).catch(cause => this.retainDiagnosticFailure(cause));
    this.child = null;
    this.startPromise = null;
  }

  /** 每代输出资源只关闭一次；调用方等待真实退出，失败保留给终止或关闭owner。 */
  private closeOutputReaders(child: ChildProcessWithoutNullStreams): Promise<void> {
    const readers = this.outputReaders.get(child);
    if (!readers) return Promise.resolve();
    return readers.closing ??= Promise.all([readers.stdout.close(), readers.stderr.close()]).then(() => {
      if (this.outputReaders.get(child) === readers) this.outputReaders.delete(child);
    });
  }

  /** 异步终止当前 child 及其后代；测试可注入替身。 */
  private terminateProcessTree(child: ChildProcessWithoutNullStreams): CodexProcessTreeTerminationHandle {
    if (this.opts.terminateProcessTree) {
      return normalizeTerminationHandle(this.opts.terminateProcessTree(child));
    }
    return terminateCodexProcessTree(child);
  }

  /** 固定进程所属 W 写日志，描述与 writer 失败交给调用处的原请求或终止 owner。 */
  private log(level: WorkspaceLogEntry["level"], message: string, data: () => Record<string, unknown>, business?: { reason: unknown }): void {
    writeEngineWorkspaceLog(this.opts.writeWorkspaceLog, this.opts.workspaceId, () => ({ level, tag: "codex-app-server", message,
      data: { threadId: this.opts.localThreadId, ...data() } }), business);
  }

  /** 诊断边界保留聚合日志标记；分发边界显式传false，保留原业务错误分类。 */
  private retainDiagnosticFailure(cause: unknown, diagnostic = true): Error {
    const previous = this.terminationFailure;
    const failure = diagnostic
      ? isEngineWorkspaceLogFailure(cause) ? cause as Error : createEngineWorkspaceLogFailure(cause)
      : cause instanceof Error ? cause : new Error("Codex 输出分发失败", { cause });
    if (previous && previous !== failure) {
      const aggregate = new AggregateError([previous, failure], "Codex 进程异步处理失败", { cause: previous });
      this.terminationFailure = isEngineWorkspaceLogFailure(previous) || isEngineWorkspaceLogFailure(failure)
        ? createEngineWorkspaceLogFailure(aggregate) : aggregate;
    } else this.terminationFailure = failure;
    return this.terminationFailure;
  }

  /** 异步回收只在此处翻译诊断回调失败，不产生无人观察的拒绝。 */
  private reportTerminationFailure(failure: unknown, method?: string): Error {
    if (isEngineWorkspaceLogFailure(failure)) return failure as Error;
    try {
      this.opts.onProcessFault?.({ code: "codex_app_server_process_tree_termination_failed",
        message: failure instanceof Error ? failure.message : "Codex process termination failed", method,
        requestId: failure && typeof failure === "object" ? Object.getOwnPropertyDescriptor(failure, "requestId")?.value : undefined,
        cause: failure, pid: this.child?.pid, processGeneration: this.processGeneration, phase: "process-termination" });
    } catch (cause) { return this.retainDiagnosticFailure(new AggregateError([failure, cause], "Codex 进程回收和诊断均失败", { cause: failure })); }
    return failure instanceof Error ? failure : new Error("Codex process termination failed", { cause: failure });
  }
}

/** 调试日志只保留标准栈帧中的源码文件名和行列号。 */
function handlerFaultLocations(cause: unknown): string[] {
  const stack = engineDiagnosticField(cause, "stack");
  if (typeof stack !== "string") return [];
  return stack.split("\n", 6).slice(1).flatMap(frame => /^\s+at .*[/\\]([\w.-]+\.[cm]?[jt]s:\d+:\d+)\)?\r?$/.exec(frame)?.[1] ?? []);
}

/** 将普通异步终止器适配为同时描述调用结果与 helper 生命周期的句柄。 */
function normalizeTerminationHandle(
  termination: Promise<void> | CodexProcessTreeTerminationHandle,
): CodexProcessTreeTerminationHandle {
  if (
    termination
    && typeof termination === "object"
    && "outcome" in termination
    && "completion" in termination
  ) return termination;
  return completedTermination(Promise.resolve(termination));
}

/** 为没有独立 helper 生命周期的终止器生成已绑定的完成结果。 */
function completedTermination(outcome: Promise<void>): CodexProcessTreeTerminationHandle {
  return {
    outcome,
    completion: outcome.then<CodexProcessTreeTerminationCompletion, CodexProcessTreeTerminationCompletion>(
      () => ({ status: "confirmed" }),
      (cause) => ({
        status: "failed",
        error: cause instanceof Error ? cause : new Error(String(cause)),
      }),
    ),
  };
}

/** Windows 异步使用 taskkill /T 回收包装器、原生 codex 与工具子进程。 */
export function terminateCodexProcessTree(
  child: ChildProcessWithoutNullStreams,
  options: CodexProcessTreeTerminationOptions = {},
): CodexProcessTreeTerminationHandle {
  const platform = options.platform ?? process.platform;
  const pid = Number(child.pid ?? 0);
  if (platform !== "win32") {
    if (childHasExited(child)) return completedTermination(Promise.resolve());
    let outcome: Promise<void>;
    try {
      const signaled = child.kill("SIGTERM");
      outcome = !signaled && isProcessAlive(pid)
        ? Promise.reject(new Error(`Codex app-server process did not accept SIGTERM: pid=${pid || "unknown"}`))
        : Promise.resolve();
    } catch (cause) {
      outcome = Promise.reject(cause);
    }
    return completedTermination(outcome);
  }
  if (childHasExited(child)) {
    const completion: CodexProcessTreeTerminationCompletion = {
      status: "unconfirmed",
      reason: `Codex app-server root process already exited; descendant process tree termination is unconfirmed: pid=${pid || "unknown"}, exitCode=${child.exitCode ?? "null"}, signalCode=${child.signalCode ?? "null"}`,
    };
    return { outcome: Promise.resolve(), completion: Promise.resolve(completion) };
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return completedTermination(Promise.reject(
      new Error("Codex app-server PID is unavailable; process tree termination is unconfirmed"),
    ));
  }

  const systemRoot = String(options.systemRoot ?? process.env.SystemRoot ?? process.env.WINDIR ?? "").trim();
  if (!systemRoot) {
    return completedTermination(Promise.reject(
      new Error(`Windows system root is missing; cannot terminate Codex process tree: pid=${pid}`),
    ));
  }
  const taskkillPath = path.join(systemRoot, "System32", "taskkill.exe");
  const spawnProcess = options.spawnProcess ?? spawn;
  const timeoutMs = normalizePositiveTimeout(options.timeoutMs, PROCESS_TREE_TERMINATION_TIMEOUT_MS);
  const stopGraceMs = normalizePositiveTimeout(options.stopGraceMs, TASKKILL_STOP_GRACE_MS);
  const probeProcessAlive = options.isProcessAlive ?? isProcessAlive;

  let resolveOutcome!: () => void;
  let rejectOutcome!: (error: Error) => void;
  const outcome = new Promise<void>((resolve, reject) => {
    resolveOutcome = resolve;
    rejectOutcome = reject;
  });
  let resolveCompletion!: (completion: CodexProcessTreeTerminationCompletion) => void;
  const completion = new Promise<CodexProcessTreeTerminationCompletion>((resolve) => {
    resolveCompletion = resolve;
  });
  let outcomeSettled = false;
  let completionSettled = false;
  let terminationTimeout: NodeJS.Timeout | null = null;
  let stopGraceTimeout: NodeJS.Timeout | null = null;
  let helperLifecycleTimeout: NodeJS.Timeout | null = null;
  let helperExitFallbackTimeout: NodeJS.Timeout | null = null;
  let benignConfirmPoll: NodeJS.Timeout | null = null;
  let helperResultHandled = false;
  let timeoutFailure: Error | null = null;
  let helperError: Error | null = null;
  let helperExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const settleOutcome = (error?: Error) => {
    if (outcomeSettled) return;
    outcomeSettled = true;
    if (error) rejectOutcome(error);
    else resolveOutcome();
  };
  const settleCompletion = (result: CodexProcessTreeTerminationCompletion) => {
    if (completionSettled) return;
    completionSettled = true;
    if (terminationTimeout) clearTimeout(terminationTimeout);
    if (stopGraceTimeout) clearTimeout(stopGraceTimeout);
    if (helperLifecycleTimeout) clearTimeout(helperLifecycleTimeout);
    if (helperExitFallbackTimeout) clearTimeout(helperExitFallbackTimeout);
    if (benignConfirmPoll) clearTimeout(benignConfirmPoll);
    resolveCompletion(result);
  };

  let taskkill: ReturnType<typeof spawn>;
  try {
    taskkill = spawnProcess(taskkillPath, ["/PID", String(pid), "/T", "/F"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (cause) {
    const failure = new Error(`taskkill spawn failed: pid=${pid}`, { cause });
    settleOutcome(failure);
    settleCompletion({ status: "failed", error: failure });
    return { outcome, completion };
  }
  taskkill.stdout?.on("data", (chunk: Buffer) => {
    stdoutBytes = appendBoundedOutput(stdout, stdoutBytes, chunk);
  });
  taskkill.stderr?.on("data", (chunk: Buffer) => {
    stderrBytes = appendBoundedOutput(stderr, stderrBytes, chunk);
  });
  taskkill.on("error", (cause) => {
    helperError = cause instanceof Error ? cause : new Error(String(cause));
    if (!timeoutFailure) {
      const failure = new Error(`taskkill helper error: pid=${pid}`, { cause: helperError });
      settleOutcome(failure);
      if (!Number.isSafeInteger(Number(taskkill.pid ?? 0)) || Number(taskkill.pid ?? 0) <= 0) {
        settleCompletion({ status: "failed", error: failure });
      }
    }
  });
  terminationTimeout = setTimeout(() => {
    timeoutFailure = new Error(
      `taskkill timed out after ${timeoutMs}ms; process tree termination is unconfirmed: pid=${pid}`,
    );
    if (!processHasExited(taskkill)) {
      const signalError = tryStopTaskkill(taskkill);
      if (signalError) {
        timeoutFailure = new Error(`${timeoutFailure.message}, taskkillStopError=${signalError}`);
      }
    }
    stopGraceTimeout = setTimeout(() => {
      const helperContext = helperError ? `, taskkillHelperError=${helperError.message}` : "";
      const failure = new Error(
        `${timeoutFailure!.message}${helperContext}, taskkillStopGraceExpiredMs=${stopGraceMs}`,
      );
      settleOutcome(failure);
      if (helperExit || processHasExited(taskkill)) {
        settleHelperResult(
          helperExit?.code ?? taskkill.exitCode,
          helperExit?.signal ?? taskkill.signalCode,
        );
        return;
      }
      // 再保留一个短窗口接收迟到 close；仍无生命周期事件时有界失败，允许显式重试。
      helperLifecycleTimeout = setTimeout(() => {
        settleCompletion({
          status: "failed",
          error: new Error(`${failure.message}, taskkillHelperLifecycle=unconfirmed`),
        });
      }, stopGraceMs);
      helperLifecycleTimeout.unref?.();
    }, stopGraceMs);
    stopGraceTimeout.unref?.();
  }, timeoutMs);
  terminationTimeout.unref?.();
  /** 以 taskkill 最终输出和上下文收口失败。 */
  const finalizeHelperFailure = (code: number | null, signal: NodeJS.Signals | null, output: string) => {
    const timeoutContext = timeoutFailure ? `${timeoutFailure.message}; ` : "";
    const helperContext = helperError ? `; helperError=${helperError.message}` : "";
    const failure = new Error(
      `${timeoutContext}taskkill did not confirm process tree termination: pid=${pid}, code=${code ?? "null"}, signal=${signal ?? "null"}, detail=${output || "empty"}${helperContext}`,
    );
    settleOutcome(failure);
    settleCompletion({ status: "failed", error: failure, helperExited: true });
  };
  /**
   * 128 已退出竞态收口：根进程可能刚收到 TerminateProcess 尚未从进程表消失，短暂轮询确认；
   * 根退出且列出的子进程均不存在才确认整树回收，超时或子进程仍存活仍按失败处理。
   */
  const confirmAlreadyExitedRace = (
    code: number | null,
    signal: NodeJS.Signals | null,
    output: string,
    failedPids: number[],
  ) => {
    const deadline = Date.now() + BENIGN_ALREADY_EXITED_CONFIRM_TIMEOUT_MS;
    const check = () => {
      benignConfirmPoll = null;
      if (timeoutFailure) {
        finalizeHelperFailure(code, signal, output);
        return;
      }
      if (probeProcessAlive(pid)) {
        if (Date.now() >= deadline) {
          finalizeHelperFailure(code, signal, output);
          return;
        }
        benignConfirmPoll = setTimeout(check, BENIGN_ALREADY_EXITED_CONFIRM_POLL_MS);
        benignConfirmPoll.unref?.();
        return;
      }
      if (failedPids.some(failedPid => probeProcessAlive(failedPid))) {
        finalizeHelperFailure(code, signal, output);
        return;
      }
      settleOutcome();
      settleCompletion({ status: "confirmed" });
    };
    check();
  };
  /** 根据 helper 最终退出结果收口；零退出码主要证据，128 已退出竞态需存活性复核。 */
  const settleHelperResult = (code: number | null, signal: NodeJS.Signals | null) => {
    if (timeoutFailure && !outcomeSettled) return;
    if (helperResultHandled) return;
    // /T /F 的零退出码是完整进程树回收的权威结果，避免裸 PID 复用误判。
    if (code === 0 && signal == null) {
      helperResultHandled = true;
      settleOutcome();
      settleCompletion({ status: "confirmed" });
      return;
    }
    const output = readTerminationOutput(stderr, stdout);
    // 树内子进程可能在 taskkill 枚举后先行退出，taskkill 会以 128 报告“没有该任务的实例”；
    // 仅在失败项全是已退出的非根进程时，再用根进程存活性复核是否整树已回收。
    if (!timeoutFailure && !helperError && signal == null && code === 128) {
      const failedPids = parseAlreadyExitedTaskkillFailure({ rootPid: pid, output });
      if (failedPids) {
        helperResultHandled = true;
        confirmAlreadyExitedRace(code, signal, output, failedPids);
        return;
      }
    }
    helperResultHandled = true;
    finalizeHelperFailure(code, signal, output);
  };
  taskkill.on("exit", (code, signal) => {
    helperExit = { code, signal };
    // 正常等 close 让 stdout/stderr 先排空；close 丢失时再有界回落到 exit 结果。
    helperExitFallbackTimeout = setTimeout(() => settleHelperResult(code, signal), stopGraceMs);
    helperExitFallbackTimeout.unref?.();
  });
  taskkill.on("close", (code, signal) => {
    settleHelperResult(code, signal);
  });
  return { outcome, completion };
}

/** 追加有界 taskkill 输出，避免异常 helper 持续输出占用内存。 */
function appendBoundedOutput(chunks: Buffer[], currentBytes: number, chunk: Buffer): number {
  const remaining = Math.max(0, 4_096 - currentBytes);
  if (remaining === 0) return currentBytes;
  const captured = chunk.subarray(0, remaining);
  chunks.push(captured);
  return currentBytes + captured.length;
}

/** 优先读取 stderr，并截断为可检索的单行终止上下文。 */
function readTerminationOutput(stderr: Buffer[], stdout: Buffer[]): string {
  return Buffer.concat(stderr.length > 0 ? stderr : stdout).toString("utf8").trim().slice(0, 500);
}

const TASKKILL_ALREADY_EXITED_REASON_RE = /There is no running instance of the task|没有(?:该|此)任务的?(?:运行)?实例(?:运行)?/iu;

/**
 * 校验 taskkill /T /F 的失败输出是否全部是「进程已不存在」的非根进程错误。
 * 全部匹配时返回失败项 PID 供存活复核；包含根进程或其他失败原因时返回 null。
 */
function parseAlreadyExitedTaskkillFailure(input: { rootPid: number; output: string }): number[] | null {
  const blocks = input.output.split(/(?=(?:ERROR:|错误[:：]))/u).map(block => block.trim()).filter(Boolean);
  if (!blocks.length) return null;
  const failedPids: number[] = [];
  for (const block of blocks) {
    if (!TASKKILL_ALREADY_EXITED_REASON_RE.test(block)) return null;
    const match = /PID\s*(\d+)/iu.exec(block);
    const failedPid = Number(match?.[1] ?? 0);
    if (!Number.isSafeInteger(failedPid) || failedPid <= 0 || failedPid === input.rootPid) return null;
    failedPids.push(failedPid);
  }
  return failedPids.length ? failedPids : null;
}

/** 将可配置超时规范化为正整数毫秒。 */
function normalizePositiveTimeout(value: number | undefined, fallback: number): number {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 超时后停止 taskkill 包装进程；错误作为终止失败上下文返回。 */
function tryStopTaskkill(taskkill: ReturnType<typeof spawn>): string | null {
  try {
    return taskkill.kill() ? null : "taskkill.kill() returned false";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** 判断原始 child 是否已经由操作系统结算，禁止对旧 PID 再执行 taskkill。 */
function childHasExited(child: ChildProcessWithoutNullStreams): boolean {
  return processHasExited(child);
}

/** 判断任意 ChildProcess 是否已经由操作系统结算。 */
function processHasExited(child: Pick<ReturnType<typeof spawn>, "exitCode" | "signalCode">): boolean {
  return child.exitCode != null || child.signalCode != null;
}

/** 检查 PID 是否仍存在；权限错误按存活处理。 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return String((error as NodeJS.ErrnoException)?.code ?? "") !== "ESRCH";
  }
}

/** 为恢复请求生成不抛异常的参数键；异常参数只会失去去重，不影响 RPC 本身。 */
function safeStableJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function extractThreadId(msg: CodexAppServerMessage): string | null {
  const params = (msg.params ?? null) as Record<string, unknown> | null;
  if (!params) return null;
  const direct = String((params as any).threadId ?? (params as any).thread_id ?? "").trim();
  if (direct) return direct;
  const turn = (params as any).turn as Record<string, unknown> | null;
  const fromTurn = turn ? String((turn as any).threadId ?? (turn as any).thread_id ?? "").trim() : "";
  if (fromTurn) return fromTurn;
  const fromThread = (params as any).thread as Record<string, unknown> | null;
  const nested = fromThread ? String((fromThread as any).id ?? "").trim() : "";
  return nested || null;
}

type CodexAppServerRuntimeError = Error & {
  stream?: "stdout" | "stderr";
  phase?: string;
  code: CodexAppServerFaultCode;
  method?: string;
  requestId?: string | number;
  processGeneration?: number;
  processTreeHelperExited?: boolean;
  processExit?: { exitCode: number | null; signal: NodeJS.Signals | null; processGeneration: number; pid?: number };
  requestOutcomeUnknown?: boolean;
  lateSettlement?: Promise<CodexAppServerLateSettlement>;
  releaseLateSettlement?: () => void;
  terminationKind: "error";
};

type CodexAppServerRpcError = Error & {
  rpcError: true;
  method: string;
  requestId: number;
  terminationKind: "error";
};

/** 判断 stderr 是否代表 app-server 已不可继续服务。 */
export function isFatalCodexAppServerStderrLine(line: string): boolean {
  const normalized = String(line ?? "").trim().toLowerCase();
  if (!normalized) return false;
  if (/memory allocation of \d+ bytes failed/.test(normalized)) return true;
  if (normalized.includes("fatal runtime error")) return true;
  if (normalized.includes("panicked at")) return true;
  return false;
}

/** 构造可序列化到 turn.error 的 app-server 运行时错误。 */
function createCodexAppServerError(
  code: CodexAppServerFaultCode,
  message: string,
  method?: string,
  context?: {
    requestId?: string | number;
    processGeneration?: number;
    processExit?: CodexAppServerRuntimeError["processExit"];
    cause?: unknown;
    stream?: "stdout" | "stderr";
    phase?: string;
  },
): CodexAppServerRuntimeError {
  const error = new Error(message) as CodexAppServerRuntimeError;
  if (context && Object.hasOwn(context, "cause")) Object.defineProperty(error, "cause", { value: context.cause, configurable: true });
  error.code = code;
  error.terminationKind = "error";
  if (method) error.method = method;
  if (context?.requestId != null) error.requestId = context.requestId;
  if (context?.processGeneration != null) error.processGeneration = context.processGeneration;
  if (context?.processExit) error.processExit = { ...context.processExit };
  if (context?.stream) error.stream = context.stream;
  if (context?.phase) error.phase = context.phase;
  return error;
}

/** 标记 provider 返回的 JSON-RPC error，避免与 transport/process fault 混淆。 */
function createCodexAppServerRpcError(payload: unknown, method: string, requestId: number): CodexAppServerRpcError {
  const message = String((payload as any)?.message ?? payload);
  return Object.assign(new Error(message), {
    rpcError: true as const,
    method,
    requestId,
    terminationKind: "error" as const,
  });
}

/** 克隆错误，避免同一个 Error 实例被多处异步链路共享修改。 */
function cloneCodexAppServerError(error: CodexAppServerRuntimeError): CodexAppServerRuntimeError {
  const cloned = createCodexAppServerError(error.code, error.message, error.method, {
    requestId: error.requestId,
    processGeneration: error.processGeneration,
    processExit: error.processExit,
    cause: error.cause,
    stream: error.stream,
    phase: error.phase,
  });
  if (error.requestOutcomeUnknown) cloned.requestOutcomeUnknown = true;
  return cloned;
}

/** 转为 app-server message，使 thread session 走统一 provider error 映射。 */
function buildCodexAppServerFaultMessage(error: CodexAppServerRuntimeError): CodexAppServerMessage {
  return {
    method: "error",
    params: {
      error: {
        message: error.message,
        code: error.code,
        requestId: error.requestId ?? null,
        processGeneration: error.processGeneration ?? null,
        ...(error.processExit ? { processExit: { ...error.processExit } } : {}),
      },
    },
  };
}

