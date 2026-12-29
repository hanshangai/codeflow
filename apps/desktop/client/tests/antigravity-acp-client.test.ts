import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AntigravityAcpClient, AcpClientClosedError } from "../src/engines/antigravity/antigravityAcpClient.js";

const FAKE_SERVER = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let sessionId = null;
let nextAgentId = 100;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === "authenticate") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  if (msg.method === "session/new") {
    sessionId = "session-fake";
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, receivedMcp: msg.params.mcpServers } });
  }
  if (msg.method === "session/set_mode" || msg.method === "session/set_config_option" || msg.method === "session/close") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { echoed: msg.method, params: msg.params } });
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } } });
    const permissionId = nextAgentId++;
    send({ jsonrpc: "2.0", id: permissionId, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "tool-1" } } });
    pendingPrompt = { id: msg.id };
    return;
  }
  if (msg.id !== undefined && pendingPrompt && !msg.method) {
    const result = msg.result;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" } } });
    send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "end_turn", permission: result } });
    pendingPrompt = null;
  }
});
let pendingPrompt = null;
`;

function createFakeCli(): { cli: { command: string; argsPrefix: string[]; label: string }; cwd: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-client-"));
  const script = path.join(root, "fake-acp-server.cjs");
  fs.writeFileSync(script, FAKE_SERVER, "utf8");
  return { cli: { command: process.execPath, argsPrefix: [script], label: "fake" }, cwd: root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("ACP client negotiates session, streams updates and answers agent permission requests", async (t) => {
  const { cli, cwd, cleanup } = createFakeCli();
  const updates: unknown[] = [];
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const client = new AntigravityAcpClient({
    cli,
    cwd,
    env: process.env,
    defaultTimeoutMs: 5_000,
    onSessionUpdate: (notification) => updates.push(notification),
    onRequest: (method, params) => {
      requests.push({ method, params });
      return { outcome: { optionId: "allow_once" } };
    },
  });
  t.after(async () => { await client.dispose(); cleanup(); });

  const initialized = await client.initialize();
  assert.equal(initialized.protocolVersion, 1);
  await client.authenticate("gemini-api-key");
  const session = await client.newSession({ cwd, mcpServers: [{ type: "http", url: "http://127.0.0.1:9999/mcp" }] });
  assert.equal(session.sessionId, "session-fake");
  assert.deepEqual(session.receivedMcp, [{ type: "http", url: "http://127.0.0.1:9999/mcp" }]);

  const result = await client.prompt("session-fake", [{ type: "text", text: "hi" }]);
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.permission, { outcome: { optionId: "allow_once" } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.method, "session/request_permission");
  assert.equal(updates.length, 2);
  assert.match(JSON.stringify(updates), /agent_message_chunk/);

  const mode = await client.setMode("session-fake", "plan");
  assert.equal((mode.params as Record<string, unknown>).modeId, "plan");
  const option = await client.setConfigOption("session-fake", "model", "gemini-4-carbon");
  assert.deepEqual((option.params as Record<string, unknown>), { sessionId: "session-fake", configId: "model", value: "gemini-4-carbon" });
  await client.closeSession("session-fake");
});

test("ACP client settles timeout and process-exit failures without hanging", async (t) => {
  const { cli: fakeCli, cwd, cleanup } = createFakeCli();
  const client = new AntigravityAcpClient({
    cli: { ...fakeCli, argsPrefix: ["-e", "setInterval(() => {}, 1000)"] },
    cwd,
    env: process.env,
    defaultTimeoutMs: 100,
  });
  const exiting = new AntigravityAcpClient({
    cli: { ...fakeCli, argsPrefix: ["-e", "process.exit(2)"] },
    cwd,
    env: process.env,
    defaultTimeoutMs: 5_000,
  });
  t.after(async () => { await client.dispose(); await exiting.dispose(); cleanup(); });
  await assert.rejects(
    () => client.initialize(),
    (error: unknown) => error instanceof AcpClientClosedError && error.code === "ACP_REQUEST_TIMEOUT",
  );
  await assert.rejects(
    () => exiting.initialize(),
    (error: unknown) => error instanceof AcpClientClosedError && error.code === "ACP_PROCESS_EXITED",
  );
});

test("ACP client rejects invalid JSON, terminates the child and dispose settles", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-invalid-json-"));
  const script = path.join(root, "invalid-json.cjs");
  fs.writeFileSync(script, `
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", () => {
  process.stdout.write("not-json\\n");
  setInterval(() => {}, 1000);
});
`, "utf8");
  const client = new AntigravityAcpClient({
    cli: { command: process.execPath, argsPrefix: [script], label: "invalid-json" },
    cwd: root,
    env: process.env,
    defaultTimeoutMs: 5_000,
  });
  t.after(async () => { await client.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  await assert.rejects(
    () => client.request("probe", {}),
    (error: unknown) => error instanceof AcpClientClosedError && error.code === "ACP_PROTOCOL_INVALID",
  );
  const exit = await Promise.race([
    client.dispose(),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
  ]);
  assert.notEqual(exit, null);
});

test("ACP client rejects malformed response envelopes and settles dispose", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-invalid-response-"));
  const script = path.join(root, "invalid-response.cjs");
  fs.writeFileSync(script, `
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id }) + "\\n");
  setInterval(() => {}, 1000);
});
`, "utf8");
  const client = new AntigravityAcpClient({
    cli: { command: process.execPath, argsPrefix: [script], label: "invalid-response" },
    cwd: root,
    env: process.env,
    defaultTimeoutMs: 5_000,
  });
  t.after(async () => { await client.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  await assert.rejects(
    () => client.request("probe", {}),
    (error: unknown) => error instanceof AcpClientClosedError && error.code === "ACP_PROTOCOL_INVALID",
  );
  const exit = await Promise.race([
    client.dispose(),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
  ]);
  assert.notEqual(exit, null);
});

test("ACP client ignores agent replies after the process exits without unhandled rejections", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-exit-reply-"));
  const script = path.join(root, "exit-after-request.cjs");
  fs.writeFileSync(script, `
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "probe") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: {} }) + "\\n", () => process.exit(1));
  }
});
`, "utf8");
  let releaseHandler: (() => void) | null = null;
  const handlerGate = new Promise<void>((resolve) => { releaseHandler = resolve; });
  const client = new AntigravityAcpClient({
    cli: { command: process.execPath, argsPrefix: [script], label: "exit-after-request" },
    cwd: root,
    env: process.env,
    defaultTimeoutMs: 5_000,
    onRequest: async () => { await handlerGate; return { outcome: { optionId: "allow_once" } }; },
  });
  t.after(async () => { await client.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const pending = client.request("probe", {});
  await client.waitForExit();
  await assert.rejects(pending, (error: unknown) => error instanceof AcpClientClosedError && error.code === "ACP_PROCESS_EXITED");
  releaseHandler?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
});
