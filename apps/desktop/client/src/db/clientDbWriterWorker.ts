import { parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";
import { openClientDb, type ClientDb } from "./clientDb.js";
import { createLocalEventPersistence } from "../runtime/localEventPersistence.js";
import { createLocalEventDatabaseIndex } from "../runtime/localEventIndex.js";
import { isDesktopLocalThreadAssetExecution } from "../orchestration/orchAssetAuthorityRuntimeReadService.js";
import { getSqliteDiagnostics, getSqliteErrorDiagnostics, getWorkspaceJournalFailurePhase, withSqliteDiagnosticContext } from "./sqliteDiagnostics.js";
import { describeSessionFailure } from "../diagnostics/sessionFailure.js";
import type { ThreadId } from "@codeflowai/shared";
import { CLIENT_DB_WRITER_PROTOCOL_VERSION, type ClientDbWriterCommand, type ClientDbWriterFailure,
  type ClientDbWriterMessage, type ClientDbWriterWorkerData } from "./clientDbWriterProtocol.js";

if (!parentPort) throw new Error("CLIENT_DB_WRITER_PARENT_REQUIRED");
const port = parentPort;
const debugCommands = (workerData as ClientDbWriterWorkerData | undefined)?.debugCommands === true;
let db: ClientDb | null = null;
let persistence: ReturnType<typeof createLocalEventPersistence> | null = null;
let closed = false;
let verifyApplicationIdentity: (() => void) | null = null;
const applyDatabaseIndex = createLocalEventDatabaseIndex();
let lastDiagnosticAt = 0;

/** 仅传固定错误码和安全身份；正文及数据库路径不跨失败协议传播。 */
function failure(cause: unknown, command?: ClientDbWriterCommand): ClientDbWriterFailure {
  const raw = cause instanceof Error ? cause.message : "";
  const code = /^[A-Z][A-Z0-9_]{0,95}$/u.test(raw) ? raw : "CLIENT_DB_WRITER_OPERATION_FAILED";
  const rootCause = describeSessionFailure(cause);
  const sqliteFailure = getSqliteErrorDiagnostics(cause);
  const journalPhase = getWorkspaceJournalFailurePhase(cause);
  let sqliteCause = rootCause;
  while (sqliteCause.sqliteCode === undefined && sqliteCause.cause) sqliteCause = sqliteCause.cause;
  return { code, message: code, requestId: command?.commandId, commandType: command?.type,
    phase: journalPhase ?? sqliteFailure?.operation ?? command?.type ?? "initialization",
    ...(sqliteCause.sqliteCode === undefined ? {} : { sqliteCode: sqliteCause.sqliteCode }),
    rootCause, sqliteFailure,
    ...(command && "workspaceId" in command ? { workspaceId: command.workspaceId } : {}),
    ...(command?.type === "commit" ? { workspaceId: command.batch.workspaceId, batchId: command.batch.batchId } : {}) };
}

/** Worker ACK 发送失败属于原线程致命故障，不能当作提交失败重写正文。 */
function post(message: ClientDbWriterMessage): void {
  const include = message.type === "failed" || message.type === "fatal" || Date.now() - lastDiagnosticAt >= 1000;
  if (include) lastDiagnosticAt = Date.now();
  port.postMessage(include ? { ...message, sqliteDiagnostics: getSqliteDiagnostics() } : message);
}

/** 每帧只执行一个有界同步段；连接之间不嵌套网络或主线程回调。 */
function handleCommand(command: ClientDbWriterCommand): void {
  const scope = command?.type === "commit" ? command.batch : command;
  withSqliteDiagnosticContext({ requestId: command?.commandId, operation: `writer.${command?.type}`,
    workspaceId: scope && typeof scope === "object" && "workspaceId" in scope ? scope.workspaceId : undefined,
    batchId: scope && typeof scope === "object" && "batchId" in scope ? scope.batchId : undefined }, () => executeCommand(command));
}

/** 执行原命令，DEBUG 时在响应通道记录开始和执行耗时。 */
function executeCommand(command: ClientDbWriterCommand): void {
  if (closed) return;
  const startedAt = debugCommands ? performance.now() : 0;
  if (debugCommands) port.postMessage({ type: "commandStarted", commandId: command.commandId,
    workerStartedAt: Date.now() } satisfies ClientDbWriterMessage);
  let response: ClientDbWriterMessage;
  try {
    if (!command || typeof command.commandId !== "string" || !command.commandId || !db || !persistence) throw new Error("CLIENT_DB_WRITER_PROTOCOL_INVALID");
    if (command.type !== "close") verifyApplicationIdentity?.();
    if (command.type === "commit") {
      const receipt = persistence.commitBatch(command.batch);
      response = { type: "result", commandId: command.commandId, receipt };
    } else if (command.type === "indexDatabase") {
      const scoped = db.forWorkspace(command.workspaceId);
      const localThreadIds = scoped.withWorkspaceCoreRepos(command.workspaceId, () => {
        const messages = persistence!.indexDatabase(command.workspaceId, command.batchId, applyDatabaseIndex);
        const clientId = (workerData as ClientDbWriterWorkerData).clientId;
        if (!clientId) return undefined;
        const workspace = scoped.workspaces.get(command.workspaceId);
        if (!workspace) throw new Error("CLIENT_DB_WRITER_WORKSPACE_MISSING");
        const workspaces = new Map([[command.workspaceId, workspace.path]]);
        return [...new Set(messages.map(message => message.event.threadId as ThreadId))]
          .filter(threadId => isDesktopLocalThreadAssetExecution(clientId, workspaces, scoped, threadId));
      });
      response = { type: "result", commandId: command.commandId, localThreadIds };
    } else if (command.type === "indexed") {
      const readyThroughSeq = persistence.completeBatchIndexes(command.workspaceId, command.batchId, command.indexedCount);
      response = { type: "result", commandId: command.commandId, readyThroughSeq };
    } else if (command.type === "confirmed") {
      persistence.confirmBatch(command.workspaceId, command.batchId);
      response = { type: "result", commandId: command.commandId };
    } else if (command.type === "readySeq") {
      response = { type: "result", commandId: command.commandId, readyThroughSeq: persistence.readReadyThroughSeq(command.workspaceId) };
    } else if (command.type === "maintenanceConnection") {
      // 只维持物理连接，待确认回执由清理写事务检查。
      db.forWorkspace(command.workspaceId).withWorkspaceCoreRepos(command.workspaceId, () => undefined);
      response = { type: "result", commandId: command.commandId };
    } else if (command.type === "drainWorkspace" || command.type === "invalidate") {
      db.closeWorkspaceConnections(command.type === "drainWorkspace" ? command.workspaceId : undefined);
      response = { type: "result", commandId: command.commandId };
    } else if (command.type === "close") {
      db.close(); db = null; closed = true;
      response = { type: "closed", commandId: command.commandId };
    } else throw new Error("CLIENT_DB_WRITER_PROTOCOL_INVALID");
  } catch (cause) { response = { type: "failed", commandId: command.commandId, error: failure(cause, command) }; }
  post(debugCommands ? { ...response, workerElapsedMs: Math.round(performance.now() - startedAt) } : response);
  if (response.type === "closed") port.close();
}

/** 打开唯一 A owner，W 连接受原物理身份/schema/scope 检查保护。 */
function start(): void {
  try {
    const input = workerData as ClientDbWriterWorkerData;
    if (!input || typeof input.dbPath !== "string") throw new Error("CLIENT_DB_WRITER_CONFIG_INVALID");
    const identity = fs.lstatSync(input.dbPath, { bigint: true });
    verifyApplicationIdentity = () => {
      const current = fs.lstatSync(input.dbPath, { bigint: true });
      if (!current.isFile() || current.isSymbolicLink() || current.ino !== identity.ino || current.dev !== identity.dev) throw new Error("CLIENT_DB_WRITER_APPLICATION_REPLACED");
    };
    db = openClientDb({ dbPath: input.dbPath, existingOnly: true, localCanonicalEvents: true,
      workspaceConnectionCache: { maxEntries: input.maxWorkspaceConnections, idleMs: input.workspaceIdleMs,
        onError(cause, workspaceId) { post({ type: "fatal", error: { ...failure(cause), workspaceId } }); } } });
    verifyApplicationIdentity();
    persistence = createLocalEventPersistence({ db, writerEpoch: input.writerEpoch,
      applyConversation() { throw new Error("CLIENT_DB_WRITER_INDEX_OWNER_REQUIRED"); },
      applyRaw() { throw new Error("CLIENT_DB_WRITER_INDEX_OWNER_REQUIRED"); } });
    port.on("message", handleCommand);
    port.on("messageerror", cause => { post({ type: "fatal", error: failure(cause) }); });
    post({ type: "ready", protocolVersion: CLIENT_DB_WRITER_PROTOCOL_VERSION });
  } catch (cause) {
    let error = cause;
    try { db?.close(); } catch (closeError) { error = new AggregateError([cause, closeError], "CLIENT_DB_WRITER_INIT_CLEANUP_FAILED", { cause }); }
    post({ type: "fatal", error: failure(error) }); port.close();
  }
}
start();
