/** 本机全局「会话钩子」配置与 Client API 契约。 */

/** 触发来源：普通会话、编排实例、计划任务。 */
export type CompletionHookSource = "turn" | "orchestration" | "scheduled_task";

/** 脚本执行方式；null 表示直接执行命令，不经 shell。 */
export type CompletionHookShell = "powershell" | "cmd" | "bash" | "sh";

export type CompletionHookTriggers = {
  turn: { completed: boolean; error: boolean; interrupted: boolean };
  orchestration: { completed: boolean; failed: boolean; cancelled: boolean };
  scheduledTask: { success: boolean; failed: boolean; timeout: boolean };
};

/** 前端可编辑的配置视图；command/args 只存本机，不经 Server。 */
export type CompletionHookConfigView = {
  enabled: boolean;
  command: string;
  args: string[];
  shell: CompletionHookShell | null;
  timeoutMs: number;
  triggers: CompletionHookTriggers;
  updatedAt: number | null;
};

export type UpdateCompletionHookConfigInput = Omit<CompletionHookConfigView, "updatedAt">;

export type GetCompletionHookResponseBody = { config: CompletionHookConfigView };

export type SaveCompletionHookResponseBody = { config: CompletionHookConfigView };

/** 测试运行不写投递记录，只在当前本机执行一次配置的脚本。 */
export type TestCompletionHookResponseBody = {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputExcerpt: string | null;
  errorMessage: string | null;
};
