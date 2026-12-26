import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildClientChildProcessEnv } from "../runtime/clientProcessEnv.js";

type WorkspaceDatabaseSource = { dbPath: string; workspaceId: string; dev: string; ino: string };
export type RawEventBatchCommand = WorkspaceDatabaseSource & { cutoff: number; afterSeq?: number; limit: number; checkpoint?: true };
export type AcceptanceHistoryCommand = WorkspaceDatabaseSource & { kind: "acceptanceHistory"; threadId: string; turnId: string; allowIndexBuild: boolean };
export type WorkspaceMaintenanceCommand = RawEventBatchCommand | AcceptanceHistoryCommand;
export type RawEventBatchResult = { pid: number; elapsedMs: number } & (
  { status: "deleted"; deleted: number; nextSeq: number; exhausted: boolean } | { status: "busy" | "recovery" | "checkpoint" });
type AcceptanceHistoryResult = { status: "history"; pid: number; elapsedMs: number; texts: string[] };
type WorkspaceMaintenanceResult = RawEventBatchResult | AcceptanceHistoryResult;
export type WorkspaceMaintenanceResponse = { result: WorkspaceMaintenanceResult } | { error: { code: string; sqliteCode?: number } };

/** 按需启动一个子进程；每次只发一个批次，进程故障须确认退出后才能释放数据库准入。 */
export function createRawEventMaintenanceProcess() {
  let child: ChildProcess | undefined;
  let exited: Promise<void> | undefined;
  let ready: Promise<void> | undefined;
  let idleFailure: Error | undefined;
  let closing = false, busy = false;

  /** 打包与开发均走独立 Node 进程，开发态挂载仓内 TS 加载器。 */
  function start(): ChildProcess {
    const bundled = typeof __dirname === "string";
    const entry = bundled ? path.join(__dirname, "rawEventMaintenanceWorker.cjs")
      : [
        path.resolve(path.dirname(process.argv[1] ?? "."), "diagnostics/rawEventMaintenanceWorker.ts"),
        path.resolve("src/diagnostics/rawEventMaintenanceWorker.ts"),
        path.resolve("apps/desktop/client/src/diagnostics/rawEventMaintenanceWorker.ts"),
      ].find(candidate => fs.existsSync(candidate));
    if (!entry) throw new Error("RAW_RETENTION_PROCESS_ENTRY_MISSING");
    const args = bundled ? [entry] : ["--conditions=development", "--import", "tsx", entry];
    const processChild = spawn(process.execPath, args, {
      env: buildClientChildProcessEnv(process.env, process.execPath),
      stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
    });
    let processError: Error | undefined;
    let handshakeComplete = false;
    processChild.on("error", error => { processError ??= error; });
    exited = new Promise(resolve => processChild.once("close", () => {
      if (handshakeComplete && !busy && !closing) idleFailure = processError ?? new Error("RAW_RETENTION_PROCESS_EXITED_WHILE_IDLE");
      if (child === processChild) { child = undefined; ready = undefined; }
      resolve();
    }));
    const completion = exited;
    ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        processError ??= new Error("RAW_RETENTION_PROCESS_START_TIMEOUT");
        processChild.kill("SIGKILL");
      }, 5_000);
      processChild.once("message", value => {
        if (processError) return;
        if (value && typeof value === "object" && "ready" in value && value.ready === true) {
          clearTimeout(timer);
          handshakeComplete = true;
          resolve();
        } else {
          processError ??= new Error("RAW_RETENTION_PROCESS_RESPONSE_INVALID");
          processChild.kill("SIGKILL");
        }
      });
      void completion.then(() => { clearTimeout(timer); reject(processError ?? new Error("RAW_RETENTION_PROCESS_EXITED")); });
    });
    child = processChild;
    return processChild;
  }

  /** 等待独立进程启动，调用方可在申请 SQLite 准入前完成。 */
  async function prepare(): Promise<void> {
    if (closing) throw new Error("RAW_RETENTION_PROCESS_UNAVAILABLE");
    if (idleFailure) {
      const error = idleFailure;
      idleFailure = undefined;
      throw error;
    }
    if (!child) start();
    await ready;
  }

  /** 回执或确认子进程退出后才释放准入；建索引超时仅中止维护进程。 */
  async function execute(command: WorkspaceMaintenanceCommand): Promise<WorkspaceMaintenanceResult> {
    if (closing || busy) throw new Error("RAW_RETENTION_PROCESS_UNAVAILABLE");
    busy = true;
    try {
      await prepare();
      const current = child;
      if (!current?.connected) throw new Error("RAW_RETENTION_PROCESS_EXITED");
      const completion = exited!;
      return await new Promise<WorkspaceMaintenanceResult>((resolve, reject) => {
        let unexpected: Error | undefined;
        let settled = false;
        /** 只消费当前批次回执，失效消息交原请求失败。 */
        const finish = (error?: Error, result?: WorkspaceMaintenanceResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          current.removeListener("message", message);
          current.removeListener("error", failed);
          current.removeListener("close", closed);
          if (error) reject(error); else resolve(result!);
        };
        const message = (value: WorkspaceMaintenanceResponse): void => {
          if (unexpected) return;
          if (value && "error" in value && typeof value.error.code === "string") {
            failed(Object.assign(new Error(value.error.code), value.error));
          } else if (value && "result" in value && value.result?.pid === current.pid
            && Number.isFinite(value.result.elapsedMs) && value.result.elapsedMs >= 0
            && ("kind" in command ? value.result.status === "history" && Array.isArray(value.result.texts)
              && value.result.texts.length <= 100 && value.result.texts.every(text => typeof text === "string")
              : (value.result.status === "busy" || (command.checkpoint ? value.result.status === "checkpoint" : value.result.status === "recovery" || value.result.status === "deleted"
              && Number.isSafeInteger(value.result.deleted) && value.result.deleted >= 0 && value.result.deleted <= command.limit
              && Number.isSafeInteger(value.result.nextSeq) && value.result.nextSeq >= (command.afterSeq ?? 0)
              && value.result.nextSeq < command.cutoff
              && (value.result.exhausted === true || value.result.exhausted === false && value.result.nextSeq > (command.afterSeq ?? 0))
            )))) finish(undefined, value.result);
          else failed(new Error("RAW_RETENTION_PROCESS_RESPONSE_INVALID"));
        };
        const failed = (error: Error): void => {
          if (settled || unexpected) return;
          unexpected = error;
          if (current.exitCode === null && current.signalCode === null && current.pid) current.kill("SIGKILL");
          void completion.then(() => finish(error));
        };
        const closed = (): void => finish(unexpected ?? new Error("RAW_RETENTION_PROCESS_EXITED"));
        const history = "kind" in command;
        const timer = setTimeout(() => failed(new Error(history ? "KNOWLEDGE_ACCEPTANCE_HISTORY_TIMEOUT" : "RAW_RETENTION_PROCESS_TIMEOUT")), history ? 15_000 : 5_000);
        current.once("message", message);
        current.once("error", failed);
        current.once("close", closed);
        try { current.send(command, error => { if (error) failed(error); }); }
        catch (error) { failed(error instanceof Error ? error : new Error("RAW_RETENTION_PROCESS_SEND_FAILED", { cause: error })); }
      });
    } finally { busy = false; }
  }

  return {
    prepare,
    /** 执行原始事件维护批次。 */
    async deleteBatch(command: RawEventBatchCommand): Promise<RawEventBatchResult> {
      const result = await execute(command);
      if (result.status === "history") throw new Error("RAW_RETENTION_PROCESS_RESPONSE_INVALID");
      return result;
    },
    /** 使用同一个可独立退出的维护进程读取有边界的会话原话。 */
    async readAcceptanceHistory(source: WorkspaceDatabaseSource, input: Pick<AcceptanceHistoryCommand, "threadId" | "turnId"> & { allowIndexBuild?: boolean }): Promise<string[]> {
      const result = await execute({ ...source, ...input, kind: "acceptanceHistory", allowIndexBuild: input.allowIndexBuild ?? true });
      if (result.status !== "history") throw new Error("RAW_RETENTION_PROCESS_RESPONSE_INVALID");
      return result.texts;
    },
    /** 批次完成后通知子进程退出并确认 close；进程不响应时显式报告。 */
    async close(): Promise<void> {
      closing = true;
      const current = child;
      if (!current) {
        if (idleFailure) throw idleFailure;
        return;
      }
      let failure: Error | undefined;
      const timer = setTimeout(() => { failure ??= new Error("RAW_RETENTION_PROCESS_CLOSE_TIMEOUT"); current.kill("SIGKILL"); }, 5_000);
      try {
        if (current.connected) current.send({ stop: true }, error => { if (error) { failure ??= error; current.kill("SIGKILL"); } });
        await exited;
        if (failure) throw failure;
        if (current.exitCode !== 0) throw new Error("RAW_RETENTION_PROCESS_CLOSE_FAILED");
      } finally { clearTimeout(timer); }
    },
  };
}
