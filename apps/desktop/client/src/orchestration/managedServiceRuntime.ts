import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync, realpathSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { MANUAL_TURN_INTERRUPT_CODE, type ExecutableToolDescriptor, type ManagedServiceSnapshot, type OrchestrationId, type ThreadId, type TurnId, type WorkspaceId } from "@codeflowai/shared";
import { terminateCliProcessTree } from "../app/handlers/engineHandlers.js";
import type { OrdinaryTurnExecutionScope } from "../app/ordinaryTurnExecution.js";
import type { ClientDb } from "../db/clientDb.js";
import { logger } from "../logger.js";
import { buildClientChildProcessEnv } from "../runtime/clientProcessEnv.js";
import { redactClientStartupText } from "../startup/clientStartupStatus.js";
import { mergeManagedServiceEnv, parseManagedCmdInvocation, resolveManagedServiceCommand } from "./managedServiceCommand.js";
import { allowedExecutionWorkspaceRoots } from "./executionWorkspaceRoots.js";

const MANAGED_SERVICE_TOOLSET_ID = "__runtime_managed_service__";
export const MANAGED_SERVICE_TOOL_ID = "runtime.manageBackgroundService";
const MAX_READINESS_BUFFER_CHARS = 4_000;
const TERMINAL_RECORD_TTL_MS = 24 * 60 * 60_000;
const MAX_TERMINAL_RECORDS_PER_THREAD = 20;
const MAX_TERMINAL_RECORDS_GLOBAL = 200;
const FAILURE_LOG_FAILED = "MANAGED_SERVICE_FAILURE_LOG_FAILED";
const TASK_PROGRESS_INTERVAL_MS = 60_000;
const TASK_OUTPUT_CLOSE_TIMEOUT_MS = 5000;

/** 只检查本运行时创建的失败外壳，不读取业务 cause 的属性。 */
function isDiagnosticFailure(error: unknown): boolean {
  return error instanceof Error && Object.getOwnPropertyDescriptor(error, "code")?.value === FAILURE_LOG_FAILED;
}

type ManagedServiceRecord = {
  workspaceId: WorkspaceId;
  instanceId: OrchestrationId | null;
  threadId: ThreadId;
  serviceId: string;
  fingerprint: string;
  command: string;
  args: string[];
  workingDirectory: string;
  env: Record<string, string>;
  startupTimeoutMs: number;
  ready: ReadyConfig;
  status: ManagedServiceSnapshot["status"];
  pid: number | null;
  startedAt: number;
  readyAt: number | null;
  exitedAt: number | null;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  readySummary: string | null;
  readinessStdoutTail: string;
  readinessStderrTail: string;
  failureOutput?: { stdout: string; stderr: string };
  logFile?: string;
  logFd?: number;
  startPromise: Promise<void> | null;
  stopPromise: Promise<void> | null;
  processFailure: Error | null;
  startupFailure?: { publicDetails: NonNullable<ManagedServiceSnapshot["startupFailure"]>; error: Error };
  archivedFromServiceId?: string;
  child: ReturnType<typeof spawn> | null;
  stopRequested: boolean;
  stopReason?: string;
  stopDispatch?: AbortController;
  stopDispatchPromise?: Promise<void>;
  stopCancellation?: Error;
  databaseWork: Promise<void> | null;
  startingTurnId?: TurnId;
  ownedProcessTree: boolean;
  task?: {
    progress: NonNullable<ManagedServiceSnapshot["progress"]>;
    done: Promise<void>;
    finish: () => void;
    waitForExit?: boolean;
    timer?: ReturnType<typeof setInterval>;
    closeTimer?: ReturnType<typeof setTimeout>;
    consumed?: boolean;
    onProgress?: (snapshot: ManagedServiceSnapshot) => void;
    flushTerminalProgress?: () => Promise<void>;
  };
};

export type ManagedServiceTurnContext = {
  turnId: TurnId;
  waitForExit?: boolean;
  assertCurrent?: () => void;
  onProgress?: (snapshot: ManagedServiceSnapshot) => void;
  flushTerminalProgress?: () => Promise<void>;
};

/** 仅供 Client 回合收尾读取停止原因和进程诊断。 */
export type ManagedTurnTaskResult = ManagedServiceSnapshot & {
  stopReason?: string;
  logFile?: string;
  failureOutput?: ManagedServiceRecord["failureOutput"];
};
export type FatalManagedTurnTaskFailureCode = "MANAGED_TURN_TASK_FAILED" | "MANAGED_TURN_TASK_EXIT_UNCONFIRMED"
  | "MANAGED_TASK_LOG_WRITE_FAILED" | "MANAGED_TASK_LOG_CLOSE_FAILED";
export type ManagedTaskPreflightFailureCode = "MANAGED_TASK_OUTPUT_REDIRECTED" | "MANAGED_TASK_LOG_OPEN_FAILED" | "MANAGED_TASK_BACKGROUND_OPERATOR";
export const MANAGED_TURN_TASK_NONZERO_EXIT = "MANAGED_TURN_TASK_NONZERO_EXIT";

/** 这类失败发生在创建进程前，可以修正原任务后再执行。 */
export function isManagedTaskPreflightFailure(code: unknown): code is ManagedTaskPreflightFailureCode {
  return code === "MANAGED_TASK_OUTPUT_REDIRECTED" || code === "MANAGED_TASK_LOG_OPEN_FAILED" || code === "MANAGED_TASK_BACKGROUND_OPERATOR";
}

/** 仅识别已经取得退出码的普通非零退出。 */
export function isManagedTurnTaskNonzeroExit(task: Pick<ManagedTurnTaskResult, "status" | "exitCode">): boolean {
  return task.status === "exited" && task.exitCode !== null && task.exitCode !== 0;
}

/** 区分已确认的命令失败与须中止回合的终态。 */
export function managedTurnTaskExitFailure(task: ManagedTurnTaskResult) {
  if (task.status === "exited" && task.exitCode === 0) return undefined;
  const reason = task.status === "stopped" ? "已停止"
    : task.exitCode != null ? "退出码 " + task.exitCode : task.exitSignal ?? "未确认退出";
  return Object.assign(new Error("后台任务「" + redactClientStartupText(task.serviceId) + "」" + reason), {
    code: isManagedTurnTaskNonzeroExit(task) ? MANAGED_TURN_TASK_NONZERO_EXIT : "MANAGED_TURN_TASK_FAILED",
    serviceId: task.serviceId, exitCode: task.exitCode, logFile: task.logFile, ...task.failureOutput,
  });
}

/** 等待输出和终态收尾后才允许诊断或重开同名任务。 */
function hasSettledNonzeroTaskExit(record: ManagedServiceRecord): boolean {
  return record.task?.waitForExit === true && isManagedTurnTaskNonzeroExit(record)
    && !record.child && !record.processFailure && !record.databaseWork && !record.stopPromise && !record.stopCancellation;
}

/** 只有无法确认任务安全收尾的错误或停止终态会主动中断本轮。 */
export function isFatalManagedTurnTaskFailure(code?: string | null): code is FatalManagedTurnTaskFailureCode {
  return code === "MANAGED_TURN_TASK_FAILED" || code === "MANAGED_TURN_TASK_EXIT_UNCONFIRMED"
    || code === "MANAGED_TASK_LOG_WRITE_FAILED" || code === "MANAGED_TASK_LOG_CLOSE_FAILED";
}

type ReadyConfig =
  | { kind: "url"; url: string }
  | { kind: "port"; port: number; host: string }
  | { kind: "stdout"; pattern: string }
  | { kind: "delay"; delayMs: number };

type EnsureInput = {
  action: "ensure";
  serviceId: string;
  command: string;
  args: string[];
  workingDirectory: string;
  env: Record<string, string>;
  startupTimeoutMs: number;
  reuseExisting: boolean;
  logFile?: string;
  ready: ReadyConfig;
};

type StatusInput = {
  action: "status";
  serviceId: string;
};

type StopInput = {
  action: "stop";
  serviceId: string;
};

type ToolInput = EnsureInput | StatusInput | StopInput;

type ManagedServiceChangeReason =
  | "starting"
  | "ready"
  | "exited"
  | "stopped"
  | "startup-failed"
  | "reconfigured"
  | "instance-disposed"
  | "spawn-error"
  | "process-exit";

type ManagedServiceRuntimeOptions = {
  db: Pick<ClientDb, "threads" | "orchInstances" | "workspaces" | "writeWorkspaceLog">;
  withLegacyDatabase?: <T>(requestId: string, operation: () => T) => Promise<T>;
  onChanged?: (event: {
    instanceId: OrchestrationId | null;
    threadId: ThreadId;
    serviceId: string;
    status: ManagedServiceSnapshot["status"];
    reason: ManagedServiceChangeReason;
  }) => void;
};

export class ManagedServiceRuntime {
  private readonly servicesByThread = new Map<ThreadId, Map<string, ManagedServiceRecord>>();
  private readonly threadIdsByInstance = new Map<OrchestrationId, Set<ThreadId>>();
  private readonly desktopQuit = new AbortController();
  private turnTaskAdmissionClosed = false;

  constructor(private readonly options: ManagedServiceRuntimeOptions) {}

  /** 查询及诊断在同步短段内执行，进程存活和停止不占数据库许可。 */
  private async withDatabase<T>(requestId: string, operation: () => T): Promise<T> {
    return this.options.withLegacyDatabase ? this.options.withLegacyDatabase(requestId, operation) : operation();
  }

  /** 进程事件不能 await；尾链保留失败，由该 record 的公开操作显式交付。 */
  private scheduleDatabaseWork(record: ManagedServiceRecord, operation: () => void): void {
    const run = () => this.withDatabase(`managed-service:${record.threadId}:${record.serviceId}`, operation).catch(async error => {
      let failure = error;
      try {
        await this.withDatabase(`managed-service-database:${record.threadId}:${record.serviceId}`, () =>
          this.logProcessFailure(record, error, `managed-service-database:${record.threadId}:${record.serviceId}`, "database-callback"));
      } catch (diagnostic) { failure = diagnostic; }
      throw failure;
    });
    this.appendDatabaseWork(record, run);
  }

  /** 让数据库通知和终态持久化共用同一条收尾链，异步排空本身不持数据库许可。 */
  private appendDatabaseWork(record: ManagedServiceRecord, operation: () => Promise<void>): void {
    const pending = record.databaseWork ? record.databaseWork.then(operation) : operation();
    record.databaseWork = pending;
    void pending.then(() => {
      if (record.databaseWork === pending) record.databaseWork = null;
    }, error => {
      record.processFailure = error instanceof Error ? error : new Error("MANAGED_SERVICE_DATABASE_FAILED", { cause: error });
    });
  }

  /** 正常结果必须先交付已接收的生命周期数据库操作和错误。 */
  private async drainDatabaseWork(record: ManagedServiceRecord): Promise<void> {
    while (record.databaseWork) await record.databaseWork;
  }

  buildBuiltinTools(): ExecutableToolDescriptor[] {
    return [{
      toolsetId: MANAGED_SERVICE_TOOLSET_ID as any,
      toolsetName: "内建进程",
      toolId: MANAGED_SERVICE_TOOL_ID as any,
      name: "管理进程",
      alias: null,
      description: "按 serviceId 启动、复用、查询或停止当前聊天窗口级的本地长驻进程。适用于 mock server、dev server、watcher、端口监听等需要持续存活的进程。",
      runtime: "builtin",
      usageGuidance: "如果某个持续存活的本地进程需要被页面里的“进程”区统一查看、停止、跨刷新保留，优先用这个工具；如果只是当前回合内部的临时后台终端，不要求纳入页面统一管理，也可以继续使用引擎原生 Bash/commandExecution。",
      invocationHint: [
        "最常见是 ensure：",
        "{",
        '  "action": "ensure",',
        '  "serviceId": "mock-wechat",',
        '  "command": "node",',
        '  "args": ["codeflow-docs/.../mock-wechat-server.mjs"],',
        '  "env": { "MOCK_WECHAT_PORT": "40411" },',
        '  "ready": { "url": "http://127.0.0.1:40411/admin/orders" }',
        "}",
        "查询状态用 action=status。action=stop 返回强制停止是否已派发，进程退出状态由后续状态查询读取。",
      ].join("\n"),
      code: "",
      inputSchema: JSON.stringify({
        type: "object",
        required: ["action", "serviceId"],
        properties: {
          action: { type: "string" },
          serviceId: { type: "string" },
          command: { type: "string" },
          args: {
            type: "array",
            items: { type: "string" },
          },
          workingDirectory: { type: "string" },
          logFile: { type: "string", description: "有限任务可选，工作区内的新日志文件。标准输出和标准错误同时用于进度。" },
          startupTimeoutMs: { type: "number" },
          reuseExisting: { type: "boolean" },
          env: { type: "object" },
          ready: {
            type: "object",
            properties: {
              url: { type: "string" },
              port: { type: "number" },
              host: { type: "string" },
              stdoutPattern: { type: "string" },
              delayMs: { type: "number" },
            },
          },
        },
      }),
      outputSchema: JSON.stringify({
        type: "object",
        required: ["action", "serviceId", "status"],
        properties: {
          action: { type: "string" },
          serviceId: { type: "string" },
          status: { type: "string" },
        },
      }),
      timeoutMs: null,
      workingDirectory: null,
      permissions: { requiresWrite: false },
      envPolicy: null,
      required: false,
    }];
  }

  /** 新启动核持久归属与注册根，已有资源的状态和清理由原 record 承接。 */
  async executeBuiltinTool(
    tool: ExecutableToolDescriptor,
    input: unknown,
    ctx: { workspacePath: string; threadId: ThreadId; instanceId: OrchestrationId | null } & Partial<ManagedServiceTurnContext>,
  ): Promise<unknown> {
    if (String(tool.toolId ?? "") !== MANAGED_SERVICE_TOOL_ID) {
      throw new Error(`未知进程工具：${tool.toolId}`);
    }
    const parsed = this.parseInput(input, ctx.workspacePath);
    if (parsed.action === "status") {
      const record = this.servicesByThread.get(ctx.threadId)?.get(parsed.serviceId);
      if (record) await this.drainDatabaseWork(record);
      return this.describeService(ctx.threadId, parsed.serviceId, "status");
    }
    if (parsed.action === "stop") {
      ctx.assertCurrent?.();
      return this.stopService(ctx.threadId, parsed.serviceId, "manual-stop", `managed-service-stop:${randomUUID()}`);
    }
    const { thread, instance, workspace } = await this.withDatabase(`managed-service-scope:${ctx.threadId}`, () => {
      const thread = this.options.db.threads.get(ctx.threadId);
      const instance = ctx.instanceId ? this.options.db.orchInstances.get(ctx.instanceId) : null;
      const workspace = thread ? this.options.db.workspaces.get(thread.workspaceId) : null;
      return { thread, instance, workspace };
    });
    const allowedRoots = workspace ? allowedExecutionWorkspaceRoots(workspace.path, instance?.runtimeConfig?.worktree) : [];
    if (!thread || !workspace || (ctx.instanceId && (!instance || instance.workspaceId !== thread.workspaceId))
      || !allowedRoots.some(root => path.resolve(root) === path.resolve(ctx.workspacePath))) {
      throw Object.assign(new Error("MANAGED_SERVICE_SCOPE_INVALID"), { code: "MANAGED_SERVICE_SCOPE_INVALID", threadId: ctx.threadId, instanceId: ctx.instanceId });
    }
    const turn = ctx.turnId ? { ...ctx, turnId: ctx.turnId } : undefined;
    return this.ensureService(thread.workspaceId, ctx.threadId, ctx.instanceId, parsed, turn, asRecord(input).ready != null, ctx.workspacePath);
  }

  /** 等待进程收尾并交付终态和停止原因；回收或诊断失败继续向上传递。 */
  async waitForTurnTasks(threadId: ThreadId, turnId: TurnId, options?: { cleanup: boolean }): Promise<ManagedTurnTaskResult[]> {
    const records = [...(this.servicesByThread.get(threadId)?.values() ?? [])]
      .filter(record => record.task?.progress.turnId === turnId);
    const results = await Promise.allSettled(records.map(record => this.waitForTask(record, options?.cleanup)));
    for (const record of records) record.task!.consumed = true;
    this.pruneTerminalRecords(threadId);
    const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "MANAGED_TURN_TASKS_FAILED");
    return results.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : []);
  }

  /** 等待同一进程的退出、停止与诊断收尾。 */
  private async waitForTask(record: ManagedServiceRecord, cleanup = false): Promise<ManagedTurnTaskResult | null> {
    await record.task!.done;
    if (record.stopPromise) await this.waitForStopOrQuit(record.stopPromise, record);
    if (record.stopCancellation) {
      if (cleanup) return null;
      throw record.stopCancellation;
    }
    const startup = record.startupFailure && record.startPromise
      ? (await Promise.allSettled([record.startPromise]))[0] : undefined;
    await this.drainDatabaseWork(record);
    if (startup?.status === "rejected" && !this.isSettledStartupRejection(record, startup.reason)) throw startup.reason;
    if (cleanup && this.hasSettledStartupFailure(record)) return null;
    if (record.processFailure) throw record.processFailure;
    return { ...this.toManagedServiceSnapshot(record), stopReason: record.stopReason, logFile: record.logFile, failureOutput: record.failureOutput };
  }

  /** 有限任务将实际退出交给本次工具调用，常驻服务只交付就绪。 */
  private async finishEnsure(record: ManagedServiceRecord, reused: boolean, waitForExit?: boolean) {
    if (!waitForExit || !record.task) return this.describeService(record.threadId, record.serviceId, "ensure", reused);
    await this.waitForSuccessfulTask(record);
    return this.buildServiceSnapshot(record, "ensure", reused);
  }

  /** 等待真实退出和收尾，失败连同退出信息交回当前调用。 */
  private async waitForSuccessfulTask(record: ManagedServiceRecord): Promise<void> {
    const task = (await this.waitForTask(record).catch(error => { throw this.taskFinishingFailure(record, error); }))!;
    const failure = managedTurnTaskExitFailure(task);
    if (failure) throw failure;
  }

  /** 已启动的有限任务遇到收尾异常时中止引擎，保留原始错误供当前回合核对。 */
  private taskFinishingFailure(record: ManagedServiceRecord, error: unknown): unknown {
    const code = error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
    if (!record.task?.waitForExit || record.readyAt === null || error === record.stopCancellation || isFatalManagedTurnTaskFailure(code)) return error;
    const detail = error instanceof Error ? redactClientStartupText(error.message).slice(0, 240) : "未取得完整任务结果";
    return Object.assign(new Error("后台任务「" + redactClientStartupText(record.serviceId) + "」收尾失败：" + detail, { cause: error }), {
      code: "MANAGED_TURN_TASK_FAILED", serviceId: record.serviceId,
    });
  }

  /** 只停止本轮仍存活或在收尾的任务，旧回合的停止不会命中新运行。 */
  async stopTurnTasks(threadId: ThreadId, turnId: TurnId): Promise<boolean> {
    const records = [...(this.servicesByThread.get(threadId)?.values() ?? [])]
      .filter(record => this.hasTurnProcess(record, turnId));
    const results = await Promise.allSettled(records.map(record => this.releaseProcess(record, "turn-interrupt")));
    const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, "MANAGED_TURN_TASK_INTERRUPT_FAILED");
    return records.length > 0;
  }

  /** 中断入口只处理仍由此回合持有的进程。 */
  hasLiveTurnTasks(threadId: ThreadId, turnId: TurnId): boolean {
    return [...(this.servicesByThread.get(threadId)?.values() ?? [])]
      .some(record => this.hasTurnProcess(record, turnId));
  }

  /** 有限任务、未就绪服务和停止收尾中的任务属于当前回合，已交付服务可独立运行。 */
  private hasTurnProcess(record: ManagedServiceRecord, turnId?: TurnId): boolean {
    if (this.desktopQuit.signal.aborted || record.stopDispatch?.signal.aborted) return false;
    const owner = record.task?.progress.turnId ?? record.startingTurnId;
    const starting = record.status === "starting" && record.startPromise;
    const stopping = record.task && record.stopPromise;
    return Boolean((record.child || starting || stopping) && owner && (turnId === undefined || owner === turnId));
  }

  /** 先停止在途任务，让等待退出的普通回合可以完成停机收尾。 */
  async stopAllTurnTasks(): Promise<void> {
    this.turnTaskAdmissionClosed = true;
    const records = [...this.servicesByThread.values()].flatMap(bucket => [...bucket.values()]);
    const results = await Promise.allSettled(records.filter(record => this.hasTurnProcess(record))
      .map(async record => {
        try { await this.releaseProcess(record, "client-shutdown"); }
        catch (failure) {
          record.processFailure = failure instanceof Error ? failure : new Error("MANAGED_TURN_TASK_SHUTDOWN_FAILED", { cause: failure });
          record.task?.finish();
          throw failure;
        }
      }));
    const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, "MANAGED_TURN_TASK_SHUTDOWN_FAILED");
  }

  /** 普通退出仅派发强制停止。任务以取消结束等待，进程状态仍由真实退出事件决定。 */
  requestDesktopQuitStops(requestId: string, cancelTurn?: (scope: OrdinaryTurnExecutionScope) => Error | null): void {
    if (this.desktopQuit.signal.aborted) return;
    this.turnTaskAdmissionClosed = true;
    this.desktopQuit.abort(Object.assign(new Error("桌面退出已取消托管任务"), {
      code: MANUAL_TURN_INTERRUPT_CODE, terminationKind: "manual_interrupt",
    }));
    for (const bucket of this.servicesByThread.values()) {
      for (const record of bucket.values()) {
        const child = record.child;
        if (!child && !record.stopPromise && !record.startPromise) continue;
        const turnId = record.task?.progress.turnId ?? record.startingTurnId;
        record.stopCancellation = (turnId ? cancelTurn?.({ workspaceId: record.workspaceId, threadId: record.threadId, turnId }) : null)
          ?? this.desktopQuit.signal.reason;
        record.stopRequested = true;
        record.stopReason = "desktop-quit";
        if (record.task) {
          clearInterval(record.task.timer);
          clearTimeout(record.task.closeTimer);
          record.task.onProgress = undefined;
          record.task.finish();
        }
        if (!child || !this.isAlive(record)) continue;
        const pid = child.pid;
        /** 仅记录停止请求的派发失败。退出时允许进程可能残留，桌面可从日志追查。 */
        const reportFailure = (error: Error) => logger.error("managed-services", "desktop quit process stop dispatch failed", {
          code: "MANAGED_SERVICE_QUIT_DISPATCH_FAILED", requestId, workspaceId: record.workspaceId,
          threadId: record.threadId, serviceId: record.serviceId, pid: pid ?? null,
          rootCause: redactClientStartupText(error.message),
        });
        try {
          this.sendForcedStop(record, child)?.once("error", reportFailure);
        } catch (error) {
          if (error instanceof Error) reportFailure(error);
          else reportFailure(new Error("停止请求派发失败", { cause: error }));
        }
      }
    }
  }

  /** 升级只派发强制停止，原回合可继续保存取消终态。 */
  async requestUpdateStops(requestId: string, signal: AbortSignal, cancelTurn: (scope: OrdinaryTurnExecutionScope) => Error | null): Promise<void> {
    for (const bucket of this.servicesByThread.values()) {
      for (const record of bucket.values()) {
        signal.throwIfAborted();
        if (record.child || record.startPromise || record.stopPromise) {
          await this.dispatchStop(record, requestId, "desktop-update", signal, cancelTurn);
        }
      }
    }
  }

  /** 向已持有的进程或进程树发出强制停止。Windows 辅助程序可独立于 Client 退出。 */
  private sendForcedStop(record: ManagedServiceRecord, child: ReturnType<typeof spawn>): ReturnType<typeof spawn> | undefined {
    const pid = child.pid;
    if (record.ownedProcessTree && pid && process.platform === "win32") {
      const helper = spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"], { detached: true, stdio: "ignore", windowsHide: true });
      helper.unref();
      return helper;
    }
    const accepted = record.ownedProcessTree && pid ? process.kill(-pid, "SIGKILL") : child.kill("SIGKILL");
    if (!accepted) throw new Error("进程未接受停止信号");
  }

  /** 只等 Windows 辅助程序启动。请求已派发后，进程终态仍由退出事件交付。 */
  private async dispatchStop(record: ManagedServiceRecord, requestId: string, reason: "manual-stop" | "desktop-update",
    signal?: AbortSignal, cancelTurn?: (scope: OrdinaryTurnExecutionScope) => Error | null): Promise<void> {
    this.desktopQuit.signal.throwIfAborted();
    if (record.startPromise && !record.pid) await record.startPromise;
    this.desktopQuit.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (reason === "manual-stop" && record.stopDispatch?.signal.aborted) return;
    const child = record.child;
    if (!child && !record.stopPromise) return;
    if (child && !record.stopDispatch?.signal.aborted && (this.isAlive(record) || record.task?.waitForExit)) {
      const previousStopRequested = record.stopRequested, previousReason = record.stopReason;
      record.stopRequested = true;
      record.stopReason = reason;
      const dispatch = record.stopDispatchPromise ??= Promise.resolve().then(async () => {
        this.desktopQuit.signal.throwIfAborted();
        signal?.throwIfAborted();
        if (record.child !== child) return;
        if (!this.isAlive(record)) {
          if (record.task?.waitForExit) throw new Error("根进程已退出，无法确认剩余进程归属或派发停止");
          return;
        }
        const helper = this.sendForcedStop(record, child);
        if (helper) await once(helper, "spawn");
      });
      try {
        await dispatch;
      } catch (cause) {
        if (this.desktopQuit.signal.aborted && cause === this.desktopQuit.signal.reason) throw cause;
        if (record.stopDispatchPromise === dispatch && record.child === child) {
          record.stopRequested = previousStopRequested;
          record.stopReason = previousReason;
        }
        if (signal?.aborted && cause === signal.reason) throw cause;
        const failure = Object.assign(new Error("无法发出托管进程强制停止请求", { cause }), { code: "MANAGED_SERVICE_STOP_DISPATCH_FAILED" });
        await this.withDatabase(requestId, () => this.logProcessFailure(record, failure, requestId, reason, child.pid ?? null));
        throw failure;
      } finally {
        if (record.stopDispatchPromise === dispatch) record.stopDispatchPromise = undefined;
      }
    }
    if (!record.child && record.exitedAt != null) return;
    const turnId = record.task?.progress.turnId ?? record.startingTurnId;
    if (reason === "desktop-update" && turnId && !signal?.aborted) {
      record.stopCancellation ??= cancelTurn?.({ workspaceId: record.workspaceId, threadId: record.threadId, turnId })
        ?? Object.assign(new Error("桌面升级已取消托管任务"), { code: MANUAL_TURN_INTERRUPT_CODE, terminationKind: "manual_interrupt" });
    }
    (record.stopDispatch ??= new AbortController()).abort();
    const task = record.task;
    if (task) {
      clearInterval(task.timer);
      clearTimeout(task.closeTimer);
      if (reason === "manual-stop" && task.waitForExit && record.child) {
        task.closeTimer = setTimeout(() => this.failUnconfirmedTaskExit(record, "已请求停止，但无法确认任务实际退出。"), TASK_OUTPUT_CLOSE_TIMEOUT_MS);
        task.closeTimer.unref();
      } else {
        task.onProgress = undefined;
        task.finish();
      }
    }
    signal?.throwIfAborted();
  }

  /** 允许接受派发结果的调用会解除原进程确认等待。 */
  private async waitForStopOrQuit(stopping: Promise<void>, record?: ManagedServiceRecord): Promise<void> {
    const signal = record
      ? AbortSignal.any([this.desktopQuit.signal, (record.stopDispatch ??= new AbortController()).signal])
      : this.desktopQuit.signal;
    await new Promise<void>((resolve, reject) => {
      const onQuit = () => resolve();
      const clean = () => signal.removeEventListener("abort", onQuit);
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", onQuit, { once: true });
      void stopping.then(() => { clean(); resolve(); }, error => { clean(); reject(error); });
    });
  }

  /** 顺序释放实例服务，首个失败保留归属和其余服务供显式重试。 */
  async disposeInstanceServices(instanceId: OrchestrationId): Promise<void> {
    const threadIds = [...(this.threadIdsByInstance.get(instanceId) ?? new Set<ThreadId>())];
    for (const threadId of threadIds) {
      const bucket = this.servicesByThread.get(threadId);
      if (!bucket?.size) continue;
      const records = [...bucket.values()];
      for (const record of records) {
        await this.releaseProcess(record, "instance-disposed");
      }
      const current = this.servicesByThread.get(threadId);
      if (![...(current?.values() ?? [])].some(record => record.instanceId === instanceId && (this.isAlive(record) || record.startPromise || record.stopPromise))) {
        this.threadIdsByInstance.get(instanceId)?.delete(threadId);
      }
    }
    if (!this.threadIdsByInstance.get(instanceId)?.size) this.threadIdsByInstance.delete(instanceId);
  }

  /** 收齐进程与启动尾链，复用已含停止诊断的最终对象，全部成功才删记录。 */
  async disposeThreadServices(threadId: ThreadId, reason = "thread-disposed"): Promise<void> {
    this.desktopQuit.signal.throwIfAborted();
    const bucket = this.servicesByThread.get(threadId);
    if (!bucket?.size) {
      this.forgetThreadOwner(threadId);
      return;
    }
    const records = [...bucket.values()];
    for (const record of records) {
      const starting = record.startPromise;
      const stopping = this.releaseProcess(record, reason);
      const results = await Promise.allSettled(starting ? [starting, stopping] : [stopping]);
      const startupResult = starting ? results[0] : undefined, stopResult = results[starting ? 1 : 0];
      if (startupResult?.status === "rejected" && stopResult?.status === "rejected"
        && startupResult.reason === record.processFailure && isDiagnosticFailure(record.processFailure)) {
        const final = record.processFailure!, errors = Object.getOwnPropertyDescriptor(final, "errors")?.value;
        if (Object.getOwnPropertyDescriptor(final, "message")?.value === "MANAGED_SERVICE_STARTUP_CLEANUP_FAILED"
          && Array.isArray(errors) && Object.getOwnPropertyDescriptor(errors, "1")?.value === stopResult.reason) throw final;
      }
      const failures: unknown[] = [];
      for (const result of results) {
        if (result.status !== "rejected") continue;
        if (result === startupResult && stopResult?.status === "fulfilled" && this.isSettledStartupRejection(record, result.reason)) continue;
        if (!failures.some(error => Object.is(error, result.reason))) failures.push(result.reason);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "MANAGED_SERVICE_THREAD_DISPOSAL_FAILED", { cause: failures[0] });
    }
    const current = this.servicesByThread.get(threadId);
    for (const record of records) if (current?.get(record.serviceId) === record) current.delete(record.serviceId);
    if (!current?.size) {
      this.servicesByThread.delete(threadId);
      this.forgetThreadOwner(threadId);
    }
  }

  /** 关闭按已持有记录释放全部线程；各线程独立收口，失败保留原对象与记录。 */
  async disposeAllServices(reason = "client-shutdown"): Promise<void> {
    this.desktopQuit.signal.throwIfAborted();
    const results = await Promise.allSettled([...this.servicesByThread.keys()].map(threadId => this.disposeThreadServices(threadId, reason)));
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "MANAGED_SERVICES_DISPOSAL_FAILED", { cause: failures[0] });
  }

  /** 查询返回已确认的单项启动失败，列表仍显式交付未收口的运行和诊断异常。 */
  listThreadServices(threadId: ThreadId): ManagedServiceSnapshot[] {
    this.pruneTerminalRecords(threadId);
    const bucket = this.servicesByThread.get(threadId);
    if (!bucket?.size) return [];
    for (const record of bucket.values()) {
      if (record.processFailure && !this.hasSettledStartupFailure(record)) throw record.processFailure;
    }
    return [...bucket.values()]
      .map((record) => this.toManagedServiceSnapshot(record))
      .sort((left, right) => right.startedAt - left.startedAt || left.serviceId.localeCompare(right.serviceId));
  }

  /** 启动失败已收口且没有待回收进程，此失败只属于任务执行。 */
  private hasSettledStartupFailure(record: ManagedServiceRecord): boolean {
    return Boolean(record.startupFailure && !record.child && record.exitedAt !== null
      && record.processFailure === record.startupFailure.error);
  }

  /** 只排除本记录的原始启动错误，其他诊断仍沿释放入口传播。 */
  private isSettledStartupRejection(record: ManagedServiceRecord, reason: unknown): boolean {
    if (!this.hasSettledStartupFailure(record)) return false;
    const cause = Object.getOwnPropertyDescriptor(record.processFailure!, "cause")?.value;
    return reason === record.processFailure || cause !== undefined && reason === cause;
  }

  /** 已存在时返回受理结果，内部严格调用可继续等待退出。 */
  async stopThreadService(threadId: ThreadId, serviceId: string, requestId?: string): Promise<boolean> {
    const result = await this.stopService(threadId, serviceId, "manual-stop", requestId);
    return result.exists;
  }

  /** 解析进程操作及可选的有限任务日志路径。 */
  private parseInput(input: unknown, workspacePath: string): ToolInput {
    const record = asRecord(input);
    const actionRaw = String(record.action ?? "ensure").trim().toLowerCase();
    const serviceId = readNonEmptyString(record.serviceId, "serviceId");
    if (actionRaw === "status") return { action: "status", serviceId };
    if (actionRaw === "stop") return { action: "stop", serviceId };
    if (actionRaw !== "ensure") {
      throw new Error(`参数错误：action 只支持 ensure / status / stop，收到 ${actionRaw || "(empty)"}`);
    }

    const command = readNonEmptyString(record.command, "command");
    const args = readStringArray(record.args, "args");
    const workingDirectory = resolveWorkspaceDirectory(workspacePath, String(record.workingDirectory ?? "").trim());
    const env = readStringMap(record.env, "env");
    const startupTimeoutMs = clampNumber(record.startupTimeoutMs, 1_000, 10 * 60_000, 90_000);
    const reuseExisting = record.reuseExisting == null ? true : Boolean(record.reuseExisting);
    const ready = parseReadyConfig(record.ready, workingDirectory);
    return {
      action: "ensure",
      serviceId,
      command,
      args,
      workingDirectory,
      env,
      startupTimeoutMs,
      reuseExisting,
      logFile: record.logFile == null ? undefined : readNonEmptyString(record.logFile, "logFile"),
      ready,
    };
  }

  /** 启动和复用依赖原服务的启动、停止结果，不复用正在退出的进程。 */
  private async ensureService(workspaceId: WorkspaceId, threadId: ThreadId, instanceId: OrchestrationId | null, input: EnsureInput, turn: ManagedServiceTurnContext | undefined, hasReadyProbe: boolean, workspacePath: string): Promise<unknown> {
    const monitor = hasReadyProbe ? undefined : turn;
    if (input.logFile && !monitor) throw new Error("logFile 只支持有限任务");
    const fingerprint = createHash("sha256").update(stableJson({
      command: input.command,
      args: input.args,
      workingDirectory: input.workingDirectory,
      env: input.env,
      startupTimeoutMs: input.startupTimeoutMs,
      ready: input.ready,
      logFile: input.logFile,
    })).digest("hex");
    let bucket: Map<string, ManagedServiceRecord>;
    while (true) {
      this.desktopQuit.signal.throwIfAborted();
      bucket = this.getOrCreateBucket(threadId, instanceId);
      const existing = bucket.get(input.serviceId);
      if (existing?.startPromise) {
        await existing.startPromise.catch(error => { throw this.taskFinishingFailure(existing, error); });
        continue;
      }
      if (existing?.stopPromise) { await this.waitForStopOrQuit(existing.stopPromise); continue; }
      if (existing?.databaseWork) {
        await existing.databaseWork.catch(error => { throw this.taskFinishingFailure(existing, error); });
        continue;
      }
      if (existing?.processFailure && (isDiagnosticFailure(existing.processFailure) || this.isAlive(existing))) {
        throw this.taskFinishingFailure(existing, existing.processFailure);
      }
      if (turn && this.turnTaskAdmissionClosed) {
        throw Object.assign(new Error("Client 正在退出，后台任务未启动。"), { code: "MANAGED_TURN_TASK_ADMISSION_CLOSED" });
      }
      turn?.assertCurrent?.();
      if (turn?.waitForExit) {
        let pending: ManagedServiceRecord | undefined;
        for (const previous of bucket.values()) {
          if (previous.task?.progress.turnId !== turn.turnId) continue;
          // 已完成收尾的非零退出允许后续诊断，尚在运行的命令必须等待原结果。
          if (monitor && previous === existing && this.hasSettledStartupFailure(previous)) continue;
          if (hasSettledNonzeroTaskExit(previous)) continue;
          if (previous.processFailure) throw this.taskFinishingFailure(previous, previous.processFailure);
          if (previous.databaseWork || previous.stopPromise || previous.status === "starting" || previous.status === "ready") {
            if (previous !== existing) pending ??= previous;
            continue;
          }
          const failure = managedTurnTaskExitFailure(this.toManagedServiceSnapshot(previous));
          if (failure) throw failure;
        }
        if (pending) {
          await this.waitForSuccessfulTask(pending);
          continue;
        }
      }
      if (monitor && existing?.task?.progress.turnId === monitor.turnId) {
        if (hasSettledNonzeroTaskExit(existing)) {
          if (input.reuseExisting) return this.finishEnsure(existing, true, monitor.waitForExit);
          break;
        }
        if (existing.fingerprint === fingerprint) return this.finishEnsure(existing, true, monitor.waitForExit);
        // 已启动且未确认非零退出的任务不能以同一 ID 再次执行。
        if (!this.hasSettledStartupFailure(existing)) throw new Error("MANAGED_TURN_TASK_ID_CONFLICT");
        break;
      }
      if (existing?.task && !existing.task.consumed) throw new Error("MANAGED_TURN_TASK_ALREADY_RUNNING");
      if (existing?.task && existing.child) throw new Error("MANAGED_TURN_TASK_ALREADY_RUNNING");
      if (!existing || !this.isAlive(existing)) break;
      if (monitor || existing.task) throw new Error("MANAGED_TURN_TASK_ALREADY_RUNNING");
      if (!existing.stopRequested && input.reuseExisting && existing.fingerprint === fingerprint) {
        return this.describeService(threadId, input.serviceId, "ensure", true);
      }
      await this.waitForStopOrQuit(this.stopProcess(existing, "reconfigured"));
    }

    const previous = bucket.get(input.serviceId);
    if (previous && !previous.archivedFromServiceId && (this.hasSettledStartupFailure(previous) || hasSettledNonzeroTaskExit(previous))) {
      // 历史记录可查看，回合仅等待当前尝试。
      const historyId = `${previous.serviceId}:failed:${randomUUID()}`;
      bucket.set(historyId, { ...previous, serviceId: historyId, archivedFromServiceId: previous.serviceId, task: undefined });
    }
    const env = buildClientChildProcessEnv(mergeManagedServiceEnv(process.env, input.env));
    const record: ManagedServiceRecord = {
      workspaceId,
      instanceId,
      threadId,
      serviceId: input.serviceId,
      fingerprint,
      command: input.command,
      args: [...input.args],
      workingDirectory: input.workingDirectory,
      env: input.env,
      startupTimeoutMs: input.startupTimeoutMs,
      ready: input.ready,
      status: "starting",
      pid: null,
      startedAt: Date.now(),
      readyAt: null,
      exitedAt: null,
      exitCode: null,
      exitSignal: null,
      readySummary: null,
      readinessStdoutTail: "",
      readinessStderrTail: "",
      logFile: input.logFile,
      startPromise: null,
      stopPromise: null,
      processFailure: null,
      child: null,
      stopRequested: false,
      databaseWork: null,
      startingTurnId: hasReadyProbe ? turn?.turnId : undefined,
      ownedProcessTree: Boolean(turn),
    };

    if (monitor) {
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      record.task = { progress: { turnId: monitor.turnId, phase: null, lastOutputAt: null, checkedAt: record.startedAt },
        done, finish, waitForExit: monitor.waitForExit, onProgress: monitor.onProgress,
        flushTerminalProgress: monitor.flushTerminalProgress };
    }

    bucket.set(input.serviceId, record);
    this.pruneTerminalRecords(threadId);

    let child: ReturnType<typeof spawn>;
    try {
      if (monitor?.waitForExit) assertManagedTaskOutput(input.command, input.args);
      const launch = resolveManagedServiceCommand(input.command, input.args, input.workingDirectory, env);
      if (input.logFile) record.logFd = openManagedTaskLog(workspacePath, input.logFile);
      // Windows 批处理及其原生启动替代入口都沿用进程树回收。
      record.ownedProcessTree ||= launch.windowsVerbatimArguments === true || launch.ownsProcessTree === true;
      child = spawn(launch.command, launch.args, {
        cwd: input.workingDirectory,
        env,
        windowsHide: true,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        detached: record.ownedProcessTree && process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      // 同步解析失败也先登记启动 Promise，停止和释放才能等待同一次启动结果。
      record.startPromise = Promise.resolve().then(async () => {
        let notification: { cause: unknown } | undefined;
        try { this.notifyChanged(record, "starting"); }
        catch (cause) { notification = { cause }; }
        const failure = this.handleProcessError(record, error);
        if (notification) {
          this.recordEventFailure(record, new AggregateError([failure, notification.cause],
            "MANAGED_SERVICE_STARTUP_NOTIFY_FAILED", { cause: failure }), "startup-notify-failed");
        }
        await this.drainDatabaseWork(record);
        throw record.processFailure ?? failure;
      }).finally(() => { record.startPromise = null; });
      return await record.startPromise;
    }
    record.child = child;
    record.pid = typeof child.pid === "number" ? child.pid : null;
    const spawned = monitor ? once(child, "spawn") : null;

    // 有限任务多留一个字符用于区分完整输出与截断输出。
    const tailLimit = MAX_READINESS_BUFFER_CHARS + (record.task?.waitForExit ? 1 : 0);
    /** 日志记录原始字节，诊断和探针使用逐流解码的文本。 */
    const appendOutput = (field: "readinessStdoutTail" | "readinessStderrTail", decoder: StringDecoder, chunk: Buffer | string) => {
      if (record.logFd !== undefined) {
        try {
          writeFileSync(record.logFd, chunk);
        } catch (cause) {
          const failure = Object.assign(new Error("无法写入后台任务日志", { cause }), { code: "MANAGED_TASK_LOG_WRITE_FAILED" });
          this.recordEventFailure(record, failure, "output-log-write");
          this.closeTaskLog(record);
          void this.releaseProcess(record, "output-log-failed").catch(error => {
            const combined = Object.assign(new AggregateError([failure, error], failure.message, { cause: failure }), { code: failure.code });
            this.recordEventFailure(record, combined, "output-log-stop");
            record.task?.finish();
          });
        }
      }
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : decoder.end() + chunk;
      const previous = record[field];
      record[field] = appendReadinessTail(previous, text, tailLimit);
      if (record.task && record.child && !record.stopCancellation && !record.stopDispatch?.signal.aborted) {
        record.task.progress.lastOutputAt = Date.now();
        const freshLines = previous.slice(previous.lastIndexOf("\n") + 1) + text;
        const phase = [...freshLines.matchAll(/(?:^|\n)\[release\] phase ([a-z0-9-]{1,64})(?=\r?\n)/gu)].at(-1)?.[1];
        if (phase && phase !== record.task.progress.phase) {
          record.task.progress.phase = phase;
          this.notifyTask(record);
        }
      }
    };

    /** 每路管道独立保留跨块字节，关闭前收齐其解码结果。 */
    const captureOutput = (stream: typeof child.stdout, field: "readinessStdoutTail" | "readinessStderrTail") => {
      if (!stream) return;
      const decoder = new StringDecoder("utf8");
      stream.on("data", (chunk) => appendOutput(field, decoder, chunk));
      stream.once("end", () => { record[field] = appendReadinessTail(record[field], decoder.end(), tailLimit); });
    };
    captureOutput(child.stdout, "readinessStdoutTail");
    captureOutput(child.stderr, "readinessStderrTail");
    child.on("error", (error) => {
      // 停止 owner 会显式交付 kill 错误，生命周期监听不能抢先伪装已经退出。
      if (record.child == null || record.stopPromise || this.desktopQuit.signal.aborted) return;
      this.handleProcessError(record, error);
    });
    if (record.task) child.once("exit", (code, signal) => {
      record.exitCode = typeof code === "number" ? code : null;
      record.exitSignal = signal ?? null;
      if (this.desktopQuit.signal.aborted || record.stopDispatch?.signal.aborted) return;
      const task = record.task!;
      task.closeTimer = setTimeout(() => this.failUnconfirmedTaskExit(record), TASK_OUTPUT_CLOSE_TIMEOUT_MS);
      task.closeTimer.unref();
    });
    child.on(record.task ? "close" : "exit", (code, signal) => {
      clearTimeout(record.task?.closeTimer);
      this.closeTaskLog(record);
      record.exitCode = typeof code === "number" ? code : null;
      record.exitSignal = signal ?? null;
      record.exitedAt = Date.now();
      if (this.desktopQuit.signal.aborted) return;
      if (record.stopPromise) return;
      if (record.child == null && (record.status === "stopped" || record.status === "exited")) return;
      try { this.finalizeTerminalRecord(record, record.stopRequested ? "stopped" : "exited", record.stopRequested ? "stopped" : "process-exit"); }
      catch (failure) { this.recordEventFailure(record, failure, "process-exit"); }
    });

    record.startPromise = Promise.resolve().then(async () => {
      this.notifyChanged(record, "starting");
      if (record.task && spawned) {
        await spawned;
        if (record.stopCancellation) throw record.stopCancellation;
        if (record.child && !record.stopRequested) {
          record.status = "ready";
          record.readyAt = Date.now();
          const task = record.task;
          task.timer = setInterval(() => { task.progress.checkedAt = Date.now(); }, TASK_PROGRESS_INTERVAL_MS);
          task.timer.unref();
          this.notifyChanged(record, "ready");
        }
        await this.drainDatabaseWork(record);
        return;
      }
      await this.drainDatabaseWork(record);
      await this.waitUntilReady(record, turn?.assertCurrent);
      this.assertStartupActive(record);
      turn?.assertCurrent?.();
      record.startingTurnId = undefined;
    }).catch(async (error) => {
      if (record.stopCancellation && error === record.stopCancellation) throw error;
      const spawnFailure = record.startupFailure?.error;
      if (spawnFailure && (error === spawnFailure || error === spawnFailure.cause)) {
        // 子进程事件已经持有本次诊断，等其提交后交付原错误或诊断异常。
        await this.drainDatabaseWork(record);
        if (record.processFailure && record.processFailure !== spawnFailure) throw record.processFailure;
        throw spawnFailure;
      }
      const code = error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
      const requestId = `managed-service-start:${threadId}:${input.serviceId}:${randomUUID()}`;
      const probeFailure = code === "MANAGED_SERVICE_READY_TIMEOUT" || code === "MANAGED_SERVICE_EXIT_BEFORE_READY"
        ? Object.assign(new Error(`${this.describeStartupFailure(record, code)} [requestId=${requestId}]`, { cause: error }), { code })
        : undefined;
      let failure = probeFailure ?? error;
      if (error !== record.processFailure) {
        try { await this.withDatabase(requestId, () => this.logProcessFailure(record, failure, requestId, "startup-failed")); }
        catch (diagnostic) { failure = diagnostic; }
      }
      try {
        if (!record.stopDispatch?.signal.aborted && (record.child || !record.ownedProcessTree && !record.startupFailure && !probeFailure)) {
          await this.waitForStopOrQuit(this.stopProcess(record, "startup-failed"), record);
        }
      }
      catch (cleanupError) {
        if (cleanupError === failure) throw failure;
        if (isDiagnosticFailure(failure)) throw cleanupError;
        const combined = new AggregateError([failure, cleanupError], "MANAGED_SERVICE_STARTUP_CLEANUP_FAILED", { cause: failure });
        if (isDiagnosticFailure(record.processFailure)) record.processFailure = Object.assign(combined, { code: FAILURE_LOG_FAILED });
        throw combined;
      }
      if (probeFailure && failure === probeFailure) {
        // 回收已确认后保留原就绪失败，供状态查询和同名重试归档。
        record.startupFailure = { error: probeFailure, publicDetails: { code: probeFailure.code, requestId } };
        record.processFailure = probeFailure;
        this.notifyChanged(record, "startup-failed");
        await this.drainDatabaseWork(record);
      }
      throw failure;
    }).finally(() => {
      record.startPromise = null;
    });

    await record.startPromise.catch(error => { throw this.taskFinishingFailure(record, error); });
    return this.finishEnsure(record, false, monitor?.waitForExit);
  }

  /** 只关闭本次任务打开的日志描述符，关闭失败进入任务诊断。 */
  private closeTaskLog(record: ManagedServiceRecord): void {
    if (record.logFd === undefined) return;
    const fd = record.logFd;
    record.logFd = undefined;
    try { closeSync(fd); }
    catch (cause) {
      const failure = Object.assign(new Error("无法关闭后台任务日志", { cause }), { code: "MANAGED_TASK_LOG_CLOSE_FAILED" });
      this.recordEventFailure(record, failure, "output-log-close");
    }
  }

  /** 解析或创建进程失败沿相同事件上报，工具立即收到去敏提示和请求编号。 */
  private handleProcessError(record: ManagedServiceRecord, error: unknown): Error {
    const requestId = `managed-service-process:${record.threadId}:${record.serviceId}:${randomUUID()}`;
    const startup = record.pid === null && record.readyAt === null;
    const rawCode = error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
    const preflightFailure = startup && isManagedTaskPreflightFailure(rawCode);
    const failureCode = preflightFailure ? rawCode : "MANAGED_SERVICE_PROCESS_FAILED";
    const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(rawCode) ? rawCode : failureCode;
    const detail = preflightFailure && error instanceof Error ? error.message : this.describeStartupFailure(record, code);
    const message = startup ? `${detail} [requestId=${requestId}]` : failureCode;
    const failure = Object.assign(new Error(message, { cause: error }), { code: failureCode });
    if (startup) {
      record.startupFailure = { error: failure, publicDetails: { code, requestId } };
      if (record.task) record.task.progress.outcome = "failed";
    }
    this.recordEventFailure(record, failure, "process-error", requestId);
    const child = record.child;
    if (child && typeof child.pid === "number" && child.exitCode == null && child.signalCode == null) return failure;
    try { this.finalizeTerminalRecord(record, record.stopRequested ? "stopped" : "exited", record.stopRequested ? "stopped" : "spawn-error"); }
    catch (error) { this.recordEventFailure(record, error, "spawn-error"); }
    return failure;
  }

  /** 启动提示只展示任务名、命令文件名和可操作的原因。 */
  private describeStartupFailure(record: ManagedServiceRecord, code: string): string {
    const name = redactClientStartupText(record.archivedFromServiceId ?? record.serviceId).slice(0, 120);
    const command = redactClientStartupText(path.basename(record.command)).slice(0, 120);
    const detail = code === "ENOENT" ? "找不到程序或工作目录，请检查启动命令"
      : code === "MANAGED_TASK_OUTPUT_REDIRECTED" ? "请移除 shell 重定向并使用 logFile"
      : code === "MANAGED_TASK_LOG_OPEN_FAILED" ? "请指定工作区内可新建的 logFile"
      : code === "MANAGED_TASK_BACKGROUND_OPERATOR" ? "请移除 shell 后台操作符并以前台命令执行"
      : code === "MANAGED_SERVICE_BATCH_ARGUMENT_INVALID" ? "批处理路径或参数包含无法安全传递的字符"
      : code === "MANAGED_SERVICE_BATCH_CWD_UNSUPPORTED" ? "批处理需要普通的盘符工作目录"
      : code === "MANAGED_SERVICE_READY_TIMEOUT" ? `等待就绪超时（${record.startupTimeoutMs}ms）`
      : code === "MANAGED_SERVICE_EXIT_BEFORE_READY" ? "进程在达到就绪条件前已退出"
      : "无法启动进程";
    return `${name} 启动失败：${command}（${code}）。${detail}。`;
  }

  /** 输出管道或停止请求超时后，保留未确认退出的原进程身份。 */
  private failUnconfirmedTaskExit(record: ManagedServiceRecord, message = "根进程已退出，输出管道仍未关闭，无法确认任务已完成。"): void {
    const task = record.task;
    if (!task || !record.child || record.exitedAt != null) return;
    const code = "MANAGED_TURN_TASK_EXIT_UNCONFIRMED";
    const error = Object.assign(new Error(message), { code, serviceId: record.serviceId, exitCode: record.exitCode });
    task.progress.outcome = "failed";
    this.closeTaskLog(record);
    this.recordEventFailure(record, error, "output-close-timeout");
    try { this.notifyTask(record); }
    catch (failure) { this.recordEventFailure(record, failure, "output-close-notify"); }
    task.finish();
  }

  /** 只允许当前表中未停止且仍存活的原进程发布或返回就绪。 */
  private assertStartupActive(record: ManagedServiceRecord): void {
    if (record.stopCancellation) throw record.stopCancellation;
    if (record.processFailure) throw record.processFailure;
    if (record.startupFailure) throw record.startupFailure.error;
    if (record.stopRequested || this.servicesByThread.get(record.threadId)?.get(record.serviceId) !== record) {
      throw Object.assign(new Error(`进程 ${record.serviceId} 启动已被停止或替换`), { code: "MANAGED_SERVICE_STARTUP_INTERRUPTED" });
    }
    if (!this.isAlive(record)) {
      throw Object.assign(new Error(this.buildStartupFailureMessage(record, "进程在达到就绪条件前已退出")),
        { code: "MANAGED_SERVICE_EXIT_BEFORE_READY" });
    }
  }

  /** 探针跨 await 后复核活动与归属，已停止服务不能被迟到结果复活。 */
  private async waitUntilReady(record: ManagedServiceRecord, assertCurrent?: () => void): Promise<void> {
    const deadline = Date.now() + record.startupTimeoutMs;
    while (Date.now() <= deadline) {
      this.assertStartupActive(record);
      assertCurrent?.();
      const readySummary = await this.checkReady(record);
      this.assertStartupActive(record);
      assertCurrent?.();
      if (readySummary) {
        record.status = "ready";
        record.readyAt = Date.now();
        record.readySummary = readySummary;
        this.notifyChanged(record, "ready");
        await this.drainDatabaseWork(record);
        return;
      }
      await delay(200);
    }
    this.assertStartupActive(record);
    assertCurrent?.();
    throw Object.assign(new Error(this.buildStartupFailureMessage(record, `等待就绪超时（>${record.startupTimeoutMs}ms）`)),
      { code: "MANAGED_SERVICE_READY_TIMEOUT" });
  }

  private async checkReady(record: ManagedServiceRecord): Promise<string | null> {
    if (record.ready.kind === "stdout") {
      const haystack = `${record.readinessStdoutTail}\n${record.readinessStderrTail}`;
      return haystack.includes(record.ready.pattern) ? `stdout matched: ${record.ready.pattern}` : null;
    }
    if (record.ready.kind === "port") {
      const reachable = await probePort(record.ready.host, record.ready.port);
      return reachable ? `port ready: ${record.ready.host}:${record.ready.port}` : null;
    }
    if (record.ready.kind === "url") {
      const reachable = await probeUrl(record.ready.url);
      return reachable ? `url ready: ${record.ready.url}` : null;
    }
    if (record.ready.kind === "delay") {
      return Date.now() - record.startedAt >= record.ready.delayMs ? `delay elapsed: ${record.ready.delayMs}ms` : null;
    }
    return null;
  }

  /** 手动停止返回派发结果，已收口的启动失败仍返回原错误。 */
  private async stopService(threadId: ThreadId, serviceId: string, reason: "manual-stop", requestId?: string): Promise<Record<string, unknown> & { exists: boolean }> {
    const bucket = this.servicesByThread.get(threadId);
    const record = bucket?.get(serviceId) ?? null;
    if (!record) {
      return {
        action: "stop",
        serviceId,
        status: "stopped",
        exists: false,
        stopped: false,
        reason: "not-found",
      };
    }
    if (this.hasSettledStartupFailure(record)) throw record.processFailure;
    if (requestId) await this.dispatchStop(record, requestId, reason);
    else await this.releaseProcess(record, reason);
    if (this.hasSettledStartupFailure(record)) throw record.processFailure;
    return {
      ...this.buildServiceSnapshot(record, "stop", false),
      exists: true,
      stopped: record.status === "stopped" || record.status === "exited",
      stopReason: reason,
    };
  }

  /** 生命周期释放先确认无 PID 的启动结果，保留仍待处理的回收和诊断错误。 */
  private async releaseProcess(record: ManagedServiceRecord, reason: string): Promise<void> {
    this.desktopQuit.signal.throwIfAborted();
    const starting = record.startPromise;
    const startup = starting && (record.startupFailure || record.pid === null && record.status === "starting")
      ? (await Promise.allSettled([starting]))[0] : undefined;
    if (record.startupFailure && !record.child) {
      await this.drainDatabaseWork(record);
      if (this.hasSettledStartupFailure(record)) {
        if (startup?.status === "rejected" && !this.isSettledStartupRejection(record, startup.reason)) throw startup.reason;
        return;
      }
      if (record.processFailure) throw record.processFailure;
    }
    this.desktopQuit.signal.throwIfAborted();
    const acceptDispatch = reason === "instance-disposed" || reason === "client-shutdown" || reason === "turn-interrupt";
    if (acceptDispatch && record.stopDispatch?.signal.aborted) return;
    await this.waitForStopOrQuit(this.stopProcess(record, reason), acceptDispatch ? record : undefined);
    if (acceptDispatch && record.stopDispatch?.signal.aborted) return;
    if (record.stopCancellation && this.desktopQuit.signal.aborted) throw record.stopCancellation;
  }

  /** 同一服务共用有界停止；并发的生命周期停止优先于单个进程停止。 */
  private async stopProcess(record: ManagedServiceRecord, reason: string): Promise<void> {
    if (this.desktopQuit.signal.aborted) return;
    if (record.stopPromise) {
      if (record.stopReason === "manual-stop" && reason !== "manual-stop") record.stopReason = reason;
      return record.stopPromise;
    }
    const previousFailure = isDiagnosticFailure(record.processFailure) ? record.processFailure : null;
    const child = record.child;
    if (!child && (record.ownedProcessTree || record.startupFailure)) {
      await this.drainDatabaseWork(record);
      if (record.processFailure) throw record.processFailure;
      return;
    }
    if (!child && previousFailure) throw previousFailure;
    record.stopRequested = true;
    record.stopReason = reason;
    const requestId = `managed-service-stop:${record.threadId}:${record.serviceId}:${Date.now()}`;
    const pid = record.pid;
    const stopping = Promise.resolve().then(() => new Promise<void>((resolve, reject) => {
      if (this.desktopQuit.signal.aborted) { resolve(); return; }
      if (record.ownedProcessTree && child && record.child === child) {
        let cause: unknown;
        void terminateCliProcessTree(child, { strictTreeConfirmation: true, onFailure: error => { cause = error; } }).then(detail => {
          if (detail) throw Object.assign(new Error(detail, { cause }), { code: "MANAGED_SERVICE_KILL_FAILED" });
          if (!this.desktopQuit.signal.aborted) this.finalizeTerminalRecord(record, "stopped", reason);
        }).then(resolve, reject);
        return;
      }
      if (!child || !this.isAlive(record)) {
        if (record.status !== "stopped") this.finalizeTerminalRecord(record, "stopped", reason);
        resolve();
        return;
      }
      let settled = false;
      let sendingSignal = false;
      let exited = false;
      let escalationTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      /** 每个结果都解除本次临时监听和计时器，不影响进程自身生命周期监听。 */
      const cleanup = () => {
        child.removeListener("exit", onExit);
        child.removeListener("error", onError);
        clearTimeout(escalationTimer);
        clearTimeout(timeoutTimer);
      };
      /** 操作失败保留原始 cause，不能触发终态清理。 */
      const fail = (code: string, cause: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(Object.assign(new Error(code, { cause }), { code }));
      };
      /** 退出事件是成功依据；同步 kill 返回/抛错后再结算以保留信号错误。 */
      const onExit = () => {
        exited = true;
        if (sendingSignal || settled) return;
        settled = true;
        cleanup();
        try {
          if (!this.desktopQuit.signal.aborted && !(record.child == null && record.status === "stopped")) {
            this.finalizeTerminalRecord(record, "stopped", reason);
          }
          resolve();
        } catch (error) {
          reject(error);
        }
      };
      const onError = (error: Error) => fail("MANAGED_SERVICE_KILL_FAILED", error);
      /** 发送失败立即停止本次流程，不把 false 或异常当作进程退出。 */
      const sendSignal = (signal?: NodeJS.Signals) => {
        sendingSignal = true;
        try {
          if (!child.kill(signal)) {
            fail("MANAGED_SERVICE_KILL_FAILED", new Error("进程未接受停止信号"));
            return;
          }
        } catch (error) {
          fail("MANAGED_SERVICE_KILL_FAILED", error);
        } finally {
          sendingSignal = false;
        }
        if (exited && !settled) onExit();
      };
      child.once("exit", onExit);
      child.once("error", onError);
      if (child.exitCode != null || child.signalCode != null) { onExit(); return; }
      escalationTimer = setTimeout(() => sendSignal("SIGKILL"), 1_000);
      timeoutTimer = setTimeout(() => fail("MANAGED_SERVICE_EXIT_TIMEOUT", new Error("等待进程退出超时")), 2_000);
      sendSignal();
    })).catch(async error => {
      if (this.desktopQuit.signal.aborted) throw error;
      const currentFailure = isDiagnosticFailure(record.processFailure) ? record.processFailure : previousFailure;
      let failure = currentFailure && error !== currentFailure
        ? Object.assign(new AggregateError([currentFailure, error], FAILURE_LOG_FAILED, { cause: currentFailure }), { code: FAILURE_LOG_FAILED }) : error;
      if (currentFailure) record.processFailure = failure;
      if (record.ownedProcessTree && record.status !== "stopped") {
        record.stopRequested = false;
        record.stopReason = undefined;
      }
      if (record.ownedProcessTree && record.exitedAt != null) {
        record.processFailure = failure instanceof Error ? failure : new Error("MANAGED_TURN_TASK_INTERRUPT_FAILED", { cause: failure });
        if (record.task) record.task.progress.outcome = "failed";
        // 已确认停止的进程保留原终态，停止通知失败由本请求交付。
        if (record.status !== "stopped") {
          let terminalWork: Promise<void> | null = null;
          try {
            this.finalizeTerminalRecord(record, "exited", "process-exit");
            terminalWork = record.databaseWork;
            if (terminalWork) await terminalWork;
          } catch (notificationError) {
            if (notificationError !== failure) {
              const combined = Object.assign(new AggregateError([failure, notificationError], FAILURE_LOG_FAILED, { cause: failure }), { code: FAILURE_LOG_FAILED });
              record.processFailure = combined;
              failure = combined;
            }
            // 已归并的通知错误由进程记录交付，重复停止会看到完整根因。
            if (terminalWork && record.databaseWork === terminalWork) record.databaseWork = null;
          }
        }
      }
      await this.withDatabase(requestId, () => this.logProcessFailure(record, failure, requestId, reason, pid));
      throw failure;
    }).then(async () => {
      if (this.desktopQuit.signal.aborted) return;
      await this.drainDatabaseWork(record);
      if (isDiagnosticFailure(record.processFailure)) throw record.processFailure;
      const code = record.processFailure && Object.getOwnPropertyDescriptor(record.processFailure, "code")?.value;
      if (code !== "MANAGED_TASK_LOG_WRITE_FAILED" && code !== "MANAGED_TASK_LOG_CLOSE_FAILED") record.processFailure = null;
    }).finally(() => { if (record.stopPromise === stopping) record.stopPromise = null; });
    record.stopPromise = stopping;
    await stopping;
    record.readySummary = record.readySummary ?? `stopped: ${reason}`;
  }

  /** emitter 不向全局抛错；完整失败交由原 record 与在途启动/停止公开入口消费。 */
  private recordEventFailure(record: ManagedServiceRecord, error: unknown, reason: string,
    requestId = `managed-service-process:${record.threadId}:${record.serviceId}:${Date.now()}`): void {
    if (this.options.withLegacyDatabase) {
      this.scheduleDatabaseWork(record, () => this.recordEventFailureInDatabase(record, error, reason, requestId));
      return;
    }
    this.recordEventFailureInDatabase(record, error, reason, requestId);
  }

  /** 原进程事件 owner 在持许可时记录根因并保留失败事实。 */
  private recordEventFailureInDatabase(record: ManagedServiceRecord, error: unknown, reason: string, requestId: string): void {
    const previous = isDiagnosticFailure(record.processFailure) ? record.processFailure : null;
    const failure = previous ? Object.assign(new AggregateError([previous, error], FAILURE_LOG_FAILED, { cause: previous }), { code: FAILURE_LOG_FAILED })
      : error;
    try {
      this.logProcessFailure(record, failure, requestId, reason);
      record.processFailure = failure instanceof Error ? failure : new Error("MANAGED_SERVICE_PROCESS_FAILED", { cause: failure });
    }
    catch (diagnostic) { record.processFailure = diagnostic as Error; }
    this.pruneTerminalRecords(record.threadId);
  }

  /** 固定 W 同步记录有界 data 根因；描述或写入失败均保留原对象和副错。 */
  private logProcessFailure(record: ManagedServiceRecord, error: unknown, requestId: string, reason: string, pid = record.pid): void {
    try {
      let remaining = 20;
      /** 只读自有数据字段，访问器和未知 toString 不参与诊断。 */
      const data = (value: unknown, key: string): unknown => {
        if ((typeof value !== "object" || value === null) && typeof value !== "function") return undefined;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return descriptor && "value" in descriptor ? descriptor.value : undefined;
      };
      /** 聚合及 cause 保留定位信息，同时限制循环引用和日志体积。 */
      const describeCause = (cause: unknown, depth = 0): Record<string, unknown> => {
        remaining--;
        const errors: Record<string, unknown>[] = [];
        const nested = data(cause, "cause"), aggregate = data(cause, "errors"), name = data(cause, "name"), message = data(cause, "message");
        if (depth < 3 && Array.isArray(aggregate)) {
          const length = data(aggregate, "length");
          if (typeof length === "number") for (let index = 0; index < Math.min(10, length) && remaining > 0; index++) errors.push(describeCause(data(aggregate, String(index)), depth + 1));
        }
        const primitive = cause === null || (typeof cause !== "object" && typeof cause !== "function");
        return {
          name: redactClientStartupText(typeof name === "string" ? name : cause instanceof Error ? "Error" : typeof cause).slice(0, 1000),
          message: redactClientStartupText(typeof message === "string" ? message : primitive ? String(cause) : "[non-data error]").slice(0, 1000),
          ...(errors.length ? { errors } : {}),
          ...(depth < 3 && remaining > 0 && nested !== undefined ? { cause: describeCause(nested, depth + 1) } : {}),
        };
      };
      const code = data(error, "code"), errorCode = typeof code === "string" ? redactClientStartupText(code).slice(0, 1000) : "MANAGED_SERVICE_STOP_FAILED";
      this.options.db.writeWorkspaceLog(record.workspaceId, { level: "error", tag: "managed-service", message: "managed service operation failed", data: {
        code: errorCode, errorCode, event: { category: "managed-service", action: reason, outcome: "fail" },
        requestId, workspaceId: record.workspaceId, instanceId: record.instanceId, threadId: record.threadId, serviceId: record.serviceId, pid, reason, rootCause: describeCause(error),
      } });
    } catch (diagnostic) {
      const failure = Object.assign(new AggregateError([error, diagnostic], FAILURE_LOG_FAILED, { cause: error }), { code: FAILURE_LOG_FAILED });
      record.processFailure = failure;
      throw failure;
    }
  }

  /** 查询不把有运行错误的服务伪装健康，停止入口仍可回收该进程。 */
  private describeService(
    threadId: ThreadId,
    serviceId: string,
    action: "ensure" | "status",
    reused = false,
  ): Record<string, unknown> {
    const bucket = this.servicesByThread.get(threadId);
    const record = bucket?.get(serviceId) ?? null;
    if (!record) {
      return {
        action,
        serviceId,
        status: "stopped",
        exists: false,
        reused,
      };
    }
    if (record.processFailure) throw record.processFailure;
    return this.buildServiceSnapshot(record, action, reused);
  }

  private buildServiceSnapshot(
    record: ManagedServiceRecord,
    action: "ensure" | "status" | "stop",
    reused: boolean,
  ): Record<string, unknown> {
    const snapshot = this.toManagedServiceSnapshot(record);
    return {
      action,
      serviceId: snapshot.serviceId,
      status: snapshot.status,
      exists: true,
      reused,
      pid: snapshot.pid,
      command: snapshot.command,
      args: snapshot.args,
      workingDirectory: snapshot.workingDirectory,
      startupTimeoutMs: snapshot.startupTimeoutMs,
      readySummary: snapshot.readySummary,
      startedAt: snapshot.startedAt,
      readyAt: snapshot.readyAt,
      exitedAt: snapshot.exitedAt,
      exitCode: snapshot.exitCode,
      exitSignal: snapshot.exitSignal,
      ...(record.logFile ? { logFile: record.logFile } : {}),
      ...(snapshot.stopDispatched ? { stopDispatched: true } : {}),
      ...(snapshot.progress ? { progress: snapshot.progress } : {}),
    };
  }

  /** 展示启动失败的安全摘要，完整根因留在诊断日志中。 */
  private toManagedServiceSnapshot(record: ManagedServiceRecord): ManagedServiceSnapshot {
    const startupFailure = record.startupFailure?.publicDetails;
    return {
      serviceId: record.serviceId,
      displayName: record.archivedFromServiceId ?? record.serviceId,
      source: "platform",
      stopSupported: !record.archivedFromServiceId,
      ...(record.stopDispatch?.signal.aborted && (record.status === "starting" || record.status === "ready") ? { stopDispatched: true } : {}),
      status: record.status,
      pid: record.pid,
      command: record.command,
      args: [...record.args],
      workingDirectory: record.workingDirectory,
      startupTimeoutMs: record.startupTimeoutMs,
      readySummary: startupFailure ? this.describeStartupFailure(record, startupFailure.code) : record.readySummary,
      startedAt: record.startedAt,
      readyAt: record.readyAt,
      exitedAt: record.exitedAt,
      exitCode: record.exitCode,
      exitSignal: record.exitSignal,
      ...(startupFailure ? { startupFailure } : {}),
      ...(record.task ? { progress: { ...record.task.progress } } : {}),
    };
  }

  private getOrCreateBucket(threadId: ThreadId, instanceId: OrchestrationId | null): Map<string, ManagedServiceRecord> {
    if (instanceId) this.registerThreadOwner(instanceId, threadId);
    let bucket = this.servicesByThread.get(threadId);
    if (!bucket) {
      bucket = new Map();
      this.servicesByThread.set(threadId, bucket);
    }
    return bucket;
  }

  private registerThreadOwner(instanceId: OrchestrationId, threadId: ThreadId): void {
    let owners = this.threadIdsByInstance.get(instanceId);
    if (!owners) {
      owners = new Set<ThreadId>();
      this.threadIdsByInstance.set(instanceId, owners);
    }
    owners.add(threadId);
  }

  private forgetThreadOwner(threadId: ThreadId): void {
    for (const [instanceId, owners] of this.threadIdsByInstance.entries()) {
      owners.delete(threadId);
      if (owners.size === 0) {
        this.threadIdsByInstance.delete(instanceId);
      }
    }
  }

  /** 记录实际终态，保留停止请求的来源，通知失败由调用边界交付。 */
  private finalizeTerminalRecord(
    record: ManagedServiceRecord,
    status: "exited" | "stopped",
    reason: ManagedServiceChangeReason | string,
  ): void {
    this.closeTaskLog(record);
    record.status = status;
    record.stopRequested = status === "stopped";
    if (status === "exited") record.stopReason = undefined;
    record.readySummary = buildTerminalSummary(status, String(reason ?? ""));
    try {
      this.notifyChanged(record, this.normalizeChangeReason(reason, status));
      if (!record.ownedProcessTree && !record.startupFailure && !isDiagnosticFailure(record.processFailure)) record.processFailure = null;
    }
    finally {
      record.child = null;
      record.pid = null;
      record.exitedAt = record.exitedAt ?? Date.now();
      this.compactTerminalRecord(record);
      if (record.task) {
        clearInterval(record.task.timer);
        clearTimeout(record.task.closeTimer);
        record.task.onProgress = undefined;
        const flush = record.task.flushTerminalProgress;
        record.task.flushTerminalProgress = undefined;
        if (flush) this.appendDatabaseWork(record, () => Promise.resolve().then(flush));
        record.task.finish();
      }
    }
  }

  /** 仅保留有限任务非零退出时的脱敏输出尾部，其余探针数据随进程释放。 */
  private compactTerminalRecord(record: ManagedServiceRecord): void {
    if (record.task?.waitForExit && isManagedTurnTaskNonzeroExit(record) && !record.failureOutput) {
      record.failureOutput = { stdout: sanitizeTaskOutputTail(record.readinessStdoutTail), stderr: sanitizeTaskOutputTail(record.readinessStderrTail) };
    }
    if (!record.task) record.fingerprint = "";
    record.ready = { kind: "delay", delayMs: 0 };
    record.env = {};
    record.readinessStdoutTail = "";
    record.readinessStderrTail = "";
  }

  /** TTL 与线程容量仅回收普通终态，诊断失败仍由原 record 持有。 */
  private pruneTerminalRecords(threadId: ThreadId): void {
    const bucket = this.servicesByThread.get(threadId);
    if (!bucket?.size) return;
    const now = Date.now();
    const terminalEntries = [...bucket.entries()]
      .filter(([, record]) => this.canPruneTerminalRecord(record))
      .sort((left, right) => this.getTerminalSortTs(right[1]) - this.getTerminalSortTs(left[1]));

    for (let index = 0; index < terminalEntries.length; index += 1) {
      const [serviceId, record] = terminalEntries[index]!;
      const expired = now - this.getTerminalSortTs(record) > TERMINAL_RECORD_TTL_MS;
      const overflow = index >= MAX_TERMINAL_RECORDS_PER_THREAD;
      if (expired || overflow) {
        bucket.delete(serviceId);
      }
    }

    if (!bucket.size) {
      this.servicesByThread.delete(threadId);
      this.forgetThreadOwner(threadId);
    }
    this.pruneGlobalTerminalRecords();
  }

  private getTerminalSortTs(record: ManagedServiceRecord): number {
    return record.exitedAt ?? record.readyAt ?? record.startedAt;
  }

  /** 监测结论交回合消费后，才视为可清理的进程历史。 */
  private canPruneTerminalRecord(record: ManagedServiceRecord): boolean {
    return (!record.task || Boolean(record.task.consumed)) && !record.databaseWork
      && !isDiagnosticFailure(record.processFailure) && (record.status === "stopped" || record.status === "exited");
  }

  /** 全局容量遵循相同保因边界，不能删除尚未明确处理的诊断。 */
  private pruneGlobalTerminalRecords(): void {
    const terminalEntries: Array<{ threadId: ThreadId; serviceId: string; record: ManagedServiceRecord }> = [];
    for (const [threadId, bucket] of this.servicesByThread.entries()) {
      for (const [serviceId, record] of bucket.entries()) {
        if (!this.canPruneTerminalRecord(record)) continue;
        terminalEntries.push({ threadId, serviceId, record });
      }
    }
    terminalEntries.sort((left, right) => this.getTerminalSortTs(right.record) - this.getTerminalSortTs(left.record));
    for (let index = MAX_TERMINAL_RECORDS_GLOBAL; index < terminalEntries.length; index += 1) {
      const entry = terminalEntries[index]!;
      const bucket = this.servicesByThread.get(entry.threadId);
      bucket?.delete(entry.serviceId);
      if (bucket && bucket.size === 0) {
        this.servicesByThread.delete(entry.threadId);
        this.forgetThreadOwner(entry.threadId);
      }
    }
  }

  private normalizeChangeReason(
    reason: ManagedServiceChangeReason | string,
    fallbackStatus: "exited" | "stopped",
  ): ManagedServiceChangeReason {
    switch (reason) {
      case "starting":
      case "ready":
      case "exited":
      case "stopped":
      case "startup-failed":
      case "reconfigured":
      case "instance-disposed":
      case "spawn-error":
      case "process-exit":
        return reason;
      default:
        return fallbackStatus;
    }
  }

  private notifyChanged(record: ManagedServiceRecord, reason: ManagedServiceChangeReason): void {
    this.notifyTask(record);
    const notify = () => this.options.onChanged?.({
      instanceId: record.instanceId,
      threadId: record.threadId,
      serviceId: record.serviceId,
      status: record.status,
      reason,
    });
    if (this.options.withLegacyDatabase) this.scheduleDatabaseWork(record, notify);
    else notify();
  }

  /** 推送受限快照，进度不包含原始输出或环境变量。 */
  private notifyTask(record: ManagedServiceRecord): void {
    if (!record.task) return;
    record.task.progress.checkedAt = Date.now();
    const callback = record.task.onProgress;
    if (!callback) return;
    const snapshot = this.toManagedServiceSnapshot(record);
    if (this.options.withLegacyDatabase) this.scheduleDatabaseWork(record, () => callback(snapshot));
    else callback(snapshot);
  }

  /** killed 仅代表信号已发送；退出码或退出信号才说明 ChildProcess 已结束。 */
  private isAlive(record: ManagedServiceRecord): boolean {
    return Boolean(record.child && record.child.exitCode == null && record.child.signalCode == null && record.status !== "stopped" && record.status !== "exited");
  }

  /** 详细诊断留在日志根因中，工具结果仅返回简短的失败说明。 */
  private buildStartupFailureMessage(record: ManagedServiceRecord, reason: string): string {
    const stderr = trimForMessage(record.readinessStderrTail);
    const stdout = trimForMessage(record.readinessStdoutTail);
    return [
      `进程 ${record.serviceId} 启动失败：${reason}`,
      `command: ${record.command} ${record.args.join(" ")}`.trim(),
      `cwd: ${record.workingDirectory}`,
      record.ready.kind === "url" ? `ready: url=${record.ready.url}` : "",
      record.ready.kind === "port" ? `ready: port=${record.ready.host}:${record.ready.port}` : "",
      record.ready.kind === "stdout" ? `ready: stdoutPattern=${record.ready.pattern}` : "",
      record.ready.kind === "delay" ? `ready: delayMs=${record.ready.delayMs}` : "",
      stdout ? `stdout tail:\n${stdout}` : "",
      stderr ? `stderr tail:\n${stderr}` : "",
    ].filter(Boolean).join("\n\n");
  }
}

function buildTerminalSummary(
  status: "exited" | "stopped",
  reason: string,
): string {
  const normalizedReason = String(reason ?? "").trim();
  if (!normalizedReason || normalizedReason === status) return status;
  return `${status}: ${normalizedReason}`;
}

function parseReadyConfig(raw: unknown, workingDirectory: string): ReadyConfig {
  const record = asRecord(raw);
  const url = String(record.url ?? "").trim();
  if (url) return { kind: "url", url };
  const port = Number(record.port);
  if (Number.isFinite(port) && port > 0) {
    const host = String(record.host ?? "127.0.0.1").trim() || "127.0.0.1";
    return { kind: "port", port: Math.round(port), host };
  }
  const stdoutPattern = String(record.stdoutPattern ?? "").trim();
  if (stdoutPattern) return { kind: "stdout", pattern: stdoutPattern };
  const delayMs = clampNumber(record.delayMs, 100, 60_000, 500);
  return { kind: "delay", delayMs };
}

/** 用真实父目录限定日志路径，且只允许创建新文件。 */
function openManagedTaskLog(workspacePath: string, logFile: string): number {
  try {
    const root = realpathSync(workspacePath);
    if (path.isAbsolute(logFile)) throw new Error("logFile 必须是工作区相对路径");
    const target = path.resolve(root, logFile);
    if (process.platform === "win32" && path.basename(target).includes(":")) {
      throw new Error("logFile 必须使用普通文件名");
    }
    const parent = realpathSync(path.dirname(target));
    const relative = path.relative(root, parent);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      throw new Error("logFile 超出工作区");
    }
    return openSync(path.join(parent, path.basename(target)), "wx", 0o600);
  } catch (cause) {
    const detail = cause instanceof Error ? redactClientStartupText(cause.message) : String(cause);
    throw Object.assign(new Error("无法创建后台任务日志：" + detail, { cause }), { code: "MANAGED_TASK_LOG_OPEN_FAILED" });
  }
}

/** 识别内联 shell 重定向，要求用进程日志复制保留两个标准流。 */
function assertManagedTaskOutput(command: string, args: string[]): void {
  const name = path.win32.basename(command).toLowerCase().replace(/\.exe$/u, "");
  const cmd = name === "cmd";
  const powershell = /^(?:pwsh|powershell)$/u.test(name);
  const commandSwitch = powershell ? /^-(?:c(?:ommand)?|e(?:c|nc(?:odedcommand)?)?)$/iu : /^-[a-z]*c[a-z]*$/u;
  if (!cmd && !powershell && !/^(?:bash|sh|dash|zsh|ksh|fish)$/u.test(name)) return;
  const invocation = cmd ? parseManagedCmdInvocation(args) : undefined;
  const index = cmd ? -1 : args.findIndex(arg => commandSwitch.test(arg));
  if (!invocation && index < 0) return;
  if (invocation?.mode === "k") {
    throw Object.assign(new Error("有限任务必须使用 cmd /c，/k 不能提供所执行命令的退出码"), {
      code: "MANAGED_TASK_BACKGROUND_OPERATOR",
    });
  }
  let script = invocation?.script ?? (powershell ? args.slice(index + 1).join(" ") : args[index + 1] ?? "");
  if (powershell && /^-e/iu.test(args[index]!)) {
    script = Buffer.from(args[index + 1] ?? "", "base64").toString("utf16le");
  } else if (invocation) {
    // cmd /c 只有在外层引号仅包裹可执行路径等受限条件下才保留它们。
    const wrapped = /^"([^"]*)"([\s\S]*)$/u.exec(script.trimStart());
    if (wrapped && (invocation.forceStrip || /[&<>()@|^]/u.test(wrapped[1]!) || wrapped[2]!.includes('"'))) {
      script = wrapped[1] + wrapped[2]!.replace(/"(?=[^"]*$)/u, "");
    }
  }
  const interference = findShellOutputInterference(script, cmd, powershell, /^(?:bash|zsh|ksh)$/u.test(name));
  if (interference === "background") {
    throw Object.assign(new Error("托管任务必须以前台命令执行，请移除 shell 后台操作符"), {
      code: "MANAGED_TASK_BACKGROUND_OPERATOR",
    });
  }
  if (interference === "redirect") {
    throw Object.assign(new Error("后台任务必须保留标准输出和标准错误，请移除 shell 重定向并使用 logFile 保存日志"), {
      code: "MANAGED_TASK_OUTPUT_REDIRECTED",
    });
  }
}

type ShellHereDocument = { delimiter: string; stripTabs: boolean; expands: boolean };
type ShellScanContext = { quote: string; parentheses: number; backtick: boolean; arithmetic: boolean; conditional?: boolean; hereDocuments: ShellHereDocument[] };
type ShellOutputInterference = "background" | "redirect";

/** 查找会截断托管输出或隐藏真实退出码的 shell 操作。 */
function findShellOutputInterference(script: string, cmd: boolean, powershell: boolean, bashSyntax: boolean, hereDocumentBody = false): ShellOutputInterference | undefined {
  const escape = cmd ? "^" : powershell ? "`" : "\\";
  const posix = !cmd && !powershell;
  const contexts: ShellScanContext[] = [{ quote: "", parentheses: 0, backtick: false, arithmetic: false, hereDocuments: [] }];
  for (let index = 0; index < script.length; index++) {
    const char = script[index];
    const context = contexts.at(-1)!;
    const quote = context.quote;
    if (char === escape && quote !== "'" && (!cmd || !quote)) {
      index++;
    } else if (!cmd && quote !== "'" && char === "$" && script[index + 1] === "(") {
      const arithmetic = posix && script[index + 2] === "(";
      const parentheses = arithmetic ? 2 : 1;
      contexts.push({ quote: "", parentheses, backtick: false, arithmetic, hereDocuments: [] });
      index += parentheses;
    } else if (posix && quote !== "'" && char === "`") {
      if (!quote && context.backtick) contexts.pop();
      else contexts.push({ quote: "", parentheses: 0, backtick: true, arithmetic: false, hereDocuments: [] });
    } else if (hereDocumentBody && contexts.length === 1) {
      continue;
    } else if (quote) {
      if (char === quote) context.quote = "";
    } else if (powershell && char === "@" && /['"]/u.test(script[index + 1] ?? "")) {
      const literal = consumePowerShellHereString(script, index);
      if (literal?.interference) return literal.interference;
      if (literal) index = literal.nextIndex - 1;
    } else if (char === '"' || (!cmd && char === "'")) {
      context.quote = char;
    } else if (!cmd && char === "#" && (index === 0 || /[\s;|&()]/u.test(script[index - 1]!))) {
      const newline = script.indexOf("\n", index);
      index = newline < 0 ? script.length : newline - 1;
    } else if (powershell && char === "<" && script[index + 1] === "#") {
      const commentEnd = script.indexOf("#>", index + 2);
      index = commentEnd < 0 ? script.length : commentEnd + 1;
    } else if (bashSyntax && !context.arithmetic && char === "(" && script[index + 1] === "(") {
      contexts.push({ quote: "", parentheses: 2, backtick: false, arithmetic: true, hereDocuments: [] });
      index++;
    } else if (bashSyntax && !context.arithmetic && script.startsWith(context.conditional ? "]]" : "[[", index)
      && (index === 0 || /[\s;|&(]/u.test(script[index - 1]!))
      && (index + 2 === script.length || /[\s;|&)]/u.test(script[index + 2]!))) {
      context.conditional = !context.conditional;
      index++;
    } else if (context.parentheses && char === "(") {
      context.parentheses++;
    } else if (context.parentheses && char === ")") {
      if (--context.parentheses === 0) contexts.pop();
    } else if (posix && char === "<" && script.startsWith("<<<", index)) {
      index += 2;
    } else if (posix && char === "<" && script[index + 1] === "<") {
      const match = /^<<(-)?[ \t]*(?:(['"])([^'"\r\n]+)\2|([^ \t\r\n;|&<>()]+))/u.exec(script.slice(index));
      if (match) {
        context.hereDocuments.push({ delimiter: match[3] ?? match[4]!, stripTabs: Boolean(match[1]), expands: !match[2] });
        index += match[0].length - 1;
      }
    } else if (char === "\n" && context.hereDocuments.length) {
      const docs = consumeShellHereDocuments(script, index + 1, context.hereDocuments.splice(0), bashSyntax);
      if (docs.interference) return docs.interference;
      index = docs.nextIndex - 1;
    } else if (char === ">" && !context.arithmetic && !context.conditional) {
      return "redirect";
    } else if (posix && char === "&" && !context.arithmetic
      && !/[&<>|]/u.test(script[index - 1] ?? "") && !/[&>]/u.test(script[index + 1] ?? "")) {
      return "background";
    }
  }
  return undefined;
}

/** PowerShell here-string 仅由行首结束标记闭合，双引号版本支持子表达式。 */
function consumePowerShellHereString(script: string, index: number) {
  const quote = script[index + 1]!;
  const start = script.indexOf("\n", index + 2);
  if (start < 0 || script.slice(index + 2, start).trim()) return undefined;
  const end = script.indexOf("\n" + quote + "@", start);
  const body = script.slice(start + 1, end < 0 ? script.length : end);
  return {
    nextIndex: end < 0 ? script.length : end + 3,
    interference: quote === '"' ? findShellOutputInterference(body, false, true, false, true) : undefined,
  };
}

/** here-doc 正文不是 shell 命令，只有未引用分隔符中的命令替换会执行。 */
function consumeShellHereDocuments(script: string, start: number, documents: ShellHereDocument[], bashSyntax: boolean) {
  let nextIndex = start;
  for (const document of documents) {
    const bodyStart = nextIndex;
    let bodyEnd = script.length;
    while (nextIndex < script.length) {
      const lineStart = nextIndex;
      const newline = script.indexOf("\n", lineStart);
      const lineEnd = newline < 0 ? script.length : newline;
      nextIndex = newline < 0 ? script.length : newline + 1;
      const line = script.slice(lineStart, lineEnd).replace(/\r$/u, "");
      if ((document.stripTabs ? line.replace(/^\t+/u, "") : line) === document.delimiter) {
        bodyEnd = lineStart;
        break;
      }
    }
    if (!document.expands) continue;
    const interference = findShellOutputInterference(script.slice(bodyStart, bodyEnd), false, false, bashSyntax, true);
    if (interference) return { nextIndex, interference };
  }
  return { nextIndex, interference: undefined };
}

function resolveWorkspaceDirectory(workspacePath: string, workingDirectory: string): string {
  if (!workingDirectory) return workspacePath;
  const abs = path.resolve(workspacePath, workingDirectory);
  const relative = path.relative(path.resolve(workspacePath), abs);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`参数错误：workingDirectory 越界，收到 ${workingDirectory}`);
  }
  return abs;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function readNonEmptyString(value: unknown, fieldName: string): string {
  const text = String(value ?? "").trim();
  if (!text) throw new Error(`参数错误：${fieldName} 不能为空`);
  return text;
}

/** 参数原样传给子进程，保留空字符串及首尾空格。 */
function readStringArray(value: unknown, fieldName: string): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(`参数错误：${fieldName} 必须是字符串数组`);
  return value.map((item, index) => {
    if (typeof item !== "string" || item.includes("\0")) throw new Error(`参数错误：${fieldName}[${index}] 必须是不含 NUL 的字符串`);
    return item;
  });
}

function readStringMap(value: unknown, fieldName: string): Record<string, string> {
  if (value == null) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`参数错误：${fieldName} 必须是对象`);
  }
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    const normalizedKey = String(key ?? "").trim();
    if (!normalizedKey) continue;
    result[normalizedKey] = String(raw ?? "");
  }
  return result;
}

/** 保留每路输出末尾，按当前任务类型限定字符数。 */
function appendReadinessTail(current: string, nextChunk: string, limit: number): string {
  const next = `${current}${nextChunk}`;
  return next.length > limit ? next.slice(-limit) : next;
}

/** 丢弃可能被截断的首行，再将末尾诊断去敏并限制长度。 */
function sanitizeTaskOutputTail(tail: string): string {
  const newline = tail.indexOf("\n");
  const intact = tail.length <= MAX_READINESS_BUFFER_CHARS ? tail : newline >= 0 ? tail.slice(newline + 1) : "";
  return trimForMessage(redactClientStartupText(intact));
}

function trimForMessage(text: string): string {
  const normalized = String(text ?? "").trim();
  return normalized.length > 4_000 ? normalized.slice(-4_000) : normalized;
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortValue(item));
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    result[key] = sortValue((value as Record<string, unknown>)[key]);
  }
  return result;
}

function clampNumber(raw: unknown, min: number, max: number, fallback: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

async function probeUrl(url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_000);
    timer.unref?.();
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    clearTimeout(timer);
    return response.status >= 100;
  } catch {
    return false;
  }
}

async function probePort(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const finish = (value: boolean) => {
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(value);
    };
    socket.setTimeout(500);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
