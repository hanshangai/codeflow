import { spawn, type ChildProcessByStdio } from "node:child_process";
import { startTrackedCliProcess } from "../../app/handlers/globalNpmInstallLock.js";
import type { Readable, Writable } from "node:stream";

import type { ClaudeLoginFlow } from "@codeflowai/shared";

import { runCli, terminateCliProcessTree } from "../../app/handlers/engineHandlers.js";
import { readClaudeOAuthState } from "../../enginesConfig.js";
import { buildClientChildProcessEnv } from "../../runtime/clientProcessEnv.js";
import { resolveClaudeCli } from "./claudeCli.js";

const LOGIN_OUTPUT_LIMIT = 16_384;
const LOGOUT_TIMEOUT_MS = 20_000;

export type ClaudeLoginManager = {
  start: () => Promise<ClaudeLoginFlow>;
  submitCode: (code: string) => Promise<ClaudeLoginFlow>;
  status: () => ClaudeLoginFlow | null;
  cancel: () => Promise<void>;
  logout: () => Promise<void>;
  dispose: () => Promise<void>;
};

type ActiveLogin = {
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  output: string;
  postSubmitOutput: string;
  stdinError: Error | null;
  cancelRequested: boolean;
  codeSubmitted: boolean;
  exited: Promise<void>;
};

type ResolvedClaudeLoginCli = ReturnType<typeof resolveClaudeCli>;

/** 从 Claude 登录输出中提取官方授权链接，避免把其他 URL 暴露给前端。 */
export function parseClaudeLoginUrl(rawOutput: string): string | null {
  const cleaned = stripAnsi(rawOutput);
  for (const match of cleaned.matchAll(/https:\/\/[^\s"'<>]+/gu)) {
    const candidate = match[0].replace(/[),.;]+$/u, "");
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "https:") continue;
      if (parsed.hostname !== "claude.ai" && parsed.hostname !== "platform.claude.com") continue;
      if (!parsed.pathname.startsWith("/oauth/")) continue;
      return parsed.toString();
    } catch {
      // 输出中夹杂不可解析的链接时继续查找官方授权链接。
    }
  }
  return null;
}

/** 创建 Claude 账号登录管理器：启动 auth login、转发授权码并跟踪进程终态。 */
export function createClaudeLoginManager(opts?: {
  resolveCli?: () => ResolvedClaudeLoginCli;
  spawnProcess?: typeof spawn;
  runCli?: typeof runCli;
  terminateTree?: (child: ChildProcessByStdio<Writable, Readable, Readable>) => Promise<void>;
  isAuthReady?: () => boolean;
  now?: () => number;
}): ClaudeLoginManager {
  const resolveCli = opts?.resolveCli ?? (() => resolveClaudeCli());
  const spawnProcess = opts?.spawnProcess ?? spawn;
  const executeCli = opts?.runCli ?? runCli;
  const terminateTree = opts?.terminateTree ?? (async (child) => {
    const error = await terminateCliProcessTree(child, { timeoutMs: 2_000 });
    if (error) throw new Error(`终止 Claude 登录进程失败：${error}`);
  });
  const isAuthReady = opts?.isAuthReady ?? (() => {
    const state = readClaudeOAuthState();
    return state.available && state.source === "local_oauth";
  });
  const now = opts?.now ?? Date.now;

  let flow: ClaudeLoginFlow | null = null;
  let active: ActiveLogin | null = null;
  let controlTail: Promise<void> = Promise.resolve();

  /** 串行化登录控制操作，避免授权码提交与取消/退出交错。 */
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

  function snapshot(): ClaudeLoginFlow | null {
    return flow ? { ...flow } : null;
  }

  function loginEnv(command: string): NodeJS.ProcessEnv {
    const env = buildClientChildProcessEnv(process.env, command);
    // 清除父进程环境中的托管 Key / 旧版 provider 覆盖；用户配置文件仍由 Claude CLI 自行读取。
    // 显式置为 undefined 而不是 delete：runCli 会先展开 process.env 再合并 opts.env，delete 掉的键会被重新带回。
    env.ANTHROPIC_BASE_URL = undefined;
    env.ANTHROPIC_AUTH_TOKEN = undefined;
    env.ANTHROPIC_API_KEY = undefined;
    env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = undefined;
    return env;
  }

  function spawnLoginProcess(cli: ResolvedClaudeLoginCli, args: string[], env: NodeJS.ProcessEnv): ChildProcessByStdio<Writable, Readable, Readable> {
    const isBareCommand = !cli.command.includes("/") && !cli.command.includes("\\");
    if (isBareCommand && process.platform === "win32") {
      // Windows 裸命令通常是 .cmd shim，必须与 runCli 一样经 shell 启动；stdin 仍保留管道供提交授权码。
      return spawnProcess([cli.command, ...args].join(" "), [], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: true,
        detached: false,
      }) as ChildProcessByStdio<Writable, Readable, Readable>;
    }
    return spawnProcess(cli.command, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // 与 runCli 一致：POSIX 下 terminateCliProcessTree 通过 -pid 终止进程组，必须让登录进程独立成组。
      detached: process.platform !== "win32",
    }) as ChildProcessByStdio<Writable, Readable, Readable>;
  }

  async function startLogin(): Promise<ClaudeLoginFlow> {
    if (active && flow && (flow.status === "starting" || flow.status === "pending" || flow.status === "verifying")) {
      return snapshot()!;
    }
    const startedAt = now();
    flow = { status: "starting", verificationUrl: null, message: "正在启动 Claude 登录", startedAt, finishedAt: null };
    let cli: ResolvedClaudeLoginCli;
    try {
      cli = resolveCli();
    } catch (error) {
      flow = { status: "failed", verificationUrl: null, message: `未检测到可用的 Claude CLI：${sanitizeMessage(errorMessage(error))}`, startedAt, finishedAt: now() };
      return snapshot()!;
    }
    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try {
      child = startTrackedCliProcess("claude", () => spawnLoginProcess(cli, [...cli.argsPrefix, "auth", "login"], loginEnv(cli.command)));
    } catch (error) {
      flow = { status: "failed", verificationUrl: null, message: `无法启动 Claude CLI：${sanitizeMessage(errorMessage(error))}`, startedAt, finishedAt: now() };
      return snapshot()!;
    }
    const current: ActiveLogin = {
      child,
      output: "",
      postSubmitOutput: "",
      stdinError: null,
      cancelRequested: false,
      codeSubmitted: false,
      exited: Promise.resolve(),
    };
    active = current;
    flow = { status: "pending", verificationUrl: null, message: "请在浏览器中登录 Claude 账号，然后粘贴授权码。", startedAt, finishedAt: null };
    const appendOutput = (chunk: Buffer | string) => {
      if (active !== current) return;
      const text = String(chunk);
      current.output = (current.output + text).slice(-LOGIN_OUTPUT_LIMIT);
      const url = parseClaudeLoginUrl(current.output);
      if (url && flow?.verificationUrl !== url && (flow?.status === "pending" || flow?.status === "starting")) {
        flow = { ...flow, status: "pending", verificationUrl: url };
      }
      if (current.codeSubmitted && flow?.status === "verifying") {
        current.postSubmitOutput = (current.postSubmitOutput + text).slice(-LOGIN_OUTPUT_LIMIT);
        // CLI 对缺少 # 的授权码只提示格式错误并继续等待输入，此时恢复待提交状态允许重新粘贴。
        if (/doesn't look like the full code/iu.test(current.postSubmitOutput)) {
          current.codeSubmitted = false;
          current.postSubmitOutput = "";
          flow = { ...flow, status: "pending", message: "授权码格式不正确，请粘贴完整的授权码（包含 # 号）。", finishedAt: null };
        }
      }
    };
    child.stdout.on("data", appendOutput);
    child.stderr.on("data", appendOutput);
    // 子进程提前退出时向已关闭的 stdin 写入会触发 EPIPE；记录错误并在进程收尾时展示，避免未处理事件导致 Client 崩溃。
    if (typeof child.stdin.on === "function") {
      child.stdin.on("error", (error) => { current.stdinError = error instanceof Error ? error : new Error(String(error)); });
    }
    current.exited = new Promise<void>((resolve) => {
      let settled = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
        if (settled) return;
        settled = true;
        if (active !== current) {
          resolve();
          return;
        }
        active = null;
        if (current.cancelRequested) {
          flow = { ...(flow ?? { startedAt, verificationUrl: null, message: null }), status: "cancelled", message: "已取消 Claude 登录", finishedAt: now() };
        } else if (code === 0 && !error && current.codeSubmitted && isAuthReady()) {
          flow = { ...(flow ?? { startedAt, verificationUrl: null, message: null }), status: "success", message: "Claude 账号登录成功", finishedAt: now() };
        } else {
          const detail = describeLoginFailure(current, code, signal, error ?? current.stdinError ?? undefined);
          flow = { ...(flow ?? { startedAt, verificationUrl: null, message: null }), status: "failed", message: detail, finishedAt: now() };
        }
        resolve();
      };
      child.once("error", (error) => finish(null, null, error));
      child.once("close", (code, signal) => finish(code, signal));
    });
    return snapshot()!;
  }

  async function submitLoginCode(code: string): Promise<ClaudeLoginFlow> {
    const value = code.trim();
    if (!value) throw Object.assign(new Error("授权码不能为空"), { code: "BAD_REQUEST" });
    const current = active;
    if (current?.codeSubmitted) {
      throw Object.assign(new Error("授权码已提交，请等待验证结果"), { code: "CLAUDE_LOGIN_CODE_SUBMITTED" });
    }
    if (!current || !flow || flow.status !== "pending") {
      throw Object.assign(new Error("当前没有等待授权码的 Claude 登录流程，请重新发起登录"), { code: "CLAUDE_LOGIN_NOT_PENDING" });
    }
    if (!current.child.stdin || current.child.stdin.destroyed || !current.child.stdin.writable) {
      throw Object.assign(new Error("Claude 登录进程已结束，请重新发起登录"), { code: "CLAUDE_LOGIN_NOT_PENDING" });
    }
    current.codeSubmitted = true;
    current.postSubmitOutput = "";
    flow = { ...flow, status: "verifying", message: "正在验证授权码..." };
    const failSubmit = (error: unknown) => {
      if (current !== active || current.cancelRequested || flow?.status !== "verifying") return;
      current.codeSubmitted = false;
      const failedFlow: ClaudeLoginFlow = { ...flow, status: "failed", message: `提交授权码失败：${sanitizeMessage(errorMessage(error))}`, finishedAt: now() };
      flow = failedFlow;
      active = null;
      void terminateTree(current.child).catch((terminateError) => {
        if (flow !== failedFlow) return;
        flow = { ...failedFlow, message: `${failedFlow.message ?? "提交授权码失败"}；终止 Claude 登录进程失败：${sanitizeMessage(errorMessage(terminateError))}` };
      });
    };
    try {
      current.child.stdin.write(`${value}\n`, (error) => { if (error) failSubmit(error); });
    } catch (error) {
      failSubmit(error);
    }
    return snapshot()!;
  }

  async function cancelLogin(): Promise<void> {
    const current = active;
    if (!current) {
      if (flow && (flow.status === "starting" || flow.status === "pending" || flow.status === "verifying")) {
        flow = { ...flow, status: "cancelled", message: "已取消 Claude 登录", finishedAt: now() };
      }
      return;
    }
    current.cancelRequested = true;
    try {
      await terminateTree(current.child);
    } catch (error) {
      // 终止未确认时恢复状态，避免后续正常提交成功仍被误记为已取消。
      current.cancelRequested = false;
      throw error;
    }
    await current.exited;
  }

  async function logoutLocal(): Promise<void> {
    if (active) await cancelLogin();
    const cli = resolveCli();
    const result = await executeCli({
      command: cli.command,
      args: [...cli.argsPrefix, "auth", "logout"],
      timeoutMs: LOGOUT_TIMEOUT_MS,
      env: loginEnv(cli.command),
    });
    if (!result.ok) throw new Error(`Claude 退出登录失败：${sanitizeMessage(result.error || "未知错误")}`);
    flow = null;
  }

  async function dispose(): Promise<void> {
    if (!active) return;
    try {
      await cancelLogin();
    } catch (error) {
      throw new Error(`停止 Claude 登录进程失败：${errorMessage(error)}`);
    }
  }

  return {
    start: () => withControl(startLogin),
    submitCode: (code) => withControl(() => submitLoginCode(code)),
    status: () => snapshot(),
    cancel: () => withControl(cancelLogin),
    logout: () => withControl(logoutLocal),
    dispose: () => withControl(dispose),
  };
}

function describeLoginFailure(current: ActiveLogin, code: number | null, signal: NodeJS.Signals | null, error?: Error): string {
  const detail = lastOutputLine(current.output) || errorMessage(error) || `登录进程退出：code=${code ?? "null"}${signal ? `, signal=${signal}` : ""}`;
  if (current.codeSubmitted) {
    if (/doesn't look like the full code/iu.test(detail)) {
      return "授权码格式不正确，请重新登录并粘贴页面显示的完整授权码（包含 # 号）。";
    }
    if (code === 0 && !error) return "授权码验证未通过或未检测到 Claude 账号登录态，请重新登录。";
    return "Claude 授权码验证未通过，请重新登录后再试。";
  }
  if (code === 0 && !error) {
    return "Claude 登录已结束，但未提交授权码，请重新登录。";
  }
  return `Claude 登录失败：${sanitizeMessage(detail)}`;
}

function lastOutputLine(output: string): string {
  const lines = stripAnsi(output).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? "";
}

function stripAnsi(value: string): string {
  return value
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, "")
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\u001b[@-_]/gu, "");
}

function sanitizeMessage(value: string): string {
  return String(value ?? "").replace(/[\r\n\t]+/gu, " ").trim().slice(0, 300);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}
