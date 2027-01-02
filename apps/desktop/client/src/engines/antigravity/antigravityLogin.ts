import { spawn, type ChildProcessByStdio } from "node:child_process";
import { startTrackedCliProcess } from "../../app/handlers/globalNpmInstallLock.js";
import type { Readable } from "node:stream";

import type { AntigravityLoginFlow } from "@codeflowai/shared";

import { runCli, terminateCliProcessTree } from "../../app/handlers/engineHandlers.js";
import { buildAntigravityEnv, resolveAntigravityCli, type ResolvedAntigravityCli } from "./antigravityCli.js";

const LOGIN_OUTPUT_LIMIT = 16_384;
const LOGOUT_TIMEOUT_MS = 20_000;

export type AntigravityLoginManager = {
  start: () => Promise<AntigravityLoginFlow>;
  status: () => AntigravityLoginFlow | null;
  cancel: () => Promise<void>;
  logout: () => Promise<void>;
  dispose: () => Promise<void>;
};

type ActiveLogin = {
  child: ChildProcessByStdio<null, Readable, Readable>;
  output: string;
  cancelRequested: boolean;
  exited: Promise<void>;
};

/** 创建 Antigravity Google 登录管理器：启动 agy login 浏览器授权并跟踪进程终态。 */
export function createAntigravityLoginManager(opts?: {
  resolveCli?: () => ResolvedAntigravityCli;
}): AntigravityLoginManager {
  let flow: AntigravityLoginFlow | null = null;
  let active: ActiveLogin | null = null;
  const resolveCli = opts?.resolveCli ?? resolveAntigravityCli;

  /** 使用账号授权环境启动登录。 */
  async function start(): Promise<AntigravityLoginFlow> {
    if (active && (flow?.status === "starting" || flow?.status === "pending")) return flow;
    const cli = resolveCli();
    const startedAt = Date.now();
    flow = { status: "starting", verificationUrl: null, message: "正在启动 Antigravity 登录", startedAt, finishedAt: null };
    const env = buildAntigravityEnv(cli);
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = startTrackedCliProcess("antigravity", () => spawn(cli.command, [...cli.argsPrefix, "login"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      }));
    } catch (error) {
      flow = { status: "failed", verificationUrl: null, message: sanitizeLoginMessage(errorMessage(error)), startedAt, finishedAt: Date.now() };
      return flow;
    }
    const current: ActiveLogin = {
      child,
      output: "",
      cancelRequested: false,
      exited: Promise.resolve(),
    };
    active = current;
    flow = { status: "pending", verificationUrl: null, message: "请在浏览器完成 Google 登录", startedAt, finishedAt: null };
    const appendOutput = (chunk: Buffer | string) => {
      current.output = (current.output + String(chunk)).slice(-LOGIN_OUTPUT_LIMIT);
      const url = current.output.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/u)?.[0] ?? null;
      if (url && flow?.verificationUrl !== url) {
        flow = { ...(flow ?? { status: "pending", verificationUrl: null, message: null, startedAt }), verificationUrl: url };
      }
    };
    child.stdout.on("data", appendOutput);
    child.stderr.on("data", appendOutput);
    current.exited = new Promise<void>((resolve) => {
      let settled = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
        if (settled) return;
        settled = true;
        if (active === current) active = null;
        if (current.cancelRequested) {
          flow = { ...(flow ?? { startedAt, verificationUrl: null }), status: "cancelled", message: "已取消登录", finishedAt: Date.now() };
        } else if (code === 0 && !error) {
          flow = { ...(flow ?? { startedAt, verificationUrl: null }), status: "success", message: "Google 账号登录成功", finishedAt: Date.now() };
        } else {
          const detail = lastOutputLine(current.output) || errorMessage(error) || `登录进程退出：code=${code ?? "null"}${signal ? `, signal=${signal}` : ""}`;
          flow = {
            ...(flow ?? { startedAt, verificationUrl: null }),
            status: "failed",
            message: sanitizeLoginMessage(detail),
            finishedAt: Date.now(),
          };
        }
        resolve();
      };
      child.once("error", (error) => finish(null, null, error));
      child.once("close", (code, signal) => finish(code, signal));
    });
    return flow;
  }

  async function cancel(): Promise<void> {
    const current = active;
    if (!current) {
      if (flow && (flow.status === "starting" || flow.status === "pending")) {
        flow = { ...flow, status: "cancelled", message: "已取消登录", finishedAt: Date.now() };
      }
      return;
    }
    current.cancelRequested = true;
    const terminationError = await terminateCliProcessTree(current.child, { timeoutMs: 2_000 });
    if (terminationError) {
      throw new Error(`取消 Antigravity 登录时进程终止未确认：${terminationError}`);
    }
    await current.exited;
  }

  /** 使用与登录相同的环境退出本机账号。 */
  async function logout(): Promise<void> {
    if (active) await cancel();
    const cli = resolveCli();
    const result = await runCli({
      command: cli.command,
      args: [...cli.argsPrefix, "logout"],
      timeoutMs: LOGOUT_TIMEOUT_MS,
      env: buildAntigravityEnv(cli),
    });
    if (!result.ok) {
      throw new Error(`Antigravity 退出登录失败：${sanitizeLoginMessage(result.error ?? "未知错误")}`);
    }
    flow = null;
  }

  async function dispose(): Promise<void> {
    if (active) await cancel();
  }

  return {
    start,
    status: () => flow ? { ...flow } : null,
    cancel,
    logout,
    dispose,
  };
}

function lastOutputLine(output: string): string {
  const lines = output.replace(/\u001b\[[0-9;]*m/gu, "").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? "";
}

function sanitizeLoginMessage(value: string): string {
  return String(value ?? "").replace(/[\r\n\t]+/gu, " ").trim().slice(0, 300);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}
