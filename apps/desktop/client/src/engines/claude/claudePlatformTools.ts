import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AccessMode, ExecutableToolRegistry } from "@codeflowai/shared";

import { isFatalManagedTurnTaskFailure, MANAGED_SERVICE_TOOL_ID, MANAGED_TURN_TASK_NONZERO_EXIT } from "../../orchestration/managedServiceRuntime.js";
import { clearPlatformToolFailureCounts, isNonBlockingSpecificationToolFailure, platformToolFailureKey, type HostToolExecutionResult, type HostToolExecutor } from "../threadSession.js";

export const CLAUDE_PLATFORM_MCP_SERVER_NAME = "aidt_runtime";
const MANAGED_SERVICE_MCP_SERVER_NAME = "codeflow";
export const MANAGED_SERVICE_MCP_TOOL_NAME = "manageBackgroundService";
const MANAGED_SERVICE_MCP_TOOL_TIMEOUT_MS = 24 * 60 * 60_000;

type ClaudePlatformToolSpec = {
  toolId: string;
  name: string;
  description: string;
  inputSchema: unknown;
};

export type ClaudePlatformToolBridge = {
  mcpConfigPath: string;
  mcpServers: Record<string, unknown>;
  toolNames: string[];
  toolNamesByServer: ReadonlyMap<string, readonly string[]>;
  waitUntilReady: (timeoutMs: number) => Promise<void>;
  setExecutionEnabled: (enabled: boolean) => void;
  isPlatformToolName: (name: string) => boolean;
  /** 更新长驻 Claude session 当前回合使用的 host tool 执行上下文。 */
  updateExecutionContext: (input: {
    executeHostTool: HostToolExecutor;
    accessMode: AccessMode;
    onFatalError: (error: Error) => void;
  }) => void;
  dispose: () => Promise<void>;
};

type BridgeRequestBody = {
  name?: unknown;
  arguments?: unknown;
};

const CLAUDE_PLATFORM_TOOL_NAME_FALLBACK = "aidt_tool";
const MAX_BRIDGE_BODY_BYTES = 10 * 1024 * 1024;
const PLATFORM_TOOL_FAILURE_RETRY_LIMIT = 5;

/**
 * 将平台工具注册表转成 Claude MCP 可暴露的工具定义。
 */
export function buildClaudePlatformToolSpecs(
  toolRegistry: ExecutableToolRegistry | null | undefined,
): ClaudePlatformToolSpec[] {
  if (!toolRegistry?.tools.length) return [];
  const toolNameByToolId = buildClaudePlatformToolNameByToolId(toolRegistry);
  return toolRegistry.tools.map((tool) => {
    const toolId = String(tool.toolId ?? "").trim();
    return {
      toolId,
      name: toolNameByToolId.get(toolId) ?? CLAUDE_PLATFORM_TOOL_NAME_FALLBACK,
      description: buildClaudePlatformToolDescription(tool),
      inputSchema: parseToolSchema(tool.inputSchema),
    };
  });
}

/**
 * 为 Claude MCP 生成稳定且 provider-safe 的工具名映射。
 */
export function buildClaudePlatformToolNameByToolId(
  toolRegistry: ExecutableToolRegistry | null | undefined,
): Map<string, string> {
  const result = new Map<string, string>();
  if (!toolRegistry?.tools.length) return result;

  const usedNames = new Set<string>();
  const toolIds = Array.from(
    new Set(
      toolRegistry.tools
        .map((tool) => String(tool.toolId ?? "").trim())
        .filter(Boolean),
    ),
  ).sort();

  for (const toolId of toolIds) {
    const baseName = sanitizeClaudePlatformToolName(toolId);
    let candidate = baseName;
    let suffix = 2;
    while (usedNames.has(candidate)) {
      candidate = `${baseName}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(candidate);
    result.set(toolId, candidate);
  }
  return result;
}

/**
 * 按 MCP 服务器注册工具，共用本轮的执行 bridge。
 */
export async function createClaudePlatformToolBridge(opts: {
  toolRegistry: ExecutableToolRegistry | null | undefined;
  executeHostTool: HostToolExecutor | null | undefined;
  accessMode: AccessMode;
  onFatalError: (error: Error) => void;
  monitorManagedTasks?: boolean;
}): Promise<ClaudePlatformToolBridge | null> {
  const toolSpecs = buildClaudePlatformToolSpecs(opts.toolRegistry);
  if (!toolSpecs.length) return null;
  if (!opts.executeHostTool) {
    throw new Error("Claude 平台工具 bridge 缺少 executeHostTool，无法注册真实平台工具。");
  }

  const scriptPath = resolveClaudePlatformToolMcpServerScriptPath();
  const specsByServer = new Map<string, ClaudePlatformToolSpec[]>();
  for (const spec of toolSpecs) {
    const serverName = getClaudePlatformMcpServerName(spec.name);
    const specs = specsByServer.get(serverName) ?? [];
    specs.push(spec);
    specsByServer.set(serverName, specs);
  }
  const servers = Array.from(specsByServer, ([name, specs]) => ({
    name, specs, token: crypto.randomBytes(24).toString("hex"),
  }));
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "codeflowai-claude-platform-tools-"));
  const configPath = path.join(tmpDir, "mcp.json");
  const bridge = new PlatformToolHttpBridge({
    specsByToken: new Map(servers.map(({ token, specs }) => [token, specs])),
    executeHostTool: opts.executeHostTool,
    accessMode: opts.accessMode,
    onFatalError: opts.onFatalError,
    monitorManagedTasks: opts.monitorManagedTasks,
  });
  const mcpServers: Record<string, unknown> = {};

  try {
    const bridgeUrl = await bridge.listen();
    for (const { name, specs, token } of servers) {
      const registryPath = path.join(tmpDir, `${name}-registry.json`);
      mcpServers[name] = {
        command: process.execPath,
        args: [scriptPath],
        ...(name === MANAGED_SERVICE_MCP_SERVER_NAME ? { timeout: MANAGED_SERVICE_MCP_TOOL_TIMEOUT_MS } : {}),
        env: {
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
          ...(opts.monitorManagedTasks && name === MANAGED_SERVICE_MCP_SERVER_NAME ? { CODEFLOWAI_MCP_MONITOR_MANAGED_TASKS: "1" } : {}),
          CODEFLOWAI_PLATFORM_TOOLS_REGISTRY_PATH: registryPath,
          CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_URL: bridgeUrl,
          CODEFLOWAI_PLATFORM_TOOLS_BRIDGE_TOKEN: token,
        },
      };
      await fsp.writeFile(registryPath, JSON.stringify({ tools: specs }, null, 2), "utf8");
    }
    await fsp.writeFile(configPath, JSON.stringify({
      mcpServers,
    }, null, 2), "utf8");
  } catch (error) {
    const cleanupErrors: string[] = [];
    try {
      await bridge.close();
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError instanceof Error ? cleanupError.message : String(cleanupError));
    }
    try {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError instanceof Error ? cleanupError.message : String(cleanupError));
    }
    if (cleanupErrors.length && error instanceof Error) {
      (error as Error & { cleanupErrors?: string[] }).cleanupErrors = cleanupErrors;
    }
    throw error;
  }

  const toolNames = toolSpecs.map((tool) => tool.name);
  return {
    mcpConfigPath: configPath,
    mcpServers,
    toolNames,
    toolNamesByServer: new Map(servers.map(({ name, specs }) => [name, specs.map(spec => spec.name)])),
    waitUntilReady: (timeoutMs) => bridge.waitUntilReady(timeoutMs),
    setExecutionEnabled: (enabled) => bridge.setExecutionEnabled(enabled),
    isPlatformToolName: (name: string) => isClaudePlatformToolName(name, toolNames),
    updateExecutionContext: (input) => {
      bridge.updateExecutionContext(input);
    },
    dispose: async () => {
      await bridge.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

/**
 * 判断 Claude control_request 中的工具名是否属于本轮平台工具。
 */
export function isClaudePlatformToolName(name: string, toolNames: Iterable<string>): boolean {
  const normalized = normalizeToolName(name);
  if (!normalized) return false;
  for (const toolName of toolNames) {
    const safeName = normalizeToolName(toolName);
    if (!safeName) continue;
    if (normalized === safeName) return true;
    if (normalized === `mcp__${getClaudePlatformMcpServerName(safeName)}__${safeName}`) return true;
  }
  return false;
}

class PlatformToolHttpBridge {
  private server: http.Server | null = null;
  private readonly pendingTokens: Set<string>;
  private readonly failureCounts = new Map<string, number>();
  private fatal = false;
  private executionEnabled = false;
  private readyResolve!: () => void;
  private readonly readyPromise = new Promise<void>(resolve => { this.readyResolve = resolve; });

  constructor(
    private readonly opts: {
      specsByToken: ReadonlyMap<string, readonly ClaudePlatformToolSpec[]>;
      executeHostTool: HostToolExecutor;
      accessMode: AccessMode;
      onFatalError: (error: Error) => void;
      monitorManagedTasks?: boolean;
    },
  ) {
    this.pendingTokens = new Set(opts.specsByToken.keys());
  }

  /**
   * 长驻 Claude 进程跨 turn 复用 MCP server 时，替换本轮 host tool 闭包。
   * 工具定义本身由 session 配置指纹保证不变；执行上下文允许随 turn 更新。
   */
  updateExecutionContext(input: {
    executeHostTool: HostToolExecutor;
    accessMode: AccessMode;
    onFatalError: (error: Error) => void;
  }): void {
    this.opts.executeHostTool = input.executeHostTool;
    this.opts.accessMode = input.accessMode;
    this.opts.onFatalError = input.onFatalError;
  }

  /**
   * 监听本地随机端口，供本轮 MCP server 回调平台工具。
   */
  listen(): Promise<string> {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        this.server?.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server?.off("error", onError);
        const address = this.server?.address();
        if (!address || typeof address === "string") {
          reject(new Error("Claude 平台工具 bridge 未能绑定本地端口。"));
          return;
        }
        resolve(`http://127.0.0.1:${address.port}`);
      };
      this.server?.once("error", onError);
      this.server?.once("listening", onListening);
      this.server?.listen(0, "127.0.0.1");
    });
  }

  /** 结束本轮的专用连接，避免等待工具退出阻塞回合的进程清理。 */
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

  /** 等待所有已注册的 MCP 子进程确认初始化。 */
  waitUntilReady(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Claude 平台工具 MCP bridge 初始化确认超时。")), timeoutMs);
      this.readyPromise.then(() => { clearTimeout(timer); resolve(); }, error => { clearTimeout(timer); reject(error); });
    });
  }

  /** Opens the per-turn host executor only after the provider confirms this bridge. */
  setExecutionEnabled(enabled: boolean): void {
    this.executionEnabled = enabled;
  }

  /** 用各 MCP 子进程的令牌验证就绪回执和工具调用范围。 */
  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== "POST" || (req.url !== "/call" && req.url !== "/ready")) {
      writeJson(res, 404, { ok: false, message: "not found", code: "NOT_FOUND" });
      return;
    }
    const auth = String(req.headers.authorization ?? "").trim();
    const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim()
      : req.url === "/call" ? String(req.headers["x-codeflowai-token"] ?? "").trim() : "";
    const tools = this.opts.specsByToken.get(token);
    if (!tools) {
      writeJson(res, 401, { ok: false, message: "unauthorized", code: "UNAUTHORIZED" });
      return;
    }
    if (req.url === "/ready") {
      this.pendingTokens.delete(token);
      if (!this.pendingTokens.size) this.readyResolve();
      writeJson(res, 200, { ok: true });
      return;
    }

    let body: BridgeRequestBody;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      writeJson(res, 400, {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        code: "BAD_REQUEST",
      });
      return;
    }

    if (this.opts.monitorManagedTasks && tools.some(tool => tool.toolId === MANAGED_SERVICE_TOOL_ID && tool.name === body.name)) {
      const args = body.arguments as { action?: string; ready?: unknown } | null | undefined;
      const ensure = String(args?.action ?? "ensure").trim().toLowerCase() === "ensure";
      if (ensure && args?.ready == null) {
        res.once("close", () => {
          if (res.writableFinished || !this.executionEnabled || this.fatal) return;
          this.fatal = true;
          this.opts.onFatalError(Object.assign(new Error("管理进程调用已断开，无法交付退出结果"), {
            code: "MANAGED_TASK_RESULT_UNDELIVERED",
          }));
        });
      }
    }
    const result = await this.callTool(body, tools);
    if (!res.destroyed) writeJson(res, 200, result);
  }

  /** 将当前服务器公开的工具名还原成平台工具 ID。 */
  private async callTool(body: BridgeRequestBody, tools: readonly ClaudePlatformToolSpec[]): Promise<HostToolExecutionResult> {
    if (!this.executionEnabled) {
      return { ok: false, code: "PLATFORM_TOOL_NOT_READY", message: "本轮平台工具尚未通过引擎就绪校验。" };
    }
    if (this.fatal) {
      return { ok: false, code: "PLATFORM_TOOL_TURN_FAILED", message: "本轮已失败，停止执行后续工具。" };
    }
    const toolName = String(body.name ?? "").trim();
    const tool = tools.find(spec => spec.name === toolName);
    if (!tool) {
      return {
        ok: false,
        message: `当前回合未注册 Claude 平台工具：${toolName || "<empty>"}`,
        code: "TOOL_NOT_FOUND",
      };
    }

    try {
      const result = await this.opts.executeHostTool({
        toolId: tool.toolId,
        toolInput: body.arguments,
        accessMode: this.opts.accessMode,
      });
      if (result.ok) {
        clearPlatformToolFailureCounts(this.failureCounts, tool.toolId);
      } else {
        this.recordFailure(tool, body.arguments, result);
      }
      return result;
    } catch (error) {
      const result: HostToolExecutionResult = {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        code: "TOOL_EXECUTION_FAILED",
      };
      this.recordFailure(tool, body.arguments, result);
      return result;
    }
  }

  /** 资源收尾失败可终止活跃回合，停止接管后的迟到响应沿原调用返回。 */
  private recordFailure(
    tool: ClaudePlatformToolSpec,
    toolInput: unknown,
    result: Extract<HostToolExecutionResult, { ok: false }>,
  ): void {
    if (!this.executionEnabled || isNonBlockingSpecificationToolFailure(tool.toolId, result.code)) return;
    if (tool.toolId === MANAGED_SERVICE_TOOL_ID && result.code === MANAGED_TURN_TASK_NONZERO_EXIT) return;
    if (tool.toolId === MANAGED_SERVICE_TOOL_ID && isFatalManagedTurnTaskFailure(result.code)) {
      if (this.fatal) return;
      this.fatal = true;
      this.opts.onFatalError(Object.assign(new Error(result.message), { code: result.code }));
      return;
    }
    if (result.code === "KNOWLEDGE_ASSET_READ_LIMIT_REACHED") {
      if (this.fatal) return;
      this.fatal = true;
      this.opts.onFatalError(createPlatformToolReadLimitError(tool.name, result.message));
      return;
    }
    const failureKey = platformToolFailureKey(tool.toolId, toolInput, result);
    const failureCount = (this.failureCounts.get(failureKey) ?? 0) + 1;
    this.failureCounts.set(failureKey, failureCount);
    if (failureCount < PLATFORM_TOOL_FAILURE_RETRY_LIMIT || this.fatal) return;
    this.failureCounts.delete(failureKey);
    this.fatal = true;
    this.opts.onFatalError(createPlatformToolRetryExhaustedError(
      tool.name,
      failureCount,
      result.message,
      result.code ?? null,
    ));
  }
}

/** 把知识读取上限转换为可追踪的终止错误，避免平台继续重试同一调用。 */
function createPlatformToolReadLimitError(toolName: string, failureMessage: string): Error & { code: "platform_tool_read_limit_reached"; toolFailureCode?: string | null } {
  const error = new Error(`平台工具 ${toolName} 已达到本轮读取上限：${failureMessage || "请整理已有证据后提交当前资产"}`) as Error & { code: "platform_tool_read_limit_reached"; toolFailureCode?: string | null };
  error.code = "platform_tool_read_limit_reached";
  error.toolFailureCode = "KNOWLEDGE_ASSET_READ_LIMIT_REACHED";
  return error;
}

function createPlatformToolRetryExhaustedError(
  toolName: string,
  failureCount: number,
  failureMessage: string,
  failureCode: string | null,
): Error & { code: "platform_tool_failed_too_many_times"; toolFailureCode?: string | null } {
  const error = new Error(
    `平台工具 ${toolName} 在同一轮内已连续失败 ${failureCount} 次：${failureMessage || "执行失败"}`,
  ) as Error & { code: "platform_tool_failed_too_many_times"; toolFailureCode?: string | null };
  error.code = "platform_tool_failed_too_many_times";
  error.toolFailureCode = failureCode;
  return error;
}

function resolveClaudePlatformToolMcpServerScriptPath(): string {
  const fromEnv = String(process.env.CODEFLOWAI_CLAUDE_PLATFORM_TOOLS_MCP_SERVER ?? "").trim();
  if (fromEnv) return path.resolve(fromEnv);

  const candidates = [
    path.resolve(process.cwd(), "apps/desktop/client/scripts/claude-platform-tools-mcp.cjs"),
    path.resolve(process.cwd(), "scripts/claude-platform-tools-mcp.cjs"),
    ...resolveRuntimeBaseDirs().flatMap((baseDir) => [
      path.resolve(baseDir, "../scripts/claude-platform-tools-mcp.cjs"),
      path.resolve(baseDir, "scripts/claude-platform-tools-mcp.cjs"),
    ]),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (found) return found;
  throw new Error(`未找到 Claude 平台工具 MCP server 脚本：${candidates.join("; ")}`);
}

function resolveRuntimeBaseDirs(): string[] {
  const dirs = new Set<string>();
  const argvFile = String(process.argv[1] ?? "").trim();
  if (argvFile) dirs.add(path.dirname(path.resolve(argvFile)));
  if (typeof __filename === "string" && __filename) {
    dirs.add(path.dirname(__filename));
  }
  return Array.from(dirs);
}

function buildClaudePlatformToolDescription(tool: ExecutableToolRegistry["tools"][number]): string {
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

/** 为进程管理和其他平台工具生成各自的 MCP 工具名。 */
function sanitizeClaudePlatformToolName(toolId: string): string {
  if (toolId === MANAGED_SERVICE_TOOL_ID) return MANAGED_SERVICE_MCP_TOOL_NAME;
  const normalized = String(toolId ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  const withPrefix = normalized ? `aidt_${normalized}` : CLAUDE_PLATFORM_TOOL_NAME_FALLBACK;
  if (withPrefix === "mcp" || withPrefix.startsWith("mcp__")) {
    return `${CLAUDE_PLATFORM_TOOL_NAME_FALLBACK}_${withPrefix}`;
  }
  return withPrefix;
}

/** 返回 MCP 工具名所在的服务器，用于注册和识别调用。 */
function getClaudePlatformMcpServerName(toolName: string): string {
  return toolName === MANAGED_SERVICE_MCP_TOOL_NAME ? MANAGED_SERVICE_MCP_SERVER_NAME : CLAUDE_PLATFORM_MCP_SERVER_NAME;
}

/** 解析平台工具 schema；无 schema 时给默认 object，非法 JSON 则显式失败。 */
function parseToolSchema(raw: string | null | undefined): unknown {
  const text = String(raw ?? "").trim();
  if (!text) {
    return {
      type: "object",
      additionalProperties: true,
    };
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Claude 平台工具 inputSchema 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
}

function normalizeToolName(name: string): string {
  return String(name ?? "").trim();
}

function readJsonBody(req: http.IncomingMessage): Promise<BridgeRequestBody> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_BRIDGE_BODY_BYTES) {
        reject(new Error("Claude 平台工具 bridge 请求体过大。"));
        req.destroy();
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function writeJson(res: http.ServerResponse, statusCode: number, body: HostToolExecutionResult | Record<string, unknown>): void {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}
