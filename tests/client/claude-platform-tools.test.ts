import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import type { ExecutableToolRegistry } from "../../packages/shared/src/index.ts";
import { ToolRuntimeService } from "../../apps/desktop/client/src/orchestration/toolRuntimeService.ts";
import { openClientDb } from "../../apps/desktop/client/src/db/clientDb.ts";
import { logger } from "../../apps/desktop/client/src/logger.ts";
import {
  buildClaudePlatformToolNameByToolId,
  buildClaudePlatformToolSpecs,
  CLAUDE_PLATFORM_MCP_SERVER_NAME,
  createClaudePlatformToolBridge,
  isClaudePlatformToolName,
} from "../../apps/desktop/client/src/engines/claude/claudePlatformTools.ts";

function createToolRegistry(): ExecutableToolRegistry {
  return {
    tools: [{
      toolsetId: "__runtime_submit__" as any,
      toolsetName: "内建编排提交",
      toolId: "runtime.submitNodeResult" as any,
      name: "提交节点结果",
      alias: null,
      description: "提交节点结果",
      runtime: "builtin",
      usageGuidance: "只能在节点结果完整后调用",
      invocationHint: "{\"answer\":{}}",
      code: "",
      inputSchema: "{\"type\":\"object\",\"properties\":{\"answer\":{\"type\":\"object\"}}}",
      outputSchema: "{\"type\":\"object\"}",
      timeoutMs: null,
      workingDirectory: null,
      permissions: { requiresWrite: false },
      envPolicy: null,
      required: true,
    }, {
      toolsetId: "__runtime_collision__" as any,
      toolsetName: "冲突",
      toolId: "runtime.submitNodeResult!" as any,
      name: "冲突提交",
      alias: null,
      description: "冲突提交",
      runtime: "builtin",
      usageGuidance: null,
      invocationHint: null,
      code: "",
      inputSchema: null,
      outputSchema: null,
      timeoutMs: null,
      workingDirectory: null,
      permissions: { requiresWrite: false },
      envPolicy: null,
      required: false,
    }],
  };
}

test("buildClaudePlatformToolNameByToolId emits stable provider-safe names", () => {
  const names = buildClaudePlatformToolNameByToolId(createToolRegistry());

  assert.equal(names.get("runtime.submitNodeResult"), "aidt_runtime_submitNodeResult");
  assert.equal(names.get("runtime.submitNodeResult!"), "aidt_runtime_submitNodeResult_2");
  assert.match(names.get("runtime.submitNodeResult") ?? "", /^[a-zA-Z0-9_-]+$/);
});

test("buildClaudePlatformToolSpecs preserves platform id inside tool description", () => {
  const specs = buildClaudePlatformToolSpecs(createToolRegistry());

  assert.equal(specs.length, 2);
  assert.equal(specs[0]?.toolId, "runtime.submitNodeResult");
  assert.equal(specs[0]?.name, "aidt_runtime_submitNodeResult");
  assert.match(specs[0]?.description ?? "", /平台工具ID：runtime\.submitNodeResult/);
  assert.deepEqual(specs[0]?.inputSchema, {
    type: "object",
    properties: {
      answer: { type: "object" },
    },
  });
});

test("buildClaudePlatformToolSpecs rejects invalid input schema", () => {
  const registry = createToolRegistry();
  registry.tools[0]!.inputSchema = "{bad-json";

  assert.throws(
    () => buildClaudePlatformToolSpecs(registry),
    /Claude 平台工具 inputSchema 不是合法 JSON/,
  );
});

test("isClaudePlatformToolName accepts raw and Claude MCP-prefixed tool names", () => {
  const toolNames = ["aidt_runtime_submitNodeResult"];

  assert.equal(isClaudePlatformToolName("aidt_runtime_submitNodeResult", toolNames), true);
  assert.equal(isClaudePlatformToolName(`mcp__${CLAUDE_PLATFORM_MCP_SERVER_NAME}__aidt_runtime_submitNodeResult`, toolNames), true);
  assert.equal(isClaudePlatformToolName("Bash", toolNames), false);
});

test("Claude 进程管理使用独立 MCP 名称并转发原平台工具 ID", async () => {
  const registry = createToolRegistry();
  registry.tools.push({ ...registry.tools[0]!, toolId: "runtime.manageBackgroundService" as any });
  const calls: unknown[] = [];
  const bridge = await createClaudePlatformToolBridge({
    toolRegistry: registry,
    accessMode: "current",
    executeHostTool: async (input) => {
      calls.push(input);
      return { ok: true };
    },
    onFatalError(error) { throw error; },
  });
  assert.ok(bridge);
  try {
    assert.equal(bridge.isPlatformToolName("mcp__codeflow__manageBackgroundService"), true);
    assert.equal(bridge.isPlatformToolName("mcp__codeflow__aidt_runtime_submitNodeResult"), false);
    assert.equal(bridge.isPlatformToolName("mcp__aidt_runtime__aidt_runtime_submitNodeResult"), true);
    const config = JSON.parse(fs.readFileSync(bridge.mcpConfigPath, "utf8"));
    assert.equal(config.mcpServers.codeflow.timeout, 24 * 60 * 60_000);
    assert.equal(config.mcpServers.aidt_runtime.timeout, undefined);
    const processEnv = config.mcpServers.codeflow.env;
    const legacyEnv = config.mcpServers.aidt_runtime.env;
    const readNames = (filename: string) => JSON.parse(fs.readFileSync(filename, "utf8")).tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(readNames(processEnv.CODEFLOWAI_PLATFORM_TOOLS_REGISTRY_PATH), ["manageBackgroundService"]);
    assert.deepEqual(readNames(legacyEnv.CODEFLOWAI_PLATFORM_TOOLS_REGISTRY_PATH), ["aidt_runtime_submitNodeResult", "aidt_runtime_submitNodeResult_2"]);

    const legacyReady = await fetch(`${legacyEnv.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_URL}/ready`, {
      method: "POST", headers: { authorization: `Bearer ${legacyEnv.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_TOKEN}` },
    });
    assert.equal(legacyReady.ok, true);
    await assert.rejects(bridge.waitUntilReady(20), /初始化确认超时/);
    const processReady = await fetch(`${processEnv.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_URL}/ready`, {
      method: "POST", headers: { authorization: `Bearer ${processEnv.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_TOKEN}` },
    });
    assert.equal(processReady.ok, true);
    await bridge.waitUntilReady(1_000);

    const headers = { authorization: `Bearer ${processEnv.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_TOKEN}`, "content-type": "application/json" };
    bridge.setExecutionEnabled(true);
    const response = await fetch(`${processEnv.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_URL}/call`, {
      method: "POST", headers,
      body: JSON.stringify({ name: "manageBackgroundService", arguments: { action: "status" } }),
    });
    assert.equal(response.ok, true);
    assert.deepEqual(await response.json(), { ok: true });
    const wrongServer = await fetch(`${processEnv.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_URL}/call`, {
      method: "POST", headers, body: JSON.stringify({ name: "aidt_runtime_submitNodeResult" }),
    });
    assert.equal((await wrongServer.json()).code, "TOOL_NOT_FOUND");
    assert.deepEqual(calls, [{ toolId: "runtime.manageBackgroundService", toolInput: { action: "status" }, accessMode: "current" }]);
  } finally {
    await bridge.dispose();
  }
});

for (const ending of ["failure", "cancel", "stopping", "nonzero"] as const) test("Claude 有限任务交付结果后处理 " + ending, { timeout: 5000 }, async () => {
  const registry = createToolRegistry();
  registry.tools = [{ ...registry.tools[0]!, toolId: "runtime.manageBackgroundService" as any }];
  const fatalErrors: Error[] = [];
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const cancelStarted = Promise.withResolvers<void>();
  const cancelFinished = Promise.withResolvers<void>();
  const fatal = Promise.withResolvers<Error>();
  let nonzeroCalls = 0;
  const bridge = await createClaudePlatformToolBridge({
    toolRegistry: registry,
    accessMode: "current",
    monitorManagedTasks: true,
    executeHostTool: async ({ toolInput }) => {
      if ((toolInput as { serviceId: string }).serviceId === "nonzero") {
        nonzeroCalls++;
        return nonzeroCalls <= 5
          ? { ok: false, code: "MANAGED_TURN_TASK_NONZERO_EXIT", message: "后台任务退出码 7", output: { exitCode: 7, logFile: "build.log" } }
          : { ok: true, output: { status: "exited", exitCode: 0 } };
      }
      if ((toolInput as { serviceId: string }).serviceId === "failed") {
        return { ok: false, code: "MANAGED_TURN_TASK_FAILED", message: "后台任务收尾失败" };
      }
      if ((toolInput as { serviceId: string }).serviceId === "cancelled") {
        cancelStarted.resolve();
        await cancelFinished.promise;
        return { ok: false, code: "MANAGED_TURN_TASK_FAILED", message: "后台任务已停止" };
      }
      started.resolve();
      await finished.promise;
      return { ok: true, output: { status: "exited", exitCode: 0 } };
    },
    onFatalError(error) { fatalErrors.push(error); fatal.resolve(error); },
  });
  assert.ok(bridge);
  const config = JSON.parse(fs.readFileSync(bridge.mcpConfigPath, "utf8")).mcpServers.codeflow;
  const child = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ["pipe", "pipe", "pipe"] });
  const rl = readline.createInterface({ input: child.stdout });
  const responses: any[] = [];
  rl.on("line", line => responses.push(JSON.parse(line)));
  /** 同一客户端发出 MCP 请求，退出结果返回后即可继续发送下一项。 */
  const send = (id: number, method: string, params: object) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  };
  try {
    send(1, "initialize", { protocolVersion: "2025-06-18" });
    await waitForResponses(responses, 1);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    await bridge.waitUntilReady(3_000);
    bridge.setExecutionEnabled(true);
    send(2, "tools/call", { name: "manageBackgroundService", arguments: { serviceId: "build" } });
    await started.promise;
    assert.equal(responses.length, 1);
    send(20, "tools/call", { name: "manageBackgroundService", arguments: { serviceId: "parallel" } });
    await waitForResponses(responses, 2);
    assert.equal(responses[1].id, 20);
    assert.equal(JSON.parse(responses[1].result.content[0].text).code, "MANAGED_TASK_RESULT_PENDING");
    responses.splice(1, 1);
    finished.resolve();
    await waitForResponses(responses, 2);
    assert.deepEqual(JSON.parse(responses[1].result.content[0].text), { ok: true, output: { status: "exited", exitCode: 0 } });
    if (ending === "failure") {
      send(3, "tools/call", { name: "manageBackgroundService", arguments: { serviceId: "failed" } });
      await waitForResponses(responses, 3);
      assert.equal(responses[2].result.isError, true);
      assert.equal((fatalErrors[0] as Error & { code: string }).code, "MANAGED_TURN_TASK_FAILED");
    } else if (ending === "nonzero") {
      for (let id = 3; id <= 8; id++) {
        send(id, "tools/call", { name: "manageBackgroundService", arguments: { serviceId: "nonzero" } });
        await waitForResponses(responses, id);
        const result = JSON.parse(responses[id - 1].result.content[0].text);
        assert.equal(responses[id - 1].result.isError, id < 8);
        if (id < 8) {
          assert.equal(result.code, "MANAGED_TURN_TASK_NONZERO_EXIT");
          assert.deepEqual(result.output, { exitCode: 7, logFile: "build.log" });
        } else {
          assert.equal(result.ok, true);
        }
      }
    } else if (ending === "cancel") {
      send(3, "tools/call", { name: "manageBackgroundService", arguments: { serviceId: "cancelled" } });
      await cancelStarted.promise;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } }) + "\n");
      const error = await fatal.promise;
      assert.equal((error as Error & { code: string }).code, "MANAGED_TASK_RESULT_UNDELIVERED");
      assert.equal(responses.length, 2);
    } else {
      send(3, "tools/call", { name: "manageBackgroundService", arguments: { serviceId: "cancelled" } });
      await cancelStarted.promise;
      bridge.setExecutionEnabled(false);
      cancelFinished.resolve();
      await waitForResponses(responses, 3);
      assert.equal(responses[2].result.isError, true);
    }
    assert.equal(fatalErrors.length, ending === "failure" || ending === "cancel" ? 1 : 0);
  } finally {
    finished.resolve();
    cancelFinished.resolve();
    rl.close();
    child.kill();
    await bridge.dispose();
  }
});

test("Claude platform MCP server forwards tool calls to executeHostTool bridge", async () => {
  const calls: unknown[] = [];
  const bridge = await createClaudePlatformToolBridge({
    toolRegistry: createToolRegistry(),
    accessMode: "current",
    executeHostTool: async (input) => {
      calls.push(input);
      return {
        ok: true,
        output: { accepted: true },
      };
    },
    onFatalError(error) {
      throw error;
    },
  });
  assert.ok(bridge);
  const config = JSON.parse(fs.readFileSync(bridge.mcpConfigPath, "utf8"));
  const serverConfig = config.mcpServers[CLAUDE_PLATFORM_MCP_SERVER_NAME];
  const child = spawn(serverConfig.command, serverConfig.args, {
    env: {
      ...process.env,
      ...serverConfig.env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const responses: any[] = [];
  rl.on("line", (line) => {
    responses.push(JSON.parse(line));
  });

  try {
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    }) + "\n");
    await waitForResponses(responses, 1);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    await bridge.waitUntilReady(3_000);
    bridge.setExecutionEnabled(true);
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    }) + "\n");
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "aidt_runtime_submitNodeResult",
        arguments: { answer: { mode: "text", text: "ok" } },
      },
    }) + "\n");

    await waitForResponses(responses, 3);
    assert.equal(responses[0]?.result?.capabilities?.tools != null, true);
    assert.equal(responses[1]?.result?.tools?.[0]?.name, "aidt_runtime_submitNodeResult");
    assert.deepEqual(JSON.parse(responses[2]?.result?.content?.[0]?.text), {
      ok: true,
      output: { accepted: true },
    });
    assert.deepEqual(calls, [{
      toolId: "runtime.submitNodeResult",
      toolInput: { answer: { mode: "text", text: "ok" } },
      accessMode: "current",
    }]);
  } finally {
    rl.close();
    child.kill();
    await bridge.dispose();
  }
});

test("Claude platform bridge trips after five consecutive tool failures", async () => {
  const fatalErrors: Error[] = [];
  const bridge = await createClaudePlatformToolBridge({
    toolRegistry: createToolRegistry(),
    accessMode: "current",
    executeHostTool: async () => ({
      ok: false,
      message: "bad input",
      code: "VALIDATION_FAILED",
    }),
    onFatalError(error) {
      fatalErrors.push(error);
    },
  });
  assert.ok(bridge);
  bridge.setExecutionEnabled(true);

  const config = JSON.parse(fs.readFileSync(bridge.mcpConfigPath, "utf8"));
  const serverConfig = config.mcpServers[CLAUDE_PLATFORM_MCP_SERVER_NAME];
  const bridgeUrl = String(serverConfig.env.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_URL);
  const token = String(serverConfig.env.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_TOKEN);

  try {
    for (let index = 1; index <= 4; index += 1) {
      const response = await fetch(`${bridgeUrl}/call`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: "aidt_runtime_submitNodeResult",
          arguments: {},
        }),
      });
      const payload = await response.json();
      assert.equal(payload.ok, false);
      assert.equal(fatalErrors.length, 0);
    }

    const response = await fetch(`${bridgeUrl}/call`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        name: "aidt_runtime_submitNodeResult",
        arguments: {},
      }),
    });
    const payload = await response.json();
    assert.equal(payload.ok, false);
    assert.equal(fatalErrors.length, 1);
    assert.match(fatalErrors[0]?.message ?? "", /连续失败 5 次/);
  } finally {
    await bridge.dispose();
  }
});
test("Claude platform bridge resets failure count when the failed call changes", async () => {
  const fatalErrors: Error[] = [];
  const bridge = await createClaudePlatformToolBridge({
    toolRegistry: createToolRegistry(),
    accessMode: "current",
    executeHostTool: async () => ({
      ok: false,
      message: "bad input",
      code: "VALIDATION_FAILED",
    }),
    onFatalError(error) {
      fatalErrors.push(error);
    },
  });
  assert.ok(bridge);
  bridge.setExecutionEnabled(true);

  const config = JSON.parse(fs.readFileSync(bridge.mcpConfigPath, "utf8"));
  const serverConfig = config.mcpServers[CLAUDE_PLATFORM_MCP_SERVER_NAME];
  const bridgeUrl = String(serverConfig.env.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_URL);
  const token = String(serverConfig.env.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_TOKEN);

  const call = async (argumentsValue: unknown) => {
    const response = await fetch(`${bridgeUrl}/call`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: "aidt_runtime_submitNodeResult", arguments: argumentsValue }),
    });
    return response.json();
  };

  try {
    for (let index = 1; index <= 4; index += 1) await call({ value: "first" });
    await call({ value: "second" });
    assert.equal(fatalErrors.length, 0);
    for (let index = 1; index <= 4; index += 1) await call({ value: "second" });
    assert.equal(fatalErrors.length, 1);
  } finally {
    await bridge.dispose();
  }
});

function waitForResponses(responses: unknown[], count: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (responses.length >= count) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - startedAt > 3_000) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for ${count} MCP responses, got ${responses.length}`));
      }
    }, 25);
  });
}
