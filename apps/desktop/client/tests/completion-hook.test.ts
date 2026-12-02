import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { openClientDb, type ClientDb } from "../src/db/clientDb.ts";
import { CompletionHookRunner, buildCompletionHookEnv } from "../src/notifications/completionHookRunner.ts";
import { buildShellCommand } from "../src/runtime/childScriptRunner.ts";
import { isUserInitiatedTurnInterrupt, markUserInitiatedTurnInterrupt } from "../src/app/turnInterruptRegistry.ts";

const TRIGGERS = {
  turn: { completed: true, error: true, interrupted: true },
  orchestration: { completed: true, failed: true, cancelled: true },
  scheduledTask: { success: true, failed: true, timeout: true },
};

function createDb(): { dir: string; db: ClientDb; close(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "completion-hook-"));
  const db = openClientDb({ dbPath: path.join(dir, "client.db") });
  return {
    dir,
    db,
    close() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("迁移创建配置与投递表，默认配置禁用", () => {
  const h = createDb();
  try {
    const tables = h.db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    assert.ok(tables.some(row => row.name === "completion_hook_config"));
    assert.ok(tables.some(row => row.name === "completion_hook_deliveries"));
    const config = h.db.completionHook.getConfig();
    assert.equal(config.enabled, false);
    assert.equal(config.command, "");
    assert.deepEqual(config.triggers, TRIGGERS);
  } finally {
    h.close();
  }
});

test("配置保存往返，非法配置显式失败", () => {
  const h = createDb();
  try {
    const saved = h.db.completionHook.saveConfig({
      enabled: true,
      command: "powershell.exe",
      args: ["-NoProfile", "-File", "C:\\hooks\\notify.ps1"],
      shell: null,
      timeoutMs: 15_000,
      triggers: TRIGGERS,
    });
    assert.ok(saved.updatedAt);
    const loaded = h.db.completionHook.getConfig();
    assert.equal(loaded.enabled, true);
    assert.deepEqual(loaded.args, ["-NoProfile", "-File", "C:\\hooks\\notify.ps1"]);
    assert.equal(loaded.timeoutMs, 15_000);

    assert.throws(
      () => h.db.completionHook.saveConfig({ ...TRIGGERS, enabled: false } as unknown),
      (error: unknown) => (error as { code?: string }).code === "COMPLETION_HOOK_CONFIG_INVALID",
    );
    assert.throws(
      () => h.db.completionHook.saveConfig({ enabled: true, command: "", args: [], shell: null, timeoutMs: 30_000, triggers: TRIGGERS }),
      (error: unknown) => (error as { field?: string }).field === "command",
    );
  } finally {
    h.close();
  }
});

test("投递键幂等，重复领取返回 false", () => {
  const h = createDb();
  try {
    const input = { source: "turn" as const, entityId: "turn-1", workspaceId: null, terminalStatus: "completed" };
    assert.equal(h.db.completionHook.claimDelivery(input), true);
    assert.equal(h.db.completionHook.claimDelivery(input), false);
    assert.equal(h.db.completionHook.claimDelivery({ ...input, source: "orchestration", entityId: "instance-1" }), true);
  } finally {
    h.close();
  }
});

test("启动恢复只把 pending 标记为 interrupted", () => {
  const h = createDb();
  try {
    h.db.completionHook.claimDelivery({ source: "turn", entityId: "turn-1", workspaceId: null, terminalStatus: "completed" });
    h.db.completionHook.claimDelivery({ source: "turn", entityId: "turn-2", workspaceId: null, terminalStatus: "error" });
    h.db.completionHook.markDelivered({ source: "turn", entityId: "turn-2", exitCode: 0, durationMs: 10 });
    assert.equal(h.db.completionHook.markPendingInterrupted("COMPLETION_HOOK_INTERRUPTED_ON_RESTART"), 1);
    const rows = h.db.db.prepare("SELECT entity_id, state FROM completion_hook_deliveries ORDER BY entity_id")
      .all() as Array<{ entity_id: string; state: string }>;
    assert.deepEqual(rows, [
      { entity_id: "turn-1", state: "interrupted" },
      { entity_id: "turn-2", state: "delivered" },
    ]);
  } finally {
    h.close();
  }
});

test("环境变量白名单不继承凭据", () => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "secret-value";
  try {
    const env = buildCompletionHookEnv({
      source: "turn", entityId: "turn-1", workspaceId: "ws-1", workspacePath: "/tmp/ws",
      status: "completed", threadId: "thread-1", turnId: "turn-1", engine: "codex",
    });
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.CODEFLOW_HOOK_SOURCE, "turn");
    assert.equal(env.CODEFLOW_HOOK_STATUS, "completed");
    assert.equal(env.CODEFLOW_WORKSPACE_ID, "ws-1");
    assert.equal(env.CODEFLOW_TURN_ID, "turn-1");
    assert.ok(env.PATH || env.Path || process.platform === "win32");
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
});

test("prepare 按配置触发并拦截重复投递", () => {
  const h = createDb();
  try {
    h.db.completionHook.saveConfig({
      enabled: true, command: "echo", args: [], shell: null, timeoutMs: 30_000,
      triggers: { ...TRIGGERS, turn: { completed: true, error: false, interrupted: false } },
    });
    const runner = new CompletionHookRunner(h.db);
    const base = { source: "turn" as const, entityId: "turn-1", workspaceId: null, workspacePath: null };
    assert.ok(runner.prepare({ ...base, status: "completed" }));
    assert.equal(runner.prepare({ ...base, status: "completed" }), null);
    assert.equal(runner.prepare({ ...base, entityId: "turn-2", status: "error" }), null);
  } finally {
    h.close();
  }
});

test("shell 构造支持直接执行与解释器", () => {
  assert.deepEqual(buildShellCommand({ shell: null, command: "node", args: ["-e", "1"] }), { file: "node", args: ["-e", "1"] });
  assert.deepEqual(buildShellCommand({ shell: "bash", command: "echo hi" }), { file: "bash", args: ["-lc", "echo hi"] });
  assert.deepEqual(buildShellCommand({ shell: "powershell", command: "Write-Output hi" }),
    { file: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "Write-Output hi"] });
});

test("用户中断登记按 turnId 生效并自动过期", () => {
  const now = 1_000_000;
  markUserInitiatedTurnInterrupt("turn-a", now);
  assert.equal(isUserInitiatedTurnInterrupt("turn-a", now), true);
  assert.equal(isUserInitiatedTurnInterrupt("turn-b", now), false);
  assert.equal(isUserInitiatedTurnInterrupt("turn-a", now + 5 * 60_000 + 1), false);
  markUserInitiatedTurnInterrupt("", now);
  assert.equal(isUserInitiatedTurnInterrupt("", now), false);
});

test("工作区目录不存在时测试运行显式失败且不重建目录", async () => {
  const h = createDb();
  try {
    const runner = new CompletionHookRunner(h.db);
    const missing = path.join(h.dir, "missing-workspace");
    await assert.rejects(runner.test({
      enabled: false,
      command: process.execPath,
      args: ["-e", "process.stdout.write('never')"],
      shell: null,
      timeoutMs: 10_000,
      triggers: TRIGGERS,
    }, missing), (error: unknown) => (error as { code?: string }).code === "COMPLETION_HOOK_WORKSPACE_MISSING");
    assert.equal(fs.existsSync(missing), false);
  } finally {
    h.close();
  }
});

test("测试运行执行本机命令且不写投递记录", async () => {
  const h = createDb();
  try {
    const runner = new CompletionHookRunner(h.db);
    const result = await runner.test({
      enabled: false,
      command: process.execPath,
      args: ["-e", "process.stdout.write('hook-ok')"],
      shell: null,
      timeoutMs: 10_000,
      triggers: TRIGGERS,
    }, h.dir);
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, 0);
    assert.match(String(result.outputExcerpt), /hook-ok/);
    const count = h.db.db.prepare("SELECT COUNT(*) AS count FROM completion_hook_deliveries").get() as { count: number };
    assert.equal(count.count, 0);
  } finally {
    h.close();
  }
});
