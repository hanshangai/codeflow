import type {
  CompletionHookConfigView,
  CompletionHookShell,
  CompletionHookSource,
  CompletionHookTriggers,
} from "@codeflowai/shared";

import type { SqliteDb } from "../sqliteTypes.js";

/** 默认触发范围：启用后覆盖会话、编排和脚本任务的全部终态。 */
export const DEFAULT_COMPLETION_HOOK_TRIGGERS: CompletionHookTriggers = {
  turn: { completed: true, error: true, interrupted: true },
  orchestration: { completed: true, failed: true, cancelled: true },
  scheduledTask: { success: true, failed: true, timeout: true },
};

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const SHELLS: ReadonlySet<CompletionHookShell> = new Set(["powershell", "cmd", "bash", "sh"]);

type ConfigRow = {
  enabled: number;
  command: string;
  args_json: string;
  shell: string | null;
  timeout_ms: number;
  triggers_json: string;
  updated_at: number;
};

/** 配置行缺失时返回禁用态默认值；损坏数据显式失败，不伪装成未配置。 */
function defaultConfig(): CompletionHookConfigView {
  return {
    enabled: false,
    command: "",
    args: [],
    shell: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    triggers: structuredClone(DEFAULT_COMPLETION_HOOK_TRIGGERS),
    updatedAt: null,
  };
}

function invalidConfig(field: string): Error {
  return Object.assign(new Error(`会话钩子配置无效：${field}`), {
    code: "COMPLETION_HOOK_CONFIG_INVALID",
    field,
  });
}

function parseJson(value: string, field: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch (cause) {
    throw Object.assign(new Error(`会话钩子配置无法解析：${field}`, { cause }), {
      code: "COMPLETION_HOOK_CONFIG_INVALID",
      field,
    });
  }
}

function parseArgs(value: string): string[] {
  const parsed = parseJson(value, "args");
  if (!Array.isArray(parsed) || parsed.some(item => typeof item !== "string")) throw invalidConfig("args");
  return parsed as string[];
}

function parseTriggers(value: string): CompletionHookTriggers {
  const parsed = parseJson(value, "triggers");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalidConfig("triggers");
  const triggers = parsed as Record<string, unknown>;
  const bool = (source: string, key: string): boolean => {
    const group = triggers[source];
    if (!group || typeof group !== "object" || Array.isArray(group)) throw invalidConfig(`triggers.${source}`);
    const item = (group as Record<string, unknown>)[key];
    if (typeof item !== "boolean") throw invalidConfig(`triggers.${source}.${key}`);
    return item;
  };
  return {
    turn: {
      completed: bool("turn", "completed"),
      error: bool("turn", "error"),
      interrupted: bool("turn", "interrupted"),
    },
    orchestration: {
      completed: bool("orchestration", "completed"),
      failed: bool("orchestration", "failed"),
      cancelled: bool("orchestration", "cancelled"),
    },
    scheduledTask: {
      success: bool("scheduledTask", "success"),
      failed: bool("scheduledTask", "failed"),
      timeout: bool("scheduledTask", "timeout"),
    },
  };
}

function toConfig(row: ConfigRow): CompletionHookConfigView {
  const shell = row.shell === null ? null : String(row.shell).trim() as CompletionHookShell;
  if (shell !== null && !SHELLS.has(shell)) throw invalidConfig("shell");
  if (!Number.isSafeInteger(row.timeout_ms) || row.timeout_ms < MIN_TIMEOUT_MS || row.timeout_ms > MAX_TIMEOUT_MS) {
    throw invalidConfig("timeoutMs");
  }
  if (row.enabled !== 0 && row.enabled !== 1) throw invalidConfig("enabled");
  return {
    enabled: row.enabled === 1,
    command: String(row.command ?? ""),
    args: parseArgs(row.args_json),
    shell,
    timeoutMs: row.timeout_ms,
    triggers: parseTriggers(row.triggers_json),
    updatedAt: Number(row.updated_at ?? 0) || null,
  };
}

/** 本机全局钩子配置与投递幂等记录；只挂在应用库，不进入工作区库。 */
export class CompletionHookRepo {
  constructor(private readonly db: SqliteDb) {}

  /** 读取单行配置；无行时返回禁用态默认值。 */
  getConfig(): CompletionHookConfigView {
    const row = this.db.prepare("SELECT enabled, command, args_json, shell, timeout_ms, triggers_json, updated_at FROM completion_hook_config WHERE id = 1")
      .get() as ConfigRow | undefined;
    return row ? toConfig(row) : defaultConfig();
  }

  /** 保存前完整校验，避免把不可执行配置写入本机库。 */
  saveConfig(input: unknown): CompletionHookConfigView {
    const normalized = normalizeCompletionHookConfig(input);
    const now = Date.now();
    this.db.prepare(`INSERT INTO completion_hook_config (id, enabled, command, args_json, shell, timeout_ms, triggers_json, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, command = excluded.command, args_json = excluded.args_json,
        shell = excluded.shell, timeout_ms = excluded.timeout_ms, triggers_json = excluded.triggers_json, updated_at = excluded.updated_at`)
      .run(normalized.enabled ? 1 : 0, normalized.command, JSON.stringify(normalized.args),
        normalized.shell, normalized.timeoutMs, JSON.stringify(normalized.triggers), now);
    return { ...normalized, updatedAt: now };
  }

  /** 首次插入成功才派发；重复 apply 或重启恢复返回 false。 */
  claimDelivery(input: { source: CompletionHookSource; entityId: string; workspaceId: string | null; terminalStatus: string; now?: number }): boolean {
    const entityId = String(input.entityId ?? "").trim();
    if (!entityId) throw Object.assign(new Error("会话钩子投递缺少实体标识"), { code: "COMPLETION_HOOK_DELIVERY_INVALID" });
    const result = this.db.prepare(`INSERT OR IGNORE INTO completion_hook_deliveries
      (source, entity_id, workspace_id, terminal_status, state, attempts, created_at)
      VALUES (?, ?, ?, ?, 'pending', 0, ?)`)
      .run(input.source, entityId, input.workspaceId, input.terminalStatus, input.now ?? Date.now());
    return Number(result.changes ?? 0) === 1;
  }

  /** 成功执行后落终态；缺少匹配行显式失败。 */
  markDelivered(input: { source: CompletionHookSource; entityId: string; exitCode: number | null; durationMs: number; now?: number }): void {
    const now = input.now ?? Date.now();
    const result = this.db.prepare(`UPDATE completion_hook_deliveries
      SET state = 'delivered', attempts = attempts + 1, settled_at = ?, exit_code = ?, duration_ms = ?, error_code = NULL
      WHERE source = ? AND entity_id = ? AND state = 'pending'`)
      .run(now, input.exitCode, input.durationMs, input.source, input.entityId);
    if (Number(result.changes ?? 0) !== 1) throw Object.assign(new Error("会话钩子投递状态更新失败"), {
      code: "COMPLETION_HOOK_DELIVERY_UPDATE_FAILED", source: input.source, entityId: input.entityId,
    });
  }

  /** 执行失败只记录边界信息，不回显命令与输出。 */
  markFailed(input: { source: CompletionHookSource; entityId: string; errorCode: string; durationMs: number; now?: number }): void {
    const now = input.now ?? Date.now();
    const result = this.db.prepare(`UPDATE completion_hook_deliveries
      SET state = 'failed', attempts = attempts + 1, settled_at = ?, error_code = ?, duration_ms = ?
      WHERE source = ? AND entity_id = ? AND state = 'pending'`)
      .run(now, input.errorCode, input.durationMs, input.source, input.entityId);
    if (Number(result.changes ?? 0) !== 1) throw Object.assign(new Error("会话钩子投递状态更新失败"), {
      code: "COMPLETION_HOOK_DELIVERY_UPDATE_FAILED", source: input.source, entityId: input.entityId,
    });
  }

  /** 启动时把遗留 pending 标记为 interrupted；不重跑不可逆脚本。 */
  markPendingInterrupted(errorCode: string): number {
    const result = this.db.prepare(`UPDATE completion_hook_deliveries
      SET state = 'interrupted', settled_at = ?, error_code = ?
      WHERE state = 'pending'`).run(Date.now(), errorCode);
    return Number(result.changes ?? 0);
  }

  /** 只清理已结算的旧记录，按 created_at 索引批量删除。 */
  cleanup(before: number): number {
    const result = this.db.prepare("DELETE FROM completion_hook_deliveries WHERE state <> 'pending' AND created_at < ?")
      .run(before);
    return Number(result.changes ?? 0);
  }
}

/** 保存与测试运行共用的配置校验；返回不含 updatedAt 的规范化配置。 */
export function normalizeCompletionHookConfig(input: unknown): Omit<CompletionHookConfigView, "updatedAt"> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalidConfig("config");
  const config = input as Record<string, unknown>;
  if (typeof config.enabled !== "boolean") throw invalidConfig("enabled");
  const command = String(config.command ?? "").trim();
  if (config.enabled && !command) throw invalidConfig("command");
  if (!Array.isArray(config.args) || config.args.some(item => typeof item !== "string")) throw invalidConfig("args");
  const shell = config.shell === undefined || config.shell === null ? null : config.shell;
  if (shell !== null && !SHELLS.has(shell as CompletionHookShell)) throw invalidConfig("shell");
  if (typeof config.timeoutMs !== "number" || !Number.isSafeInteger(config.timeoutMs)
    || config.timeoutMs < MIN_TIMEOUT_MS || config.timeoutMs > MAX_TIMEOUT_MS) throw invalidConfig("timeoutMs");
  return {
    enabled: config.enabled,
    command,
    args: config.args as string[],
    shell: shell as CompletionHookShell | null,
    timeoutMs: config.timeoutMs,
    triggers: normalizeTriggers(config.triggers as CompletionHookTriggers),
  };
}

/** 保存前收敛触发结构，拒绝缺组或非布尔值。 */
function normalizeTriggers(input: CompletionHookTriggers): CompletionHookTriggers {
  const group = (value: unknown, keys: readonly string[], field: string): Record<string, boolean> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidConfig(field);
    const record = value as Record<string, unknown>;
    const result: Record<string, boolean> = {};
    for (const key of keys) {
      if (typeof record[key] !== "boolean") throw invalidConfig(`${field}.${key}`);
      result[key] = record[key] as boolean;
    }
    return result;
  };
  return {
    turn: group(input?.turn, ["completed", "error", "interrupted"], "triggers.turn") as CompletionHookTriggers["turn"],
    orchestration: group(input?.orchestration, ["completed", "failed", "cancelled"], "triggers.orchestration") as CompletionHookTriggers["orchestration"],
    scheduledTask: group(input?.scheduledTask, ["success", "failed", "timeout"], "triggers.scheduledTask") as CompletionHookTriggers["scheduledTask"],
  };
}
