import test from "node:test";
import assert from "node:assert/strict";

import { createAntigravityPlatformToolBridge } from "../src/engines/antigravity/antigravityPlatformTools.js";

function rpc(url: string, body: unknown, token?: string) {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("Antigravity platform tool bridge exposes tools over local HTTP MCP", async (t) => {
  const calls: unknown[] = [];
  const bridge = await createAntigravityPlatformToolBridge({
    toolRegistry: {
      tools: [{
        toolsetId: "ts" as any,
        toolsetName: "knowledge",
        toolId: "knowledge.spec.read" as any,
        name: "read spec",
        description: "read spec",
        runtime: "host" as any,
        code: "",
        inputSchema: JSON.stringify({ type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
        permissions: { requiresWrite: false },
      }],
    },
    executeHostTool: async (input) => {
      calls.push(input);
      return { ok: true, output: { content: "spec" } };
    },
    accessMode: "current",
    onFatalError: () => assert.fail("unexpected fatal error"),
  });
  assert.ok(bridge);
  t.after(async () => { await bridge.dispose(); });
  const server = bridge.mcpServers[0]!;
  assert.equal(server.type, "http");
  assert.equal(server.name, "codeflow");
  assert.equal(server.headers[0]?.name, "Authorization");
  const authToken = server.headers[0]!.value.replace(/^Bearer /u, "");
  bridge.setExecutionEnabled(true);

  const initialize = await rpc(server.url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(initialize.status, 200);
  assert.equal((await initialize.json() as any).result.serverInfo.name, "codeflow-antigravity-platform-tools");

  const listed = await rpc(server.url, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const tools = (await listed.json() as any).result.tools;
  assert.equal(tools.length, 1);
  assert.match(tools[0].name, /^aidt_knowledge_spec_read$/u);

  const called = await rpc(server.url, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: tools[0].name, arguments: { path: "a.md" } },
  });
  const payload = await called.json() as any;
  assert.equal(payload.result.isError, false);
  assert.deepEqual(JSON.parse(payload.result.content[0].text), { ok: true, output: { content: "spec" } });
  assert.deepEqual(calls, [{ toolId: "knowledge.spec.read", toolInput: { path: "a.md" }, accessMode: "current" }]);

  const unauthorized = await fetch(server.url.replace(/\/mcp\/.*$/u, "/mcp/wrong-token"), {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
  });
  assert.equal(unauthorized.status, 401);
  assert.ok(authToken.length > 16);
  await bridge.dispose();
});
