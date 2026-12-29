import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { NativeEngineAuthState } from "../../enginesConfig.js";
import { buildClientChildProcessEnv } from "../../runtime/clientProcessEnv.js";
import { resolveAntigravityCli, type ResolvedAntigravityCli } from "./antigravityCli.js";

const execFileAsync = promisify(execFile);
const AUTH_STATUS_TIMEOUT_MS = 8_000;

/**
 * 读取 Antigravity CLI 的 Google OAuth 登录态。
 * 只在 CLI 探测已确认安装后调用；退出码 0 视为已登录，其余情况显式返回不可用原因。
 */
export async function readAntigravityNativeAuthState(
  cli: ResolvedAntigravityCli = resolveAntigravityCli(),
): Promise<NativeEngineAuthState> {
  try {
    await execFileAsync(cli.command, [...cli.argsPrefix, "login", "--status"], {
      timeout: AUTH_STATUS_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024,
      env: buildClientChildProcessEnv(process.env, cli.command),
    });
    return { available: true, source: "local_oauth", issue: null };
  } catch (error) {
    const stdout = String((error as { stdout?: unknown } | null)?.stdout ?? "");
    const stderr = String((error as { stderr?: unknown } | null)?.stderr ?? "");
    const output = `${stdout}\n${stderr}`.replace(/[\r\n\t]+/g, " ").trim();
    if (/not signed in/iu.test(output)) {
      return { available: false, source: "none", issue: "尚未登录 Google 账号" };
    }
    if ((error as { code?: unknown } | null)?.code === "ENOENT") {
      return { available: false, source: "none", issue: "未找到 Antigravity CLI" };
    }
    const detail = output.slice(0, 300);
    return { available: false, source: "none", issue: detail || "读取 Antigravity 登录状态失败" };
  }
}
