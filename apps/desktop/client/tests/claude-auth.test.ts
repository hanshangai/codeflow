import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ChildProcess } from "node:child_process";

import { handleClaudeLoginCancel, handleClaudeLoginSubmitCode } from "../src/app/handlers/claudeAuthHandlers.js";
import { createClaudeLoginManager, parseClaudeLoginUrl } from "../src/engines/claude/claudeLogin.js";
import { readClaudeOAuthState } from "../src/enginesConfig.js";

const LOGIN_OUTPUT = [
  "Opening browser to sign in…",
  "If the browser didn't open, visit:",
  "https://claude.ai/oauth/authorize?state=test-state&code_challenge=test-challenge",
  "Paste code here if prompted > ",
].join("\n");

/** 模拟 Claude 授权登录子进程，提供管道事件与 stdin 写入记录。 */
function createFakeChild() {
  const writes: string[] = [];
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { write: (chunk: string, callback?: (error?: Error | null) => void) => boolean; destroyed: boolean; writable: boolean };
    pid: number;
    kill: () => boolean;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    destroyed: false,
    writable: true,
    write(chunk: string, callback?: (error?: Error | null) => void) {
      writes.push(chunk);
      callback?.(null);
      return true;
    },
  };
  child.pid = 4322;
  child.kill = () => true;
  return { child, writes };
}

function createManager(child: EventEmitter, authReady: { value: boolean }) {
  const cli = { command: "/fake/claude", argsPrefix: [], label: "claude", supportsSystemPromptSnapshot: false };
  return createClaudeLoginManager({
    resolveCli: () => cli,
    spawnProcess: (() => child as unknown as ChildProcess) as never,
    terminateTree: async () => {},
    isAuthReady: () => authReady.value,
    now: () => 1_000,
  });
}

test("Claude OAuth 凭据读取支持 CLAUDE_CONFIG_DIR", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-claude-config-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(
    path.join(root, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { refreshToken: "refresh-secret" } }),
    "utf-8",
  );
  process.env.CLAUDE_CONFIG_DIR = root;
  const state = readClaudeOAuthState();
  assert.equal(state.available, true);
  assert.equal(state.source, "local_oauth");
});

test("解析 Claude 登录输出中的官方授权链接", () => {
  assert.equal(
    parseClaudeLoginUrl(LOGIN_OUTPUT),
    "https://claude.ai/oauth/authorize?state=test-state&code_challenge=test-challenge",
  );
  assert.equal(
    parseClaudeLoginUrl("If the browser didn't open, visit:\nhttps://platform.claude.com/oauth/authorize?x=1"),
    "https://platform.claude.com/oauth/authorize?x=1",
  );
  assert.equal(parseClaudeLoginUrl("https://example.com/oauth/authorize?x=1"), null);
  assert.equal(parseClaudeLoginUrl("no link"), null);
});

test("Claude 登录流程解析链接、提交授权码并在进程成功后收尾", async () => {
  const { child, writes } = createFakeChild();
  const authReady = { value: false };
  const manager = createManager(child, authReady);
  const started = await manager.start();
  assert.equal(started.status, "pending");
  child.stdout.emit("data", Buffer.from(LOGIN_OUTPUT));
  assert.equal(
    manager.status()?.verificationUrl,
    "https://claude.ai/oauth/authorize?state=test-state&code_challenge=test-challenge",
  );

  const submitted = await manager.submitCode("code#secret");
  assert.equal(submitted.status, "verifying");
  assert.deepEqual(writes, ["code#secret\n"]);
  await assert.rejects(() => manager.submitCode("again#secret"), /授权码已提交/u);

  authReady.value = true;
  child.emit("close", 0);
  await new Promise((resolve) => setImmediate(resolve));
  const finished = manager.status();
  assert.equal(finished?.status, "success");
  assert.equal(finished?.finishedAt, 1_000);
});

test("Claude 登录授权码格式错误时恢复待提交状态并允许重新粘贴", async () => {
  const { child, writes } = createFakeChild();
  const authReady = { value: false };
  const manager = createManager(child, authReady);
  await manager.start();
  child.stdout.emit("data", Buffer.from(LOGIN_OUTPUT));
  await manager.submitCode("bad-code");
  child.stdout.emit("data", Buffer.from("That doesn't look like the full code. Copy all of it, including the # in the middle.\n"));
  const retryable = manager.status();
  assert.equal(retryable?.status, "pending");
  assert.match(retryable?.message ?? "", /授权码格式不正确/u);
  assert.doesNotMatch(retryable?.message ?? "", /bad-code/u);

  await manager.submitCode("code#secret");
  child.stdout.emit("data", Buffer.from("Couldn't log in: That code wasn't accepted. Sign in again to get a new code.\n"));
  child.emit("close", 1);
  await new Promise((resolve) => setImmediate(resolve));
  const failed = manager.status();
  assert.equal(failed?.status, "failed");
  assert.match(failed?.message ?? "", /授权码验证未通过/u);
  assert.doesNotMatch(failed?.message ?? "", /code#secret/u);
  assert.deepEqual(writes, ["bad-code\n", "code#secret\n"]);
});

test("取消 Claude 登录会终止子进程并标记已取消", async () => {
  const { child, writes } = createFakeChild();
  let terminated = 0;
  const authReady = { value: false };
  const manager = createClaudeLoginManager({
    resolveCli: () => ({ command: "/fake/claude", argsPrefix: [], label: "claude", supportsSystemPromptSnapshot: false }),
    spawnProcess: (() => child as unknown as ChildProcess) as never,
    terminateTree: async () => {
      terminated += 1;
      child.emit("close", null);
    },
    isAuthReady: () => authReady.value,
  });
  await manager.start();
  await manager.cancel();
  assert.equal(terminated, 1);
  assert.equal(manager.status()?.status, "cancelled");
  assert.equal(writes.length, 0);
});

test("退出 Claude 登录调用官方 auth logout 命令", async () => {
  const calls: string[][] = [];
  const manager = createClaudeLoginManager({
    resolveCli: () => ({ command: "/fake/claude", argsPrefix: [], label: "claude", supportsSystemPromptSnapshot: false }),
    runCli: (async (options: { args: string[] }) => {
      calls.push(options.args);
      return { ok: true, stdout: "", stderr: "", error: null };
    }) as never,
  });
  await manager.logout();
  assert.deepEqual(calls, [["auth", "logout"]]);
  assert.equal(manager.status(), null);
});

test("Claude 登录提交接口拒绝共享工作区且错误日志不回显授权码", async () => {
  const replies: Array<{ status: number; body: { ok: boolean; code?: string; message?: string } }> = [];
  const ctx = {
    clientId: "local-client",
    workspaces: new Map([["local-client:workspace", "/tmp/workspace"]]),
    claudeAuth: {
      submitCode: async () => {
        throw Object.assign(new Error("当前没有等待授权码的 Claude 登录流程，请重新发起登录"), { code: "CLAUDE_LOGIN_NOT_PENDING" });
      },
    },
    send: (message: { status: number; body: { ok: boolean; code?: string; message?: string } }) => replies.push(message),
  } as never;
  await handleClaudeLoginSubmitCode(ctx, {
    t: "api.req", id: "blocked", method: "claudeAuth.login.submit", path: "", body: { workspaceId: "shared:workspace", code: "secret-code" },
  } as never);
  assert.equal(replies[0]?.status, 403);
  assert.equal(replies[0]?.body.code, "FORBIDDEN");

  await handleClaudeLoginSubmitCode(ctx, {
    t: "api.req", id: "not-pending", method: "claudeAuth.login.submit", path: "", body: { workspaceId: "local-client:workspace", code: "secret-code" },
  } as never);
  assert.equal(replies[1]?.status, 409);
  assert.equal(replies[1]?.body.code, "CONFLICT");
  assert.doesNotMatch(replies[1]?.body.message ?? "", /secret-code/u);
});

test("Claude 退出登录的运行中回合冲突保留 details 供前端确认停止", async () => {
  const replies: Array<{ status: number; body: { ok: boolean; code?: string; details?: Record<string, unknown> } }> = [];
  const ctx = {
    clientId: "local-client",
    workspaces: new Map([["local-client:workspace", "/tmp/workspace"]]),
    claudeAuth: {
      cancel: async () => {
        throw Object.assign(new Error("当前 Client 有 1 个 Claude 回合运行中，确认停止后才能退出登录。"), {
          code: "CONFLICT",
          details: { reason: "running_turns_confirm_required", runningCount: 1 },
        });
      },
    },
    send: (message: { status: number; body: { ok: boolean; code?: string; details?: Record<string, unknown> } }) => replies.push(message),
  } as never;
  await handleClaudeLoginCancel(ctx, {
    t: "api.req", id: "conflict", method: "claudeAuth.login.cancel", path: "", body: { workspaceId: "local-client:workspace" },
  } as never);
  assert.equal(replies[0]?.status, 409);
  assert.equal(replies[0]?.body.code, "CONFLICT");
  assert.deepEqual(replies[0]?.body.details, { reason: "running_turns_confirm_required", runningCount: 1 });
});
