import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const BATCH_EXTENSION = /\.(?:cmd|bat)$/iu;
const WINDOWS_EXTENSIONS = /^(?:\.exe|\.com|\.cmd|\.bat)$/iu;

/** cmd 允许在同一参数拼接开关，也允许把命令紧接在 /c 或 /k 后。 */
export function parseManagedCmdInvocation(args: string[]) {
  for (let index = 0; index < args.length; index++) {
    const match = /^((?:\/(?:d|s|q|a|u|e:(?:on|off)|f:(?:on|off)|v:(?:on|off)))*)\/([ck])([\s\S]*)$/iu.exec(args[index]!);
    if (!match) continue;
    const inline = match[3]!.trimStart();
    const operands = args.slice(index + 1);
    const rawCommand = inline ? operands.length === 0 : operands.length === 1;
    // 多个独立参数继续按 Node 的默认 Windows 方式传入，扫描时保留空白形成的引号。
    const script = rawCommand ? inline || operands[0]!
      : [inline, ...operands.map(arg => /[ \t]/u.test(arg) && !arg.includes('"') ? '"' + arg + '"' : arg)].filter(Boolean).join(" ");
    return {
      mode: match[2]!.toLowerCase(), script,
      rawCommand,
      forceStrip: /\/s(?:\/|$)/iu.test(match[1]!) || args.slice(0, index).some(arg => /^\/s$/iu.test(arg)),
      args: [...args.slice(0, index), match[1] + "/" + match[2], script],
    };
  }
}

/** 合并任务环境，Windows 的同名变量由任务覆盖，避免解析和启动取到不同 PATH。 */
export function mergeManagedServiceEnv(base: NodeJS.ProcessEnv, overrides: Record<string, string>): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return { ...base, ...overrides };
  return Object.fromEntries([...Object.entries(base), ...Object.entries(overrides)].map(([key, value]) => [key.toUpperCase(), value]));
}

/** 查询候选类型；无效路径视作未找到，其他 I/O 错误向上返回。 */
function statCommandPath(target: string) {
  try {
    return statSync(target, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    return undefined;
  }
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
      if (statCommandPath(target)?.isFile()) return target;
    }
  }
  return undefined;
}

const npmPnpmShim = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\pnpm\bin\pnpm.cjs" %*`;

/** 按批处理的查找顺序核对首个 Node 候选，拒绝其他入口及隐式工作目录程序。 */
function resolvePnpmPathNode(cwd: string, env: NodeJS.ProcessEnv) {
  const extensions = env.PATHEXT?.split(";");
  const roots = (env.PATH ?? "").split(";").filter(Boolean).map(root => root.replace(/^"([^"]+)"$/u, "$1"));
  if (!extensions?.every(extension => /^\.[a-z0-9]+$/iu.test(extension))
    || roots.some(root => !/^(?:[a-z]:[\\/]|\\\\)/iu.test(root) || root.includes('"'))) return undefined;
  const searchesCwd = env.NODEFAULTCURRENTDIRECTORYINEXEPATH === undefined;
  for (const [index, root] of (searchesCwd ? [cwd, ...roots] : roots).entries()) {
    for (const extension of extensions) {
      const candidate = path.join(root, "node" + extension);
      if (!statCommandPath(candidate)?.isFile()) continue;
      return (!searchesCwd || index !== 0) && extension.toLowerCase() === ".exe" ? candidate : undefined;
    }
  }
}

/** 只为已识别的 npm 安装版 pnpm 选择同一安装目录的 JS 入口，不执行或解析任意批处理。 */
function resolvePnpmNodeEntry(target: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  if (path.basename(target).toLowerCase() !== "pnpm.cmd" || args.some(arg => /[\x00-\x1f]/u.test(arg))) return undefined;
  const root = path.dirname(target);
  const entry = path.join(root, "node_modules", "pnpm", "bin", "pnpm.cjs");
  if (!statCommandPath(entry)?.isFile()) return undefined;
  // 只接受已知的 npm 转发模板，避免跳过同名脚本中的自定义操作。
  const shim = readFileSync(target, "utf8").replace(/\r\n/gu, "\n").replace(/\n$/u, "");
  if (shim !== npmPnpmShim) return undefined;
  const localNode = path.join(root, "node.exe");
  const localNodeStat = statCommandPath(localNode);
  const node = localNodeStat ? (localNodeStat.isFile() ? localNode : undefined) : resolvePnpmPathNode(cwd, env);
  if (node) return { command: node, args: [entry, ...args], ownsProcessTree: true };
}

/** Windows 批处理优先采用安全参数包装，已识别的 pnpm 可在启动前改用 Node。 */
export function resolveManagedServiceCommand(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
  ownsProcessTree?: boolean;
} {
  if (process.platform !== "win32") return { command, args };
  const target = resolveWindowsTarget(command, cwd, env);
  if (!target) throw Object.assign(new Error("在任务的命令搜索范围内找不到 Windows 程序。"), { code: "ENOENT" });
  if (!BATCH_EXTENSION.test(target)) {
    const invocation = path.basename(target).toLowerCase() === "cmd.exe" ? parseManagedCmdInvocation(args) : undefined;
    if (invocation?.script && invocation.rawCommand) return { command: target, args: invocation.args, windowsVerbatimArguments: true };
    return { command: target, args };
  }
  // cmd.exe 会把网络共享和设备路径的工作目录切换到 Windows 目录。
  if (path.normalize(cwd).startsWith("\\\\")) {
    throw Object.assign(new Error("Windows 批处理需要普通的盘符工作目录。"), { code: "MANAGED_SERVICE_BATCH_CWD_UNSUPPORTED" });
  }
  if ([target, ...args].some(value => /["%!^&|<>\x00-\x1f]/u.test(value))) {
    const nativeEntry = resolvePnpmNodeEntry(target, args, cwd, env);
    if (nativeEntry) return nativeEntry;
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
