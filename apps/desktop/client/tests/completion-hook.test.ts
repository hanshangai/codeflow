import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { openClientDb, type ClientDb } from "../src/db/clientDb.ts";
import { openSqliteDb } from "../src/db/sqliteDb.ts";
import { DEFAULT_COMPLETION_HOOK_TRIGGERS, MAX_COMPLETION_HOOKS } from "../src/db/repos/completionHookRepo.ts";
import { CompletionHookRunner, buildCompletionHookEnv, type CompletionHookDatabaseAccess } from "../src/notifications/completionHookRunner.ts";
import { buildShellCommand, runChildScript } from "../src/runtime/childScriptRunner.ts";
import { isUserInitiatedTurnInterrupt, markUserInitiatedTurnInterrupt } from "../src/app/turnInterruptRegistry.ts";

const TRIGGERS = {
  turn: { completed: true, error: true, interrupted: true, awaitingInput: true },
  orchestration: { completed: true, failed: true, cancelled: true },
  scheduledTask: { success: true, failed: true, timeout: true },
};

/** 测试直通许可：真实验证仍有异步等待，不掩盖漏写 await。 */
const directAccess: CompletionHookDatabaseAccess = async (_requestId, operation) => { await Promise.resolve(); return operation(); };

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

function hookInput(overrides: Record<string, unknown> = {}) {
  return {
    name: "默认钩子",
    enabled: true,
    command: "powershell.exe",
    args: ["-NoProfile", "-File", "C:\\hooks\\notify.ps1"],
    shell: null,
    timeoutMs: 15_000,
    triggers: TRIGGERS,
    ...overrides,
  };
}

test("迁移创建多钩子配置与按钩子去重的投递表", () => {
  const h = createDb();
  try {
    const tables = h.db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    assert.ok(tables.some(row => row.name === "completion_hook_configs"));
    assert.ok(tables.some(row => row.name === "completion_hook_deliveries"));
    assert.equal(tables.some(row => row.name === "completion_hook_config"), false);
    assert.deepEqual(h.db.completionHook.list(), []);
  } finally {
    h.close();
  }
});

test("104 单钩子与投递升级为默认钩子", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "completion-hook-migrate-"));
  const dbPath = path.join(dir, "client.db");
  // 先创建完整当前库，再回退钩子表结构到 104，模拟真实旧库。
  const current = openClientDb({ dbPath });
  current.close();
  const legacy = openSqliteDb(dbPath);
  try {
    legacy.exec(`
      DROP TABLE completion_hook_configs;
      DROP TABLE completion_hook_deliveries;
      CREATE TABLE completion_hook_config (
        id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL DEFAULT 0, command TEXT NOT NULL DEFAULT '',
        args_json TEXT NOT NULL DEFAULT '[]', shell TEXT NULL, timeout_ms INTEGER NOT NULL DEFAULT 30000,
        triggers_json TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE completion_hook_deliveries (
        id INTEGER PRIMARY KEY, source TEXT NOT NULL, entity_id TEXT NOT NULL, workspace_id TEXT NULL,
        terminal_status TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, settled_at INTEGER NULL, error_code TEXT NULL, exit_code INTEGER NULL,
        duration_ms INTEGER NULL, UNIQUE (source, entity_id)
      );
      INSERT INTO completion_hook_config (id, enabled, command, args_json, shell, timeout_ms, triggers_json, updated_at)
        VALUES (1, 1, 'powershell.exe', '["-File","C:\\\\hooks\\\\notify.ps1"]', NULL, 15000, '${JSON.stringify(TRIGGERS)}', 1700000000000);
      INSERT INTO completion_hook_deliveries (source, entity_id, workspace_id, terminal_status, state, created_at)
        VALUES ('turn', 'turn-legacy', NULL, 'completed', 'delivered', 1700000000000);
      PRAGMA user_version = 104;
    `);
  } finally {
    legacy.close();
  }
  const db = openClientDb({ dbPath });
  try {
    const hooks = db.completionHook.list();
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0]!.id, "hook_default");
    assert.equal(hooks[0]!.name, "默认钩子");
    assert.equal(hooks[0]!.enabled, true);
    assert.deepEqual(hooks[0]!.args, ["-File", "C:\\hooks\\notify.ps1"]);
    const runs = db.completionHook.listRuns({ offset: 0, limit: 10 });
    assert.equal(runs.total, 1);
    assert.equal(runs.items[0]!.hookId, "hook_default");
    assert.equal(runs.items[0]!.hookName, "默认钩子");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("多钩子保存、启停、删除与数量上限", () => {
  const h = createDb();
  try {
    const first = h.db.completionHook.upsert(hookInput({ name: "通知 A" }));
    const second = h.db.completionHook.upsert(hookInput({ name: "通知 B", enabled: false }));
    assert.ok(first.id.startsWith("hook_"));
    assert.equal(h.db.completionHook.list().length, 2);
    assert.equal(h.db.completionHook.get(second.id)?.enabled, false);

    const toggled = h.db.completionHook.setEnabled(second.id, true);
    assert.equal(toggled.enabled, true);
    assert.equal(h.db.completionHook.delete(first.id), true);
    assert.equal(h.db.completionHook.delete(first.id), false);
    assert.deepEqual(h.db.completionHook.list().map(item => item.name), ["通知 B"]);

    for (let index = h.db.completionHook.list().length; index < MAX_COMPLETION_HOOKS; index += 1) {
      h.db.completionHook.upsert(hookInput({ name: `批量 ${index}` }));
    }
    assert.throws(
      () => h.db.completionHook.upsert(hookInput({ name: "超出上限" })),
      (error: unknown) => (error as { code?: string }).code === "COMPLETION_HOOK_LIMIT_EXCEEDED",
    );
  } finally {
    h.close();
  }
});

test("配置校验与不存在更新显式失败", () => {
  const h = createDb();
  try {
    assert.throws(
      () => h.db.completionHook.upsert({ ...hookInput(), enabled: true, name: "" }),
      (error: unknown) => (error as { code?: string }).code === "COMPLETION_HOOK_CONFIG_INVALID",
    );
    assert.throws(
      () => h.db.completionHook.upsert(hookInput({ enabled: true, command: "" })),
      (error: unknown) => (error as { field?: string }).field === "command",
    );
    assert.throws(
      () => h.db.completionHook.upsert(hookInput({ id: "hook_missing" })),
      (error: unknown) => (error as { code?: string }).code === "COMPLETION_HOOK_NOT_FOUND",
    );
    assert.throws(
      () => h.db.completionHook.upsert(hookInput({ shell: "pwsh" })),
      (error: unknown) => (error as { field?: string }).field === "shell",
    );
    assert.throws(
      () => h.db.completionHook.upsert(hookInput({ triggers: { ...TRIGGERS, turn: { ...TRIGGERS.turn, completed: "yes" } } })),
      (error: unknown) => (error as { field?: string }).field === "triggers.turn.completed",
    );
    assert.throws(
      () => h.db.completionHook.upsert(hookInput({ triggers: { ...TRIGGERS, turn: { ...TRIGGERS.turn, awaitingInput: "yes" } } })),
      (error: unknown) => (error as { field?: string }).field === "triggers.turn.awaitingInput",
    );
  } finally {
    h.close();
  }
});

test("待补充触发新建默认开启，缺少该键的旧配置读取为关闭", () => {
  const h = createDb();
  try {
    assert.equal(DEFAULT_COMPLETION_HOOK_TRIGGERS.turn.awaitingInput, true);
    const hook = h.db.completionHook.upsert(hookInput());
    assert.equal(hook.triggers.turn.awaitingInput, true);

    const legacyTriggers = JSON.stringify({
      turn: { completed: true, error: true, interrupted: true },
      orchestration: TRIGGERS.orchestration,
      scheduledTask: TRIGGERS.scheduledTask,
    });
    h.db.db.prepare("UPDATE completion_hook_configs SET triggers_json = ? WHERE id = ?").run(legacyTriggers, hook.id);

    assert.equal(h.db.completionHook.get(hook.id)?.triggers.turn.awaitingInput, false);
  } finally {
    h.close();
  }
});

test("投递按钩子去重，重复领取返回 false", () => {
  const h = createDb();
  try {
    const first = h.db.completionHook.upsert(hookInput({ name: "A" }));
    const second = h.db.completionHook.upsert(hookInput({ name: "B" }));
    const base = { source: "turn" as const, entityId: "turn-1", workspaceId: null, terminalStatus: "completed" };
    assert.equal(h.db.completionHook.claimDelivery({ ...base, hookId: first.id }), true);
    assert.equal(h.db.completionHook.claimDelivery({ ...base, hookId: first.id }), false);
    assert.equal(h.db.completionHook.claimDelivery({ ...base, hookId: second.id }), true);
  } finally {
    h.close();
  }
});

test("启动恢复只把 pending 标记为 interrupted", () => {
  const h = createDb();
  try {
    const hook = h.db.completionHook.upsert(hookInput());
    h.db.completionHook.claimDelivery({ hookId: hook.id, source: "turn", entityId: "turn-1", workspaceId: null, terminalStatus: "completed" });
    h.db.completionHook.claimDelivery({ hookId: hook.id, source: "turn", entityId: "turn-2", workspaceId: null, terminalStatus: "error" });
    h.db.completionHook.markDelivered({ hookId: hook.id, source: "turn", entityId: "turn-2", exitCode: 0, durationMs: 10 });
    assert.equal(h.db.completionHook.markPendingInterrupted("COMPLETION_HOOK_INTERRUPTED_ON_RESTART"), 1);
    const runs = h.db.completionHook.listRuns({ offset: 0, limit: 10 });
    assert.deepEqual(runs.items.map(item => item.state).sort(), ["delivered", "interrupted"]);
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

test("prepare 按每个钩子的触发范围领取并拦截重复投递", () => {
  const h = createDb();
  try {
    h.db.completionHook.upsert(hookInput({
      name: "只完成",
      triggers: { ...TRIGGERS, turn: { completed: true, error: false, interrupted: false } },
    }));
    h.db.completionHook.upsert(hookInput({
      name: "只失败",
      triggers: { ...TRIGGERS, turn: { completed: false, error: true, interrupted: false } },
    }));
    h.db.completionHook.upsert(hookInput({ name: "禁用", enabled: false }));
    const runner = new CompletionHookRunner(h.db, directAccess);
    const base = { source: "turn" as const, entityId: "turn-1", workspaceId: null, workspacePath: null };
    const completed = runner.prepare({ ...base, status: "completed" });
    assert.deepEqual(completed.map(hook => hook.name), ["只完成"]);
    assert.deepEqual(runner.prepare({ ...base, status: "completed" }), []);
    const failed = runner.prepare({ ...base, entityId: "turn-2", status: "error" });
    assert.deepEqual(failed.map(hook => hook.name), ["只失败"]);
  } finally {
    h.close();
  }
});

test("待补充只派给订阅钩子，同一回合的两个请求分别领取", () => {
  const h = createDb();
  try {
    const hook = h.db.completionHook.upsert(hookInput());
    h.db.completionHook.upsert(hookInput({ triggers: {
      ...TRIGGERS, turn: { ...TRIGGERS.turn, awaitingInput: false },
    } }));
    const runner = new CompletionHookRunner(h.db, directAccess);
    const event = {
      source: "turn" as const, status: "awaiting_input", entityId: JSON.stringify(["turn-1", "ask-1"]),
      workspaceId: null, workspacePath: null, turnId: "turn-1",
    };
    assert.deepEqual(runner.prepare(event).map(item => item.id), [hook.id]);
    assert.deepEqual(runner.prepare(event), []);
    assert.deepEqual(runner.prepare({ ...event, entityId: JSON.stringify(["turn-1", "ask-2"]) }).map(item => item.id), [hook.id]);
    assert.equal(h.db.completionHook.listRuns({ offset: 0, limit: 10 }).total, 2);
  } finally {
    h.close();
  }
});

test("shell 构造支持直接执行与解释器", () => {
  assert.deepEqual(buildShellCommand({ shell: null, command: "node", args: ["-e", "1"] }), { file: "node", args: ["-e", "1"] });
  assert.deepEqual(buildShellCommand({ shell: "bash", command: "echo hi" }), { file: "bash", args: ["-lc", "echo hi"] });
  assert.deepEqual(buildShellCommand({ shell: "powershell", command: "Write-Output hi" }),
    { file: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "Write-Output hi"] });
  assert.deepEqual(buildShellCommand({ shell: "powershell", command: '"C:\\hooks\\notify.ps1"', args: ["-Out", "C:\\out.jsonl"] }),
    { file: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "C:\\hooks\\notify.ps1", "-Out", "C:\\out.jsonl"] });
});

test("powershell 脚本通过 -File 保留真实退出码", { skip: process.platform !== "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-exit-"));
  try {
    const script = path.join(dir, "exit7.ps1");
    fs.writeFileSync(script, "exit 7\n");
    const outcome = await runChildScript({
      command: buildShellCommand({ shell: "powershell", command: script }),
      cwd: dir,
      env: process.env,
      timeoutMs: 10_000,
    });
    assert.equal(outcome.exitCode, 7);
    assert.equal(outcome.timedOut, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("用户中断登记按 turnId 生效并自动过期", () => {
  const now = 1_000_000;
  markUserInitiatedTurnInterrupt("turn-a", now);
  assert.equal(isUserInitiatedTurnInterrupt("turn-a", now), true);
  assert.equal(isUserInitiatedTurnInterrupt("turn-b", now), false);
  assert.equal(isUserInitiatedTurnInterrupt("turn-a", now + 5 * 60_000 + 1), false);
});

test("工作区目录不存在时测试运行显式失败且不重建目录", async () => {
  const h = createDb();
  try {
    const runner = new CompletionHookRunner(h.db, directAccess);
    const missing = path.join(h.dir, "missing-workspace");
    await assert.rejects(runner.test({
      name: "测试",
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

test("无工作区测试运行使用 scheduled-tasks 默认目录", async () => {
  const h = createDb();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hook-home-"));
  const originalHomedir = os.homedir;
  try {
    (os as { homedir: () => string }).homedir = () => home;
    const runner = new CompletionHookRunner(h.db, directAccess);
    const result = await runner.test({
      name: "测试",
      enabled: false,
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.cwd())"],
      shell: null,
      timeoutMs: 10_000,
      triggers: TRIGGERS,
    }, null);
    assert.equal(result.exitCode, 0);
    assert.match(String(result.outputExcerpt), /\.codeflowai[\\/]scheduled-tasks/u);
  } finally {
    (os as { homedir: () => string }).homedir = originalHomedir;
    fs.rmSync(home, { recursive: true, force: true });
    h.close();
  }
});

test("测试运行执行本机命令且不写投递记录", async () => {
  const h = createDb();
  try {
    const runner = new CompletionHookRunner(h.db, directAccess);
    const result = await runner.test({
      name: "测试",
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
    assert.equal(h.db.completionHook.listRuns({ offset: 0, limit: 10 }).total, 0);
  } finally {
    h.close();
  }
});

test("运行记录按钩子过滤并保留已删除钩子名称占位", () => {
  const h = createDb();
  try {
    const hook = h.db.completionHook.upsert(hookInput({ name: "待删除" }));
    h.db.completionHook.claimDelivery({ hookId: hook.id, source: "turn", entityId: "turn-1", workspaceId: null, terminalStatus: "completed" });
    h.db.completionHook.markDelivered({ hookId: hook.id, source: "turn", entityId: "turn-1", exitCode: 0, durationMs: 5 });
    h.db.completionHook.delete(hook.id);
    const runs = h.db.completionHook.listRuns({ hookId: hook.id, offset: 0, limit: 10 });
    assert.equal(runs.total, 1);
    assert.equal(runs.items[0]!.hookName, "已删除钩子");
  } finally {
    h.close();
  }
});

for (const [label, exitCode, expectedState, expectedError, permitPrefix] of [
  ["成功", 0, "delivered", null, "hook-deliver:"],
  ["失败", 3, "failed", "COMPLETION_HOOK_EXIT_NONZERO", "hook-fail:"],
] as const) {
  test(`投递结算经 Writer 许可访问主库（${label}）`, async () => {
    const h = createDb();
    try {
      h.db.completionHook.upsert(hookInput({ command: process.execPath, args: ["-e", `process.exit(${exitCode})`] }));
      const permits: string[] = [];
      // 许可证异步排队执行；漏写 await 时断言会失败。
      const runner = new CompletionHookRunner(h.db, async (requestId, operation) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        permits.push(requestId);
        return operation();
      });
      const event = { source: "turn" as const, entityId: `turn-permit-${exitCode}`, workspaceId: null, workspacePath: h.dir, status: "completed" };
      const hooks = runner.prepare(event);
      assert.equal(hooks.length, 1);
      runner.dispatch(event, hooks[0]!);
      const deadline = Date.now() + 15_000;
      let run: ReturnType<ClientDb["completionHook"]["listRuns"]>["items"][number] | undefined;
      while (Date.now() < deadline) {
        run = h.db.completionHook.listRuns({ offset: 0, limit: 1 }).items[0];
        if (run && run.state !== "pending") break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.equal(run?.state, expectedState);
      assert.equal(run?.errorCode, expectedError);
      assert.ok(permits.some(requestId => requestId === `${permitPrefix}${hooks[0]!.id}:${event.entityId}`));
    } finally {
      h.close();
    }
  });
}
