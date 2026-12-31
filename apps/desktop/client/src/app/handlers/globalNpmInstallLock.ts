import type { ChildProcess } from "node:child_process";

export type ActiveGlobalNpmInstallTask = {
  label: string;
  startedAt: number;
};

type AcquireGlobalNpmInstallResult =
  | { ok: true; task: ActiveGlobalNpmInstallTask; release: () => void }
  | { ok: false; activeTask: ActiveGlobalNpmInstallTask };

let activeTask: ActiveGlobalNpmInstallTask | null = null;
let cliActivationInProgress = false;
let cliRequests = 0;

/** 切换期间保留现有会话读取和停止入口，只暂停新的引擎活动。 */
export function isCliActivationInProgress(): boolean {
  return cliActivationInProgress;
}

/** 切换占有权由安装方持有，直到验证或回滚完成。 */
export function beginCliActivation(): () => void {
  if (cliActivationInProgress || cliRequests > 0) throw cliUpdateBusy();
  cliActivationInProgress = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    cliActivationInProgress = false;
  };
}

/** 跟踪不经普通会话管理器执行的本机模型测试和认证请求。 */
export function beginCliRequest(): () => void {
  if (cliActivationInProgress) throw cliUpdateBusy();
  cliRequests++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    cliRequests--;
  };
}

/** 浏览器登录响应可以早于进程退出，实际进程占用持续到 close。 */
export function startTrackedCliProcess<T extends ChildProcess>(start: () => T): T {
  const release = beginCliRequest();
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

/** 单 client 全局 npm 安装互斥，避免并发 `npm install -g` 互相覆盖。 */
export function acquireGlobalNpmInstall(label: string): AcquireGlobalNpmInstallResult {
  if (activeTask) {
    return { ok: false, activeTask };
  }

  const task: ActiveGlobalNpmInstallTask = {
    label: String(label ?? "").trim() || "npm install",
    startedAt: Date.now(),
  };
  activeTask = task;

  let released = false;
  return {
    ok: true,
    task,
    release: () => {
      if (released) return;
      released = true;
      if (activeTask === task) activeTask = null;
    },
  };
}

export function getActiveGlobalNpmInstall(): ActiveGlobalNpmInstallTask | null {
  return activeTask;
}

export function resetGlobalNpmInstallLockForTests(): void {
  activeTask = null;
}
