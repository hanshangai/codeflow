import { statSync } from "node:fs";
import path from "node:path";

const BATCH_EXTENSION = /\.(?:cmd|bat)$/iu;
const WINDOWS_EXTENSIONS = /^(?:\.exe|\.com|\.cmd|\.bat)$/iu;

/** 合并任务环境，Windows 的同名变量由任务覆盖，避免解析和启动取到不同 PATH。 */
export function mergeManagedServiceEnv(base: NodeJS.ProcessEnv, overrides: Record<string, string>): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return { ...base, ...overrides };
  return Object.fromEntries([...Object.entries(base), ...Object.entries(overrides)].map(([key, value]) => [key.toUpperCase(), value]));
}

/** 按任务 PATH 与 PATHEXT 定位 Windows 原生程序和批处理，不搜索隐式当前目录。 */
function resolveWindowsTarget(command: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const ext = path.extname(command);
  const extensions = WINDOWS_EXTENSIONS.test(ext) ? [""]
    : (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map(value => value.trim()).filter(value => WINDOWS_EXTENSIONS.test(value));
  const roots = /[\\/:]/u.test(command) ? [cwd] : (env.PATH ?? "").split(";").map(value => value.trim().replace(/^"(.*)"$/u, "$1")).filter(Boolean);
  for (const root of roots) {
    for (const extension of extensions) {
      const target = path.resolve(cwd, root, command + extension);
      try {
        if (statSync(target, { throwIfNoEntry: false })?.isFile()) return target;
      } catch (error) {
        // 路径分量是普通文件时，此候选不存在，其他 I/O 错误须向上交付。
        if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      }
    }
  }
  return undefined;
}

/** 仅批处理进入 cmd，拒绝会被解释或展开的字符，并保留空格和尾部反斜杠。 */
export function resolveManagedServiceCommand(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  if (process.platform !== "win32") return { command, args };
  const target = resolveWindowsTarget(command, cwd, env);
  if (!target) throw Object.assign(new Error("在任务的命令搜索范围内找不到 Windows 程序。"), { code: "ENOENT" });
  if (!BATCH_EXTENSION.test(target)) return { command: target, args };
  // cmd.exe 会把网络共享和设备路径的工作目录切换到 Windows 目录。
  if (path.normalize(cwd).startsWith("\\\\")) {
    throw Object.assign(new Error("Windows 批处理需要普通的盘符工作目录。"), { code: "MANAGED_SERVICE_BATCH_CWD_UNSUPPORTED" });
  }
  if ([target, ...args].some(value => /["%!^&|<>\x00-\x1f]/u.test(value))) {
    throw Object.assign(new Error("Windows 批处理路径或参数包含无法安全传递的字符。"), { code: "MANAGED_SERVICE_BATCH_ARGUMENT_INVALID" });
  }
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) {
    throw Object.assign(new Error("找不到 Windows 系统命令解释器。"), { code: "ENOENT" });
  }
  const batchArgs = args.map(value => value && !/[\s(),;=]/u.test(value) ? value : `"${value.replace(/\\+$/u, "$&$&")}"`);
  return {
    command: path.join(systemRoot, "System32", "cmd.exe"),
    args: ["/d", "/v:off", "/s", "/c", `"${[`"${target}"`, ...batchArgs].join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}
