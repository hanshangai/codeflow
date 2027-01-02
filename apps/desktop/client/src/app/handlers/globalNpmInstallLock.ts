import type { ChildProcess } from "node:child_process";
import type { EngineType } from "@codeflowai/shared";

type CliInstallScope = EngineType | "global";

export type ActiveGlobalNpmInstallTask = {
  label: string;
  startedAt: number;
};

type AcquireGlobalNpmInstallResult =
  | { ok: true; task: ActiveGlobalNpmInstallTask; release: () => void }
  | { ok: false; activeTask: ActiveGlobalNpmInstallTask };

const activeTasks = new Map<CliInstallScope, ActiveGlobalNpmInstallTask>();
const cliActivations = new Set<CliInstallScope>();
const cliRequests = new Map<CliInstallScope, number>();

function hasCliRequest(scope: CliInstallScope): boolean {
  if (scope === "global") return [...cliRequests.values()].some(count => count > 0);
  return (cliRequests.get(scope) ?? 0) > 0 || (cliRequests.get("global") ?? 0) > 0;
}

function hasCliActivation(scope: CliInstallScope): boolean {
  if (scope === "global") return cliActivations.size > 0;
  return cliActivations.has(scope) || cliActivations.has("global");
}

/** 查询全局或指定引擎的 CLI 切换占有状态。 */
export function isCliActivationInProgress(scope?: CliInstallScope): boolean {
  return scope ? hasCliActivation(scope) : cliActivations.size > 0;
}

/** 同一引擎的切换独占，直到安装验证或恢复完成。 */
export function beginCliActivation(scope: CliInstallScope = "global"): () => void {
  if (hasCliActivation(scope) || hasCliRequest(scope)) throw cliUpdateBusy();
  cliActivations.add(scope);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    cliActivations.delete(scope);
  };
}

/** 跟踪不经普通会话管理器执行的本机模型测试和认证请求。 */
export function beginCliRequest(scope: CliInstallScope = "global"): () => void {
  if (hasCliActivation(scope)) throw cliUpdateBusy();
  cliRequests.set(scope, (cliRequests.get(scope) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (cliRequests.get(scope) ?? 1) - 1;
    if (next > 0) cliRequests.set(scope, next);
    else cliRequests.delete(scope);
  };
}

/** 浏览器登录响应可以早于进程退出，实际进程占用持续到 close。 */
export function startTrackedCliProcess<T extends ChildProcess>(scope: CliInstallScope, start: () => T): T {
  const release = beginCliRequest(scope);
  try {
    const child = start();
    child.once("close", release);
    child.once("error", () => { if (child.pid == null) release(); });
    return child;
  } catch (error) {
    release();
    throw error;
  }
}

/** 区分可稍后重试的繁忙状态与安装失败。 */
export function cliUpdateBusy(): Error {
  return Object.assign(new Error("本机有引擎任务正在运行或更新，暂缓 CLI 安装，请稍后重试。"), { code: "CLI_UPDATE_BUSY" });
}

/** 同一引擎安装互斥；全局工具更新继续阻止所有引擎安装。 */
export function acquireGlobalNpmInstall(label: string, scope: CliInstallScope = "global"): AcquireGlobalNpmInstallResult {
  const activeTask = activeTasks.get(scope) ?? (scope === "global" ? activeTasks.values().next().value : activeTasks.get("global"));
  if (activeTask) {
    return { ok: false, activeTask };
  }

  const task: ActiveGlobalNpmInstallTask = {
    label: String(label ?? "").trim() || "npm install",
    startedAt: Date.now(),
  };
  activeTasks.set(scope, task);

  let released = false;
  return {
    ok: true,
    task,
    release: () => {
      if (released) return;
      released = true;
      if (activeTasks.get(scope) === task) activeTasks.delete(scope);
    },
  };
}

export function getActiveGlobalNpmInstall(scope?: CliInstallScope): ActiveGlobalNpmInstallTask | null {
  return scope ? activeTasks.get(scope) ?? activeTasks.get("global") ?? null : activeTasks.values().next().value ?? null;
}

export function resetGlobalNpmInstallLockForTests(): void {
  activeTasks.clear();
  cliActivations.clear();
  cliRequests.clear();
}
