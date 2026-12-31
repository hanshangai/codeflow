import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import type { ResolvedAntigravityCli } from "./antigravityCli.js";

export type AcpJsonRpcId = string | number;
export type AcpRecord = Record<string, unknown>;

export type AcpSessionUpdateNotification = {
  sessionId: string;
  update: AcpRecord;
};

export type AcpClientExitInfo = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error | null;
};

export type AcpClientRequestHandler = (method: string, params: AcpRecord) => Promise<unknown> | unknown;

export type AntigravityAcpClientOptions = {
  cli: ResolvedAntigravityCli;
  cwd: string;
  env: NodeJS.ProcessEnv;
  defaultTimeoutMs?: number;
  onSessionUpdate?: (notification: AcpSessionUpdateNotification) => void;
  onRequest?: AcpClientRequestHandler;
  onStderr?: (chunk: string) => void;
  onExit?: (info: AcpClientExitInfo) => void;
};

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  /** 保留本机请求方法供诊断，远端错误正文由调用方决定是否展示。 */
  constructor(code: number, message: string, data?: unknown, readonly requestMethod?: string) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }
}

export class AcpClientClosedError extends Error {
  readonly code: string;

  constructor(code: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AcpClientClosedError";
    this.code = code;
  }
}

type PendingRequest = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
};

const MAX_BUFFERED_CHARS = 16 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Antigravity ACP stdio 传输层：负责 JSON-RPC 行协议、请求超时与进程退出结算。
 * 不解析业务事件、不记录消息正文与凭据；业务事件由 onSessionUpdate/onRequest 交回上层。
 */
export class AntigravityAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly options: AntigravityAcpClientOptions;
  private readonly pending = new Map<AcpJsonRpcId, PendingRequest>();
  private nextId = 1;
  private buffer = "";
  private closedError: AcpClientClosedError | null = null;
  private disposed = false;
  private readonly exitPromise: Promise<AcpClientExitInfo>;
  private resolveExit!: (info: AcpClientExitInfo) => void;
  private exitSettled = false;

  constructor(options: AntigravityAcpClientOptions) {
    this.options = options;
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.child = spawn(options.cli.command, [...options.cli.argsPrefix, "acp", "--stdio"], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    this.child.stderr.on("data", (chunk: string) => this.options.onStderr?.(chunk));
    this.child.on("error", (error) => this.handleProcessEnd(null, null, error));
    this.child.on("close", (code, signal) => this.handleProcessEnd(code, signal, null));
    this.child.stdin.on("error", (error) => {
      if (this.closedError) return;
      // 进程已经退出时等待 close 统一结算 ACP_PROCESS_EXITED，避免 stdin 错误抢先改变失败码。
      if (this.child.exitCode !== null || this.child.signalCode !== null) return;
      this.failAll(new AcpClientClosedError("ACP_STDIN_FAILED", "Antigravity ACP stdin 写入失败", error));
    });
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }

  get isClosed(): boolean {
    return this.closedError !== null;
  }

  waitForExit(): Promise<AcpClientExitInfo> {
    return this.exitPromise;
  }

  /** 发送 JSON-RPC 请求并按 id 等待结果；超时只结算本请求，不误杀整个进程。 */
  request<T = AcpRecord>(method: string, params: AcpRecord, timeoutMs?: number): Promise<T> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const effectiveTimeout = timeoutMs ?? this.options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      const timer = effectiveTimeout > 0
        ? setTimeout(() => {
          this.pending.delete(id);
          reject(new AcpClientClosedError("ACP_REQUEST_TIMEOUT", `Antigravity ACP 请求超时：${method}`));
        }, effectiveTimeout)
        : null;
      timer?.unref?.();
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(error);
      }
    });
  }

  /** 发送 JSON-RPC 通知；不需要响应，失败立即返回发送错误。 */
  notify(method: string, params: AcpRecord): void {
    if (this.closedError) throw this.closedError;
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  async initialize(): Promise<AcpRecord> {
    return await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "codeflow_client", version: "1.0.0" },
    });
  }

  async authenticate(methodId: "oauth-personal" | "gemini-api-key" | "agent-platform", meta?: AcpRecord): Promise<void> {
    await this.request("authenticate", {
      methodId,
      ...(meta ? { _meta: meta } : {}),
    });
  }

  async newSession(input: { cwd: string; mcpServers: unknown[]; meta?: AcpRecord }): Promise<AcpRecord> {
    return await this.request("session/new", {
      cwd: input.cwd,
      mcpServers: input.mcpServers,
      ...(input.meta ? { _meta: input.meta } : {}),
    });
  }

  async loadSession(input: { sessionId: string; cwd: string; mcpServers: unknown[]; meta?: AcpRecord }): Promise<AcpRecord> {
    return await this.request("session/load", {
      sessionId: input.sessionId,
      cwd: input.cwd,
      mcpServers: input.mcpServers,
      ...(input.meta ? { _meta: input.meta } : {}),
    });
  }

  async prompt(sessionId: string, prompt: unknown[], timeoutMs = 0): Promise<{ stopReason: string | null } & AcpRecord> {
    const result = await this.request<AcpRecord>(
      "session/prompt",
      { sessionId, prompt },
      timeoutMs,
    );
    return { ...result, stopReason: typeof result.stopReason === "string" ? result.stopReason : null };
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  async setMode(sessionId: string, modeId: string): Promise<AcpRecord> {
    return await this.request("session/set_mode", { sessionId, modeId });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpRecord> {
    return await this.request("session/set_config_option", { sessionId, configId, value });
  }

  async closeSession(sessionId: string, timeoutMs?: number): Promise<void> {
    if (this.closedError) return;
    await this.request("session/close", { sessionId }, timeoutMs);
  }

  /** 终止子进程并等待退出；强制停止可升级已开始的普通关闭。 */
  async dispose(force = false): Promise<AcpClientExitInfo> {
    if (this.disposed && !force) return await this.exitPromise;
    if (!this.disposed) {
      this.disposed = true;
      try { this.child.stdin.end(); } catch { /* stdin 可能已关闭，退出状态由 exitPromise 结算。 */ }
    }
    // 请求已因协议错误关闭不代表进程已退出，仍按真实退出状态决定是否终止。
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try { this.child.kill(force ? "SIGKILL" : "SIGTERM"); } catch { /* 退出竞态由 exitPromise 结算。 */ }
    }
    return await this.exitPromise;
  }

  private writeMessage(message: AcpRecord): void {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      const closed = new AcpClientClosedError("ACP_STDIN_FAILED", "Antigravity ACP 写入失败", error);
      this.failAll(closed);
      throw closed;
    }
  }

  private handleStdout(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const rawLine = this.buffer.slice(0, newlineIndex).replace(/\r$/u, "");
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (rawLine.length > MAX_BUFFERED_CHARS) {
        this.failProtocol(new AcpClientClosedError("ACP_LINE_TOO_LARGE", "Antigravity ACP 单行消息超过上限"));
        return;
      }
      if (rawLine.trim()) this.handleLine(rawLine);
      if (this.closedError) return;
      newlineIndex = this.buffer.indexOf("\n");
    }
    // 多行突发先逐行消费，只对仍未闭合的当前超长行做缓冲上限保护。
    if (this.buffer.length > MAX_BUFFERED_CHARS) {
      const error = new AcpClientClosedError("ACP_LINE_TOO_LARGE", "Antigravity ACP 单行消息超过上限");
      this.failAll(error);
      try { this.child.kill(); } catch { /* 关闭失败由进程退出事件保留。 */ }
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.failProtocol(new AcpClientClosedError("ACP_PROTOCOL_INVALID", "Antigravity ACP 返回了非法 JSON 消息", error));
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.failProtocol(new AcpClientClosedError("ACP_PROTOCOL_INVALID", "Antigravity ACP 返回了非对象消息"));
      return;
    }
    const record = message as AcpRecord;
    if (typeof record.method === "string") {
      if ("id" in record) {
        void this.handleAgentRequest(record.id as AcpJsonRpcId, record.method, asRecord(record.params));
      } else {
        this.handleAgentNotification(record.method, asRecord(record.params));
      }
      return;
    }
    if (record.id !== undefined && typeof record.id !== "object" && record.id !== null) {
      const hasResult = "result" in record;
      const hasError = "error" in record;
      if (!hasResult && !hasError) {
        this.failProtocol(new AcpClientClosedError("ACP_PROTOCOL_INVALID", "Antigravity ACP 响应缺少 result/error"));
        return;
      }
      if (hasResult && !hasError && (!record.result || typeof record.result !== "object" || Array.isArray(record.result))) {
        this.failProtocol(new AcpClientClosedError("ACP_PROTOCOL_INVALID", "Antigravity ACP 响应 result 必须为对象"));
        return;
      }
      this.handleResponse(record.id as AcpJsonRpcId, record);
    }
  }

  private handleResponse(id: AcpJsonRpcId, message: AcpRecord): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    const error = asRecord(message.error);
    if (message.error !== undefined) {
      const code = typeof error.code === "number" ? error.code : -32603;
      const text = typeof error.message === "string" ? error.message : "Antigravity ACP 请求失败";
      pending.reject(new AcpRpcError(code, text, error.data, pending.method));
      return;
    }
    pending.resolve(message.result);
  }

  /** 派发有效的会话通知，回调失败时拒绝在途请求并停止传输。 */
  private handleAgentNotification(method: string, params: AcpRecord): void {
    if (method !== "session/update") return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const update = asRecord(params.update);
    if (!sessionId || !Object.keys(update).length) return;
    try {
      this.options.onSessionUpdate?.({ sessionId, update });
    } catch (cause) {
      this.failProtocol(new AcpClientClosedError("ACP_SESSION_UPDATE_FAILED", "Antigravity ACP 会话事件处理失败", cause));
    }
  }

  private async handleAgentRequest(id: AcpJsonRpcId, method: string, params: AcpRecord): Promise<void> {
    if (!this.options.onRequest) {
      this.writeReplySafely({ jsonrpc: "2.0", id, error: { code: -32601, message: `不支持客户端方法：${method}` } });
      return;
    }
    try {
      const result = await this.options.onRequest(method, params);
      this.writeReplySafely({ jsonrpc: "2.0", id, result: result ?? {} });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof AcpRpcError ? error.code : -32603;
      this.writeReplySafely({ jsonrpc: "2.0", id, error: { code, message } });
    }
  }

  /** 进程已退出或回复写入失败时不向外泄漏未处理异常，退出状态由 pending/exit 链路保留。 */
  private writeReplySafely(message: AcpRecord): void {
    if (this.closedError) return;
    try {
      this.writeMessage(message);
    } catch {
      // stdin 已关闭时由 close 事件统一结算；此处只避免异步回复抛出未处理拒绝。
    }
  }

  private handleProcessEnd(code: number | null, signal: NodeJS.Signals | null, error: Error | null): void {
    const closed = this.closedError ?? new AcpClientClosedError(
      error ? "ACP_PROCESS_START_FAILED" : "ACP_PROCESS_EXITED",
      error ? `Antigravity ACP 启动失败：${error.message}` : `Antigravity ACP 进程已退出：code=${code ?? "null"}, signal=${signal ?? "null"}`,
      error ?? undefined,
    );
    this.failAll(closed);
    if (!this.exitSettled) {
      this.exitSettled = true;
      const info = { code, signal, error };
      this.resolveExit(info);
      this.options.onExit?.(info);
    }
  }

  /** 协议损坏后立即失败并终止进程，避免残留子进程占用资源。 */
  private failProtocol(error: AcpClientClosedError): void {
    this.failAll(error);
    try { this.child.kill(); } catch { /* 退出状态由 close 事件结算。 */ }
  }

  private failAll(error: AcpClientClosedError): void {
    if (!this.closedError) this.closedError = error;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

function asRecord(value: unknown): AcpRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as AcpRecord : {};
}
