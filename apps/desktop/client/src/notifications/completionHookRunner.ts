import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CompletionHookConfigView,
  CompletionHookSource,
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

function triggerEnabled(config: CompletionHookConfigView, source: CompletionHookSource, status: string): boolean {
  if (source === "turn") {
    const value = config.triggers.turn[status as keyof CompletionHookConfigView["triggers"]["turn"]];
    return value === true;
  }
  if (source === "orchestration") {
    const value = config.triggers.orchestration[status as keyof CompletionHookConfigView["triggers"]["orchestration"]];
    return value === true;
  }
  const value = config.triggers.scheduledTask[status as keyof CompletionHookConfigView["triggers"]["scheduledTask"]];
  return value === true;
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
 * 所有脚本都在本机 Client 进程内执行，配置与投递记录均留在本机。
 */
export class CompletionHookRunner {
  private active = 0;
  private lastCleanupAt = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly db: ClientDb) {}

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
   * 业务事务前调用：读取配置、判断触发范围并抢占投递键。
   * 返回配置表示已领取，事务成功后必须调用 dispatch；返回 null 表示不触发或已投递过。
   * 配置读取失败按“钩子不可用”降级：记录错误，不阻断业务事务。
   */
  prepare(event: CompletionHookEvent): CompletionHookConfigView | null {
    if (Date.now() - this.lastCleanupAt > CLEANUP_INTERVAL_MS) this.cleanup();
    let config: CompletionHookConfigView;
    try {
      config = this.db.completionHook.getConfig();
    } catch (error) {
      this.logGlobal("error", "completion hook config unavailable", {
        errorCode: "COMPLETION_HOOK_CONFIG_UNAVAILABLE", source: event.source, entityId: event.entityId, rootCause: this.describe(error),
      });
      return null;
    }
    if (!config.enabled || !triggerEnabled(config, event.source, event.status)) return null;
    try {
      const claimed = this.db.completionHook.claimDelivery({
        source: event.source,
        entityId: event.entityId,
        workspaceId: event.workspaceId,
        terminalStatus: event.status,
      });
      return claimed ? config : null;
    } catch (error) {
      this.logGlobal("error", "completion hook delivery claim failed", {
        errorCode: "COMPLETION_HOOK_CLAIM_FAILED", source: event.source, entityId: event.entityId, rootCause: this.describe(error),
      });
      return null;
    }
  }

  /** 业务事务提交后调用；异步执行且不阻塞调用方。 */
  dispatch(event: CompletionHookEvent, config: CompletionHookConfigView): void {
    if (this.active >= MAX_CONCURRENCY && this.queue.length >= MAX_QUEUE) {
      // 容量拒绝必须结算投递，避免 pending 记录永久残留。
      const errorCode = "COMPLETION_HOOK_CAPACITY_EXCEEDED";
      try {
        this.db.completionHook.markFailed({ source: event.source, entityId: event.entityId, errorCode, durationMs: 0 });
      } catch (error) {
        this.logGlobal("error", "completion hook capacity rejection state update failed", {
          errorCode: "COMPLETION_HOOK_DELIVERY_UPDATE_FAILED", source: event.source, entityId: event.entityId, rootCause: this.describe(error),
        });
      }
      this.logGlobal("warn", "completion hook queue full", { errorCode, source: event.source, entityId: event.entityId });
      return;
    }
    this.enqueue(() => this.run(event, config));
  }

  /** 测试运行：用模拟上下文执行当前配置，不写投递记录。 */
  async test(config: Omit<CompletionHookConfigView, "updatedAt">, workspacePath: string | null): Promise<TestCompletionHookResponseBody> {
    if (!String(config.command ?? "").trim()) {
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
    const outcome = await this.runCommand(event, config);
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

  private async run(event: CompletionHookEvent, config: CompletionHookConfigView): Promise<void> {
    const startedAt = Date.now();
    try {
      const outcome = await this.runCommand(event, config);
      const durationMs = Date.now() - startedAt;
      if (!outcome.timedOut && outcome.exitCode === 0) {
        this.db.completionHook.markDelivered({ source: event.source, entityId: event.entityId, exitCode: outcome.exitCode, durationMs });
        this.logEvent("info", event, "completion hook delivered", {
          exitCode: outcome.exitCode, durationMs,
        });
        return;
      }
      const errorCode = outcome.timedOut ? "COMPLETION_HOOK_TIMEOUT" : "COMPLETION_HOOK_EXIT_NONZERO";
      this.db.completionHook.markFailed({ source: event.source, entityId: event.entityId, errorCode, durationMs });
      this.logEvent("warn", event, "completion hook script failed", {
        errorCode, exitCode: outcome.exitCode, timedOut: outcome.timedOut, durationMs,
      });
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const errorCode = (error as { code?: unknown } | null)?.code;
      const code = typeof errorCode === "string" ? errorCode : "COMPLETION_HOOK_EXEC_FAILED";
      try {
        this.db.completionHook.markFailed({ source: event.source, entityId: event.entityId, errorCode: code, durationMs });
      } catch (markError) {
        this.logEvent("error", event, "completion hook delivery state update failed", {
          errorCode: "COMPLETION_HOOK_DELIVERY_UPDATE_FAILED", rootCause: this.describe(markError),
        });
      }
      this.logEvent("error", event, "completion hook execution failed", {
        errorCode: code, durationMs, rootCause: this.describe(error),
      });
    }
  }

  private async runCommand(event: CompletionHookEvent, config: Omit<CompletionHookConfigView, "updatedAt">): Promise<ChildScriptOutcome> {
    const command = buildShellCommand({ shell: config.shell, command: config.command, args: config.args });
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
      timeoutMs: config.timeoutMs,
      stdin: buildCompletionHookPayload(event),
    });
  }

  private logEvent(level: "info" | "warn" | "error", event: CompletionHookEvent, message: string, data: Record<string, unknown>): void {
    const payload = { source: event.source, entityId: event.entityId, workspaceId: event.workspaceId, ...data };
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
