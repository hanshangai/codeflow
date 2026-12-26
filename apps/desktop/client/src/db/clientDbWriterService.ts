import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { ThreadId, TurnId, WorkspaceId } from "@codeflowai/shared";
import type { ClientDb, WorkspaceReaderSourceLease } from "./clientDb.js";
import { hasConversationEventTypeIndex } from "./repos/eventRepo.js";
import type { ClientDbReaderService } from "./clientDbReaderService.js";
import type { WorkspaceOperationGate, WorkspaceWriteLease } from "../workspace-migration/workspaceOperationGate.js";
import { logger } from "../logger.js";
import { getSqliteDiagnosticContext, getSqliteDiagnostics, getSqliteErrorDiagnostics, readSqliteDiagnostics,
  withSqliteDiagnosticContext, type SqliteDiagnosticsSnapshot } from "./sqliteDiagnostics.js";
import { getSubmittingLocalEventBatchBytes, scopeLocalEventWriterEpoch } from "../runtime/localEventPersistence.js";
import { CLIENT_DB_WRITER_PROTOCOL_VERSION, type ClientDbReadCoordinator, type ClientDbWriterCommand,
  type ClientDbWriterMessage, type LocalEventBatch, type LocalEventCommitReceipt } from "./clientDbWriterProtocol.js";

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (cause: unknown) => void };
type Job = { lane: string; workspaceId?: WorkspaceId; batchId?: string; queuedAt: number; startedAt?: number;
  retryAt?: number; requestId?: string;
  run: () => Promise<unknown>; resolve: (value: any) => void; reject: (cause: unknown) => void };
/** 仅锁获取前的可重试等待交回原队列，保留原任务及Promise，不代表业务失败。 */
class WorkspaceLockRetry {
  constructor(readonly retryAt: number) {}
}
type BatchState = { batch: LocalEventBatch; bytes: number; committed: Promise<LocalEventCommitReceipt>;
  indexed: Deferred<void>; receipt?: LocalEventCommitReceipt; release: (() => void) & Partial<Pick<WorkspaceWriteLease, "run">>; counted: boolean };
type WriterResult = Extract<ClientDbWriterMessage, { type: "result" | "closed" }>;
type WriterPending = Deferred<WriterResult> & {
  trace?: (phase: "dispatch" | "worker_started" | "ack_received", message?: ClientDbWriterMessage) => void;
  workerStarted?: boolean;
};
type TurnScope = { workspaceId: WorkspaceId; threadId: string; turnId?: string | null; ownerGeneration: number };
const ACK_TIMER_LAG_THRESHOLD_MS = 2_000;
const ACK_RECOVERY_GRACE_MS = 2_000;

export type ClientDbWriterServiceOptions = {
  dbPath: string;
  clientId?: string;
  db: ClientDb;
  reader?: ClientDbReaderService;
  workspaceOperationGate?: WorkspaceOperationGate;
  workerPath?: string;
  maxPendingEvents?: number;
  maxPendingBytes?: number;
  maxBatchEvents?: number;
  maxBatchBytes?: number;
  maxWorkspaceConnections?: number;
  workspaceIdleMs?: number;
  timeoutMs?: number;
  lockTimeoutMs?: number;
  onFatalError: (error: Error) => void;
};

/** 单 Client 协调写入、Reader 与短同步许可；有界批次按回合轮转。 */
export class ClientDbWriterService {
  private readonly writerEpoch = crypto.randomUUID();
  private readonly batchOrdinals = new Map<WorkspaceId, number>();
  private readonly worker: Worker;
  private readonly readyState = deferred<Error | null>();
  private readonly exited = deferred<number>();
  private readonly pending = new Map<string, WriterPending>();
  private readonly pendingCommands = new Map<string, ClientDbWriterCommand>();
  private readonly jobs = new Map<string, Job[]>();
  private readonly batches = new Map<string, BatchState>();
  private readonly workspacePending = new Map<WorkspaceId, string>();
  private readonly workspaceFailures = new Map<WorkspaceId, unknown>();
  private readonly idleWaiters = new Set<() => void>();
  private acceptanceHistoryTail = Promise.resolve();
  private active: Job | null = null;
  private scheduled: ReturnType<typeof setImmediate> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingEvents = 0;
  private pendingBytes = 0;
  private permitDepth = 0;
  private closing = false;
  private closed = false;
  private terminating = false;
  private fatal: Error | null = null;
  private closePromise: Promise<void> | null = null;
  private readonly timeoutMs: number;
  private readonly lockTimeoutMs: number;
  private readonly maxPendingEvents: number;
  private readonly maxPendingBytes: number;
  private readonly maxBatchEvents: number;
  private readonly maxBatchBytes: number;
  private readonly readyTimer: ReturnType<typeof setTimeout>;
  private readonly debugCommands = logger.isDebugEnabled();
  private readonly unregisterDrain: (() => void) | undefined;
  private lastWorkerDiagnostics: SqliteDiagnosticsSnapshot | null = null;

  /** 主线程连接在 Worker 创建前启用许可断言，未准入路径立即显式失败。 */
  constructor(private readonly options: ClientDbWriterServiceOptions) {
    if (typeof options.onFatalError !== "function") throw new Error("CLIENT_DB_WRITER_FATAL_HANDLER_REQUIRED");
    this.timeoutMs = positive(options.timeoutMs ?? 30_000);
    this.lockTimeoutMs = positive(options.lockTimeoutMs ?? 3_000);
    this.maxPendingEvents = positive(options.maxPendingEvents ?? 8192);
    this.maxPendingBytes = positive(options.maxPendingBytes ?? 128 * 1024 * 1024);
    this.maxBatchEvents = positive(options.maxBatchEvents ?? 64);
    this.maxBatchBytes = positive(options.maxBatchBytes ?? 256 * 1024);
    options.db.configureLegacyAccessGuard(() => { if (!this.permitDepth) throw new Error("CLIENT_DB_LEGACY_ACCESS_REQUIRED"); });
    try {
      options.reader?.setDatabaseCoordinator(this.createReaderCoordinator());
      this.unregisterDrain = options.workspaceOperationGate?.registerDrainOwner("client-db-writer", workspaceId => this.drainWorkspace(workspaceId));
      this.worker = createWorker(options.workerPath, { dbPath: options.dbPath, writerEpoch: this.writerEpoch, clientId: options.clientId, debugCommands: this.debugCommands,
        maxWorkspaceConnections: positive(options.maxWorkspaceConnections ?? 8), workspaceIdleMs: positive(options.workspaceIdleMs ?? 30_000) });
    } catch (cause) { options.db.configureLegacyAccessGuard(null); this.unregisterDrain?.(); options.reader?.setDatabaseCoordinator(null); throw cause; }
    this.worker.on("message", (message: ClientDbWriterMessage) => this.onMessage(message));
    this.worker.on("error", cause => this.fail(new Error("CLIENT_DB_WRITER_WORKER_FAILED", { cause })));
    this.worker.on("messageerror", cause => this.fail(new Error("CLIENT_DB_WRITER_PROTOCOL_INVALID", { cause })));
    this.worker.on("exit", code => {
      this.exited.resolve(code);
      if (!this.closed && !this.terminating) this.fail(new Error("CLIENT_DB_WRITER_UNEXPECTED_EXIT"));
    });
    this.readyTimer = setTimeout(() => this.fail(new Error("CLIENT_DB_WRITER_READY_TIMEOUT")), this.timeoutMs);
  }

  /** 等待唯一 Worker 初始化；失败禁止同步回落。 */
  async ready(): Promise<void> {
    const error = await this.readyState.promise;
    if (error) throw error;
    if (this.fatal) throw this.fatal;
  }

  /** 身份在事件准入时固定；按W编号只用于安全回收回执，不分配事件seq。 */
  createBatchIdentity(workspaceId: WorkspaceId): Pick<LocalEventBatch, "batchId" | "writerEpoch" | "batchOrdinal"> {
    this.assertOpen();
    const batchOrdinal = (this.batchOrdinals.get(workspaceId) ?? 0) + 1;
    if (!Number.isSafeInteger(batchOrdinal)) throw new Error("LOCAL_EVENT_BATCH_ORDINAL_EXHAUSTED");
    this.batchOrdinals.set(workspaceId, batchOrdinal);
    const writerEpoch = scopeLocalEventWriterEpoch(this.writerEpoch, workspaceId);
    return { batchId: `${writerEpoch}:${batchOrdinal}`, writerEpoch, batchOrdinal };
  }

  /** 发布与必需索引完成后由原pipeline确认，丢失确认不会删除未确认回执。 */
  async confirmBatch(workspaceId: WorkspaceId, batchId: string): Promise<void> {
    await this.enqueue("control:confirmed", async () => {
      await this.request({ type: "confirmed", commandId: crypto.randomUUID(), workspaceId, batchId });
    }, workspaceId, batchId);
  }

  /** 接收固定批次；容量或边界不符时零准入，提交 ACK 不代表索引已完成。 */
  submit(batch: LocalEventBatch): Promise<LocalEventCommitReceipt> {
    try {
      this.assertOpen();
      const measuredBytes = getSubmittingLocalEventBatchBytes(batch);
      const bytes = measuredBytes ?? Buffer.byteLength(JSON.stringify(batch), "utf8");
      if (!batch.batchId || !batch.events.length || batch.events.some(event => event.event.workspaceId !== batch.workspaceId)) throw new Error("CLIENT_DB_WRITER_BATCH_INVALID");
      const existing = this.batches.get(batch.batchId);
      if (existing) {
        if (JSON.stringify(existing.batch) !== JSON.stringify(batch)) throw new Error("LOCAL_EVENT_BATCH_CONFLICT");
        return existing.committed;
      }
      if (this.pendingEvents + batch.events.length > this.maxPendingEvents || this.pendingBytes + bytes > this.maxPendingBytes) throw new Error("CLIENT_DB_WRITER_CAPACITY_EXCEEDED");
      if (batch.events.length > this.maxBatchEvents || batch.events.length > 1 && bytes > this.maxBatchBytes) throw new Error("CLIENT_DB_WRITER_BATCH_TOO_LARGE");
      const scope = batch.events[0]!.event;
      const turnIds = new Set(batch.events.map(message => eventTurnId(message.event)).filter(value => value !== null));
      if (batch.turnId != null) turnIds.add(batch.turnId);
      if (turnIds.size > 1 || batch.events.some(message => message.event.threadId !== scope.threadId)) throw new Error("CLIENT_DB_WRITER_BATCH_SCOPE_INVALID");
      const frozen = measuredBytes === undefined ? structuredClone(batch) : batch;
      const release = this.options.workspaceOperationGate?.beginWrite(batch.workspaceId) ?? (() => undefined);
      const indexed = deferred<void>();
      // 索引错误由 flushTurn/读屏障显式消费，不因消费者尚未安装产生全局 rejection。
      void indexed.promise.then(undefined, () => undefined);
      this.pendingBytes += bytes; this.pendingEvents += batch.events.length;
      const state: BatchState = { batch: frozen, bytes, indexed, release, counted: true, committed: Promise.resolve(null as never) };
      state.committed = this.enqueue(`turn:${JSON.stringify([batch.workspaceId, batch.ownerGeneration, scope.threadId, [...turnIds][0] ?? null])}`, async () => {
        const failed = this.workspaceFailures.get(batch.workspaceId);
        if (failed) throw failed;
        const response = await this.request({ type: "commit", commandId: crypto.randomUUID(), batch: frozen });
        if (response.type !== "result" || !response.receipt || response.receipt.batchId !== batch.batchId) throw new Error("CLIENT_DB_WRITER_RECEIPT_INVALID");
        state.receipt = response.receipt;
        if (response.receipt.indexedCount === response.receipt.messages.length) this.finishIndexes(state);
        else this.workspacePending.set(batch.workspaceId, batch.batchId);
        return response.receipt;
      }, batch.workspaceId, batch.batchId).then(value => value as LocalEventCommitReceipt, cause => {
        this.workspaceFailures.set(batch.workspaceId, cause); indexed.reject(cause); release();
        this.releaseBudget(state); this.batches.delete(batch.batchId); throw cause;
      });
      this.batches.set(batch.batchId, state);
      return state.committed;
    } catch (cause) { return Promise.reject(cause); }
  }

  /** 仅由真实索引 owner 调用；持久确认完整批次后才开放后继提交及读屏障。 */
  async indexDatabase(workspaceId: WorkspaceId, batchId: string): Promise<{ localThreadIds?: import("@codeflowai/shared").ThreadId[] }> {
    return await this.enqueue("control:database-index", async () => {
      const response = await this.request({ type: "indexDatabase", commandId: crypto.randomUUID(), workspaceId, batchId });
      if (response.type !== "result") throw new Error("CLIENT_DB_WRITER_RECEIPT_INVALID");
      return response.localThreadIds ? { localThreadIds: response.localThreadIds } : {};
    }, workspaceId, batchId);
  }

  /** 必需副作用owner收口后推进可见水位，数据库阶段不代替文件及运行态收尾。 */
  completeIndexes(workspaceId: WorkspaceId, batchId: string, indexedCount: number): Promise<number> {
    return this.enqueue("control:index", async () => {
      const state = this.batches.get(batchId);
      if (state && (state.batch.workspaceId !== workspaceId || !state.receipt)) throw new Error("CLIENT_DB_WRITER_INDEX_OWNER_INVALID");
      const response = await this.request({ type: "indexed", commandId: crypto.randomUUID(), workspaceId, batchId, indexedCount });
      if (response.type !== "result" || typeof response.readyThroughSeq !== "number") throw new Error("CLIENT_DB_WRITER_RECEIPT_INVALID");
      if (state?.receipt) {
        state.receipt.indexedCount = indexedCount; state.receipt.indexedThroughSeq = response.readyThroughSeq;
        if (indexedCount === state.receipt.messages.length) this.finishIndexes(state);
      }
      return response.readyThroughSeq;
    }, workspaceId, batchId);
  }

  /** 索引失败冻结所属 W，正文不撤销，其他工作区继续轮转。 */
  failIndexes(workspaceId: WorkspaceId, batchId: string, cause: unknown): void {
    const state = this.batches.get(batchId);
    if (!state || state.batch.workspaceId !== workspaceId) throw new Error("CLIENT_DB_WRITER_INDEX_OWNER_INVALID");
    this.workspaceFailures.set(workspaceId, cause);
    state.indexed.reject(cause);
    this.schedule();
  }

  /** 等待调用时已准入的本回合正文和真实索引，不推导引擎运行终态。 */
  async flushTurn(scope: TurnScope): Promise<void> {
    const selected = [...this.batches.values()].filter(({ batch }) => batch.workspaceId === scope.workspaceId
      && batch.ownerGeneration === scope.ownerGeneration && batch.events[0]?.event.threadId === scope.threadId
      && (scope.turnId === undefined || (batch.turnId ?? eventTurnId(batch.events[0]!.event)) === scope.turnId));
    await Promise.all(selected.map(async state => { await state.committed; await state.indexed.promise; }));
  }

  /** 冻结调用时已准入集合并等待索引，随后在串行读屏障读取真实可见水位。 */
  async readReadyThroughSeq(workspaceId: WorkspaceId): Promise<number> {
    const selected = [...this.batches.values()].filter(state => state.batch.workspaceId === workspaceId);
    await Promise.all(selected.map(async state => { await state.committed; await state.indexed.promise; }));
    return this.enqueue("reader:ready", async () => {
      const response = await this.request({ type: "readySeq", commandId: crypto.randomUUID(), workspaceId });
      if (response.type !== "result" || typeof response.readyThroughSeq !== "number") throw new Error("CLIENT_DB_WRITER_RECEIPT_INVALID");
      return response.readyThroughSeq;
    }, workspaceId);
  }

  /** 授予短同步 A/W 许可，DEBUG 分别记录会话等关键请求的排队与执行时间。 */
  withLegacyDatabase<T>(requestId: string, operation: () => T): Promise<T> {
    const context = { ...getSqliteDiagnosticContext(), requestId };
    const debug = logger.isDebugEnabled() && ["threads.sendMessage", "runtime.info", "threads.list", "threads.groups.list", "orch.instances.list"]
      .includes(context.operation ?? "");
    const queuedAt = debug ? performance.now() : 0;
    const fields = { requestId, method: context.operation };
    if (debug) {
      const active = this.active;
      const parked = [...this.jobs.values()].find(queue => queue[0]?.retryAt !== undefined)?.[0];
      logger.debug("client-db", "desktop request writer admission", { ...fields, phase: "queued",
        queuedLanes: this.jobs.size, activeLane: active?.lane, activeRequestId: active?.requestId,
        activeBatchId: active?.batchId, activeMs: active?.startedAt === undefined ? undefined : Date.now() - active.startedAt,
        parkedWorkspaceId: parked?.workspaceId, parkedRequestId: parked?.requestId,
        pendingCommandType: this.pendingCommands.values().next().value?.type });
    }
    return this.enqueue("legacy", async () => {
      if (!requestId) throw new Error("CLIENT_DB_LEGACY_REQUEST_ID_REQUIRED");
      const admittedAt = debug ? performance.now() : 0;
      if (debug) logger.debug("client-db", "desktop request writer admission", { ...fields, phase: "admitted",
        queueWaitMs: Math.round(admittedAt - queuedAt) });
      let result: T;
      try { result = withSqliteDiagnosticContext(context, () => this.synchronous(operation)); }
      catch (error) {
        if (debug) {
          try { logger.debug("client-db", "desktop request writer admission", { ...fields, phase: "failed",
            executionMs: Math.round(performance.now() - admittedAt) }); }
          catch (diagnosticError) { throw new AggregateError([error, diagnosticError], "CLIENT_DB_OPERATION_LOG_FAILED", { cause: error }); }
        }
        throw error;
      }
      if (debug) logger.debug("client-db", "desktop request writer admission", { ...fields, phase: "completed",
        executionMs: Math.round(performance.now() - admittedAt) });
      return result;
    });
  }

  /** 空闲时授予独立维护进程一批工作，避免与正常写入及未确认事件竞写。 */
  async runIdleWorkspaceMaintenance<T>(workspaceId: WorkspaceId, operation: (
    prepare: <R>(callback: () => R) => R, keepConnectionOpen: () => Promise<boolean>,
  ) => Promise<T>): Promise<T | null> {
    const assertAvailable = (): void => {
      const failed = this.workspaceFailures.get(workspaceId);
      if (this.fatal || failed) throw this.fatal ?? failed;
    };
    const hasActiveBatches = (): boolean => [...this.batches.values()].some(state => !this.workspaceFailures.has(state.batch.workspaceId));
    assertAvailable();
    if (this.active || this.jobs.size || hasActiveBatches()) return null;
    return this.enqueue("maintenance", async () => {
      assertAvailable();
      if (this.jobs.size || hasActiveBatches()) return null;
      return operation(callback => this.synchronous(callback), async () => {
        // 复用 Writer 的连接缓存，避免清理连接每批成为最后一个可写连接并触发关闭检查点。
        const response = await this.request({ type: "maintenanceConnection", commandId: crypto.randomUUID(), workspaceId });
        if (response.type !== "result") throw new Error("CLIENT_DB_WRITER_RECEIPT_INVALID");
        return !this.jobs.size && !hasActiveBatches();
      });
    }, workspaceId);
  }

  /** 获取失败只停放所属W，下一次准入前复核原预算；回调开始后绝不重放。 */
  withExclusiveWorkspaceDatabase<T>(requestId: string, workspaceId: WorkspaceId, operation: () => T, batchId?: string): Promise<T> {
    const context = { ...getSqliteDiagnosticContext(), requestId, workspaceId, batchId, operation: "workspace.effects" };
    let deadlineAt: number | undefined, yieldedAt: number | undefined;
    let waitingReported = false;
    let lastLock: { cause: unknown; errcode: number } | null = null;
    let attempts = 0, synchronousAttemptMs = 0, retryYieldMs = 0, requestedRetryDelayMs = 0;
    return this.enqueue("legacy:exclusive", async () => {
      if (!requestId) throw new Error("CLIENT_DB_LEGACY_REQUEST_ID_REQUIRED");
      const deadline = deadlineAt ??= Date.now() + this.lockTimeoutMs;
      if (yieldedAt !== undefined) { retryYieldMs += Math.max(0, Date.now() - yieldedAt); yieldedAt = undefined; }
      if (this.fatal) throw this.fatal;
      if (this.closed || this.terminating) throw new Error("CLIENT_DB_WRITER_CLOSED");
      if (lastLock && Date.now() >= deadline) {
        const waitingMs = Math.max(0, Date.now() - (deadline - this.lockTimeoutMs));
        try {
          logger.error("event-writer", "workspace database lock wait timed out", {
            errorCode: "CLIENT_DB_LOCK_TIMEOUT", requestId, workspaceId, phase: "exclusive-acquire",
            sqliteCode: lastLock.errcode, waitingMs, timeoutMs: this.lockTimeoutMs,
            faultId: requestId, batchId: batchId ?? null, lockOwner: "unknown",
            attempts, synchronousAttemptMs, retryYieldMs, requestedRetryDelayMs, sqliteFailure: getSqliteErrorDiagnostics(lastLock.cause),
            rootCause: { code: "ERR_SQLITE_ERROR", errcode: lastLock.errcode },
            coordinator: this.databaseCoordinatorSnapshot(workspaceId),
          });
        } catch (diagnosticError) {
          throw new AggregateError([lastLock.cause, diagnosticError], "CLIENT_DB_LOCK_TIMEOUT_DIAGNOSTIC_FAILED", { cause: lastLock.cause });
        }
        throw Object.assign(new Error("等待工作区数据库锁超时", { cause: lastLock.cause }), {
          code: "CLIENT_DB_LOCK_TIMEOUT", requestId, workspaceId, phase: "exclusive-acquire", sqliteCode: lastLock.errcode,
          faultId: requestId, batchId, lockOwner: "unknown",
        });
      }
      const batch = batchId ? this.batches.get(batchId) : undefined;
      if (batchId && (!batch?.receipt || batch.batch.workspaceId !== workspaceId)) throw new Error("CLIENT_DB_WRITER_INDEX_OWNER_INVALID");
      let entered = false;
      const attemptedAt = Date.now();
      attempts++;
      try {
        const execute = () => withSqliteDiagnosticContext(context, () => this.synchronous(() => {
          const scoped = this.options.db.forWorkspace(workspaceId);
          return scoped.withWorkspaceCoreRepos(workspaceId, () => scoped.db.transaction(() => {
            entered = true;
            synchronousAttemptMs += Math.max(0, Date.now() - attemptedAt);
            if (waitingReported) logger.info("event-writer", "workspace lock acquired before effects", {
              errorCode: "CLIENT_DB_LOCK_ACQUIRED", requestId, workspaceId, batchId: batchId ?? null,
              attempts, waitingMs: Math.max(0, Date.now() - (deadline - this.lockTimeoutMs)),
              synchronousAttemptMs, retryYieldMs, requestedRetryDelayMs, coordinator: this.databaseCoordinatorSnapshot(workspaceId),
            });
            return this.synchronous(operation) as T & (T extends PromiseLike<unknown> ? never : unknown);
          }, { mode: "exclusive", requireOutermost: true })());
        })) as T;
        return batch?.release.run ? batch.release.run(execute) : execute();
      } catch (error) {
        const lock = !entered ? sqliteLockBeforeCallback(error) : null;
        if (!lock) throw error;
        synchronousAttemptMs += Math.max(0, Date.now() - attemptedAt);
        lastLock = { cause: error, errcode: lock.errcode };
        if (!waitingReported) {
          waitingReported = true;
          try {
            logger.warn("event-writer", "waiting for workspace lock before effects", {
              errorCode: "CLIENT_DB_LOCK_WAIT", requestId, workspaceId, phase: "exclusive-acquire",
              rootCause: { code: "ERR_SQLITE_ERROR", errcode: lock.errcode }, sqliteCode: lock.errcode,
              waitingMs: Math.max(0, Date.now() - (deadline - this.lockTimeoutMs)), timeoutMs: this.lockTimeoutMs,
              faultId: requestId, batchId: batchId ?? null, lockOwner: "unknown",
              attempts, synchronousAttemptMs, retryYieldMs, requestedRetryDelayMs, sqliteFailure: getSqliteErrorDiagnostics(error),
              coordinator: this.databaseCoordinatorSnapshot(workspaceId),
            });
          } catch (diagnosticError) {
            throw new AggregateError([error, diagnosticError], "CLIENT_DB_LOCK_DIAGNOSTIC_FAILED", { cause: error });
          }
        }
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          const delayMs = Math.min(25, remaining);
          requestedRetryDelayMs += delayMs;
          yieldedAt = Date.now();
          throw new WorkspaceLockRetry(yieldedAt + delayMs);
        }
        throw new WorkspaceLockRetry(Date.now());
      }
    }, workspaceId, batchId);
  }

  /** Reader 与写 Worker 共用全局队列，主线程准备及诊断仅持同步许可。 */
  createReaderCoordinator(): ClientDbReadCoordinator {
    return {
      run: (requestId, workspaceId, operation) => this.enqueue("reader", async () => {
        if (!requestId) throw new Error("CLIENT_DB_READER_REQUEST_ID_REQUIRED");
        const failed = this.workspaceFailures.get(workspaceId);
        if (failed) throw failed;
        await this.request({ type: "readySeq", commandId: crypto.randomUUID(), workspaceId });
        return await withSqliteDiagnosticContext({ requestId, workspaceId, operation: "reader.coordinator" }, operation);
      }, workspaceId),
      synchronous: operation => {
        if (this.active?.lane !== "reader") throw new Error("CLIENT_DB_READER_ACCESS_REQUIRED");
        return this.synchronous(operation);
      },
    };
  }

  /** 历史查询先在写入队列外串行等待，再申请物理库租约。 */
  async readAcceptanceHistory(
    input: { requestId: string; workspaceId: WorkspaceId; threadId: ThreadId; turnId: TurnId },
    read: (source: WorkspaceReaderSourceLease["source"], request: { threadId: ThreadId; turnId: TurnId; allowIndexBuild: boolean }) => Promise<string[]>,
    assertAvailable: () => void,
  ): Promise<string[]> {
    this.assertOpen();
    const previous = this.acceptanceHistoryTail;
    const next = deferred<void>();
    this.acceptanceHistoryTail = next.promise;
    try {
      await previous;
      this.assertOpen();
      assertAvailable();
      return await this.readAcceptanceHistoryWithLease(input, read, assertAvailable);
    } finally { next.resolve(); }
  }

  /** 已有索引时只在队列内获取租约；旧库在独占期间关闭旧连接后补建。 */
  private async readAcceptanceHistoryWithLease(
    input: { requestId: string; workspaceId: WorkspaceId; threadId: ThreadId; turnId: TurnId },
    read: (source: WorkspaceReaderSourceLease["source"], request: { threadId: ThreadId; turnId: TurnId; allowIndexBuild: boolean }) => Promise<string[]>,
    assertAvailable: () => void,
  ): Promise<string[]> {
    const { requestId, workspaceId, threadId, turnId } = input;
    const coordinator = this.createReaderCoordinator();
    /** 只在回执或子进程退出后释放物理库租约。 */
    const run = async (lease: WorkspaceReaderSourceLease, allowIndexBuild: boolean): Promise<string[]> => {
      assertAvailable();
      lease.verify();
      const texts = await read(lease.source, { threadId, turnId, allowIndexBuild });
      lease.verify();
      return texts;
    };
    const prepared = await coordinator.run(requestId, workspaceId, async () => {
      assertAvailable();
      const lease = coordinator.synchronous(() => this.options.db.acquireWorkspaceReaderSource(workspaceId));
      if (!lease) throw new Error("KNOWLEDGE_ACCEPTANCE_HISTORY_DATABASE_MISSING");
      let handedOff = false;
      try {
        lease.verify();
        const indexed = coordinator.synchronous(() => hasConversationEventTypeIndex(this.options.db.forWorkspace(workspaceId, { readonly: true }).db));
        if (indexed) {
          handedOff = true;
          return { lease };
        }
        await this.request({ type: "drainWorkspace", commandId: crypto.randomUUID(), workspaceId });
        return { texts: await run(lease, true) };
      } finally { if (!handedOff) lease.release(); }
    });
    if (!prepared.lease) return prepared.texts;
    try { return await run(prepared.lease, false); }
    finally { prepared.lease.release(); }
  }

  /** 等已接收索引完成后关闭真实 W 连接，迁移 owner 继续持外层准入门禁。 */
  async drainWorkspace(workspaceId: WorkspaceId): Promise<void> {
    const selected = [...this.batches.values()].filter(state => state.batch.workspaceId === workspaceId);
    await Promise.all(selected.map(async state => { await state.committed; await state.indexed.promise; }));
    await this.enqueue("control:drain", () => this.request({ type: "drainWorkspace", commandId: crypto.randomUUID(), workspaceId }), workspaceId);
  }

  /** 拒绝新准入并收口原 Worker；正文未索引时关闭必须报告未完成。 */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = this.runClose();
    return this.closePromise;
  }

  /** 只在完整索引 ACK 后释放门禁和回合等待。 */
  private finishIndexes(state: BatchState): void {
    if (this.workspacePending.get(state.batch.workspaceId) === state.batch.batchId) this.workspacePending.delete(state.batch.workspaceId);
    this.workspaceFailures.delete(state.batch.workspaceId);
    state.indexed.resolve(); state.release(); this.releaseBudget(state); this.batches.delete(state.batch.batchId); this.schedule();
  }

  /** 队列及未索引回执共用同一容量预算，每批仅释放一次。 */
  private releaseBudget(state: BatchState): void {
    if (!state.counted) return;
    state.counted = false;
    this.pendingEvents -= state.batch.events.length; this.pendingBytes -= state.bytes;
  }

  /** 同步许可不可跨异步边界，即便旧函数返回 Promise 也立即撤销。 */
  private synchronous<T>(operation: () => T): T {
    this.permitDepth++;
    try {
      const value = operation();
      if (value && (typeof value === "object" || typeof value === "function") && typeof (value as { then?: unknown }).then === "function") throw new Error("CLIENT_DB_LEGACY_CALLBACK_MUST_BE_SYNCHRONOUS");
      return value;
    } finally { this.permitDepth--; }
  }

  /** 不包含SQL或事件正文的工作区协调器现场快照。 */
  private databaseCoordinatorSnapshot(workspaceId: WorkspaceId): Record<string, unknown> {
    const active = this.active;
    return {
      active: active ? { lane: active.lane, workspaceId: active.workspaceId ?? null, batchId: active.batchId ?? null,
        queueWaitMs: (active.startedAt ?? Date.now()) - active.queuedAt, activeMs: active.startedAt === undefined ? 0 : Math.max(0, Date.now() - active.startedAt) } : null,
      sqlite: getSqliteDiagnostics(),
      writerWorker: { pendingCommands: this.pending.size, lastSnapshot: this.lastWorkerDiagnostics,
        snapshotAgeMs: this.lastWorkerDiagnostics ? Math.max(0, Date.now() - this.lastWorkerDiagnostics.capturedAt) : null },
      readerWorker: this.options.reader?.diagnostics() ?? null,
      coverage: "wrapper connections only; worker snapshots are historical; external lock owner unknown",
      queuedLaneCount: this.jobs.size,
      queued: [...this.jobs].slice(0, 16).flatMap(([lane, jobs]) => {
        const matching = jobs.filter(job => job.workspaceId === workspaceId || job.workspaceId == null);
        return matching.length ? [{ lane, count: matching.length, retryAt: matching[0]?.retryAt ?? null,
          batchIds: matching.flatMap(job => job.batchId ? [job.batchId] : []).slice(0, 16) }] : [];
      }),
      pendingBatchCount: this.batches.size,
      pendingBatches: [...this.batches.values()]
        .filter(state => state.batch.workspaceId === workspaceId).slice(0, 16)
        .map(state => ({ batchId: state.batch.batchId, threadId: state.batch.events[0]?.event.threadId, turnId: state.batch.turnId,
          eventCount: state.batch.events.length, eventTypes: [...new Set(state.batch.events.map(message => message.t === "conversation.event" ? message.event.type : "raw.event"))],
          committed: Boolean(state.receipt), indexedCount: state.receipt?.indexedCount ?? 0 })),
      workspacePendingBatchId: this.workspacePending.get(workspaceId) ?? null,
      workspaceFailed: this.workspaceFailures.has(workspaceId),
    };
  }

  /** 队列只保存预算内的批次；回合队列每次移到尾部以避免持续输出独占。 */
  private enqueue<T>(lane: string, run: () => Promise<T>, workspaceId?: WorkspaceId, batchId?: string): Promise<T> {
    if (this.fatal || this.closed) return Promise.reject(this.fatal ?? new Error("CLIENT_DB_WRITER_CLOSED"));
    return new Promise<T>((resolve, reject) => {
      const queueKey = workspaceId ? JSON.stringify([lane, workspaceId]) : lane;
      const queue = this.jobs.get(queueKey) ?? [];
      const requestId = logger.isDebugEnabled() ? getSqliteDiagnosticContext().requestId : undefined;
      queue.push({ lane, run, resolve, reject, workspaceId, batchId, queuedAt: Date.now(), requestId }); this.jobs.set(queueKey, queue); this.schedule();
    });
  }

  /** 将下一批派发留到事件循环，取消和控制消息可以先进入。 */
  private schedule(): void {
    if (this.active || this.scheduled || this.fatal || this.closed) return;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (!this.jobs.size) { for (const done of this.idleWaiters) done(); this.idleWaiters.clear(); return; }
    this.scheduled = setImmediate(() => { this.scheduled = null; void this.runNext(); });
  }

  /** 一个真实数据库操作完成后再准入下一个，失败只拒绝所属 job。 */
  private async runNext(): Promise<void> {
    const parked = [...this.jobs.values()].flatMap(queue => queue.filter(job => job.retryAt !== undefined));
    let nextRetryAt = Infinity;
    for (const [lane, queue] of this.jobs) {
      const job = queue[0]!;
      if (job.retryAt !== undefined && job.retryAt > Date.now()) { nextRetryAt = Math.min(nextRetryAt, job.retryAt); continue; }
      // 未声明作用域的旧回调可能访问任何W，不能越过停放中的独占操作。
      if (parked.some(owner => owner !== job && (!job.workspaceId || owner.workspaceId === job.workspaceId))) continue;
      const blocking = job.workspaceId && this.workspacePending.get(job.workspaceId);
      const waitsForIndexes = job.lane.startsWith("turn:") || job.lane === "reader" || job.lane === "reader:ready";
      if (waitsForIndexes && blocking && blocking !== job.batchId && !this.workspaceFailures.has(job.workspaceId!)) continue;
      queue.shift(); this.jobs.delete(lane); if (queue.length) this.jobs.set(lane, queue);
      this.active = job;
      job.startedAt = Date.now();
      try { await this.ready(); job.resolve(await job.run()); }
      catch (cause) {
        if (cause instanceof WorkspaceLockRetry && !this.fatal && !this.closed && !this.terminating) {
          job.retryAt = cause.retryAt;
          const remaining = this.jobs.get(lane) ?? [];
          remaining.unshift(job); this.jobs.set(lane, remaining);
        } else job.reject(this.fatal ?? cause);
      }
      finally { this.active = null; this.schedule(); }
      return;
    }
    if (Number.isFinite(nextRetryAt)) this.retryTimer = setTimeout(() => { this.retryTimer = null; this.schedule(); }, Math.max(0, nextRetryAt - Date.now()));
  }

  /** 关联原命令回执。计时器明显晚到时给消息循环一次有界的恢复机会。 */
  private request(command: ClientDbWriterCommand): Promise<WriterResult> {
    if (this.fatal) return Promise.reject(this.fatal);
    const pending: WriterPending = deferred<WriterResult>();
    const startedAt = performance.now();
    const { commandId, type: commandType } = command;
    const workspaceId = commandType === "commit" ? command.batch.workspaceId : "workspaceId" in command ? command.workspaceId : undefined;
    const batchId = commandType === "commit" ? command.batch.batchId : "batchId" in command ? command.batchId : undefined;
    const diagnosticFields = { requestId: commandId, parentRequestId: getSqliteDiagnosticContext().requestId,
      pid: process.pid, writerEpoch: this.writerEpoch, commandType, workspaceId, batchId, timeoutMs: this.timeoutMs };
    let graceMs = 0;
    if (this.debugCommands) pending.trace = (phase, message) => logger.debug("event-writer", "writer command phase", {
      ...diagnosticFields, phase, elapsedMs: Math.round(performance.now() - startedAt), graceMs,
      workerStartedAt: message?.type === "commandStarted" ? message.workerStartedAt : undefined,
      responseType: message?.type, workerElapsedMs: message?.workerElapsedMs,
    });
    /** 保留命令身份和超时阶段，诊断失败时合并原超时并沿现有故障入口退出。 */
    const failTimeout = (graceMs: number, diagnosticFailure?: { cause: unknown }): void => {
      const code = "CLIENT_DB_WRITER_ACK_TIMEOUT";
      const fields = { ...diagnosticFields, code, graceMs, workerStarted: pending.workerStarted,
        elapsedMs: Math.round(performance.now() - startedAt) };
      const error = Object.assign(new Error(code), fields);
      if (diagnosticFailure) {
        this.fail(new AggregateError([error, diagnosticFailure.cause], code, { cause: error }));
        return;
      }
      try { logger.error("event-writer", "writer acknowledgement timed out", fields); }
      catch (cause) { this.fail(new AggregateError([error, cause], code, { cause: error })); return; }
      this.fail(error);
    };
    let timer = setTimeout(() => {
      const timerLagMs = Math.round(performance.now() - startedAt - this.timeoutMs);
      if (timerLagMs < ACK_TIMER_LAG_THRESHOLD_MS) { failTimeout(0); return; }
      graceMs = Math.min(this.timeoutMs, ACK_RECOVERY_GRACE_MS);
      try {
        logger.warn("event-writer", "writer acknowledgement timer delayed", {
          ...diagnosticFields, code: "CLIENT_DB_WRITER_ACK_TIMER_DELAYED", timerLagMs, graceMs, workerStarted: pending.workerStarted,
        });
      } catch (cause) { failTimeout(0, { cause }); return; }
      timer = setTimeout(() => failTimeout(graceMs), graceMs);
    }, this.timeoutMs);
    this.pending.set(command.commandId, pending);
    this.pendingCommands.set(command.commandId, command);
    try { pending.trace?.("dispatch"); }
    catch (cause) { this.fail(new Error("CLIENT_DB_WRITER_COMMAND_DIAGNOSTIC_FAILED", { cause })); }
    try { if (!this.fatal) this.worker.postMessage(command); }
    catch (cause) { this.fail(new Error("CLIENT_DB_WRITER_SEND_FAILED", { cause })); }
    return pending.promise.finally(() => { clearTimeout(timer); this.pending.delete(command.commandId); this.pendingCommands.delete(command.commandId); });
  }

  /** 只接受当前命令回执；未知或畸形消息使服务显式失败。 */
  private onMessage(message: ClientDbWriterMessage): void {
    if (!message || typeof message !== "object") { this.fail(new Error("CLIENT_DB_WRITER_PROTOCOL_INVALID")); return; }
    if (message.sqliteDiagnostics !== undefined) {
      try { this.lastWorkerDiagnostics = readSqliteDiagnostics(message.sqliteDiagnostics); }
      catch (cause) { this.fail(new Error("CLIENT_DB_WRITER_DIAGNOSTIC_PROTOCOL_INVALID", { cause })); return; }
    }
    if (message.type === "ready") {
      if (message.protocolVersion !== CLIENT_DB_WRITER_PROTOCOL_VERSION) { this.fail(new Error("CLIENT_DB_WRITER_PROTOCOL_INVALID")); return; }
      clearTimeout(this.readyTimer); this.readyState.resolve(null); return;
    }
    if (message.type === "fatal") {
      if (!message.error || typeof message.error.code !== "string" || typeof message.error.message !== "string") { this.fail(new Error("CLIENT_DB_WRITER_PROTOCOL_INVALID")); return; }
      const original = Object.assign(new Error(message.error.message), message.error);
      try {
        logger.error("event-writer", "database worker lifecycle failed", { errorCode: message.error.code,
          requestId: message.error.requestId, workspaceId: message.error.workspaceId, batchId: message.error.batchId,
          commandType: message.error.commandType, phase: message.error.phase, sqliteCode: message.error.sqliteCode,
          rootCause: message.error.rootCause, sqliteFailure: message.error.sqliteFailure, workerSnapshot: this.lastWorkerDiagnostics });
      } catch (diagnosticError) {
        this.fail(new AggregateError([original, diagnosticError], "CLIENT_DB_WRITER_FATAL_DIAGNOSTIC_FAILED", { cause: original })); return;
      }
      this.fail(original); return;
    }
    const pending = this.pending.get(message.commandId);
    if (!pending) { this.fail(new Error("CLIENT_DB_WRITER_RESPONSE_MISMATCH")); return; }
    if (message.type === "commandStarted") {
      if (!pending.trace || pending.workerStarted || !Number.isSafeInteger(message.workerStartedAt)) {
        this.fail(new Error("CLIENT_DB_WRITER_PROTOCOL_INVALID")); return;
      }
      pending.workerStarted = true;
    }
    try { pending.trace?.(message.type === "commandStarted" ? "worker_started" : "ack_received", message); }
    catch (cause) { this.fail(new Error("CLIENT_DB_WRITER_COMMAND_DIAGNOSTIC_FAILED", { cause })); return; }
    if (message.type === "commandStarted") return;
    if (message.type === "failed") {
      if (!message.error || typeof message.error.code !== "string" || typeof message.error.message !== "string") { this.fail(new Error("CLIENT_DB_WRITER_PROTOCOL_INVALID")); return; }
      const original = Object.assign(new Error(message.error.message), message.error);
      try {
        const command = this.pendingCommands.get(message.commandId);
        logger.error("event-writer", "database worker command failed", {
          errorCode: message.error.code, requestId: message.commandId, workspaceId: message.error.workspaceId,
          batchId: message.error.batchId, commandType: command?.type ?? message.error.commandType,
          phase: message.error.phase, sqliteCode: message.error.sqliteCode, rootCause: message.error.rootCause,
          sqliteFailure: message.error.sqliteFailure,
          threadId: command?.type === "commit" ? command.batch.events[0]?.event.threadId : undefined,
          turnId: command?.type === "commit" ? command.batch.turnId : undefined,
          coordinator: message.error.workspaceId ? this.databaseCoordinatorSnapshot(message.error.workspaceId) : undefined,
        });
      } catch (diagnosticError) {
        pending.reject(new AggregateError([original, diagnosticError], "CLIENT_DB_WRITER_FAILURE_DIAGNOSTIC_FAILED", { cause: original }));
        return;
      }
      pending.reject(original);
    }
    else if (message.type === "closed") { this.closed = true; pending.resolve(message); }
    else if (message.type === "result") pending.resolve(message);
    else this.fail(new Error("CLIENT_DB_WRITER_PROTOCOL_INVALID"));
  }

  /** 首次线程故障拒绝所有等待，并保留根因供关闭/原 owner 消费。 */
  private fail(error: Error): void {
    if (this.fatal) return;
    this.fatal = error; clearTimeout(this.readyTimer); this.readyState.resolve(error);
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    for (const pending of this.pending.values()) pending.reject(error);
    for (const queue of this.jobs.values()) for (const job of queue) job.reject(error);
    this.jobs.clear();
    for (const done of this.idleWaiters) done(); this.idleWaiters.clear();
    for (const state of this.batches.values()) state.indexed.reject(error);
    try { this.options.onFatalError(error); }
    catch (cause) { this.fatal = new AggregateError([error, cause], "CLIENT_DB_WRITER_FATAL_HANDLER_FAILED", { cause: error }); }
  }

  /** 保持门禁直至线程真实退出；退出后才解除主线程断言。 */
  private async runClose(): Promise<void> {
    let failure: unknown = this.fatal;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.ready();
      await Promise.race([
        (async () => {
          await Promise.all([...this.batches.values()].map(async state => { await state.committed; await state.indexed.promise; }));
          if (this.active || this.jobs.size) await new Promise<void>(resolve => this.idleWaiters.add(resolve));
          if (this.fatal) throw this.fatal;
        })(),
        new Promise<never>((_resolve, reject) => { drainTimer = setTimeout(() => reject(new Error("CLIENT_DB_WRITER_DRAIN_TIMEOUT")), this.timeoutMs); }),
      ]);
      clearTimeout(drainTimer);
      await this.enqueue("control:close", async () => {
        if (this.batches.size) failure = new Error("CLIENT_DB_WRITER_INDEX_INCOMPLETE");
        const result = await this.request({ type: "close", commandId: crypto.randomUUID() });
        return result;
      });
      const code = await this.exited.promise;
      if (code !== 0) throw new Error("CLIENT_DB_WRITER_CLOSE_FAILED");
    } catch (cause) {
      failure = cause;
      // 仅本关闭 owner 已明确接管的 terminate 不再追加“意外退出”；原失败继续向上抛。
      this.terminating = true;
      try { await this.worker.terminate(); }
      catch (termination) { failure = new AggregateError([cause, termination], "CLIENT_DB_WRITER_CLOSE_FAILED", { cause }); }
    } finally {
      clearTimeout(drainTimer);
      this.closed = true;
      if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
      if (this.scheduled) clearImmediate(this.scheduled);
      for (const queue of this.jobs.values()) for (const job of queue) job.reject(failure ?? new Error("CLIENT_DB_WRITER_CLOSED"));
      this.jobs.clear();
      for (const state of this.batches.values()) { state.indexed.reject(failure ?? new Error("CLIENT_DB_WRITER_CLOSED")); state.release(); this.releaseBudget(state); }
      this.options.db.configureLegacyAccessGuard(null);
      this.options.reader?.setDatabaseCoordinator(null);
      this.unregisterDrain?.();
    }
    if (failure) throw failure;
  }

  /** 关闭/失败之后所有新事件立即拒绝。 */
  private assertOpen(): void {
    if (this.fatal) throw this.fatal;
    if (this.closing || this.closed) throw new Error("CLIENT_DB_WRITER_CLOSED");
  }
}

/** 延迟对象不隐式消费业务失败，由原调用方持有其 Promise。 */
function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"], reject!: Deferred<T>["reject"];
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** 上限与超时必须是正安全整数。 */
function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("CLIENT_DB_WRITER_CONFIG_INVALID");
  return value;
}

/** 仅解包原工作区存储边界；清理/回滚聚合失败不能被当成普通锁竞争重试。 */
function sqliteLockBeforeCallback(error: unknown): { errcode: number } | null {
  const failure = error as { code?: unknown; errcode?: unknown; cause?: unknown } | null;
  if (failure?.code === "WORKSPACE_EXECUTION_PROFILE_STORAGE_FAILED") return sqliteLockBeforeCallback(failure.cause);
  return failure?.code === "ERR_SQLITE_ERROR" && typeof failure.errcode === "number"
    && [5, 6].includes(failure.errcode & 255) ? { errcode: failure.errcode } : null;
}

/** canonical 的 turnId 属于 payload，raw 则保留 envelope 字段。 */
function eventTurnId(event: LocalEventBatch["events"][number]["event"]): string | null {
  const raw = event as { clientTurnId?: unknown; payload?: { turnId?: unknown } };
  const value = raw.clientTurnId ?? raw.payload?.turnId;
  return typeof value === "string" ? value : null;
}

/** 发布入口同目录解析，开发入口使用既有 tsx Worker bootstrap。 */
function createWorker(configuredPath: string | undefined, workerData: import("./clientDbWriterProtocol.js").ClientDbWriterWorkerData): Worker {
  const bundle = typeof __filename === "string" ? path.dirname(__filename) : path.dirname(path.resolve(process.argv[1] ?? ""));
  const candidates = configuredPath ? [path.resolve(configuredPath)] : [path.join(bundle, "clientDbWriterWorker.cjs"),
    path.resolve("src/db/clientDbWriterWorker.ts"), path.resolve("apps/desktop/client/src/db/clientDbWriterWorker.ts")];
  const workerPath = candidates.find(candidate => fs.existsSync(candidate));
  if (!workerPath) throw new Error("CLIENT_DB_WRITER_ENTRY_NOT_FOUND");
  if (!workerPath.endsWith(".ts")) return new Worker(pathToFileURL(workerPath), { workerData });
  const require = createRequire(path.resolve(process.argv[1] ?? "package.json"));
  const bootstrap = `import { tsImport } from ${JSON.stringify(pathToFileURL(require.resolve("tsx/esm/api")).href)}; await tsImport(${JSON.stringify(pathToFileURL(workerPath).href)}, import.meta.url);`;
  return new Worker(new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`), { execArgv: ["--conditions", "development"], workerData });
}
