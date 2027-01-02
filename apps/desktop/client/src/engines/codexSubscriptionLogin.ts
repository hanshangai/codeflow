import { spawn, type ChildProcess } from "node:child_process";
import { startTrackedCliProcess } from "../app/handlers/globalNpmInstallLock.js";
import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";

import type { CodexSubscriptionLoginFlow, CodexSubscriptionLoginFlowStatus } from "@codeflowai/shared";

import { backupCodexAuthForLogin, clearCodexAuthBackupsAfterLogout, finalizeCodexAuthAfterLogin, readCodexNativeAuthState, restoreCodexAuthAfterFailedLogin } from "../enginesConfig.js";
import { runCli, terminateCliProcessTree, type CliRunResult } from "../app/handlers/engineHandlers.js";
import { buildClientChildProcessEnv } from "../runtime/clientProcessEnv.js";
import { resolveCodexCli } from "./codex-app-server/codexAppServerCli.js";

const DEFAULT_DEVICE_AUTH_TTL_MS = 15 * 60_000;
const LOGIN_OUTPUT_LIMIT = 16_384;
const LOGIN_ERROR_MESSAGE_LIMIT = 300;
const LOGOUT_TIMEOUT_MS = 20_000;
const WINDOWS_NATIVE_TEXT_DECODER = new TextDecoder("gb18030");

export type CodexSubscriptionCli = { command: string; argsPrefix: string[]; label: string };

export type CodexSubscriptionLoginManagerOptions = {
  resolveCli?: () => CodexSubscriptionCli;
  spawnProcess?: typeof spawn;
  runCli?: typeof runCli;
  terminateTree?: (child: ChildProcess) => Promise<void>;
  now?: () => number;
  isAuthReady?: () => boolean;
  backupAuth?: () => Promise<void>;
  restoreAuth?: () => Promise<void>;
  finalizeAuth?: () => Promise<void>;
  clearBackupsAfterLogout?: () => Promise<void>;
};

type LoginOutcome = Extract<CodexSubscriptionLoginFlowStatus, "success" | "failed" | "cancelled" | "expired">;

type ActiveLoginRun = {
  child: ChildProcess;
  output: string;
  cancelReason: "cancelled" | "expired" | null;
  settled: boolean;
  settlePromise: Promise<void> | null;
};

/** 解析 `codex login --device-auth` 输出中的验证地址、一次性代码与过期时间。 */
export function parseCodexDeviceAuthOutput(rawOutput: string, now: number = Date.now()): {
  verificationUrl: string | null;
  userCode: string | null;
  expiresAt: number | null;
} {
  const text = stripAnsi(rawOutput);
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const linkIndex = lines.findIndex((line) => /open this link in (?:your|a) browser/iu.test(line));
  const codeIndex = lines.findIndex((line) => /enter this one-time code/iu.test(line));
  let verificationUrl: string | null = null;
  if (linkIndex >= 0) {
    for (const line of lines.slice(linkIndex, linkIndex + 4)) {
      const match = line.match(/https?:\/\/[^\s"'<>)]+/u);
      if (match) { verificationUrl = match[0]; break; }
    }
  }
  let userCode: string | null = null;
  if (codeIndex >= 0) {
    for (const line of lines.slice(codeIndex, codeIndex + 4)) {
      const match = line.match(/\b[A-Z0-9]{4,12}(?:-[A-Z0-9]{4,12})+\b/u);
      if (match) { userCode = match[0]; break; }
    }
  }
  const expiresMatch = text.match(/expires in\s+(\d+)\s*(minutes?|mins?|seconds?|secs?)/iu);
  let expiresAt: number | null = null;
  if (verificationUrl || userCode) {
    if (expiresMatch) {
      const amount = Number(expiresMatch[1]);
      const unit = expiresMatch[2]!.toLowerCase();
      const durationMs = unit.startsWith("s") ? amount * 1_000 : amount * 60_000;
      expiresAt = now + Math.max(0, durationMs);
    } else {
      expiresAt = now + DEFAULT_DEVICE_AUTH_TTL_MS;
    }
  }
  return { verificationUrl, userCode, expiresAt };
}

/** 判断本机是否存在可执行的 Codex CLI 入口，供设置页状态引导使用。 */
export function isCodexCliInstalled(options: { resolveCli?: () => CodexSubscriptionCli } = {}): boolean {
  const cli = (options.resolveCli ?? resolveCodexCli)();
  const scriptCandidate = [...cli.argsPrefix].reverse().find((arg) => /\.(?:m?js|cjs)$/iu.test(arg) && path.isAbsolute(arg));
  const commandCandidate = path.isAbsolute(cli.command) ? cli.command : null;
  const target = scriptCandidate ?? commandCandidate;
  if (target) return fs.existsSync(target);
  return hasBareCommandInPath(cli.command);
}

/** 创建 Codex 订阅登录流程管理器：一次只保留一个设备登录进程，登录/退出共享同一收尾边界。 */
export function createCodexSubscriptionLoginManager(options: CodexSubscriptionLoginManagerOptions = {}) {
  const now = options.now ?? Date.now;
  const resolveCli = options.resolveCli ?? (() => resolveCodexCli());
  const spawnProcess = options.spawnProcess ?? spawn;
  const executeCli = options.runCli ?? runCli;
  const terminateTree = options.terminateTree ?? ((child: ChildProcess) => terminateCliProcessTree(child).then((error) => {
    if (error) throw new Error(error);
  }));
  const isAuthReady = options.isAuthReady ?? (() => {
    const state = readCodexNativeAuthState();
    return state.available && state.source === "local_oauth";
  });
  const backupAuth = options.backupAuth ?? backupCodexAuthForLogin;
  const restoreAuth = options.restoreAuth ?? restoreCodexAuthAfterFailedLogin;
  const finalizeAuth = options.finalizeAuth ?? finalizeCodexAuthAfterLogin;
  const clearBackups = options.clearBackupsAfterLogout ?? clearCodexAuthBackupsAfterLogout;

  let flow: CodexSubscriptionLoginFlow | null = null;
  let flowRun: ActiveLoginRun | null = null;
  let activeRun: ActiveLoginRun | null = null;
  let startTask: Promise<CodexSubscriptionLoginFlow> | null = null;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let controlTail: Promise<void> = Promise.resolve();

  /** 串行化登录启动/取消/退出控制段，禁止并发操作交错改写 auth.json。 */
  async function withControl<T>(action: () => Promise<T>): Promise<T> {
    const previous = controlTail;
    let release!: () => void;
    controlTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await action();
    } finally {
      release();
    }
  }

  function snapshot(): CodexSubscriptionLoginFlow | null {
    return flow ? { ...flow } : null;
  }

  function clearExpiryTimer(): void {
    if (expiryTimer) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  }

  function scheduleExpiry(run: ActiveLoginRun): void {
    clearExpiryTimer();
    const expiresAt = flow?.expiresAt ?? (flow ? flow.startedAt + DEFAULT_DEVICE_AUTH_TTL_MS : null);
    if (!expiresAt) return;
    const remainingMs = Math.max(0, expiresAt - now()) + 2_000;
    expiryTimer = setTimeout(() => {
      if (activeRun !== run || run.settled) return;
      run.cancelReason = "expired";
      void terminateTree(run.child).then(
        () => settleRun(run, "expired", "登录已过期，请重新登录"),
        (error) => {
          if (activeRun !== run || run.settled) return;
          // 未确认停止的登录进程仍保留为活动运行，等待其退出或用户重试取消，避免并发改写 auth.json。
          if (flow) {
            flow = { ...flow, status: "failed", message: `登录已过期，且停止登录进程失败：${describeError(error)}` };
          }
        },
      );
    }, remainingMs);
    expiryTimer.unref?.();
  }

  function handleOutput(run: ActiveLoginRun, chunk: Buffer | string): void {
    if (run.settled || run.cancelReason) return;
    run.output = (run.output + decodeOutput(chunk)).slice(-LOGIN_OUTPUT_LIMIT);
    if (!flow) return;
    // 过期时间是相对登录开始的时长，固定以 startedAt 为锚点，避免后续输出块反复延长有效期。
    const parsed = parseCodexDeviceAuthOutput(run.output, flow.startedAt);
    if (!parsed.verificationUrl && !parsed.userCode) return;
    const previousExpiresAt = flow.expiresAt;
    const nextExpiresAt = previousExpiresAt ?? parsed.expiresAt;
    flow = {
      ...flow,
      status: "pending",
      verificationUrl: parsed.verificationUrl ?? flow.verificationUrl,
      userCode: parsed.userCode ?? flow.userCode,
      expiresAt: nextExpiresAt,
      message: null,
    };
    if (!previousExpiresAt && nextExpiresAt) scheduleExpiry(run);
  }

  function settleRun(run: ActiveLoginRun, outcome: LoginOutcome, message: string | null): Promise<void> {
    if (run.settlePromise) return run.settlePromise;
    run.settled = true;
    clearExpiryTimer();
    if (activeRun === run) activeRun = null;
    run.settlePromise = (async () => {
      let finalStatus: CodexSubscriptionLoginFlowStatus = outcome;
      let finalMessage = message;
      try {
        if (outcome === "success") await finalizeAuth();
        else await restoreAuth();
      } catch (error) {
        finalStatus = "failed";
        finalMessage = `登录凭据收尾失败：${describeError(error)}`;
      }
      const current = flow;
      if (flowRun === run && current) flow = { ...current, status: finalStatus, message: finalMessage };
      if (flowRun === run) flowRun = null;
    })();
    return run.settlePromise;
  }

  function handleProcessFailure(run: ActiveLoginRun, error: unknown): void {
    if (run.settled) return;
    if (run.cancelReason) {
      void settleRun(run, run.cancelReason, run.cancelReason === "expired" ? "登录已过期，请重新登录" : "已取消登录");
      return;
    }
    void settleRun(run, "failed", `Codex 登录失败：${summarizeLoginFailure(error, run.output)}`);
  }

  function handleProcessClose(run: ActiveLoginRun, code: number | null): void {
    if (run.settled) return;
    if (run.cancelReason) {
      void settleRun(run, run.cancelReason, run.cancelReason === "expired" ? "登录已过期，请重新登录" : "已取消登录");
      return;
    }
    if (code === 0 && isAuthReady()) {
      void settleRun(run, "success", "已登录 ChatGPT 账号");
      return;
    }
    const reason = code === 0
      ? "Codex 登录已结束，但未检测到 ChatGPT 登录态，请重试"
      : summarizeLoginFailure(new Error(`退出码 ${code ?? "unknown"}`), run.output);
    void settleRun(run, "failed", `Codex 登录失败：${reason}`);
  }

  async function doStart(): Promise<CodexSubscriptionLoginFlow> {
    if (activeRun && flow) return snapshot()!;
    clearExpiryTimer();
    await backupAuth();
    const startedAt = now();
    flowRun = null;
    flow = { status: "starting", verificationUrl: null, userCode: null, expiresAt: null, startedAt, message: null };
    let cli: CodexSubscriptionCli;
    try {
      cli = resolveCli();
    } catch (error) {
      await settleOrphanStart("failed", `未检测到可用的 Codex CLI：${describeError(error)}`);
      return snapshot()!;
    }
    const args = [...cli.argsPrefix, "login", "--device-auth"];
    let child: ChildProcess;
    try {
      child = startTrackedCliProcess("codex", () => spawnLoginProcess(cli, args, spawnProcess));
    } catch (error) {
      await settleOrphanStart("failed", `无法启动 Codex CLI：${describeError(error)}`);
      return snapshot()!;
    }
    const run: ActiveLoginRun = { child, output: "", cancelReason: null, settled: false, settlePromise: null };
    activeRun = run;
    flowRun = run;
    scheduleExpiry(run);
    child.stdout?.on("data", (chunk) => handleOutput(run, chunk));
    child.stderr?.on("data", (chunk) => handleOutput(run, chunk));
    child.on("error", (error) => handleProcessFailure(run, error));
    child.on("close", (code) => handleProcessClose(run, code));
    return snapshot()!;
  }

  async function settleOrphanStart(status: "failed", message: string): Promise<void> {
    try {
      await restoreAuth();
    } catch (error) {
      message = `${message}；恢复 auth.json 失败：${describeError(error)}`;
    }
    if (flow) flow = { ...flow, status, message };
  }

  async function startLocked(): Promise<CodexSubscriptionLoginFlow> {
    if (activeRun) {
      if (flow && (flow.status === "starting" || flow.status === "pending")) return snapshot()!;
      // 进程未确认停止时先重试取消，成功后才允许发起新登录。
      await cancelLocked();
    }
    if (startTask) return await startTask;
    startTask = doStart().finally(() => { startTask = null; });
    return await startTask;
  }

  async function cancelLocked(): Promise<CodexSubscriptionLoginFlow | null> {
    const run = activeRun;
    if (!run) {
      if (flow && (flow.status === "starting" || flow.status === "pending")) {
        flow = { ...flow, status: "cancelled", message: "已取消登录" };
      }
      return snapshot();
    }
    clearExpiryTimer();
    run.cancelReason = "cancelled";
    try {
      await terminateTree(run.child);
    } catch (error) {
      if (run.settled && run.settlePromise) {
        await run.settlePromise;
        return snapshot();
      }
      scheduleExpiry(run);
      throw new Error(`取消 Codex 登录失败：${describeError(error)}`, { cause: error });
    }
    await settleRun(run, "cancelled", "已取消登录");
    return snapshot();
  }

  async function logoutLocked(): Promise<void> {
    if (activeRun) await cancelLocked();
    clearExpiryTimer();
    const cli = resolveCli();
    let result: CliRunResult;
    try {
      result = await executeCli({ command: cli.command, args: [...cli.argsPrefix, "logout"], timeoutMs: LOGOUT_TIMEOUT_MS });
    } catch (error) {
      throw new Error(`退出 ChatGPT 登录失败：${describeError(error)}`, { cause: error });
    }
    if (!result.ok) {
      const detail = sanitizeCliMessage(result.error ?? result.stdout);
      throw new Error(`退出 ChatGPT 登录失败${detail ? `：${detail}` : ""}`);
    }
    const state = readCodexNativeAuthState();
    if (state.available && state.source === "local_oauth") {
      throw new Error("退出登录后仍检测到 ChatGPT 登录态，请重试");
    }
    await clearBackups();
    flow = null;
  }

  async function disposeLocked(): Promise<void> {
    clearExpiryTimer();
    if (activeRun) await cancelLocked();
  }

  return {
    start: () => withControl(startLocked),
    cancel: () => withControl(cancelLocked),
    logout: () => withControl(logoutLocked),
    status: snapshot,
    dispose: () => withControl(disposeLocked),
  };
}

export type CodexSubscriptionLoginManager = ReturnType<typeof createCodexSubscriptionLoginManager>;

/** 与 runCli 相同的裸命令/shell 规则，保证设备登录进程在 Windows 与 Unix 均可启动。 */
function spawnLoginProcess(cli: CodexSubscriptionCli, args: string[], spawnProcess: typeof spawn): ChildProcess {
  const env = buildClientChildProcessEnv(process.env, cli.command);
  const isBareCommand = !cli.command.includes(path.sep) && !cli.command.includes("/");
  if (isBareCommand && process.platform === "win32") {
    return spawnProcess([cli.command, ...args].join(" "), [], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: true,
      detached: false,
      env,
    });
  }
  return spawnProcess(cli.command, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
    env,
  });
}

/** 裸命令名按 PATH 探测可执行文件，覆盖非 npm 安装方式。 */
function hasBareCommandInPath(command: string): boolean {
  const pathEnv = String(process.env.PATH ?? "");
  const suffixes = process.platform === "win32" ? [".cmd", ".exe", ".bat", ".ps1", ""] : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir.trim()) continue;
    for (const suffix of suffixes) {
      if (fs.existsSync(path.join(dir, `${command}${suffix}`))) return true;
    }
  }
  return false;
}

function decodeOutput(chunk: Buffer | string): string {
  if (typeof chunk === "string") return chunk;
  const utf8 = chunk.toString("utf8");
  if (process.platform !== "win32" || !utf8.includes(String.fromCharCode(0xFFFD))) return utf8;
  return WINDOWS_NATIVE_TEXT_DECODER.decode(chunk);
}

function stripAnsi(value: string): string {
  // 覆盖 CSI 颜色/光标与 OSC 控制序列，避免终端配色干扰 URL/验证码解析。
  return value
    .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/gu, "")
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/gu, "");
}

function summarizeLoginFailure(error: unknown, output: string): string {
  const detail = sanitizeCliMessage(output) || describeError(error);
  return detail || "Codex CLI 未返回失败原因";
}

function sanitizeCliMessage(value: unknown): string {
  const text = stripAnsi(String(value ?? ""))
    .replace(/\s+/gu, " ")
    .trim();
  if (!text) return "";
  return text.length > LOGIN_ERROR_MESSAGE_LIMIT ? `${text.slice(0, LOGIN_ERROR_MESSAGE_LIMIT)}...` : text;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const code = (error as { code?: unknown } | null)?.code;
  const text = message.trim();
  if (typeof code === "string" && code.trim() && !text.includes(code.trim())) return `${code.trim()}: ${text || "unknown error"}`;
  return text || "unknown error";
}
