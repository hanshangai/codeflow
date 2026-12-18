#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const readline = require("node:readline");

const registryPath = String(process.env.CODEFLOWAI_PLATFORM_TOOLS_REGISTRY_PATH || "").trim();
const bridgeUrl = String(process.env.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_URL || "").trim();
const bridgeToken = String(process.env.CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_TOKEN || "").trim();
const monitorManagedTasks = process.env.CODEFLOWAI_MCP_MONITOR_MANAGED_TASKS === "1";

const state = {
  tools: [],
  calls: new Map(),
  pendingManagedEnsure: false,
};

main();

/** 启动最小 MCP stdio server，向 Claude 暴露本轮平台工具。 */
function main() {
  state.tools = loadTools();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    void handleLine(line);
  });
}

/** 读取父进程写入的临时平台工具注册表。 */
function loadTools() {
  if (!registryPath) throw new Error("CODEFLOWAI_PLATFORM_TOOLS_REGISTRY_PATH is required");
  if (!bridgeUrl) throw new Error("CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_URL is required");
  if (!bridgeToken) throw new Error("CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_TOKEN is required");

  const parsed = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const tools = Array.isArray(parsed && parsed.tools) ? parsed.tools : [];
  return tools.map((tool) => ({
    name: String(tool.name || "").trim(),
    description: String(tool.description || "").trim(),
    inputSchema: tool.inputSchema || { type: "object", additionalProperties: true },
  })).filter((tool) => tool.name);
}

/** 处理 MCP JSON-RPC 单行请求。 */
async function handleLine(line) {
  const text = String(line || "").trim();
  if (!text) return;

  let message;
  try {
    message = JSON.parse(text);
  } catch (error) {
    writeResponse(null, null, buildJsonRpcError(-32700, errorMessage(error)));
    return;
  }

  const id = Object.prototype.hasOwnProperty.call(message, "id") ? message.id : undefined;
  const method = String(message.method || "").trim();
  if (id === undefined) {
    if (method === "notifications/initialized") {
      const response = await fetch(`${bridgeUrl}/ready`, { method: "POST", headers: { authorization: `Bearer ${bridgeToken}` } });
      if (!response.ok) throw new Error(`MCP bridge readiness rejected: HTTP ${response.status}`);
    } else if (method === "notifications/cancelled") {
      state.calls.get(message.params?.requestId)?.abort();
    }
    return;
  }

  try {
    if (method === "initialize") {
      writeResponse(id, {
        protocolVersion: String((message.params && message.params.protocolVersion) || "2025-06-18"),
        capabilities: { tools: {} },
        serverInfo: { name: "codeflowai-platform-tools", version: "1.0.0" },
      });
      return;
    }

    if (method === "tools/list") {
      writeResponse(id, {
        tools: state.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
      return;
    }

    if (method === "tools/call") {
      const args = message.params?.arguments;
      const ensure = monitorManagedTasks && String(args?.action ?? "ensure").trim().toLowerCase() === "ensure";
      if (ensure && state.pendingManagedEnsure) {
        writeResponse(id, buildToolCallResult({ ok: false, code: "MANAGED_TASK_RESULT_PENDING",
          message: "请先等待上一项托管任务返回结果，再启动下一项。" }));
        return;
      }
      const finiteTask = ensure && args?.ready == null;
      const controller = new AbortController();
      state.calls.set(id, controller);
      if (finiteTask) state.pendingManagedEnsure = true;
      try {
        const result = await callBridge(message.params || {}, controller.signal);
        if (controller.signal.aborted) return;
        if (finiteTask) await writeManagedTaskResult(id, result);
        else writeResponse(id, result);
      } finally {
        state.calls.delete(id);
      }
      return;
    }

    writeResponse(id, null, buildJsonRpcError(-32601, `Unsupported method: ${method}`));
  } catch (error) {
    writeResponse(id, null, buildJsonRpcError(-32000, errorMessage(error)));
  }
}

/** 通过父进程本地 bridge 执行真实 host-managed tool。 */
async function callBridge(params, signal) {
  const name = String(params.name || "").trim();
  if (!name) {
    return buildToolCallResult({
      ok: false,
      code: "BAD_REQUEST",
      message: "tools/call missing params.name",
    });
  }

  let response;
  try {
    response = await requestBridgeTool(name, params.arguments || {}, signal);
  } catch (error) {
    return buildToolCallResult({
      ok: false,
      code: "BRIDGE_UNAVAILABLE",
      message: errorMessage(error),
    });
  }

  let payload;
  try {
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    payload = {
      ok: false,
      code: "BAD_BRIDGE_RESPONSE",
      message: errorMessage(error),
    };
  }

  if (response.statusCode !== 200 && payload && typeof payload === "object") {
    payload.ok = false;
    payload.code = payload.code || `HTTP_${response.statusCode}`;
  }
  return buildToolCallResult(payload);
}

/** 托管任务由 Client 管理退出，桥接等待真实结果并保留连接错误。 */
function requestBridgeTool(name, args, signal) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ name, arguments: args });
    const request = http.request(`${bridgeUrl}/call`, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        authorization: `Bearer ${bridgeToken}`,
      },
    }, resolve);
    request.once("error", reject);
    request.end(body);
  });
}

/** 将平台工具执行结果转换为 MCP tools/call 返回。 */
function buildToolCallResult(result) {
  const normalized = result && typeof result === "object"
    ? result
    : { ok: false, code: "BAD_RESULT", message: "Invalid bridge result" };
  return {
    content: [{
      type: "text",
      text: JSON.stringify(normalized, null, 2),
    }],
    isError: normalized.ok !== true,
  };
}

/** 有限任务的并发门禁在该响应实际写入 stdout 后解除。 */
function writeManagedTaskResult(id, result) {
  return new Promise((resolve, reject) => {
    writeResponse(id, result, undefined, error => {
      if (error) reject(error);
      else { state.pendingManagedEnsure = false; resolve(); }
    });
  });
}

/** 写出一条 MCP 响应，调用方可等待 stdout 完成该次写入。 */
function writeResponse(id, result, error, onWritten) {
  const payload = {
    jsonrpc: "2.0",
    id,
    ...(error ? { error } : { result }),
  };
  process.stdout.write(`${JSON.stringify(payload)}\n`, onWritten);
}

function buildJsonRpcError(code, message) {
  return { code, message };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
