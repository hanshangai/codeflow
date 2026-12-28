import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ChildProcess } from "node:child_process";

import { openClientDb } from "../src/db/clientDb.js";
import { handleCodexSubscriptionStatus } from "../src/app/handlers/codexSubscriptionHandlers.js";
import { createCodexSubscriptionLoginManager, parseCodexDeviceAuthOutput } from "../src/engines/codexSubscriptionLogin.js";
import { switchCodexAuthFile } from "../src/enginesConfig.js";

const DEVICE_AUTH_OUTPUT = [
  "Follow these steps to sign in with ChatGPT using device code authorization:",
  "",
  "1. Open this link in your browser and sign in to your account",
  "   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m",
  "",
  "2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m",
  "   \u001b[94mQJ4U-193KD\u001b[0m",
  "",
].join("\n");

/** 模拟 Codex 设备登录子进程，只提供 stdout/stderr/关闭事件。 */
function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    pid: number;
    kill: () => boolean;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 4321;
  child.kill = () => true;
  return child;
}

test("解析 Codex 设备码登录输出中的链接、一次性代码与过期时间", () => {
  const parsed = parseCodexDeviceAuthOutput(DEVICE_AUTH_OUTPUT, 1_000);
  assert.equal(parsed.verificationUrl, "https://auth.openai.com/codex/device");
  assert.equal(parsed.userCode, "QJ4U-193KD");
  assert.equal(parsed.expiresAt, 1_000 + 15 * 60_000);
  const failed = parseCodexDeviceAuthOutput("Error logging in: error sending request for url (https://auth.openai.com/api/accounts/deviceauth/usercode)", 1_000);
  assert.deepEqual(failed, { verificationUrl: null, userCode: null, expiresAt: null });
});

test("设备码登录流程从输出解析待完成状态并在 CLI 成功后收尾", async () => {
  const child = createFakeChild();
  let authReady = false;
  let finalized = 0;
  let restored = 0;
  const spawnedArgs: string[][] = [];
  const manager = createCodexSubscriptionLoginManager({
    resolveCli: () => ({ command: "/fake/codex", argsPrefix: [], label: "fake" }),
    spawnProcess: ((_command: string, args: string[]) => {
      spawnedArgs.push(args);
      return child as unknown as ChildProcess;
    }) as never,
    backupAuth: async () => {},
    finalizeAuth: async () => { finalized += 1; },
    restoreAuth: async () => { restored += 1; },
    isAuthReady: () => authReady,
    now: () => 1_000,
  });

  const started = await manager.start();
  assert.equal(started.status, "starting");
  assert.deepEqual(spawnedArgs, [["login", "--device-auth"]]);
  child.stdout.emit("data", Buffer.from(DEVICE_AUTH_OUTPUT));
  const pending = manager.status();
  assert.equal(pending?.status, "pending");
  assert.equal(pending?.verificationUrl, "https://auth.openai.com/codex/device");
  assert.equal(pending?.userCode, "QJ4U-193KD");
  assert.equal(pending?.expiresAt, 1_000 + 15 * 60_000);

  authReady = true;
  child.emit("close", 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.status()?.status, "success");
  assert.equal(finalized, 1);
  assert.equal(restored, 0);
});

test("取消设备码登录会终止子进程并恢复登录前认证文件", async () => {
  const child = createFakeChild();
  let restored = 0;
  let terminated = 0;
  const manager = createCodexSubscriptionLoginManager({
    resolveCli: () => ({ command: "/fake/codex", argsPrefix: [], label: "fake" }),
    spawnProcess: (() => child as unknown as ChildProcess) as never,
    backupAuth: async () => {},
    finalizeAuth: async () => {},
    restoreAuth: async () => { restored += 1; },
    terminateTree: async () => { terminated += 1; },
    isAuthReady: () => false,
  });
  await manager.start();
  child.stdout.emit("data", Buffer.from(DEVICE_AUTH_OUTPUT));
  const cancelled = await manager.cancel();
  assert.equal(cancelled?.status, "cancelled");
  assert.equal(terminated, 1);
  assert.equal(restored, 1);
});

test("清除 CodeFlow Key 不覆盖已重新登录的 ChatGPT OAuth 认证文件", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-codex-auth-"));
  try {
    const authPath = path.join(root, "auth.json");
    const backupPath = `${authPath}.codeflow-backup`;
    fs.writeFileSync(backupPath, JSON.stringify({ OPENAI_API_KEY: "old-key" }), "utf-8");
    fs.writeFileSync(authPath, JSON.stringify({ auth_mode: "chatgpt", tokens: { refresh_token: "oauth-refresh" } }), "utf-8");
    switchCodexAuthFile(authPath, null);
    const current = JSON.parse(fs.readFileSync(authPath, "utf-8")) as Record<string, unknown>;
    assert.equal(current.auth_mode, "chatgpt");
    assert.equal((current.tokens as { refresh_token?: string }).refresh_token, "oauth-refresh");
    assert.equal(Object.hasOwn(current, "OPENAI_API_KEY"), false);
    assert.equal(fs.existsSync(backupPath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("登录 ChatGPT 后再写入 CodeFlow Key 会保留新登录态到恢复点", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-codex-auth-refresh-"));
  try {
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(`${authPath}.codeflow-backup`, JSON.stringify({ OPENAI_API_KEY: "legacy" }), "utf-8");
    fs.writeFileSync(authPath, JSON.stringify({ auth_mode: "chatgpt", tokens: { refresh_token: "new-oauth-refresh" } }), "utf-8");
    switchCodexAuthFile(authPath, "new-codeflow-key");
    assert.equal((JSON.parse(fs.readFileSync(authPath, "utf-8")) as { OPENAI_API_KEY?: string }).OPENAI_API_KEY, "new-codeflow-key");
    switchCodexAuthFile(authPath, null);
    const restored = JSON.parse(fs.readFileSync(authPath, "utf-8")) as { auth_mode?: string; tokens?: { refresh_token?: string } };
    assert.equal(restored.auth_mode, "chatgpt");
    assert.equal(restored.tokens?.refresh_token, "new-oauth-refresh");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("订阅状态接口只接受已知本机工作区", async () => {
  const replies: Array<{ status: number; body: { ok: boolean; code?: string; subscription?: { selected: boolean } } }> = [];
  let statusCalls = 0;
  const ctx = {
    clientId: "local-client",
    workspaces: new Map([["local-client:workspace", "/tmp/workspace"]]),
    codexSubscription: { status: () => { statusCalls += 1; return null; } },
    db: { engineKeys: { isCodexLocalSubscriptionSelected: () => false } },
    send: (message: { status: number; body: { ok: boolean; code?: string; subscription?: { selected: boolean } } }) => replies.push(message),
  } as never;
  await handleCodexSubscriptionStatus(ctx, { t: "api.req", id: "blocked", method: "codexSubscription.status", path: "", body: { workspaceId: "shared:workspace" } } as never);
  assert.equal(replies[0]?.status, 403);
  assert.equal(replies[0]?.body.code, "FORBIDDEN");
  assert.equal(statusCalls, 0);

  await handleCodexSubscriptionStatus(ctx, { t: "api.req", id: "local", method: "codexSubscription.status", path: "", body: { workspaceId: "local-client:workspace" } } as never);
  assert.equal(replies[1]?.status, 200);
  assert.equal(replies[1]?.body.ok, true);
  assert.equal(statusCalls, 1);

  const enterpriseCtx = {
    ...(ctx as object),
    desktopCloudAccount: { snapshot: () => ({ userSummary: { accountRole: "enterprise_admin", enterpriseId: "ent-1" } }) },
    send: (message: { status: number; body: { ok: boolean; code?: string } }) => replies.push(message),
  };
  await handleCodexSubscriptionStatus({ ...enterpriseCtx, clientId: "local-client", workspaces: new Map([["local-client:workspace", "/tmp/workspace"]]) } as never,
    { t: "api.req", id: "enterprise", method: "codexSubscription.status", path: "", body: { workspaceId: "local-client:workspace" } } as never);
  assert.equal(replies[2]?.status, 200);
  assert.equal(replies[2]?.body.ok, true);
  assert.equal(statusCalls, 2);

  const superAdminCtx = {
    ...(ctx as object),
    desktopCloudAccount: { snapshot: () => ({ userSummary: { accountRole: "super_admin", enterpriseId: null } }) },
    send: (message: { status: number; body: { ok: boolean; code?: string } }) => replies.push(message),
  };
  await handleCodexSubscriptionStatus({ ...superAdminCtx, clientId: "local-client", workspaces: new Map([["local-client:workspace", "/tmp/workspace"]]) } as never,
    { t: "api.req", id: "super-admin", method: "codexSubscription.status", path: "", body: { workspaceId: "local-client:workspace" } } as never);
  assert.equal(replies[3]?.status, 200);
  assert.equal(replies[3]?.body.ok, true);
  assert.equal(statusCalls, 3);
});

test("本机工作区订阅选择持久化在 meta 中并可显式清除", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-codex-subscription-"));
  const db = openClientDb({ dbPath: path.join(root, "client.db") });
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.equal(db.engineKeys.isCodexLocalSubscriptionSelected(), false);
  db.engineKeys.setCodexLocalSubscriptionSelected(true);
  assert.equal(db.engineKeys.isCodexLocalSubscriptionSelected(), true);
  db.engineKeys.setCodexLocalSubscriptionSelected(false);
  assert.equal(db.engineKeys.isCodexLocalSubscriptionSelected(), false);
  db.engineKeys.setCodexLocalSubscriptionSelected(true);
  db.engineKeys.beginDesktopUninstallCredentialCleanup();
  assert.equal(db.engineKeys.isCodexLocalSubscriptionSelected(), false);
});
