import crypto from "node:crypto";
import { execFile, spawn as spawnProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { snapshotDesktopStartupMode, snapshotDesktopStartupReady, type DesktopStartupMode, type DesktopClientReadyMessage, type DesktopRuntimeRequest, type DesktopApiResponse, type DesktopApiResponseMessage, type DesktopClientHealth, type DesktopEvent } from "@codeflowai/shared";
import type { DesktopRuntimeState, ReleaseBundleManifest } from "./contracts.js";
import { augmentMacOSGuiPath } from "./macosPath.js";
import { processSnapshot, sameIdentity, stopIdentityAndReadExit, type ProcessIdentity } from "./windowsProcessIdentity.js";
import { appendDesktopDiagnosticRecord, THREAD_LIST_REFRESH_REQUEST_ID } from "./desktopDiagnosticLog.js";

export type ClientRuntimeSnapshot = DesktopRuntimeState & {
  pid: number | null;
  health: DesktopClientHealth | null;
  startup?: DesktopClientReadyMessage["startup"];
};

export type ClientRuntimeExpectation = Pick<ReleaseBundleManifest, "releaseId" | "clientVersion" | "protocolVersion" | "dbSchemaVersion">;

/** 退出前的状态用于区分启动失败和就绪后退出。 */
export type ClientExitFacts = { exitCode: number | null; signal: NodeJS.Signals | null; expected: boolean;
  requestId?: string | null; status?: ClientRuntimeSnapshot["status"]; wasReady?: boolean; uptimeMs?: number | null; pid?: number | null };

type ClientChild = {
  pid?: number;
  stderr?: NodeJS.ReadableStream | null;
  send(message: unknown, callback: (error: Error | null) => void): boolean;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
  setMaxListeners?: (count: number) => unknown;
};

type SpawnOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: ["ignore", "inherit", "pipe", "ipc"];
  windowsHide: boolean;
  detached?: boolean;
};

/** 单次启动的 Client 原生 stderr 上限；超限后停止写入，下次启动重新截断。 */
const CLIENT_STDERR_LOG_MAX_BYTES = 2 * 1024 * 1024;

/** 桌面私有 CLI 运行时的三个绝对路径，仅由宿主按实际资源布局提供。 */
export type ClientCliRuntime = { root: string; npmCliPath: string; manifestPath: string };

/** npm 与推荐清单跟随所选 Client；仅开发态完全缺失时沿既有系统 CLI 入口。 */
export function resolveClientCliRuntime(input: { releaseDir: string; dataDir: string; required?: boolean }): ClientCliRuntime | undefined {
  const npmCliPath = path.resolve(input.releaseDir, "client/npm/bin/npm-cli.js");
  const manifestPath = path.resolve(input.releaseDir, "client/cli-runtime.json");
  const present = [npmCliPath, manifestPath].map(file => {
    try { return fs.statSync(file).isFile(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  });
  if (present.every(Boolean)) return { root: path.resolve(input.dataDir, "cli-runtime"), npmCliPath, manifestPath };
  if (!input.required && present.every(value => !value)) return undefined;
  throw Object.assign(new Error("DESKTOP_CLI_RUNTIME_MISSING"), { code: "DESKTOP_CLI_RUNTIME_MISSING" });
}

type ExitedWindowsProcesses = {
  snapshot(timeoutMs: number): Promise<ProcessIdentity[]>;
  stop(identity: ProcessIdentity, timeoutMs: number): Promise<number | undefined>;
};

type TrackedWindowsMember = { identity: ProcessIdentity; exitedAt?: number };

type ClientRuntimeDeps = {
  entry: string;
  dataDir: string;
  expectedRelease?: ClientRuntimeExpectation;
  startup?: DesktopStartupMode;
  /** 未提供时保持系统安装 CLI 的既有行为。 */
  cliRuntime?: ClientCliRuntime;
  spawn?: (file: string, args: string[], options: SpawnOptions) => ClientChild;
  /** 仅终止本实例持有的 Client 进程树；真实关闭仍由 close 事件确认。 */
  forceKill?: (child: ClientChild) => Promise<void>;
  /** 核验已关闭 Client 仍可识别的后代，失败时保留进程所有权。 */
  confirmExitedTree?: (pid: number) => Promise<void>;
  /** 可替换 Windows 已退出进程树的快照与停止入口。 */
  exitedWindowsProcesses?: ExitedWindowsProcesses;
  /** 子进程退出观察；主动停止以 expected 标记，不进入崩溃证据。 */
  onExit?: (facts: ClientExitFacts) => void;
  /** 已校验同一进程的就绪握手后通知诊断采集。 */
  onReady?: (requestId: string) => void;
};

type ClientDrainOptions = { force: boolean; ordinaryQuit?: true; allowClosedFailure?: (error: Error) => boolean };

export type ClientRuntime = {
  start(): Promise<void>;
  waitReady(timeoutMs?: number): Promise<void>;
  stop(reason?: "exit" | "update"): Promise<void>;
  drain(timeoutMs?: number, options?: ClientDrainOptions): Promise<void>;
  snapshot(): ClientRuntimeSnapshot;
  request(request: DesktopRuntimeRequest, timeoutMs?: number): Promise<DesktopApiResponse>;
  onEvent(listener: (event: DesktopEvent) => void): () => void;
};

const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
const EXIT_DRAIN_TIMEOUT_MS = 10_000;
const FORCE_STOP_TIMEOUT_MS = 5_000;

/** 管理现有 Client 入口的进程生命周期，并将数据目录映射到既有环境契约。 */
export function createClientRuntime(deps: ClientRuntimeDeps): ClientRuntime {
  const startup = snapshotDesktopStartupMode(deps.startup);
  const dataDir = path.resolve(deps.dataDir);
  // 与壳诊断共用一份桌面日志，避免运行时错误分散在第二个轮转文件。
  const errorLogPath = path.join(dataDir, "logs", "desktop-errors.jsonl");
  const stderrLogPath = path.join(dataDir, "logs", "client-stderr.log");
  const spawnClient = deps.spawn ?? defaultSpawn;
  const trackExitedTree = !deps.spawn || !!deps.confirmExitedTree || !!deps.exitedWindowsProcesses;
  const windowsProcesses = deps.exitedWindowsProcesses ?? {
    snapshot: (timeoutMs: number) => processSnapshot({ known: [], timeoutMs }), stop: stopIdentityAndReadExit,
  };
  let child: ClientChild | null = null;
  let childExited = false;
  let exitedTreePid: number | undefined;
  let launchedAt = 0;
  let exitedAt = 0;
  const trackedWindowsMembers = new Map<number, TrackedWindowsMember>();
  let exitedTreeFailure: Error | null = null;
  let stopping = false;
  let spawnedAt: number | null = null;
  let childClosed: Promise<void> = Promise.resolve();
  let lastFailure: Error | null = null;
  let shutdownFailure: (Error & { code: string }) | null = null;
  let rejectShutdownWait: ((error: Error) => void) | undefined;
  // 树清理尚未确认不能像已交付业务错误一样消费；根丢失后也保留门禁，避免重试绕过。
  let forceStopFailure: Error | null = null;
  let drainFlight: Promise<void> | null = null;
  let forceTermination: Promise<void> | null = null;
  const startupStopReason = Object.assign(new Error("CLIENT_STARTUP_STOPPED"), { code: "CLIENT_STARTUP_STOPPED" });
  let detachMessages: (() => void) | null = null;
  const eventListeners = new Set<(event: DesktopEvent) => void>();
  let state: ClientRuntimeSnapshot = {
    status: "stopped",
    requestId: null,
    releaseId: deps.expectedRelease?.releaseId ?? null,
    errorCode: null,
    pid: null,
    health: null,
  };

  /**
   * 保留 Client 原生 stderr（未捕获异常源码行、V8 警告与 trace）。
   * 每次启动截断旧文件并限制单次大小；写入失败只报告，不改变运行时状态。
   */
  const captureClientStderr = (target: ClientChild): void => {
    const stderr = target.stderr;
    if (!stderr) return;
    let stream: fs.WriteStream;
    try {
      fs.mkdirSync(path.dirname(stderrLogPath), { recursive: true });
      if (fs.existsSync(stderrLogPath) && fs.statSync(stderrLogPath).size >= CLIENT_STDERR_LOG_MAX_BYTES) {
        fs.truncateSync(stderrLogPath, 0);
      }
      stream = fs.createWriteStream(stderrLogPath, { flags: "a" });
    } catch (error) {
      console.error("[DESKTOP_CLIENT_STDERR_LOG_FAILED]", {
        errorCode: "DESKTOP_CLIENT_STDERR_LOG_FAILED", pid: target.pid ?? null,
        rootCause: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    let written = 0;
    try { written = fs.statSync(stderrLogPath).size; } catch { written = 0; }
    let reported = false;
    const report = (error: unknown): void => {
      if (reported) return;
      reported = true;
      console.error("[DESKTOP_CLIENT_STDERR_LOG_FAILED]", {
        errorCode: "DESKTOP_CLIENT_STDERR_LOG_FAILED", pid: target.pid ?? null,
        rootCause: error instanceof Error ? error.message : String(error),
      });
    };
    stream.on("error", report);
    stderr.on("data", (chunk: Buffer) => {
      if (written >= CLIENT_STDERR_LOG_MAX_BYTES) return;
      const slice = chunk.subarray(0, CLIENT_STDERR_LOG_MAX_BYTES - written);
      written += slice.length;
      if (!stream.destroyed) stream.write(slice);
    });
    stderr.on("close", () => { if (!stream.destroyed) stream.end(); });
  };

  /** 在拥有进程上下文的边界记录一次错误，并保留日志写入失败。 */
  const fail = (errorCode: string, error: unknown, pid: number | null, event?: DesktopEvent): Error => {
    const cause = error instanceof Error ? error : new Error(String(error), { cause: error });
    state = { ...state, status: "failed", errorCode };
    try {
      recordRuntimeError(errorLogPath, {
        errorCode,
        requestId: state.requestId,
        releaseId: state.releaseId,
        pid,
        rootCause: cause instanceof AggregateError ? { message: cause.message,
          errors: cause.errors.slice(0, 8).map(error => error instanceof Error ? error.message : String(error)) } : cause.message,
        ...eventDiagnosticContext(event),
      });
      lastFailure = cause;
    } catch (logError) {
      lastFailure = new AggregateError([cause, logError], "CLIENT_RUNTIME_ERROR_LOG_FAILED");
    }
    return lastFailure;
  };

  /** 已交给调用方的失败不再阻碍清理重试，状态快照仍保留失败事实。 */
  const raise = (error: unknown): never => {
    lastFailure = null;
    throw error;
  };

  /** exit立即撤销业务资格，但保留同child直到close确认资源收口。 */
  const handleExit = (currentChild: ClientChild, code: number | null, signal: NodeJS.Signals | null): void => {
    if (child !== currentChild) return;
    const { status, requestId, health } = state;
    const uptimeMs = spawnedAt === null ? null : Math.round(performance.now() - spawnedAt);
    childExited = true;
    exitedAt = Date.now();
    if ((!stopping || code !== 0 || status === "failed" || forceStopFailure) && trackExitedTree) {
      exitedTreePid = currentChild.pid;
    }
    detachMessages?.();
    detachMessages = null;
    const processFailure = lastFailure;
    if (code === 0) state = processFailure || state.status === "failed" ? { ...state, status: "failed" }
      : { ...state, status: "draining", errorCode: null };
    else {
      const errorCode = `CLIENT_EXIT_${code ?? signal ?? "UNKNOWN"}`;
      fail(errorCode, new Error(errorCode), currentChild.pid ?? null);
      if (processFailure) lastFailure = new AggregateError([processFailure, lastFailure], errorCode);
    }
    // 复查可能跨多次 drain；保留原退出事实供最终决定是否可关闭壳。
    if (exitedTreePid !== undefined) exitedTreeFailure = lastFailure ?? shutdownFailure;
    deps.onExit?.({ exitCode: code, signal, expected: stopping, status, requestId, wasReady: health !== null, uptimeMs,
      pid: currentChild.pid ?? null });
  };

  return {
    /** 创建进程并等待 spawn；主动关闭沿停止结果返回，真实启动错误继续失败。 */
    async start(): Promise<void> {
      if (forceStopFailure) throw forceStopFailure;
      if (child) throw new Error("CLIENT_RUNTIME_ALREADY_RUNNING");
      if (drainFlight || forceTermination) throw new Error("CLIENT_RUNTIME_STOPPING");
      if (exitedTreePid !== undefined) throw new Error("CLIENT_EXIT_TREE_UNCONFIRMED");
      const requestId = crypto.randomUUID();
      lastFailure = null; shutdownFailure = null; stopping = false; spawnedAt = null;
      state = { ...state, status: "starting", requestId, errorCode: null, health: null, startup: undefined };
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        assertClientRuntimeCompatibility(deps.entry);
        // 首次启动且未显式配置工作区时，落一个默认工作区，保证开箱即有可用工作区。
        const hasConfiguredWorkspace = ["CODEFLOWAI_WORKSPACES_JSON", "CODEFLOWAI_WORKSPACES_FILE", "CODEFLOWAI_WORKSPACE_PATH"]
          .some(key => String(process.env[key] ?? "").trim());
        const defaultWorkspacePath = path.join(dataDir, "workspace");
        const seedDefaultWorkspace = !hasConfiguredWorkspace && !fs.existsSync(path.join(dataDir, "codeflowai.db"));
        if (seedDefaultWorkspace) {
          try { fs.mkdirSync(defaultWorkspacePath, { recursive: true }); }
          catch (error) { throw fail("DESKTOP_DEFAULT_WORKSPACE_PREPARE_FAILED", error, null); }
        }
        const env = { ...process.env };
        // Finder 启动不会继承用户 shell PATH，补齐后 CLI、Git 与 npm 才能被 Client 找到。
        if (process.platform === "darwin") env.PATH = augmentMacOSGuiPath(env);
        delete env.CODEFLOWAI_VERSION;
        delete env.CODEFLOWAI_DESKTOP_DB_SCHEMA_VERSION;
        delete env.CODEFLOWAI_DESKTOP_STARTUP_MODE;
        delete env.CODEFLOWAI_DESKTOP_STARTUP_CONTINUATION_ID;
        // 桌面稳定身份与凭据只取本机配置，不继承外部普通 Client 认证覆盖。
        delete env.CODEFLOWAI_API_KEY;
        delete env.CODEFLOWAI_CLIENT_ID;
        // 宿主未提供私有运行时配置时，不能让外部终端继承的 CODEFLOWAI_CLI_* 透传给 Client。
        if (!deps.cliRuntime) {
          delete env.CODEFLOWAI_CLI_RUNTIME_ROOT;
          delete env.CODEFLOWAI_CLI_NPM_CLI;
          delete env.CODEFLOWAI_CLI_RUNTIME_MANIFEST;
        }
        if (seedDefaultWorkspace) env.CODEFLOWAI_WORKSPACES_JSON = JSON.stringify([{ path: defaultWorkspacePath, label: "默认工作区" }]);
        env.CODEFLOWAI_DESKTOP_STARTUP_MODE = startup.mode;
        if (startup.mode === "held") env.CODEFLOWAI_DESKTOP_STARTUP_CONTINUATION_ID = startup.continuationId;
        if (deps.expectedRelease) env.CODEFLOWAI_DESKTOP_DB_SCHEMA_VERSION = String(deps.expectedRelease.dbSchemaVersion);
        launchedAt = Date.now();
        exitedAt = 0;
        child = spawnClient(process.execPath, ["--trace-uncaught", deps.entry, "--foreground"], {
          cwd: dataDir,
          env: {
            ...env,
            ELECTRON_RUN_AS_NODE: "1",
            CODEFLOWAI_DESKTOP_REQUEST_ID: requestId,
            CODEFLOWAI_CLIENT_CONFIG_PATH: path.join(dataDir, "config.json"),
            CODEFLOWAI_CLIENT_DB_PATH: path.join(dataDir, "codeflowai.db"),
            CODEFLOWAI_CLIENT_LOG_DIR: path.join(dataDir, "logs"),
            ...(deps.cliRuntime ? {
              CODEFLOWAI_CLI_RUNTIME_ROOT: deps.cliRuntime.root,
              CODEFLOWAI_CLI_NPM_CLI: deps.cliRuntime.npmCliPath,
              CODEFLOWAI_CLI_RUNTIME_MANIFEST: deps.cliRuntime.manifestPath,
            } : {}),
          },
          stdio: ["ignore", "inherit", "pipe", "ipc"],
          windowsHide: true,
          detached: process.platform !== "win32",
        });
        const currentChild = child;
        captureClientStderr(currentChild);
        childExited = false;
        // 每个在途 request 会临时挂 message/exit/error 监听；桌面首屏可能并发十余个请求。
        currentChild.setMaxListeners?.(100);
        let resolveClosed!: () => void;
        childClosed = new Promise<void>(resolve => { resolveClosed = resolve; });
        /** close才释放同代资源owner；退出或spawn错误不能替代此事实。 */
        currentChild.once("close", () => {
          if (child === currentChild) {
            childExited = true;
            detachMessages?.(); detachMessages = null;
            child = null;
            state = { ...state, status: state.status === "failed" ? "failed" : "stopped", pid: null };
          }
          resolveClosed();
        });
        /** 单一监听同时处理就绪与事件，旧 child 或旧父关联不能污染当前状态。 */
        const onMessage = (message: unknown): void => {
          const value = message as { t?: unknown; requestId?: unknown; health?: unknown; startup?: unknown; event?: unknown; phase?: unknown } | null;
          if (child !== currentChild || childExited || state.requestId !== requestId || value?.requestId !== requestId) return;
          if (value.t === "desktop.shutdown.failed" && stopping && !shutdownFailure) {
            const phase = typeof value.phase === "string" && /^[a-z][a-z-]{0,63}$/u.test(value.phase) ? value.phase : undefined;
            const code = phase ? "CLIENT_SHUTDOWN_CLEANUP_FAILED" : "CLIENT_SHUTDOWN_REPORT_INVALID";
            const error = Object.assign(new Error(phase ? `${code}: ${phase}` : code), { code, phase, requestId });
            shutdownFailure = error;
            rejectShutdownWait?.(error);
            return;
          }
          if (value.t === "desktop.event") {
            let committed: DesktopEvent | undefined;
            try {
              if (state.status !== "ready" && state.status !== "draining") throw new Error("DESKTOP_EVENT_NOT_READY");
              if (Object.keys(value).some(key => !["t", "requestId", "event"].includes(key))) throw new Error("DESKTOP_EVENT_ENVELOPE_INVALID");
              committed = assertDesktopEvent(value.event);
              for (const listener of [...eventListeners]) listener(committed);
            } catch (error) {
              fail("DESKTOP_EVENT_FAILED", error, currentChild.pid ?? null, committed);
            }
            return;
          }
          if (value?.t === "desktop.ready" && value.requestId === requestId && state.status === "running") {
            try {
              const health = assertClientHealth(value.health, deps.expectedRelease);
              const startupFact = startup.mode === "held" ? snapshotDesktopStartupReady(value.startup, startup.continuationId) : undefined;
              state = { ...state, status: "ready", health, startup: startupFact };
            } catch (error) {
              fail("CLIENT_HEALTH_FAILED", error, currentChild.pid ?? null);
            }
            if (state.status === "ready") deps.onReady?.(requestId);
          }
        };
        currentChild.on("message", onMessage);
        detachMessages = () => { currentChild.removeListener("message", onMessage); };
        await new Promise<void>((resolve, reject) => {
          let pending = true;
          currentChild.once("spawn", () => {
            pending = false;
            spawnedAt = performance.now();
            state = { ...state, status: "running", pid: currentChild.pid ?? null };
            resolve();
          });
          currentChild.on("error", (error: Error) => {
            if (child !== currentChild) return;
            if (pending) { childExited = true; detachMessages?.(); detachMessages = null; }
            const previousFailure = lastFailure;
            const failure = fail("CLIENT_PROCESS_ERROR", error, currentChild.pid ?? null);
            if (previousFailure && previousFailure !== failure) lastFailure = new AggregateError([previousFailure, failure], "CLIENT_PROCESS_ERROR");
            if (pending) reject(failure);
          });
          currentChild.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
            handleExit(currentChild, code, signal);
            if (pending) reject(stopping && code === 0 && !lastFailure ? startupStopReason
              : new Error(`CLIENT_EXIT_BEFORE_SPAWN: ${code ?? signal ?? "unknown"}`));
          });
        });
      } catch (error) {
        if (error === startupStopReason && !lastFailure) throw error;
        raise(lastFailure ?? fail("CLIENT_SPAWN_FAILED", error, null));
      }
    },

    /** 有界等待初始化；主动停止与失败分开，不能把正常退出写成启动故障。 */
    async waitReady(timeoutMs?: number): Promise<void> {
      const readyTimeoutMs = timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
      if (stopping && !lastFailure && state.status !== "failed") throw startupStopReason;
      if (state.status === "ready") return;
      if (!child || state.status !== "running") return raise(lastFailure ?? new Error(state.errorCode ?? "CLIENT_NOT_RUNNING"));
      const currentChild = child;
      try {
        await new Promise<void>((resolve, reject) => {
          const finish = (error?: Error): void => {
            clearTimeout(timer);
            currentChild.removeListener("message", onMessage);
            currentChild.removeListener("exit", onExit);
            currentChild.removeListener("error", onError);
            error ? reject(error) : resolve();
          };
          const timer = setTimeout(() => finish(new Error("CLIENT_READY_TIMEOUT")), readyTimeoutMs);
          const onMessage = (_message: unknown): void => {
            if (state.status === "ready") finish();
            else if (state.status === "failed") finish(lastFailure ?? new Error("CLIENT_HEALTH_FAILED"));
          };
          const onExit = (): void => finish(lastFailure ?? (stopping ? startupStopReason : new Error("CLIENT_EXIT_BEFORE_READY")));
          const onError = (error: Error): void => finish(error);
          currentChild.on("message", onMessage);
          currentChild.once("exit", onExit);
          currentChild.once("error", onError);
        });
      } catch (error) {
        if (error === startupStopReason && !lastFailure) throw error;
        raise(lastFailure ?? fail("CLIENT_READY_FAILED", error, currentChild.pid ?? null));
      }
    },

    /** 兼容现有调用入口，统一交给 IPC 清理。 */
    async stop(): Promise<void> {
      await this.drain();
    },

    /** 普通退出可重查已关闭的原 Client，强制重试只针对仍由本实例持有的进程。 */
    async drain(timeoutMs?: number, options?: ClientDrainOptions): Promise<void> {
      if (drainFlight) return await drainFlight;
      const checkClosedFailure = options?.allowClosedFailure;
      const closedFailure = checkClosedFailure && (!child || childExited)
        ? forceStopFailure ?? exitedTreeFailure ?? lastFailure ?? shutdownFailure : null;
      const flight = (async (): Promise<void> => {
        if (forceTermination) await forceTermination;
        const closedTreePid = !child || childExited ? exitedTreePid : undefined;
        const stopClosedTree = options?.force === true && !!checkClosedFailure;
        const recheckFailedTree = closedTreePid !== undefined && (stopClosedTree || !!(forceStopFailure && checkClosedFailure));
        if (forceStopFailure && (!child || childExited) && !recheckFailedTree) throw forceStopFailure;
        stopping = true;
        const currentChild = child;
        const closed = childClosed;
        const pendingFailure = lastFailure ?? shutdownFailure;
        if (currentChild && state.status !== "failed") state = { ...state, status: "draining" };
        try {
          if (forceStopFailure && !recheckFailedTree) throw forceStopFailure;
          if (stopClosedTree && closedTreePid !== undefined) {
            await forceTerminateExitedClient(closedTreePid, launchedAt, exitedAt, trackedWindowsMembers, windowsProcesses);
          }
          if (currentChild) {
            if (!childExited && shutdownFailure) throw shutdownFailure;
            await requestClientStop(currentChild, state.requestId!, options?.ordinaryQuit === true,
              timeoutMs ?? (options?.force ? EXIT_DRAIN_TIMEOUT_MS : DEFAULT_DRAIN_TIMEOUT_MS), closed,
              () => child !== currentChild || childExited, reject => { rejectShutdownWait = reject; });
          }
          const failure = lastFailure ?? shutdownFailure ?? pendingFailure;
          if (failure && !closedFailure && !recheckFailedTree && closedTreePid === undefined) raise(failure);
        } catch (error) {
          if (recheckFailedTree) {
            if (stopClosedTree) {
              const code = "CLIENT_FORCE_STOP_FAILED";
              forceStopFailure = fail(code, Object.assign(new AggregateError([error], code), { code }), closedTreePid);
              throw forceStopFailure;
            }
            throw error;
          }
          if (options?.force) {
            const termination = (async () => {
              try {
                if (currentChild && child === currentChild && !childExited) await (deps.forceKill ?? forceTerminateClient)(currentChild);
                else if (stopClosedTree && exitedTreePid !== undefined) {
                  await forceTerminateExitedClient(exitedTreePid, launchedAt, exitedAt, trackedWindowsMembers, windowsProcesses);
                }
              } catch (forceError) {
                // 只接受已确认退出的根进程不存在；后代核验、权限或查询失败不能被根退出掩盖。
                if ((forceError as NodeJS.ErrnoException | null)?.code !== "ESRCH" || currentChild && child === currentChild && !childExited) throw forceError;
                if (trackExitedTree) exitedTreePid ??= currentChild?.pid;
              }
            })().catch(forceError => {
              if ((childExited || !child) && trackExitedTree) exitedTreePid ??= currentChild?.pid;
              forceStopFailure = fail("CLIENT_FORCE_STOP_FAILED", Object.assign(new AggregateError([error, forceError], "CLIENT_FORCE_STOP_FAILED"),
                { code: "CLIENT_FORCE_STOP_FAILED" }), currentChild?.pid ?? exitedTreePid ?? null);
              throw forceStopFailure;
            });
            forceTermination = termination;
            // 树核验独立于 close 等待；close 晚到不能永久锁住已确认释放的资源，真树失败仍保留。
            void termination.then(() => {
              if (forceTermination === termination) { forceTermination = null; forceStopFailure = null; }
            }, () => { if (forceTermination === termination) forceTermination = null; });
            try {
              await Promise.all([
                termination,
                waitForClientClose(closed, FORCE_STOP_TIMEOUT_MS),
              ]);
            } catch (forceError) {
              stopping = true;
              raise(forceStopFailure ?? fail("CLIENT_FORCE_STOP_FAILED", Object.assign(new AggregateError([error, forceError], "CLIENT_FORCE_STOP_FAILED"),
                { code: "CLIENT_FORCE_STOP_FAILED" }), currentChild?.pid ?? null));
            }
            // 用户批准退出兜底：已确认关闭可继续退出/重启；保存失败事实留在原日志，启动沿既有恢复入口处理。
            try {
              recordRuntimeError(errorLogPath, { errorCode: "CLIENT_STOP_RECOVERED", requestId: state.requestId,
                releaseId: state.releaseId, pid: currentChild?.pid ?? null, rootCause: error instanceof Error ? error.message : String(error) });
            } catch (logError) {
              console.warn("[CLIENT_STOP_DIAGNOSTIC_FAILED]", { requestId: state.requestId, rootCause: logError instanceof Error ? logError.message : String(logError) });
            }
            lastFailure = null;
            shutdownFailure = null;
            forceStopFailure = null;
            state = { ...state, status: "stopped", pid: null };
            return;
          }
          // 已发送关闭后保留停机意图，迟到退出不得触发自动恢复并重新写库。
          stopping = true;
          const original = lastFailure ?? pendingFailure;
          const failure = original && !containsRuntimeFailure(error, original) ? new AggregateError([original, error], "CLIENT_DRAIN_FAILED") : error;
          if (!currentChild) return raise(failure);
          const code = error === shutdownFailure && shutdownFailure ? shutdownFailure.code
            : error instanceof Error ? error.message : "CLIENT_DRAIN_FAILED";
          raise(fail(code, failure, currentChild.pid ?? null));
        } finally {
          rejectShutdownWait = undefined;
        }
      })().then(async () => {
        if (exitedTreePid === undefined) return;
        const pid = exitedTreePid;
        const startedAt = performance.now();
        /** 进程树诊断失败独立报告，退出确认由实际查询结果裁定。 */
        const trace = (phase: "checking" | "confirmed" | "failed", failureCode?: string, retryable?: boolean): void => {
          try {
            appendDesktopDiagnosticRecord(errorLogPath, "debug", { at: new Date().toISOString(), source: "client-runtime",
              event: "desktop_client_exit_tree", phase, requestId: state.requestId, releaseId: state.releaseId,
              pid, shellPid: process.pid, platform: process.platform, timeoutMs: FORCE_STOP_TIMEOUT_MS,
              elapsedMs: Math.round(performance.now() - startedAt), failureCode, retryable });
          } catch (cause) {
            console.error("[CLIENT_EXIT_TREE_DIAGNOSTIC_FAILED]", { requestId: state.requestId, pid, phase,
              code: (cause as NodeJS.ErrnoException | null)?.code ?? "CLIENT_EXIT_TREE_DIAGNOSTIC_FAILED" });
          }
        };
        trace("checking");
        try {
          if (deps.confirmExitedTree) await deps.confirmExitedTree(pid);
          else await confirmExitedClientTree(pid, trackedWindowsMembers, windowsProcesses);
        } catch (cause) {
          const code = "CLIENT_EXIT_TREE_UNCONFIRMED";
          const nativeError = cause as NodeJS.ErrnoException | null;
          const retryable = nativeError?.code !== "CLIENT_EXIT_TREE_REMAINS";
          const failureCode = typeof nativeError?.code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/u.test(nativeError.code)
            ? nativeError.code : nativeError?.code === null && (cause as { killed?: boolean }).killed
              ? "CLIENT_EXIT_TREE_QUERY_TERMINATED" : "CLIENT_EXIT_TREE_QUERY_FAILED";
          trace("failed", failureCode, retryable);
          raise(fail(code, Object.assign(new AggregateError([cause], code), { code, retryable }), pid));
        }
        trace("confirmed");
      }).then(() => {
        if (closedFailure && !checkClosedFailure?.(closedFailure)) throw closedFailure;
        if (!options?.force && !checkClosedFailure && exitedTreeFailure) raise(exitedTreeFailure);
        exitedTreePid = undefined;
        exitedTreeFailure = null;
        trackedWindowsMembers.clear();
        if (forceStopFailure) {
          forceStopFailure = null;
          lastFailure = null;
          shutdownFailure = null;
          state = { ...state, status: "stopped", pid: null };
        }
      });
      drainFlight = flight;
      try { await flight; }
      finally { if (drainFlight === flight) drainFlight = null; }
    },

    /** 返回状态和健康信息副本，避免界面改变进程事实。 */
    snapshot(): ClientRuntimeSnapshot {
      return { ...state, health: state.health ? { ...state.health } : null, ...(state.startup ? { startup: { ...state.startup } } : {}) };
    },
    /** 订阅可信 Client 的业务事件；正文规则由随资源更新的生产者与消费者拥有。 */
    onEvent(listener: (event: DesktopEvent) => void): () => void {
      eventListeners.add(listener);
      return () => { eventListeners.delete(listener); };
    },
    /** 显式预算优先；未指定时更新停止与本机任务等待原业务结果，通道失联立即失败。 */
    async request(request: DesktopRuntimeRequest, timeoutMs?: number): Promise<DesktopApiResponse> {
      // npm/官方脚本安装引擎可能持续数分钟，不能沿用普通业务的 30 秒超时。
      const effectiveTimeoutMs = timeoutMs ?? (
        request.method === "software.dsh.install" ? 25 * 60_000
          : request.method === "software.npm.install" || request.method === "software.antigravity.install" ? 15 * 60_000 : 30_000
      );
      if (!child || state.status !== "ready") throw new Error("CLIENT_NOT_READY");
      const currentChild = child;
      const parentRequestId = state.requestId!;
      const id = crypto.randomUUID();
      const startedAt = performance.now();
      const usesTimeout = timeoutMs !== undefined || (request.method !== "runtime.update.interrupt" && request.method !== "runtime.update.cancel"
        && request.method !== "scheduledTasks.local.runNow");
      const timeoutMsUsed = usesTimeout ? effectiveTimeoutMs : null;
      const refreshHint = "refreshRequestId" in request ? request.refreshRequestId : undefined;
      const refreshRequestId = typeof refreshHint === "string" && refreshHint.length === 36 && THREAD_LIST_REFRESH_REQUEST_ID.test(refreshHint)
        && ["threads.list", "threads.groups.list", "orch.instances.list"].includes(request.method) ? refreshHint : undefined;
      const clientRequest = "refreshRequestId" in request ? { method: request.method, body: request.body } : request;
      let ipcSendConfirmed = false;
      let ipcBackpressure: boolean | null = null;
      try {
        appendDesktopDiagnosticRecord(errorLogPath, "debug", { at: new Date().toISOString(), source: "client-runtime",
          event: "desktop_api_dispatch", requestId: id, parentRequestId, pid: currentChild.pid ?? null,
          releaseId: state.releaseId, method: request.method, timeoutMs: timeoutMsUsed, refreshRequestId });
        const response = await new Promise<DesktopApiResponse>((resolve, reject) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = (error?: Error, response?: DesktopApiResponse): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            currentChild.removeListener("message", onMessage);
            currentChild.removeListener("exit", onExit);
            currentChild.removeListener("error", onError);
            currentChild.removeListener("disconnect", onDisconnect);
            error ? reject(error) : resolve(response!);
          };
          const onMessage = (input: unknown): void => {
            const message = input as Partial<DesktopApiResponseMessage> | null;
            if (message?.t !== "desktop.api.res" || message.requestId !== parentRequestId || message.id !== id) return;
            const response = message.response;
            if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599 || !("body" in response)) {
              finish(new Error("DESKTOP_API_RESPONSE_INVALID"));
              return;
            }
            finish(undefined, response);
          };
          const onExit = (): void => finish(new Error("DESKTOP_API_CLIENT_EXIT"));
          const onError = (error: Error): void => finish(error);
          const onDisconnect = (): void => finish(new Error("DESKTOP_API_CLIENT_DISCONNECTED"));
          if (usesTimeout) {
            timer = setTimeout(() => finish(new Error("DESKTOP_API_TIMEOUT")), effectiveTimeoutMs);
          }
          currentChild.on("message", onMessage);
          currentChild.once("exit", onExit);
          currentChild.once("error", onError);
          currentChild.once("disconnect", onDisconnect);
          try {
            ipcBackpressure = !currentChild.send({ t: "desktop.api.req", requestId: parentRequestId, id, request: clientRequest }, error => {
              if (error) finish(error);
              else ipcSendConfirmed = true;
            });
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
        });
        if (refreshRequestId) appendDesktopDiagnosticRecord(errorLogPath, "debug", { at: new Date().toISOString(), source: "client-runtime",
          event: "desktop_api_refresh_response", requestId: id, parentRequestId, refreshRequestId, method: request.method,
          elapsedMs: Math.round(performance.now() - startedAt), status: response.status });
        return response;
      } catch (error) {
        try {
          recordRuntimeError(errorLogPath, {
            errorCode: "DESKTOP_API_FAILED", requestId: id, releaseId: state.releaseId,
            pid: currentChild.pid ?? null, method: request?.method, rootCause: error instanceof Error ? error.message : String(error),
            parentRequestId, refreshRequestId, elapsedMs: Math.round(performance.now() - startedAt), timeoutMs: timeoutMsUsed, ipcSendConfirmed, ipcBackpressure,
          });
        } catch (logError) {
          throw new AggregateError([error, logError], "DESKTOP_API_ERROR_LOG_FAILED");
        }
        throw error;
      }
    },
  };
}

/** 根已退出时核对仍可识别的进程，明确区分查询失败和实际残留。 */
async function confirmExitedClientTree(pid: number, members: ReadonlyMap<number, TrackedWindowsMember>, windowsProcesses: ExitedWindowsProcesses): Promise<void> {
  const remaining = process.platform === "win32"
    ? (await windowsProcesses.snapshot(FORCE_STOP_TIMEOUT_MS)).filter(row => {
      if (row.parentPid === pid) return true;
      const parent = members.get(row.parentPid);
      // 缺少任一创建或退出时间时不能排除残留；仅剔除明确超出父实例生命周期的进程。
      return !!parent && (!row.created || row.created >= parent.identity.created
        && (parent.exitedAt === undefined || row.created <= parent.exitedAt));
    })
    : (await unixProcessSnapshot(FORCE_STOP_TIMEOUT_MS)).filter(row => row.group === pid && !row.state.startsWith("Z"));
  if (remaining.length) throw Object.assign(new Error("CLIENT_EXIT_TREE_REMAINS: " + remaining.map(row => row.pid).join(",")),
    { code: "CLIENT_EXIT_TREE_REMAINS" });
}

/** 查询 Unix 进程归属；只在核验已退出的根进程时读取创建时间。 */
function unixProcessSnapshot(timeoutMs: number, withStart = false): Promise<Array<{ pid: number; parent: number; group: number; state: string; created: number }>> {
  return new Promise((resolve, reject) => {
    execFile("/bin/ps", ["-axo", `pid=,ppid=,pgid=,stat=${withStart ? ",lstart=" : ""}`], {
      timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, ...(withStart ? { env: { ...process.env, LC_ALL: "C", TZ: "UTC" } } : {}),
    }, (error, stdout) => {
      if (error) { reject(error); return; }
      const rows = stdout.trim().split(/\r?\n/u).filter(Boolean).map(line => {
        const [id, parent, group, state, ...start] = line.trim().split(/\s+/u);
        return { pid: Number(id), parent: Number(parent), group: Number(group), state: state ?? "",
          created: withStart ? Date.parse(start.join(" ") + " UTC") : 0 };
      });
      if (rows.some(row => !Number.isSafeInteger(row.pid) || row.pid < 0 || !Number.isSafeInteger(row.parent) || row.parent < 0
        || !Number.isSafeInteger(row.group) || row.group < 0 || !row.state)) { reject(new Error("CLIENT_PROCESS_TREE_INVALID")); return; }
      resolve(rows);
    });
  });
}

/** 仅停止可凭父链及创建时间识别的残留；已退出的根 PID 不再作为终止目标。 */
async function forceTerminateExitedClient(pid: number, launchedAt: number, exitedAt: number,
  members: Map<number, TrackedWindowsMember>, windowsProcesses: ExitedWindowsProcesses): Promise<void> {
  if (pid <= 0 || pid === process.pid || !launchedAt || exitedAt < launchedAt) throw new Error("CLIENT_FORCE_STOP_IDENTITY_UNKNOWN");
  const deadline = Date.now() + (process.platform === "win32" ? 10_000 : FORCE_STOP_TIMEOUT_MS);
  /** 快照及逐进程终止共享一次强制收尾预算。 */
  const remaining = (): number => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error("CLIENT_PROCESS_TREE_STOP_TIMEOUT");
    return ms;
  };
  if (process.platform === "win32") {
    const rows = await windowsProcesses.snapshot(remaining());
    if (rows.some(row => row.pid === pid)) throw new Error("CLIENT_FORCE_STOP_PID_REUSED");
    const descendants = new Map<number, ProcessIdentity>();
    /** 以前已登记的 PID 若换成另一实例，不把新实例并入同一棵树。 */
    const add = (row: ProcessIdentity): void => {
      const known = members.get(row.pid);
      if (known && !sameIdentity(known.identity, row)) throw new Error("CLIENT_FORCE_STOP_PID_REUSED");
      descendants.set(row.pid, row);
    };
    for (const row of rows) {
      const known = members.get(row.pid);
      if (known && sameIdentity(known.identity, row)) add(row);
      if (row.parentPid === pid) {
        if (row.created < launchedAt || row.created > exitedAt) throw new Error("CLIENT_FORCE_STOP_IDENTITY_UNKNOWN");
        add(row);
      }
      const parent = members.get(row.parentPid);
      if (parent?.exitedAt !== undefined && row.created >= parent.identity.created && row.created < parent.exitedAt) add(row);
    }
    for (const parent of descendants.values()) {
      for (const row of rows) {
        if (row.parentPid !== parent.pid || descendants.has(row.pid)) continue;
        if (row.created < parent.created) throw new Error("CLIENT_FORCE_STOP_IDENTITY_UNKNOWN");
        add(row);
      }
    }
    // 终止前记录身份；只有从原句柄取得的退出时间可供下一次收尾确认归属。
    for (const identity of descendants.values()) {
      if (!members.has(identity.pid)) members.set(identity.pid, { identity });
    }
    for (const identity of [...descendants.values()].reverse()) {
      const ended = await windowsProcesses.stop(identity, remaining());
      if (ended !== undefined) members.set(identity.pid, { identity, exitedAt: ended });
    }
    return;
  }
  const rows = await unixProcessSnapshot(remaining(), true);
  if (rows.some(row => row.pid === pid && !row.state.startsWith("Z"))) throw new Error("CLIENT_FORCE_STOP_PID_REUSED");
  const group = rows.filter(row => row.group === pid && !row.state.startsWith("Z"));
  if (!group.length) return;
  // 组内应仍有原 Client 在世时创建的成员；不能沿旧 PID 的父链追杀独立进程。
  if (!group.some(row => row.created >= Math.floor(launchedAt / 1_000) * 1_000 && row.created + 1_000 <= exitedAt)) {
    throw new Error("CLIENT_FORCE_STOP_IDENTITY_UNKNOWN");
  }
  try { process.kill(-pid, "SIGKILL"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  while ((await unixProcessSnapshot(remaining())).some(row => row.group === pid && !row.state.startsWith("Z"))) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** 正常停止超时只终止当前仍由本实例持有的 Client 进程树。 */
async function forceTerminateClient(child: ClientChild): Promise<void> {
  const pid = child.pid;
  if (!Number.isSafeInteger(pid) || pid! <= 0 || pid === process.pid) throw new Error("CLIENT_FORCE_STOP_PID_INVALID");
  if (process.platform === "win32") {
    const command = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    await new Promise<void>((resolve, reject) => {
      execFile(command, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: FORCE_STOP_TIMEOUT_MS }, (error) => {
        // 交给调用方核对退出事件与残留，不能单凭 128 判定关闭成功。
        if (error?.code === 128) reject(Object.assign(new Error("CLIENT_FORCE_PROCESS_GONE", { cause: error }), { code: "ESRCH" }));
        else if (error) reject(error);
        else resolve();
      });
    });
  } else {
    const deadline = Date.now() + FORCE_STOP_TIMEOUT_MS;
    /** 强制停止的所有进程查询共享同一超时预算。 */
    const snapshot = () => unixProcessSnapshot(Math.max(1, deadline - Date.now()));
    const rows = await snapshot(), owned = new Set<number>([pid!]);
    let added = true;
    while (added) {
      added = false;
      for (const row of rows) if (owned.has(row.parent) && !owned.has(row.pid)) { owned.add(row.pid); added = true; }
    }
    const targets = new Set(rows.filter(row => owned.has(row.pid)).map(row => owned.has(row.group) ? -row.group : row.pid));
    targets.delete(-pid!); targets.add(-pid!);
    for (const target of targets) {
      try { process.kill(target, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    // SIGKILL 后只接受进程消失或僵尸态；僵尸已释放文件句柄，不能继续写数据库。
    while ((await snapshot()).some(row => owned.has(row.pid) && !row.state.startsWith("Z"))) {
      if (Date.now() >= deadline) throw new Error("CLIENT_PROCESS_TREE_STOP_TIMEOUT");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

/** 杀进程只是请求；确认 stdio/IPC 已关闭后才能交出数据库和版本切换资格。 */
async function waitForClientClose(closed: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([closed, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("CLIENT_FORCE_STOP_TIMEOUT")), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

/** 按异常身份检查既有聚合，合并清理主副因时不重复包入同一失败。 */
function containsRuntimeFailure(error: unknown, expected: Error, seen = new Set<unknown>()): boolean {
  if (error === expected) return true;
  if (seen.has(error)) return false;
  seen.add(error);
  return error instanceof AggregateError && error.errors.some(cause => containsRuntimeFailure(cause, expected, seen));
}

/** 仅校验稳定业务信封；宿主生命周期及父进程专用控制不能伪装成业务事件。 */
function assertDesktopEvent(input: unknown): DesktopEvent {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("DESKTOP_EVENT_INVALID");
  const { t } = input as { t?: unknown };
  if (typeof t !== "string" || !/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/u.test(t) || /^(?:desktop|runtime)[.:]/u.test(t)) {
    throw new Error("DESKTOP_EVENT_INVALID");
  }
  return input as DesktopEvent;
}

/** 只采集可检索的标识，不记录未知业务正文或凭据。 */
function eventDiagnosticContext(event?: DesktopEvent): Record<string, string | number> {
  if (!event) return {};
  const outer = event as unknown as Record<string, unknown>;
  const nested = outer.event && typeof outer.event === "object" && !Array.isArray(outer.event) ? outer.event as Record<string, unknown> : {};
  const result: Record<string, string | number> = { eventType: event.t };
  for (const key of ["workspaceId", "threadId", "instanceId", "terminalId"]) {
    const value = outer[key] ?? nested[key];
    if (typeof value === "string") result[key] = value;
  }
  if (Number.isSafeInteger(nested.seq)) result.eventSeq = nested.seq as number;
  return result;
}

/** 新资源标记可声明多平台目标；旧资源继续按单平台事实校验，缺失标记仍放行。 */
function assertClientRuntimeCompatibility(entry: string): void {
  const marker = path.resolve(path.dirname(entry), "..", "desktop-runtime.json");
  let bytes: Buffer;
  try { bytes = fs.readFileSync(marker); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const target = `${process.platform}/${process.arch}`;
  const targetSupported = value?.schemaVersion === 1
    ? value.platform === process.platform && value.arch === process.arch
    : value?.schemaVersion === 2 && Array.isArray(value.targets) && value.targets.includes(target);
  if (!value || !targetSupported || value.nodeMajor !== Number(process.versions.node.split(".")[0]) || value.modules !== process.versions.modules) {
    throw Object.assign(new Error("CLIENT_RUNTIME_INCOMPATIBLE"), { code: "CLIENT_RUNTIME_INCOMPATIBLE" });
  }
}

/** 严格核协议、版本和数据库；结构化短码供主进程脱敏后仍能追踪根因。 */
function assertClientHealth(input: unknown, expected?: ClientRuntimeExpectation): DesktopClientHealth {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Object.assign(new Error("CLIENT_HEALTH_INVALID"), { code: "CLIENT_HEALTH_INVALID" });
  const health = input as Record<string, unknown>;
  if (health.protocolVersion !== 1) throw Object.assign(new Error("CLIENT_HEALTH_PROTOCOL_MISMATCH"), { code: "CLIENT_HEALTH_PROTOCOL_MISMATCH" });
  if (typeof health.clientVersion !== "string" || !health.clientVersion.trim()) throw Object.assign(new Error("CLIENT_HEALTH_VERSION_REQUIRED"), { code: "CLIENT_HEALTH_VERSION_REQUIRED" });
  if (health.database !== "ready" || !Number.isSafeInteger(health.dbSchemaVersion) || (health.dbSchemaVersion as number) <= 0) {
    throw Object.assign(new Error("CLIENT_HEALTH_DATABASE_NOT_READY"), { code: "CLIENT_HEALTH_DATABASE_NOT_READY" });
  }
  if (expected && health.clientVersion !== expected.clientVersion) {
    throw Object.assign(new Error(`CLIENT_HEALTH_VERSION_MISMATCH: expected=${expected.clientVersion}, actual=${health.clientVersion}`), { code: "CLIENT_HEALTH_VERSION_MISMATCH" });
  }
  if (expected && health.dbSchemaVersion !== expected.dbSchemaVersion) {
    throw Object.assign(new Error(`CLIENT_HEALTH_DB_SCHEMA_MISMATCH: expected=${expected.dbSchemaVersion}, actual=${health.dbSchemaVersion}`), { code: "CLIENT_HEALTH_DB_SCHEMA_MISMATCH" });
  }
  return { protocolVersion: 1, clientVersion: health.clientVersion, dbSchemaVersion: health.dbSchemaVersion as number, database: "ready" };
}

/** 发送关闭意图并等待 Client 退出，保留 IPC 发送和等待失败。 */
function requestClientStop(child: ClientChild, requestId: string, ordinaryQuit: boolean, timeoutMs: number, closed: Promise<void>, hasExited: () => boolean,
  registerFailure: (reject: (error: Error) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? reject(error) : resolve();
    };
    const timer = setTimeout(() => finish(Object.assign(new Error("CLIENT_DRAIN_TIMEOUT"), { code: "CLIENT_DRAIN_TIMEOUT" })), timeoutMs);
    void closed.then(() => finish());
    if (hasExited()) return;
    registerFailure(finish);
    try {
      child.send({ t: "desktop.shutdown", requestId, ...(ordinaryQuit ? { ordinaryQuit: true } : {}) },
        (error) => { if (error) finish(error); });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error), { cause: error }));
    }
  });
}

/** 使用当前可执行文件的 Node 模式拉起内置 Client。 */
function defaultSpawn(file: string, args: string[], options: SpawnOptions): ClientChild {
  return spawnProcess(file, args, options) as ClientChild;
}

/** 在子进程错误边界同步落结构化记录，日志失败直接抛出组合错误。 */
function recordRuntimeError(filePath: string, record: {
  errorCode: string;
  requestId: string | null;
  releaseId: string | null;
  pid: number | null;
  rootCause: string | Record<string, unknown>;
  method?: string;
  parentRequestId?: string;
  refreshRequestId?: string;
  elapsedMs?: number;
  timeoutMs?: number | null;
  ipcSendConfirmed?: boolean;
  ipcBackpressure?: boolean | null;
  eventSeq?: number;
  workspaceId?: string;
  threadId?: string;
  terminalId?: string | null;
}): void {
  try {
    appendDesktopDiagnosticRecord(filePath, "error", { at: new Date().toISOString(), source: "client-runtime", ...record }, { bypassLevel: true });
  } catch (error) {
    throw new AggregateError([error], "CLIENT_RUNTIME_ERROR_LOG_FAILED");
  }
}
