import crypto from "node:crypto";
import http from "node:http";

import type { AccessMode, ExecutableToolRegistry } from "@codeflowai/shared";

import { isFatalManagedTurnTaskFailure, MANAGED_SERVICE_TOOL_ID, MANAGED_TURN_TASK_NONZERO_EXIT } from "../../orchestration/managedServiceRuntime.js";
import {
  clearPlatformToolFailureCounts,
  isNonBlockingSpecificationToolFailure,
  platformToolFailureKey,
  type HostToolExecutionResult,
  type HostToolExecutor,
} from "../threadSession.js";

export type AcpHttpMcpServer = {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
};

type PlatformToolSpec = {
  toolId: string;
  name: string;
  description: string;
  inputSchema: unknown;
};

export type AntigravityPlatformToolBridge = {
  mcpServers: AcpHttpMcpServer[];
  toolNames: string[];
  waitUntilReady: (timeoutMs: number) => Promise<void>;
  setExecutionEnabled: (enabled: boolean) => void;
  isPlatformToolName: (name: string) => boolean;
  updateExecutionContext: (input: {
    executeHostTool: HostToolExecutor;
    accessMode: AccessMode;
    onFatalError: (error: Error) => void;
  }) => void;
  dispose: () => Promise<void>;
};

export const ANTIGRAVITY_PLATFORM_MCP_SERVER_NAME = "codeflow";
const MAX_BRIDGE_BODY_BYTES = 10 * 1024 * 1024;
const PLATFORM_TOOL_FAILURE_RETRY_LIMIT = 5;

/**
 * 将本轮平台工具注册表暴露为本地 HTTP MCP server，供 Antigravity ACP 通过 mcpServers 接入。
 */
export async function createAntigravityPlatformToolBridge(opts: {
  toolRegistry: ExecutableToolRegistry | null | undefined;
  executeHostTool: HostToolExecutor | null | undefined;
  accessMode: AccessMode;
  onFatalError: (error: Error) => void;
  /** 错误提示中的引擎名称；默认 Antigravity，DSH 等 ACP 引擎复用同一桥接。 */
  engineLabel?: string;
}): Promise<AntigravityPlatformToolBridge | null> {
  const label = String(opts.engineLabel ?? "").trim() || "Antigravity";
  const specs = buildPlatformToolSpecs(opts.toolRegistry, label);
  if (!specs.length) return null;
  if (!opts.executeHostTool) {
    throw new Error(`${label} 平台工具 bridge 缺少 executeHostTool，无法注册真实平台工具。`);
  }
  const token = crypto.randomBytes(24).toString("hex");
  const bridge = new PlatformToolMcpServer({
    token,
    specs,
    executeHostTool: opts.executeHostTool,
    accessMode: opts.accessMode,
    onFatalError: opts.onFatalError,
  });
  const baseUrl = await bridge.listen();
  return {
    mcpServers: [{
      type: "http",
      name: ANTIGRAVITY_PLATFORM_MCP_SERVER_NAME,
      url: `${baseUrl}/mcp/${token}`,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    }],
    toolNames: specs.map((spec) => spec.name),
    waitUntilReady: async () => {},
    setExecutionEnabled: (enabled) => bridge.setExecutionEnabled(enabled),
    isPlatformToolName: (name) => specs.some((spec) => spec.name === name),
    updateExecutionContext: (input) => bridge.updateExecutionContext(input),
    dispose: () => bridge.close(),
  };
}

function buildPlatformToolSpecs(toolRegistry: ExecutableToolRegistry | null | undefined, engineLabel = "Antigravity"): PlatformToolSpec[] {
  if (!toolRegistry?.tools.length) return [];
  const nameByToolId = new Map<string, string>();
  const usedNames = new Set<string>();
  const sortedToolIds = [...new Set(toolRegistry.tools.map((tool) => String(tool.toolId ?? "").trim()).filter(Boolean))].sort();
  for (const toolId of sortedToolIds) {
    const base = sanitizeToolName(toolId);
    let candidate = base;
    let suffix = 2;
    while (usedNames.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(candidate);
    nameByToolId.set(toolId, candidate);
  }
  return toolRegistry.tools.map((tool) => {
    const toolId = String(tool.toolId ?? "").trim();
    const name = nameByToolId.get(toolId);
    if (!toolId || !name) throw new Error(`${engineLabel} 平台工具注册表包含无效 toolId。`);
    return {
      toolId,
      name,
      description: buildToolDescription(tool),
      inputSchema: parseToolSchema(tool.inputSchema, engineLabel),
    };
  });
}

function sanitizeToolName(toolId: string): string {
  if (toolId === MANAGED_SERVICE_TOOL_ID) return "manageBackgroundService";
  const normalized = toolId
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return normalized ? `aidt_${normalized}` : "aidt_tool";
}

function buildToolDescription(tool: ExecutableToolRegistry["tools"][number]): string {
  const lines = [
    `平台工具ID：${tool.toolId}`,
    `名称：${tool.alias || tool.name}`,
    `说明：${tool.description}`,
  ];
  const usageGuidance = String(tool.usageGuidance ?? "").trim();
  if (usageGuidance) lines.push(`使用边界：${usageGuidance}`);
  const invocationHint = String(tool.invocationHint ?? "").trim();
  if (invocationHint) lines.push(`调用提示：${invocationHint}`);
  return lines.join("\n");
}

function parseToolSchema(raw: string | null | undefined, engineLabel = "Antigravity"): unknown {
  const text = String(raw ?? "").trim();
  if (!text) return { type: "object", additionalProperties: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${engineLabel} 平台工具 inputSchema 不是合法 JSON。`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${engineLabel} 平台工具 inputSchema 必须为对象。`);
  }
  return parsed;
}

type McpRequest = { id?: unknown; method?: unknown; params?: unknown };

class PlatformToolMcpServer {
  private server: http.Server | null = null;
  private readonly failureCounts = new Map<string, number>();
  private executionEnabled = false;
  private fatal = false;
  private executeHostTool: HostToolExecutor;
  private accessMode: AccessMode;
  private onFatalError: (error: Error) => void;

  constructor(private readonly opts: {
    token: string;
    specs: readonly PlatformToolSpec[];
    executeHostTool: HostToolExecutor;
    accessMode: AccessMode;
    onFatalError: (error: Error) => void;
  }) {
    this.executeHostTool = opts.executeHostTool;
    this.accessMode = opts.accessMode;
    this.onFatalError = opts.onFatalError;
  }

  listen(): Promise<string> {
    const server = http.createServer((req, res) => { void this.handleRequest(req, res); });
    this.server = server;
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Antigravity 平台工具 MCP server 未能绑定本地端口。"));
          return;
        }
        resolve(`http://127.0.0.1:${address.port}`);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });
  }

  close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.executionEnabled = false;
    if (!server) return Promise.resolve();
    return new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      server.closeAllConnections();
    });
  }

  setExecutionEnabled(enabled: boolean): void {
    this.executionEnabled = enabled;
  }

  updateExecutionContext(input: {
    executeHostTool: HostToolExecutor;
    accessMode: AccessMode;
    onFatalError: (error: Error) => void;
  }): void {
    this.executeHostTool = input.executeHostTool;
    this.accessMode = input.accessMode;
    this.onFatalError = input.onFatalError;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST", "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, message: "method not allowed" }));
      return;
    }
    const expectedPath = `/mcp/${this.opts.token}`;
    const authorization = String(req.headers.authorization ?? "").trim();
    const pathAuthorized = String(req.url ?? "").split("?")[0] === expectedPath;
    const headerAuthorized = authorization === `Bearer ${this.opts.token}`;
    if (!pathAuthorized && !headerAuthorized) {
      writeJson(res, 401, { ok: false, message: "unauthorized" });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      writeJson(res, 400, buildJsonRpcError(null, -32700, error instanceof Error ? error.message : String(error)));
      return;
    }
    const messages = Array.isArray(body) ? body : [body];
    const responses: unknown[] = [];
    for (const item of messages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        responses.push(buildJsonRpcError(null, -32600, "Invalid Request"));
        continue;
      }
      const response = await this.handleMessage(item as McpRequest);
      if (response !== undefined) responses.push(response);
    }
    if (!responses.length) {
      res.writeHead(202, { "mcp-session-id": this.opts.token });
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      "mcp-session-id": this.opts.token,
    });
    res.end(JSON.stringify(Array.isArray(body) ? responses : responses[0]));
  }

  private async handleMessage(message: McpRequest): Promise<unknown | undefined> {
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    const id = hasId ? message.id : null;
    const method = String(message.method ?? "").trim();
    const params = message.params && typeof message.params === "object" && !Array.isArray(message.params)
      ? message.params as Record<string, unknown>
      : {};
    if (!method) return hasId ? buildJsonRpcError(id, -32600, "Invalid Request") : undefined;
    if (!hasId) return undefined;
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: String(params.protocolVersion ?? "2025-06-18"),
          capabilities: { tools: {} },
          serverInfo: { name: "codeflow-antigravity-platform-tools", version: "1.0.0" },
        },
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: this.opts.specs.map((spec) => ({
            name: spec.name,
            description: spec.description,
            inputSchema: spec.inputSchema,
          })),
        },
      };
    }
    if (method === "tools/call") {
      const result = await this.callTool(params);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: result.ok !== true,
        },
      };
    }
    return buildJsonRpcError(id, -32601, `Unsupported method: ${method}`);
  }

  private async callTool(params: Record<string, unknown>): Promise<HostToolExecutionResult> {
    if (!this.executionEnabled) {
      return { ok: false, code: "PLATFORM_TOOL_NOT_READY", message: "本轮平台工具尚未就绪。" };
    }
    if (this.fatal) {
      return { ok: false, code: "PLATFORM_TOOL_TURN_FAILED", message: "本轮已失败，停止执行后续工具。" };
    }
    const toolName = String(params.name ?? "").trim();
    const spec = this.opts.specs.find((item) => item.name === toolName);
    if (!spec) {
      return { ok: false, code: "TOOL_NOT_FOUND", message: `当前回合未注册平台工具：${toolName || "<empty>"}` };
    }
    try {
      const result = await this.executeHostTool({
        toolId: spec.toolId,
        toolInput: params.arguments,
        accessMode: this.accessMode,
      });
      if (result.ok) clearPlatformToolFailureCounts(this.failureCounts, spec.toolId);
      else this.recordFailure(spec, params.arguments, result);
      return result;
    } catch (error) {
      const result: HostToolExecutionResult = {
        ok: false,
        code: "TOOL_EXECUTION_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
      this.recordFailure(spec, params.arguments, result);
      return result;
    }
  }

  private recordFailure(
    spec: PlatformToolSpec,
    toolInput: unknown,
    result: Extract<HostToolExecutionResult, { ok: false }>,
  ): void {
    if (!this.executionEnabled || isNonBlockingSpecificationToolFailure(spec.toolId, result.code)) return;
    if (spec.toolId === MANAGED_SERVICE_TOOL_ID && result.code === MANAGED_TURN_TASK_NONZERO_EXIT) return;
    if (this.fatal) return;
    if (spec.toolId === MANAGED_SERVICE_TOOL_ID && isFatalManagedTurnTaskFailure(result.code)) {
      this.fatal = true;
      this.onFatalError(Object.assign(new Error(result.message), { code: result.code }));
      return;
    }
    if (result.code === "KNOWLEDGE_ASSET_READ_LIMIT_REACHED") {
      this.fatal = true;
      this.onFatalError(Object.assign(new Error(`平台工具 ${spec.name} 已达到本轮读取上限`), { code: "platform_tool_read_limit_reached" }));
      return;
    }
    const key = platformToolFailureKey(spec.toolId, toolInput, result);
    const count = (this.failureCounts.get(key) ?? 0) + 1;
    this.failureCounts.set(key, count);
    if (count < PLATFORM_TOOL_FAILURE_RETRY_LIMIT) return;
    this.failureCounts.delete(key);
    this.fatal = true;
    this.onFatalError(Object.assign(new Error(`平台工具 ${spec.name} 连续失败 ${count} 次：${result.message}`), {
      code: "platform_tool_failed_too_many_times",
      toolFailureCode: result.code ?? null,
    }));
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BRIDGE_BODY_BYTES) {
        reject(new Error("MCP 请求体超过大小上限"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function buildJsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
