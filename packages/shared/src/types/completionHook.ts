/** 本机全局「会话钩子」配置、运行记录与 Client API 契约。 */

/** 触发来源：普通会话、编排实例、定时任务。 */
export type CompletionHookSource = "turn" | "orchestration" | "scheduled_task";

/** 脚本执行方式；null 表示直接执行命令，不经 shell。 */
export type CompletionHookShell = "powershell" | "cmd" | "bash" | "sh";

export type CompletionHookTriggers = {
  turn: { completed: boolean; error: boolean; interrupted: boolean; awaitingInput: boolean };
  orchestration: { completed: boolean; failed: boolean; cancelled: boolean };
  scheduledTask: { success: boolean; failed: boolean; timeout: boolean };
};

/** 已保存的钩子视图。 */
export type CompletionHookView = {
  id: string;
  name: string;
  enabled: boolean;
  command: string;
  args: string[];
  shell: CompletionHookShell | null;
  timeoutMs: number;
  triggers: CompletionHookTriggers;
  createdAt: number;
  updatedAt: number;
};

/** 新建或编辑钩子的输入；id 缺省表示新建。 */
export type CompletionHookInput = {
  id?: string | null;
  name: string;
  enabled: boolean;
  command: string;
  args: string[];
  shell: CompletionHookShell | null;
  timeoutMs: number;
  triggers: CompletionHookTriggers;
};

/** 一次投递的运行记录；状态与投递表一致。 */
export type CompletionHookRunState = "pending" | "delivered" | "failed" | "interrupted";

export type CompletionHookRunItem = {
  id: number;
  hookId: string;
  hookName: string;
  source: CompletionHookSource;
  entityId: string;
  workspaceId: string | null;
  terminalStatus: string;
  state: CompletionHookRunState;
  createdAt: number;
  settledAt: number | null;
  exitCode: number | null;
  durationMs: number | null;
  errorCode: string | null;
};

export type ListCompletionHooksResponseBody = { hooks: CompletionHookView[] };

export type UpsertCompletionHookRequestBody = { hook: CompletionHookInput };
export type UpsertCompletionHookResponseBody = { hook: CompletionHookView };

export type DeleteCompletionHookRequestBody = { id: string };
export type DeleteCompletionHookResponseBody = { deleted: boolean };

export type SetCompletionHookEnabledRequestBody = { id: string; enabled: boolean };
export type SetCompletionHookEnabledResponseBody = { hook: CompletionHookView };

export type ListCompletionHookRunsRequestBody = { hookId?: string | null; offset: number; limit: number };
export type ListCompletionHookRunsResponseBody = { items: CompletionHookRunItem[]; total: number };

/** 测试运行当前表单；不写投递记录。 */
export type TestCompletionHookRequestBody = { hook: CompletionHookInput; workspaceId?: string | null };

export type TestCompletionHookResponseBody = {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputExcerpt: string | null;
  errorMessage: string | null;
};
