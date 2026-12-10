import { spawn, type ChildProcess } from "node:child_process";

/** 脚本输出摘录上限；计划任务与会话钩子共用。 */
export const CHILD_SCRIPT_OUTPUT_EXCERPT_LIMIT = 16 * 1024;

export type ChildScriptOutcome = {
  exitCode: number | null;
  timedOut: boolean;
  errorMessage: string | null;
  outputExcerpt: string | null;
};

export type ChildScriptCommand = { file: string; args: string[] };

/**
 * 构造可直接 spawn 的命令。
 * shell 为 null 时直接执行命令；否则把 command 与 args 拼成解释器脚本文本，
 * 参数含空格时由配置方自行加引号（与原有计划任务脚本语义一致）。
 */
export function buildShellCommand(input: {
  shell: "powershell" | "cmd" | "bash" | "sh" | null;
  command: string;
  args?: readonly string[];
}): ChildScriptCommand {
  const command = String(input.command ?? "");
  const args = (input.args ?? []).map(item => String(item));
  if (input.shell === null) return { file: command, args };
  const text = [command, ...args].join(" ");
  if (input.shell === "powershell") {
    // .ps1 用 -File 执行，保留脚本 exit code；内联命令继续用 -Command。
    const script = command.trim().replace(/^&\s*/u, "").replace(/^["']|["']$/gu, "");
    if (/\.ps1$/iu.test(script)) {
      return { file: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args] };
    }
    return { file: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", text] };
  }
  if (input.shell === "cmd") return { file: "cmd.exe", args: ["/d", "/s", "/c", text] };
  if (input.shell === "bash") return { file: "bash", args: ["-lc", text] };
  return { file: "sh", args: ["-lc", text] };
}

/** 生成输出摘录；保留尾部，避免截断最后一段错误信息。 */
export function truncatePreserveTail(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(value.length - maxLength);
}

/**
 * 执行一次外部脚本。
 * 只负责进程边界：超时发送 SIGTERM、拼接 stdout/stderr、输出截断；
 * Windows 不设 detached，POSIX 设 detached 以便中断时终止进程组。
 */
export async function runChildScript(input: {
  command: ChildScriptCommand;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** 交给调用方持有当前子进程，用于更新/中断时终止。 */
  owner?: { child: ChildProcess | null };
  outputLimit?: number;
  /** 可选 stdin 内容；写入后立即关闭，避免脚本等待输入。 */
  stdin?: string;
}): Promise<ChildScriptOutcome> {
  const outputLimit = input.outputLimit ?? CHILD_SCRIPT_OUTPUT_EXCERPT_LIMIT;
  return await new Promise<ChildScriptOutcome>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let processError: Error | null = null;
    let output = "";
    const child = spawn(input.command.file, input.command.args, {
      cwd: input.cwd,
      env: input.env,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    if (input.owner) input.owner.child = child;
    if (input.stdin !== undefined) {
      // 脚本不读取 stdin 时写入可能 EPIPE；结果仍由 close/exitCode 裁定，不能冒泡为未处理流错误。
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input.stdin);
    }
    const append = (chunk: unknown) => {
      output = truncatePreserveTail(output + Buffer.from(chunk as any).toString("utf8"), outputLimit);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      // 脚本忽略 SIGTERM 时强制结束，避免长期占用并发槽；结果仍由 close 裁定。
      const force = setTimeout(() => {
        if (!settled) child.kill("SIGKILL");
      }, 5_000);
      force.unref?.();
    }, Math.max(1_000, input.timeoutMs));
    timer.unref?.();
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (error) => {
      if (settled) return;
      processError = error;
      clearTimeout(timer);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (processError) {
        reject(processError);
        return;
      }
      resolve({
        exitCode: code,
        timedOut,
        errorMessage: timedOut ? `脚本超时并已终止：${input.timeoutMs}ms` : code === 0 ? null : `脚本退出码 ${code ?? "unknown"}${signal ? `，signal=${signal}` : ""}`,
        outputExcerpt: output || null,
      });
    });
  });
}
