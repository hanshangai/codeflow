import { randomUUID } from "node:crypto";
import type {
  CompletionHookInput,
  CompletionHookRunItem,
  CompletionHookRunState,
  CompletionHookShell,
  CompletionHookSource,
  CompletionHookTriggers,
  CompletionHookView,
} from "@codeflowai/shared";

import type { SqliteDb } from "../sqliteTypes.js";

/** 单机最多保存的钩子数量，避免批量终态触发过多脚本。 */
export const MAX_COMPLETION_HOOKS = 20;

/** 默认触发范围：启用后覆盖会话终态和待补充请求。 */
export const DEFAULT_COMPLETION_HOOK_TRIGGERS: CompletionHookTriggers = {
  turn: { completed: true, error: true, interrupted: true, awaitingInput: true },
  orchestration: { completed: true, failed: true, cancelled: true },
  scheduledTask: { success: true, failed: true, timeout: true },
};

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const SHELLS: ReadonlySet<CompletionHookShell> = new Set(["powershell", "cmd", "bash", "sh"]);

type ConfigRow = {
  id: string;
  name: string;
  enabled: number;
  command: string;
  args_json: string;
  shell: string | null;
  timeout_ms: number;
  triggers_json: string;
  sort_order: number;
  created_at: number;
  updated_at: number;
};

type RunRow = {
  id: number;
  hook_id: string;
  hook_name: string | null;
  source: CompletionHookSource;
  entity_id: string;
  workspace_id: string | null;
  terminal_status: string;
  state: CompletionHookRunState;
  created_at: number;
  settled_at: number | null;
  exit_code: number | null;
  duration_ms: number | null;
  error_code: string | null;
};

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
  return normalizeTriggers(parseJson(value, "triggers"));
}

function toConfig(row: ConfigRow): CompletionHookView {
  const shell = row.shell === null ? null : String(row.shell).trim() as CompletionHookShell;
  if (shell !== null && !SHELLS.has(shell)) throw invalidConfig("shell");
  if (!Number.isSafeInteger(row.timeout_ms) || row.timeout_ms < MIN_TIMEOUT_MS || row.timeout_ms > MAX_TIMEOUT_MS) {
    throw invalidConfig("timeoutMs");
  }
  if (row.enabled !== 0 && row.enabled !== 1) throw invalidConfig("enabled");
  return {
    id: String(row.id),
    name: String(row.name),
    enabled: row.enabled === 1,
    command: String(row.command ?? ""),
    args: parseArgs(row.args_json),
    shell,
    timeoutMs: row.timeout_ms,
    triggers: parseTriggers(row.triggers_json),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

function toRun(row: RunRow): CompletionHookRunItem {
  return {
    id: Number(row.id),
    hookId: String(row.hook_id),
    hookName: String(row.hook_name ?? "已删除钩子"),
    source: row.source,
    entityId: String(row.entity_id),
    workspaceId: row.workspace_id ?? null,
    terminalStatus: String(row.terminal_status),
    state: row.state,
    createdAt: Number(row.created_at ?? 0),
    settledAt: row.settled_at == null ? null : Number(row.settled_at),
    exitCode: row.exit_code == null ? null : Number(row.exit_code),
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    errorCode: row.error_code ?? null,
  };
}

/** 保存与测试运行共用的输入校验。 */
export function normalizeCompletionHookInput(input: unknown): CompletionHookInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalidConfig("hook");
  const value = input as Record<string, unknown>;
  const name = String(value.name ?? "").trim();
  if (!name || name.length > 200) throw invalidConfig("name");
  if (typeof value.enabled !== "boolean") throw invalidConfig("enabled");
  const command = String(value.command ?? "").trim();
  if (value.enabled && !command) throw invalidConfig("command");
  if (!Array.isArray(value.args) || value.args.some(item => typeof item !== "string")) throw invalidConfig("args");
  const shell = value.shell === undefined || value.shell === null ? null : value.shell;
  if (shell !== null && !SHELLS.has(shell as CompletionHookShell)) throw invalidConfig("shell");
  if (typeof value.timeoutMs !== "number" || !Number.isSafeInteger(value.timeoutMs)
    || value.timeoutMs < MIN_TIMEOUT_MS || value.timeoutMs > MAX_TIMEOUT_MS) throw invalidConfig("timeoutMs");
  const id = value.id == null ? null : String(value.id).trim();
  if (id !== null && !/^[A-Za-z0-9_-]{1,128}$/u.test(id)) throw invalidConfig("id");
  return {
    id,
    name,
    enabled: value.enabled,
    command,
    args: value.args as string[],
    shell: shell as CompletionHookShell | null,
    timeoutMs: value.timeoutMs,
    triggers: normalizeTriggers(value.triggers),
  };
}

/** 收敛触发结构；旧 trigger JSON 缺少 awaitingInput 时保持关闭。 */
function normalizeTriggers(input: unknown): CompletionHookTriggers {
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
  const rawTurn = (input as Record<string, unknown> | null)?.turn;
  const turn = group(rawTurn, ["completed", "error", "interrupted"], "triggers.turn");
  const awaitingInput = (rawTurn as Record<string, unknown>).awaitingInput;
  if (awaitingInput !== undefined && typeof awaitingInput !== "boolean") throw invalidConfig("triggers.turn.awaitingInput");
  turn.awaitingInput = awaitingInput ?? false;
  return {
    turn: turn as CompletionHookTriggers["turn"],
    orchestration: group((input as Record<string, unknown> | null)?.orchestration, ["completed", "failed", "cancelled"], "triggers.orchestration") as CompletionHookTriggers["orchestration"],
    scheduledTask: group((input as Record<string, unknown> | null)?.scheduledTask, ["success", "failed", "timeout"], "triggers.scheduledTask") as CompletionHookTriggers["scheduledTask"],
  };
}

/** 本机全局多钩子配置与投递记录；只挂在应用库。 */
export class CompletionHookRepo {
  constructor(private readonly db: SqliteDb) {}

  /** 按排序返回全部钩子。 */
  list(): CompletionHookView[] {
    const rows = this.db.prepare(`SELECT id, name, enabled, command, args_json, shell, timeout_ms, triggers_json,
      sort_order, created_at, updated_at FROM completion_hook_configs ORDER BY sort_order ASC, created_at ASC`).all() as ConfigRow[];
    return rows.map(toConfig);
  }

  /** 读取单个钩子；不存在返回 null。 */
  get(id: string): CompletionHookView | null {
    const key = String(id ?? "").trim();
    if (!key) return null;
    const row = this.db.prepare(`SELECT id, name, enabled, command, args_json, shell, timeout_ms, triggers_json,
      sort_order, created_at, updated_at FROM completion_hook_configs WHERE id = ?`).get(key) as ConfigRow | undefined;
    return row ? toConfig(row) : null;
  }

  /** 新建或按 id 更新；新建受数量上限约束。 */
  upsert(input: unknown): CompletionHookView {
    const normalized = normalizeCompletionHookInput(input);
    const now = Date.now();
    if (normalized.id) {
      const existing = this.get(normalized.id);
      if (!existing) throw Object.assign(new Error("会话钩子不存在"), { code: "COMPLETION_HOOK_NOT_FOUND", id: normalized.id });
      this.db.prepare(`UPDATE completion_hook_configs SET name = ?, enabled = ?, command = ?, args_json = ?,
        shell = ?, timeout_ms = ?, triggers_json = ?, updated_at = ? WHERE id = ?`)
        .run(normalized.name, normalized.enabled ? 1 : 0, normalized.command, JSON.stringify(normalized.args),
          normalized.shell, normalized.timeoutMs, JSON.stringify(normalized.triggers), now, normalized.id);
      return this.get(normalized.id)!;
    }
    const count = Number((this.db.prepare("SELECT COUNT(*) AS count FROM completion_hook_configs").get() as { count: number }).count);
    if (count >= MAX_COMPLETION_HOOKS) throw Object.assign(new Error(`最多保存 ${MAX_COMPLETION_HOOKS} 个会话钩子`), {
      code: "COMPLETION_HOOK_LIMIT_EXCEEDED",
    });
    const order = Number((this.db.prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM completion_hook_configs").get() as { next: number }).next);
    const id = `hook_${randomUUID()}`;
    this.db.prepare(`INSERT INTO completion_hook_configs
      (id, name, enabled, command, args_json, shell, timeout_ms, triggers_json, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, normalized.name, normalized.enabled ? 1 : 0, normalized.command, JSON.stringify(normalized.args),
        normalized.shell, normalized.timeoutMs, JSON.stringify(normalized.triggers), order, now, now);
    return this.get(id)!;
  }

  /** 删除钩子；投递记录保留供运行记录查询。 */
  delete(id: string): boolean {
    const result = this.db.prepare("DELETE FROM completion_hook_configs WHERE id = ?").run(String(id ?? "").trim());
    return Number(result.changes ?? 0) === 1;
  }

  /** 只切换启用位。 */
  setEnabled(id: string, enabled: boolean): CompletionHookView {
    const key = String(id ?? "").trim();
    const result = this.db.prepare("UPDATE completion_hook_configs SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, Date.now(), key);
    if (Number(result.changes ?? 0) !== 1) throw Object.assign(new Error("会话钩子不存在"), { code: "COMPLETION_HOOK_NOT_FOUND", id: key });
    return this.get(key)!;
  }

  /** 运行记录分页；按钩子过滤时包含已删除钩子的历史。 */
  listRuns(input: { hookId?: string | null; offset: number; limit: number }): { items: CompletionHookRunItem[]; total: number } {
    const hookId = String(input.hookId ?? "").trim();
    const offset = Number.isSafeInteger(input.offset) && input.offset >= 0 ? input.offset : 0;
    const limit = Number.isSafeInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, 200) : 50;
    const where = hookId ? " WHERE d.hook_id = ?" : "";
    const params = hookId ? [hookId] : [];
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS count FROM completion_hook_deliveries d${where}`).get(...params) as { count: number }).count);
    const rows = this.db.prepare(`SELECT d.id, d.hook_id, c.name AS hook_name, d.source, d.entity_id, d.workspace_id,
      d.terminal_status, d.state, d.created_at, d.settled_at, d.exit_code, d.duration_ms, d.error_code
      FROM completion_hook_deliveries d LEFT JOIN completion_hook_configs c ON c.id = d.hook_id${where}
      ORDER BY d.created_at DESC, d.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as RunRow[];
    return { items: rows.map(toRun), total };
  }

  /** 首次插入成功才派发；同一钩子的重复 apply 返回 false。 */
  claimDelivery(input: { hookId: string; source: CompletionHookSource; entityId: string; workspaceId: string | null; terminalStatus: string; now?: number }): boolean {
    const entityId = String(input.entityId ?? "").trim();
    const hookId = String(input.hookId ?? "").trim();
    if (!entityId || !hookId) throw Object.assign(new Error("会话钩子投递缺少标识"), { code: "COMPLETION_HOOK_DELIVERY_INVALID" });
    const result = this.db.prepare(`INSERT OR IGNORE INTO completion_hook_deliveries
      (hook_id, source, entity_id, workspace_id, terminal_status, state, attempts, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`)
      .run(hookId, input.source, entityId, input.workspaceId, input.terminalStatus, input.now ?? Date.now());
    return Number(result.changes ?? 0) === 1;
  }

  /** 成功执行后落终态。 */
  markDelivered(input: { hookId: string; source: CompletionHookSource; entityId: string; exitCode: number | null; durationMs: number; now?: number }): void {
    const now = input.now ?? Date.now();
    const result = this.db.prepare(`UPDATE completion_hook_deliveries
      SET state = 'delivered', attempts = attempts + 1, settled_at = ?, exit_code = ?, duration_ms = ?, error_code = NULL
      WHERE hook_id = ? AND source = ? AND entity_id = ? AND state = 'pending'`)
      .run(now, input.exitCode, input.durationMs, input.hookId, input.source, input.entityId);
    if (Number(result.changes ?? 0) !== 1) throw Object.assign(new Error("会话钩子投递状态更新失败"), {
      code: "COMPLETION_HOOK_DELIVERY_UPDATE_FAILED", hookId: input.hookId, source: input.source, entityId: input.entityId,
    });
  }

  /** 执行失败只记录边界信息。 */
  markFailed(input: { hookId: string; source: CompletionHookSource; entityId: string; errorCode: string; durationMs: number; now?: number }): void {
    const now = input.now ?? Date.now();
    const result = this.db.prepare(`UPDATE completion_hook_deliveries
      SET state = 'failed', attempts = attempts + 1, settled_at = ?, error_code = ?, duration_ms = ?
      WHERE hook_id = ? AND source = ? AND entity_id = ? AND state = 'pending'`)
      .run(now, input.errorCode, input.durationMs, input.hookId, input.source, input.entityId);
    if (Number(result.changes ?? 0) !== 1) throw Object.assign(new Error("会话钩子投递状态更新失败"), {
      code: "COMPLETION_HOOK_DELIVERY_UPDATE_FAILED", hookId: input.hookId, source: input.source, entityId: input.entityId,
    });
  }

  /** 启动时把遗留 pending 标记为 interrupted；不重跑不可逆脚本。 */
  markPendingInterrupted(errorCode: string): number {
    const result = this.db.prepare(`UPDATE completion_hook_deliveries
      SET state = 'interrupted', settled_at = ?, error_code = ? WHERE state = 'pending'`).run(Date.now(), errorCode);
    return Number(result.changes ?? 0);
  }

  /** 只清理已结算的旧记录。 */
  cleanup(before: number): number {
    const result = this.db.prepare("DELETE FROM completion_hook_deliveries WHERE state <> 'pending' AND created_at < ?")
      .run(before);
    return Number(result.changes ?? 0);
  }
}
