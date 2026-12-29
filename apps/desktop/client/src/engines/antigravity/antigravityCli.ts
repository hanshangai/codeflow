import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ResolvedAntigravityCli = {
  command: string;
  argsPrefix: string[];
  label: string;
};

/**
 * 解析本机安装的 Antigravity CLI（agy）。
 * 优先使用官方安装脚本写入的默认目录，再回退 PATH；不读取私有 CLI 运行时清单。
 */
export function resolveAntigravityCli(env: NodeJS.ProcessEnv = process.env): ResolvedAntigravityCli {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const localAppData = String(env.LOCALAPPDATA ?? "").trim();
    if (localAppData) candidates.push(path.join(localAppData, "agy", "bin", "agy.exe"));
  } else {
    const home = String(env.HOME ?? "").trim() || os.homedir();
    candidates.push(path.join(home, ".local", "bin", "agy"));
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return { command: candidate, argsPrefix: [], label: "antigravity" };
      }
    } catch {
      // 默认安装目录不存在时继续检查 PATH 中的命令。
    }
  }
  return { command: process.platform === "win32" ? "agy.exe" : "agy", argsPrefix: [], label: "antigravity" };
}
