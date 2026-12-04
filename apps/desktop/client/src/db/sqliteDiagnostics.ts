import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import path from "node:path";
import { threadId } from "node:worker_threads";

export type SqliteDiagnosticContext = { requestId?: string; workspaceId?: string; batchId?: string; operation?: string };
type SqlDescription = { sqlFingerprint: string; sqlKind: string; transactionMode: "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE" | null };
type Operation = SqlDescription & { operation: string; startedAt: number; context: SqliteDiagnosticContext | null };
export type SqliteConnectionSnapshot = {
  connectionId: string; databaseKey: string; databaseKind: string; readonly: boolean;
  busyTimeoutMs: number | null; transactionMode: SqlDescription["transactionMode"];
  nativeOpen: boolean | null; nativeInTransaction: boolean | null; transactionAgeMs: number | null; transactionContext: SqliteDiagnosticContext | null;
  activeIterators: number; iteratorAgeMs: number | null; lastContext: SqliteDiagnosticContext | null;
  current: (Operation & { elapsedMs: number }) | null;
  lastOperation: (Operation & { elapsedMs: number }) | null;
};
export type SqliteDiagnosticsSnapshot = {
  capturedAt: number; pid: number; threadId: number; connectionCount: number; truncated: boolean;
  connections: SqliteConnectionSnapshot[];
  recentSlowOperations: Array<Operation & { elapsedMs: number; connectionId: string; databaseKey: string }>;
};
export type SqliteErrorDiagnostics = Operation & { connectionId: string; databaseKey: string; elapsedMs: number;
  callSites: string[]; connections: SqliteConnectionSnapshot[] };

const contexts = new AsyncLocalStorage<SqliteDiagnosticContext>();
const connections = new Map<string, WeakRef<SqliteConnectionDiagnostics>>();
const errors = new WeakMap<object, SqliteErrorDiagnostics>();
const recentSlowOperations: SqliteDiagnosticsSnapshot["recentSlowOperations"] = [];
let sequence = 0;

/** 固定关联字段跨原有异步队列传播，不收集请求正文、路径或凭据。 */
export function withSqliteDiagnosticContext<T>(context: SqliteDiagnosticContext, operation: () => T): T {
  const safe = Object.fromEntries(Object.entries({ ...contexts.getStore(), ...context })
    .filter(([key, value]) => ["requestId", "workspaceId", "batchId", "operation"].includes(key) && typeof value === "string")
    .map(([key, value]) => [key, String(value).slice(0, 300)]));
  return contexts.run(safe, operation);
}

/** 返回当前关联的不可变副本，供队列入队时冻结原请求。 */
export function getSqliteDiagnosticContext(): SqliteDiagnosticContext { return { ...contexts.getStore() }; }

/** SQL仅生成摘要和首关键字，不保存字面值、绑定参数或正文。 */
export function describeSqliteStatement(sql: string): SqlDescription {
  const begin = /^\s*BEGIN(?:\s+(DEFERRED|IMMEDIATE|EXCLUSIVE))?\b/iu.exec(sql);
  return { sqlFingerprint: createHash("sha256").update(sql).digest("hex"), sqlKind: /^\s*([A-Za-z]+)/.exec(sql)?.[1]?.toUpperCase() ?? "UNKNOWN",
    transactionMode: begin ? (begin[1]?.toUpperCase() ?? "DEFERRED") as SqlDescription["transactionMode"] : null };
}

/** 读取同线程已有连接内存状态，不执行查询、不额外申请数据库锁。 */
export function getSqliteDiagnostics(): SqliteDiagnosticsSnapshot {
  const live: SqliteConnectionSnapshot[] = [];
  for (const [key, reference] of connections) {
    const connection = reference.deref();
    if (!connection) { connections.delete(key); continue; }
    const snapshot = connection.snapshot();
    if (snapshot.nativeOpen === false) { connections.delete(key); continue; }
    live.push(snapshot);
  }
  return { capturedAt: Date.now(), pid: process.pid, threadId, connectionCount: live.length, truncated: live.length > 32,
    connections: live.slice(0, 32), recentSlowOperations: [...recentSlowOperations] };
}

/** 原错误即使被包装或连接已关闭，仍可回读失败当时现场；不解读未知访问器。 */
export function getSqliteErrorDiagnostics(error: unknown): SqliteErrorDiagnostics | null {
  const seen = new Set<object>();
  for (let depth = 0; error && typeof error === "object" && depth < 6; depth++) {
    if (seen.has(error)) return null;
    seen.add(error);
    const diagnostic = errors.get(error);
    if (diagnostic) return diagnostic;
    const descriptor = Object.getOwnPropertyDescriptor(error, "cause");
    error = descriptor && "value" in descriptor ? descriptor.value : undefined;
  }
  return null;
}

/** 仅保留工作区切换日志模式的固定阶段，支持 SQLite 异常及校验返回值失败。 */
export function getWorkspaceJournalFailurePhase(error: unknown): string | undefined {
  const operation = getSqliteErrorDiagnostics(error)?.context?.operation;
  for (let depth = 0; error && typeof error === "object" && depth < 6; depth++) {
    const phase: unknown = Object.getOwnPropertyDescriptor(error, "phase")?.value;
    if (phase === "workspace.journal-mode.wal" || phase === "workspace.journal-mode.delete") return phase;
    error = Object.getOwnPropertyDescriptor(error, "cause")?.value;
  }
  if (operation === "workspace.journal-mode.wal" || operation === "workspace.journal-mode.delete") return operation;
}

/** Worker附带诊断必须匹配有限字段，畸形协议显式失败，不把任意字段写进日志。 */
export function readSqliteDiagnostics(value: unknown): SqliteDiagnosticsSnapshot {
  const record = value as SqliteDiagnosticsSnapshot | null;
  const finite = (number: unknown) => typeof number === "number" && Number.isFinite(number) && number >= 0;
  const context = (item: SqliteDiagnosticContext | null) => item === null || Boolean(item && typeof item === "object"
    && Object.entries(item).every(([key, data]) => ["requestId", "workspaceId", "batchId", "operation"].includes(key) && typeof data === "string" && data.length <= 300));
  const operation = (item: (Operation & { elapsedMs: number }) | null) => item === null || Boolean(item && typeof item === "object"
    && Object.keys(item).every(key => ["operation", "startedAt", "context", "sqlFingerprint", "sqlKind", "transactionMode", "elapsedMs"].includes(key))
    && typeof item.operation === "string" && item.operation.length < 80 && /^[a-f0-9]{64}$/u.test(item.sqlFingerprint)
    && /^[A-Z]{1,32}$/u.test(item.sqlKind) && [null, "DEFERRED", "IMMEDIATE", "EXCLUSIVE"].includes(item.transactionMode)
    && finite(item.startedAt) && finite(item.elapsedMs) && context(item.context));
  const identity = (item: { connectionId: string; databaseKey: string }) => /^\d+:\d+:\d+$/u.test(item.connectionId) && /^[a-f0-9]{64}$/u.test(item.databaseKey);
  if (!record || typeof record !== "object" || Object.keys(record).some(key => !["capturedAt", "pid", "threadId", "connectionCount", "truncated", "connections", "recentSlowOperations"].includes(key))
    || !finite(record.capturedAt) || !finite(record.pid) || !finite(record.threadId) || !finite(record.connectionCount) || typeof record.truncated !== "boolean"
    || !Array.isArray(record.connections) || record.connections.length > 32 || !record.connections.every(item => item && typeof item === "object" && identity(item)
      && Object.keys(item).every(key => ["connectionId", "databaseKey", "databaseKind", "readonly", "busyTimeoutMs", "transactionMode", "nativeOpen", "nativeInTransaction", "transactionAgeMs", "transactionContext", "activeIterators", "iteratorAgeMs", "lastContext", "current", "lastOperation"].includes(key))
      && ["memory", "workspace.db", "codeflowai.db", "knowledge-search.sqlite", "file-index.db", "other"].includes(item.databaseKind)
      && typeof item.readonly === "boolean" && (item.nativeInTransaction === null || typeof item.nativeInTransaction === "boolean")
      && (item.nativeOpen === null || typeof item.nativeOpen === "boolean")
      && (item.busyTimeoutMs === null || finite(item.busyTimeoutMs)) && [null, "DEFERRED", "IMMEDIATE", "EXCLUSIVE"].includes(item.transactionMode)
      && (item.transactionAgeMs === null || finite(item.transactionAgeMs)) && (item.iteratorAgeMs === null || finite(item.iteratorAgeMs))
      && finite(item.activeIterators) && context(item.transactionContext) && context(item.lastContext) && operation(item.current) && operation(item.lastOperation))
    || !Array.isArray(record.recentSlowOperations) || record.recentSlowOperations.length > 8
    || !record.recentSlowOperations.every(item => item && typeof item === "object" && identity(item)
      && operation({ operation: item.operation, startedAt: item.startedAt, context: item.context, sqlFingerprint: item.sqlFingerprint, sqlKind: item.sqlKind, transactionMode: item.transactionMode, elapsedMs: item.elapsedMs })
      && Object.keys(item).every(key => ["operation", "startedAt", "context", "sqlFingerprint", "sqlKind", "transactionMode", "elapsedMs", "connectionId", "databaseKey"].includes(key)))) {
    throw new Error("SQLITE_DIAGNOSTIC_PROTOCOL_INVALID");
  }
  return record;
}

/** 连接生命周期内只记录少量诊断元数据；真实锁状态由原生连接提供。 */
export class SqliteConnectionDiagnostics {
  readonly connectionId = `${process.pid}:${threadId}:${++sequence}`;
  readonly databaseKey: string;
  readonly databaseKind: string;
  private transactionAt: number | null = null;
  private transactionContext: SqliteDiagnosticContext | null = null;
  private iteratorAt: number | null = null;
  private iteratorCount = 0;
  private current: Operation | null = null;
  private lastOperation: (Operation & { elapsedMs: number }) | null = null;
  private lastContext: SqliteDiagnosticContext | null = null;
  private transactionMode: SqlDescription["transactionMode"] = null;

  /** 路径只做进程间可比对的哈希，文件类型只允许已知名称。 */
  constructor(filename: string, private readonly readOnly: boolean, private readonly inTransaction: () => boolean | null,
    private readonly nativeOpen: () => boolean | null = () => null, private busyTimeoutMs: number | null = null) {
    const resolved = path.resolve(filename), key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    this.databaseKey = createHash("sha256").update(filename === ":memory:" ? this.connectionId : key).digest("hex");
    const basename = path.basename(filename);
    this.databaseKind = filename === ":memory:" ? "memory" : ["workspace.db", "codeflowai.db", "knowledge-search.sqlite", "file-index.db"].includes(basename) ? basename : "other";
    connections.set(this.connectionId, new WeakRef(this));
  }

  /** 包围真实同步操作；错误对象不替换，失败现场保存于弱引用。 */
  observe<T>(operation: string, statement: SqlDescription, execute: () => T): T {
    const previous = this.current;
    const current: Operation = { ...statement, operation, startedAt: Date.now(), context: contexts.getStore() ?? null };
    this.current = current;
    this.lastContext = current.context;
    let failure: { cause: unknown } | undefined;
    try { return execute(); }
    catch (error) { failure = { cause: error }; throw error; }
    finally {
      try {
        const elapsedMs = Math.max(0, Date.now() - current.startedAt);
        if (failure?.cause && typeof failure.cause === "object") {
          const callSites = this.callSites();
          errors.set(failure.cause, { ...current, connectionId: this.connectionId, databaseKey: this.databaseKey,
            elapsedMs, callSites, connections: getSqliteDiagnostics().connections });
        }
        const transaction = this.inTransaction();
        if (transaction === true && this.transactionAt === null) { this.transactionAt = current.startedAt; this.transactionContext = current.context; this.transactionMode = current.transactionMode; }
        if (transaction === false) { this.transactionAt = null; this.transactionContext = null; this.transactionMode = null; }
        this.lastOperation = { ...current, elapsedMs };
        if (elapsedMs >= 100) {
          recentSlowOperations.push({ ...current, elapsedMs, connectionId: this.connectionId, databaseKey: this.databaseKey });
          if (recentSlowOperations.length > 8) recentSlowOperations.shift();
        }
      } catch (diagnosticError) {
        if (failure) throw new AggregateError([failure.cause, diagnosticError], "SQLITE_DIAGNOSTIC_CAPTURE_FAILED", { cause: failure.cause });
        throw diagnosticError;
      } finally { this.current = previous; }
    }
  }

  /** 第一次实际拉取到结束之间标记游标，未消费的迭代器不误报为读锁。 */
  beginIterator(): () => void {
    this.iteratorCount++;
    this.iteratorAt ??= Date.now();
    let finished = false;
    return () => { if (finished) return; finished = true; if (--this.iteratorCount === 0) this.iteratorAt = null; };
  }

  /** 同步既有pragma入口成功修改的等待配置，不为诊断额外查询数据库。 */
  setBusyTimeoutMs(value: number): void { this.busyTimeoutMs = value; }

  /** 返回可日志化的有限现场；原生版本不支持事务状态时显式标null。 */
  snapshot(): SqliteConnectionSnapshot {
    const now = Date.now();
    return { connectionId: this.connectionId, databaseKey: this.databaseKey, databaseKind: this.databaseKind, readonly: this.readOnly, nativeOpen: this.nativeOpen(),
      busyTimeoutMs: this.busyTimeoutMs, transactionMode: this.transactionMode,
      nativeInTransaction: this.inTransaction(), transactionAgeMs: this.transactionAt === null ? null : Math.max(0, now - this.transactionAt),
      transactionContext: this.transactionContext, activeIterators: this.iteratorCount, iteratorAgeMs: this.iteratorAt === null ? null : Math.max(0, now - this.iteratorAt),
      lastContext: this.lastContext, current: this.current ? { ...this.current, elapsedMs: Math.max(0, now - this.current.startedAt) } : null,
      lastOperation: this.lastOperation };
  }

  /** 只在失败时采样有限调用位置；完整剥离含空格路径，保留函数和文件基名。 */
  private callSites(): string[] {
    return (new Error().stack ?? "").split("\n").slice(1)
      .filter(frame => !/sqliteDiagnostics\.[jt]s|sqliteDb\.[jt]s|node:internal/u.test(frame))
      .map(frame => frame.trim().replace(/(?:file:\/\/\/)?((?:[A-Za-z]:[\\/]|\/).+):(\d+):(\d+)\)?$/u,
        (location, filename: string, line: string, column: string) => `${path.win32.basename(filename.replaceAll("/", "\\"))}:${line}:${column}${location.endsWith(")") ? ")" : ""}`))
      .slice(0, 6).map(frame => frame.slice(0, 200));
  }

  /** 仅原生关闭成功后释放登记；关闭失败仍保留连接现场供追踪。 */
  closed(): void { connections.delete(this.connectionId); }
}
