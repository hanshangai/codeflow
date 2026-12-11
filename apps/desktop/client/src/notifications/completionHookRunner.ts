import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CompletionHookInput,
  CompletionHookSource,
  CompletionHookView,
  EngineType,
  RequestUserInputRequest,
  TestCompletionHookResponseBody,
} from "@codeflowai/shared";

import type { ClientDb } from "../db/clientDb.js";
import { logger } from "../logger.js";
import { buildShellCommand, runChildScript, type ChildScriptOutcome } from "../runtime/childScriptRunner.js";

/** 全局并发上限与有界排队，避免批量终态同时拉起大量脚本。 */
const MAX_CONCURRENCY = 4;
const MAX_QUEUE = 32;
/** 投递幂等记录保留 30 天，只清理已结算记录。 */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** 运行期每天最多清理一次，避免每次终态都扫描投递表。 */
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** 脚本可继承的最小环境变量白名单；不继承 Client 的 API Key 等凭据。 */
const ENV_WHITELIST = [
  "PATH", "Path", "HOME", "USERPROFILE", "TMP", "TEMP", "TMPDIR",
  "SystemRoot", "windir", "ComSpec", "PATHEXT", "LANG", "LC_ALL",
] as const;

export type CompletionHookEvent = {
  source: CompletionHookSource;
  entityId: string;
  workspaceId: string | null;
  workspacePath: string | null;
  status: string;
  title?: string | null;
  summary?: string | null;
  errorCode?: string | null;
  engine?: string | null;
  threadId?: string | null;
  turnId?: string | null;
  instanceId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  /** 测试运行标记，只写入脚本环境，不进入投递记录。 */
  test?: boolean;
};

type HookScriptConfig = Pick<CompletionHookInput, "command" | "args" | "shell" | "timeoutMs">;

/** 事务提交后的投递状态写入必须经 Writer 协调器许可，不能绕过唯一写入口。 */
export type CompletionHookDatabaseAccess = <T>(requestId: string, operation: () => T) => Promise<T>;

/** 将脚本状态标识映射到对应触发开关。 */
function triggerEnabled(hook: CompletionHookView, source: CompletionHookSource, status: string): boolean {
  if (source === "turn" && status === "awaiting_input") return hook.triggers.turn.awaitingInput;
  if (source === "turn") return hook.triggers.turn[status as keyof CompletionHookView["triggers"]["turn"]] === true;
  if (source === "orchestration") return hook.triggers.orchestration[status as keyof CompletionHookView["triggers"]["orchestration"]] === true;
  return hook.triggers.scheduledTask[status as keyof CompletionHookView["triggers"]["scheduledTask"]] === true;
}

/** 从已归属的补充请求构造摘要和每次请求独立的投递键。 */
export function buildInputRequestCompletionHookEvent(input: {
  request: RequestUserInputRequest;
  engine: EngineType;
  workspacePath: string | null;
  title: string;
}): CompletionHookEvent {
  const { request, engine, workspacePath, title } = input;
  const { workspaceId, threadId, turnId, questions } = request.params;
  const { requestId } = request;
  const invalid = () => Object.assign(new Error("会话钩子补充请求结构无效"), {
    code: "COMPLETION_HOOK_INPUT_REQUEST_INVALID", requestId, workspaceId, threadId, turnId, engine,
  });
  if ((typeof requestId !== "string" || !requestId.trim()) && !Number.isSafeInteger(requestId)) throw invalid();
  if (typeof turnId !== "string" || !turnId.trim() || typeof threadId !== "string" || !threadId.trim()
    || typeof workspaceId !== "string" || !workspaceId.trim() || !Array.isArray(questions) || !questions.length) throw invalid();

  const summary = questions.map(question => {
    if (typeof question?.header !== "string" || typeof question.question !== "string" || !question.question.trim()
      || (question.options !== undefined && !Array.isArray(question.options))) throw invalid();
    const options = question.options?.map(option => {
      if (typeof option?.label !== "string" || typeof option.description !== "string") throw invalid();
      return option.description ? `- ${option.label}（${option.description}）` : `- ${option.label}`;
    }) ?? [];
    return [question.header, question.question, ...options].filter(Boolean).join("\n");
  }).join("\n\n");
  return {
    source: "turn", status: "awaiting_input", entityId: JSON.stringify([turnId, requestId]),
    workspaceId, workspacePath, threadId, turnId, engine, title, summary,
  };
}

/** 只注入白名单环境变量 + 标准钩子上下文。 */
export function buildCompletionHookEnv(event: CompletionHookEvent): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_WHITELIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const set = (key: string, value: string | null | undefined) => {
    const text = String(value ?? "").trim();
    if (text) env[key] = text;
  };
  set("CODEFLOW_HOOK_SOURCE", event.source);
  set("CODEFLOW_HOOK_STATUS", event.status);
  set("CODEFLOW_WORKSPACE_ID", event.workspaceId);
  set("CODEFLOW_WORKSPACE_PATH", event.workspacePath);
  set("CODEFLOW_THREAD_ID", event.threadId);
  set("CODEFLOW_TURN_ID", event.turnId);
  set("CODEFLOW_ENGINE", event.engine);
  set("CODEFLOW_INSTANCE_ID", event.instanceId);
  set("CODEFLOW_TASK_ID", event.taskId);
  set("CODEFLOW_RUN_ID", event.runId);
  if (event.test === true) env.CODEFLOW_HOOK_TEST = "1";
  return env;
}

/** 完整事件通过 stdin 传入，避免命令行长度与转义问题。 */
export function buildCompletionHookPayload(event: CompletionHookEvent): string {
  return JSON.stringify({
    source: event.source,
    status: event.status,
    workspaceId: event.workspaceId,
    workspacePath: event.workspacePath,
    title: event.title ?? null,
    summary: event.summary ?? null,
    errorCode: event.errorCode ?? null,
    engine: event.engine ?? null,
    threadId: event.threadId ?? null,
    turnId: event.turnId ?? null,
    instanceId: event.instanceId ?? null,
    taskId: event.taskId ?? null,
    runId: event.runId ?? null,
    test: event.test === true,
    timestamp: Date.now(),
  });
}

function resolveHookCwd(event: CompletionHookEvent): string {
  return event.workspacePath && event.workspacePath.trim()
    ? event.workspacePath
    : path.join(os.homedir(), ".codeflowai", "scheduled-tasks");
}

/**
 * 会话钩子执行器：主库预写投递记录，事务后异步执行；失败只记录，不影响任务终态。
 * 支持多个钩子，每个钩子按自身触发范围独立领取与执行。
 */
export class CompletionHookRunner {
  private active = 0;
  private lastCleanupAt = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly db: ClientDb, private readonly withLegacyDatabase: CompletionHookDatabaseAccess) {}

  /** 启动恢复：遗留 pending 一律标记 interrupted，不重跑不可逆脚本。 */
  recoverPending(): void {
    try {
      const count = this.db.completionHook.markPendingInterrupted("COMPLETION_HOOK_INTERRUPTED_ON_RESTART");
      if (count > 0) {
        logger.warn("completion-hook", "pending hook deliveries marked interrupted", {
          errorCode: "COMPLETION_HOOK_INTERRUPTED_ON_RESTART", count,
        });
      }
    } catch (error) {
      this.logGlobal("error", "completion hook recovery failed", {
        errorCode: "COMPLETION_HOOK_RECOVERY_FAILED", rootCause: this.describe(error),
      });
    }
  }

  /** 定期清理已结算的旧投递记录；失败只告警。 */
  cleanup(now = Date.now()): void {
    this.lastCleanupAt = now;
    try {
      const count = this.db.completionHook.cleanup(now - RETENTION_MS);
      if (count > 0) logger.info("completion-hook", "old hook deliveries cleaned", { count });
    } catch (error) {
      this.logGlobal("warn", "completion hook cleanup failed", {
        errorCode: "COMPLETION_HOOK_CLEANUP_FAILED", rootCause: this.describe(error),
      });
    }
  }

  /**
   * 业务事务前调用：读取全部钩子，逐个判断触发范围并抢占投递键。
   * 返回已领取的钩子；事务成功后必须对每个钩子调用 dispatch。
   * 配置读取或单个领取失败只影响该钩子，不阻断业务事务。
   */
  prepare(event: CompletionHookEvent): CompletionHookView[] {
    if (Date.now() - this.lastCleanupAt > CLEANUP_INTERVAL_MS) this.cleanup();
    let hooks: CompletionHookView[];
    try {
      hooks = this.db.completionHook.list();
    } catch (error) {
      this.logGlobal("error", "completion hook config unavailable", {
        errorCode: "COMPLETION_HOOK_CONFIG_UNAVAILABLE", source: event.source, entityId: event.entityId, rootCause: this.describe(error),
      });
      return [];
    }
    const claimed: CompletionHookView[] = [];
    for (const hook of hooks) {
      if (!hook.enabled || !triggerEnabled(hook, event.source, event.status)) continue;
      try {
        if (this.db.completionHook.claimDelivery({
          hookId: hook.id,
          source: event.source,
          entityId: event.entityId,
          workspaceId: event.workspaceId,
          terminalStatus: event.status,
        })) claimed.push(hook);
      } catch (error) {
        this.logGlobal("error", "completion hook delivery claim failed", {
          errorCode: "COMPLETION_HOOK_CLAIM_FAILED", hookId: hook.id, source: event.source, entityId: event.entityId, rootCause: this.describe(error),
        });
      }
    }
    return claimed;
  }

  /** 业务事务提交后对每个已领取钩子调用；异步执行且不阻塞调用方。 */
  dispatch(event: CompletionHookEvent, hook: CompletionHookView): void {
    if (this.active >= MAX_CONCURRENCY && this.queue.length >= MAX_QUEUE) {
      // 容量拒绝必须结算投递，避免 pending 记录永久残留。
      void this.markFailure(hook.id, event, "COMPLETION_HOOK_CAPACITY_EXCEEDED", 0);
      this.logGlobal("warn", "completion hook queue full", {
        errorCode: "COMPLETION_HOOK_CAPACITY_EXCEEDED", hookId: hook.id, hookName: hook.name, source: event.source, entityId: event.entityId,
      });
      return;
    }
    this.enqueue(() => this.run(event, hook));
  }

  /** 测试运行：用模拟上下文执行当前表单，不写投递记录。 */
  async test(hook: CompletionHookInput, workspacePath: string | null): Promise<TestCompletionHookResponseBody> {
    if (!String(hook.command ?? "").trim()) {
      throw Object.assign(new Error("测试运行需要先填写命令"), { code: "COMPLETION_HOOK_COMMAND_REQUIRED" });
    }
    const event: CompletionHookEvent = {
      source: "turn",
      entityId: `test:${Date.now()}`,
      workspaceId: null,
      workspacePath,
      status: "completed",
      title: "CodeFlow 会话钩子测试",
      summary: "这是一次测试运行，不对应真实任务。",
      test: true,
    };
    const startedAt = Date.now();
    const outcome = await this.runCommand(event, hook);
    return {
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      durationMs: Date.now() - startedAt,
      outputExcerpt: outcome.outputExcerpt,
      errorMessage: outcome.errorMessage,
    };
  }

  private enqueue(task: () => Promise<void>): void {
    if (this.active < MAX_CONCURRENCY) {
      this.active += 1;
      void task().finally(() => this.release());
      return;
    }
    this.queue.push(() => { void task().finally(() => this.release()); });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (!next) return;
    this.active += 1;
    next();
  }

  private async run(event: CompletionHookEvent, hook: CompletionHookView): Promise<void> {
    const startedAt = Date.now();
    try {
      const outcome = await this.runCommand(event, hook);
      const durationMs = Date.now() - startedAt;
      if (!outcome.timedOut && outcome.exitCode === 0) {
        // 脚本成功与结算分开报告：结算失败不得伪装成脚本执行失败。
        try {
          await this.updateDelivery(`hook-deliver:${hook.id}:${event.entityId}`, () => this.db.completionHook.markDelivered({
            hookId: hook.id, source: event.source, entityId: event.entityId, exitCode: outcome.exitCode, durationMs,
          }));
          this.logEvent("info", event, hook, "completion hook delivered", { exitCode: outcome.exitCode, durationMs });
        } catch (error) {
          this.logEvent("error", event, hook, "completion hook delivery state update failed", {
            errorCode: "COMPLETION_HOOK_DELIVERY_UPDATE_FAILED", rootCause: this.describe(error),
          });
        }
        return;
      }
      const errorCode = outcome.timedOut ? "COMPLETION_HOOK_TIMEOUT" : "COMPLETION_HOOK_EXIT_NONZERO";
      await this.markFailure(hook.id, event, errorCode, durationMs);
      this.logEvent("warn", event, hook, "completion hook script failed", {
        errorCode, exitCode: outcome.exitCode, timedOut: outcome.timedOut, durationMs,
      });
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const rawCode = (error as { code?: unknown } | null)?.code;
      const code = typeof rawCode === "string" ? rawCode : "COMPLETION_HOOK_EXEC_FAILED";
      await this.markFailure(hook.id, event, code, durationMs);
      this.logEvent("error", event, hook, "completion hook execution failed", {
        errorCode: code, durationMs, rootCause: this.describe(error),
      });
    }
  }

  /** 投递结算发生在业务事务之后，统一交给 Writer 许可队列，避免越界访问主库。 */
  private async updateDelivery(requestId: string, operation: () => void): Promise<void> {
    await this.withLegacyDatabase(requestId, operation);
  }

  private async markFailure(hookId: string, event: CompletionHookEvent, errorCode: string, durationMs: number): Promise<void> {
    try {
      await this.updateDelivery(`hook-fail:${hookId}:${event.entityId}`, () => this.db.completionHook.markFailed({ hookId, source: event.source, entityId: event.entityId, errorCode, durationMs }));
    } catch (error) {
      this.logEvent("error", event, { id: hookId, name: hookId }, "completion hook delivery state update failed", {
        errorCode: "COMPLETION_HOOK_DELIVERY_UPDATE_FAILED", rootCause: this.describe(error),
      });
    }
  }

  private async runCommand(event: CompletionHookEvent, hook: HookScriptConfig): Promise<ChildScriptOutcome> {
    const command = buildShellCommand({ shell: hook.shell, command: hook.command, args: hook.args });
    if (!command.file.trim()) throw Object.assign(new Error("会话钩子命令为空"), { code: "COMPLETION_HOOK_COMMAND_REQUIRED" });
    const cwd = resolveHookCwd(event);
    if (event.workspacePath) {
      // 工作区目录已不存在时显式失败，不能借钩子重建空工作区。
      if (!fs.existsSync(cwd)) {
        throw Object.assign(new Error("会话钩子工作区目录不存在"), { code: "COMPLETION_HOOK_WORKSPACE_MISSING" });
      }
    } else {
      fs.mkdirSync(cwd, { recursive: true });
    }
    return await runChildScript({
      command,
      cwd,
      env: buildCompletionHookEnv(event),
      timeoutMs: hook.timeoutMs,
      stdin: buildCompletionHookPayload(event),
    });
  }

  private logEvent(level: "info" | "warn" | "error", event: CompletionHookEvent, hook: Pick<CompletionHookView, "id" | "name">,
    message: string, data: Record<string, unknown>): void {
    const payload = {
      source: event.source, entityId: event.entityId, workspaceId: event.workspaceId,
      hookId: hook.id, hookName: hook.name, ...data,
    };
    if (!event.workspaceId) {
      this.logGlobal(level, message, payload);
      return;
    }
    try {
      this.db.writeWorkspaceLog(event.workspaceId, { level, tag: "completion-hook", message, data: payload });
    } catch (error) {
      this.logGlobal(level, message, { ...payload, logWriteFailed: true, rootCause: this.describe(error) });
    }
  }

  private logGlobal(level: "info" | "warn" | "error", message: string, data: Record<string, unknown>): void {
    logger[level]("completion-hook", message, data);
  }

  private describe(error: unknown): Record<string, unknown> {
    if (error === null || (typeof error !== "object" && typeof error !== "function")) return { message: String(error) };
    const fields: Record<string, unknown> = {};
    for (const key of ["name", "message", "code"]) {
      const descriptor = Object.getOwnPropertyDescriptor(error, key);
      if (descriptor && "value" in descriptor && (typeof descriptor.value === "string" || typeof descriptor.value === "number")) {
        fields[key] = typeof descriptor.value === "string" ? descriptor.value.slice(0, 1000) : descriptor.value;
      }
    }
    return fields;
  }
}
