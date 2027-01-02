import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import type { ResolvedDshCli } from "./dshCli.js";

export type DshAcpJsonRpcId = string | number;
export type DshAcpRecord = Record<string, unknown>;

export type DshAcpSessionUpdateNotification = {
  sessionId: string;
  update: DshAcpRecord;
};

export type DshAcpClientExitInfo = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error | null;
};

export type DshAcpClientRequestHandler = (method: string, params: DshAcpRecord) => Promise<unknown> | unknown;

export type DshAcpClientOptions = {
  cli: ResolvedDshCli;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 额外附加到 `--profile acp` 后的 patch 覆盖层文件。 */
  acpPatchFiles?: string[];
  defaultTimeoutMs?: number;
  onSessionUpdate?: (notification: DshAcpSessionUpdateNotification) => void;
  onRequest?: DshAcpClientRequestHandler;
  onStderr?: (chunk: string) => void;
  onExit?: (info: DshAcpClientExitInfo) => void;
};

export class DshAcpRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  /** 保留本机请求方法供诊断，远端错误正文由调用方决定是否展示。 */
  constructor(code: number, message: string, data?: unknown, readonly requestMethod?: string) {
    super(message);
    this.name = "DshAcpRpcError";
    this.code = code;
    this.data = data;
  }
}

export class DshAcpClientClosedError extends Error {
  readonly code: string;

  constructor(code: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "DshAcpClientClosedError";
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
 * DSH ACP stdio 传输层：以 `--profile acp` 启动官方 ACP profile，负责 JSON-RPC 行协议、
 * 请求超时与进程退出结算。不解析业务事件、不记录消息正文与凭据。
 */
export class DshAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly options: DshAcpClientOptions;
  private readonly pending = new Map<DshAcpJsonRpcId, PendingRequest>();
  private nextId = 1;
  private buffer = "";
  private closedError: DshAcpClientClosedError | null = null;
  private disposed = false;
  private readonly exitPromise: Promise<DshAcpClientExitInfo>;
  private resolveExit!: (info: DshAcpClientExitInfo) => void;
  private exitSettled = false;

  constructor(options: DshAcpClientOptions) {
    this.options = options;
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    const patchArgs = (options.acpPatchFiles ?? []).flatMap((file) => ["--patch", file]);
    this.child = spawn(options.cli.command, [...options.cli.argsPrefix, "--profile", "acp", ...patchArgs], {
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
      // 进程已经退出时等待 close 统一结算，避免 stdin 错误抢先改变失败码。
      if (this.child.exitCode !== null || this.child.signalCode !== null) return;
      this.failAll(new DshAcpClientClosedError("DSH_ACP_STDIN_FAILED", "DSH ACP stdin 写入失败", error));
    });
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }

  get isClosed(): boolean {
    return this.closedError !== null;
  }

  waitForExit(): Promise<DshAcpClientExitInfo> {
    return this.exitPromise;
  }

  /** 发送 JSON-RPC 请求并按 id 等待结果；超时只结算本请求，不误杀整个进程。 */
  request<T = DshAcpRecord>(method: string, params: DshAcpRecord, timeoutMs?: number): Promise<T> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const effectiveTimeout = timeoutMs ?? this.options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      const timer = effectiveTimeout > 0
        ? setTimeout(() => {
          this.pending.delete(id);
          reject(new DshAcpClientClosedError("DSH_ACP_REQUEST_TIMEOUT", `DSH ACP 请求超时：${method}`));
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
  notify(method: string, params: DshAcpRecord): void {
    if (this.closedError) throw this.closedError;
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  async initialize(): Promise<DshAcpRecord> {
    return await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "codeflow_client", version: "1.0.0" },
    });
  }

  async newSession(input: { cwd: string; mcpServers: unknown[] }): Promise<DshAcpRecord> {
    return await this.request("session/new", {
      cwd: input.cwd,
      mcpServers: input.mcpServers,
    });
  }

  async resumeSession(input: { sessionId: string; cwd: string; mcpServers: unknown[] }): Promise<DshAcpRecord> {
    return await this.request("session/resume", {
      sessionId: input.sessionId,
      cwd: input.cwd,
      mcpServers: input.mcpServers,
    });
  }

  async prompt(sessionId: string, prompt: unknown[], timeoutMs = 0): Promise<{ stopReason: string | null } & DshAcpRecord> {
    const result = await this.request<DshAcpRecord>(
      "session/prompt",
      { sessionId, prompt },
      timeoutMs,
    );
    return { ...result, stopReason: typeof result.stopReason === "string" ? result.stopReason : null };
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<DshAcpRecord> {
    return await this.request("session/set_config_option", { sessionId, configId, value });
  }

  async closeSession(sessionId: string, timeoutMs?: number): Promise<void> {
    if (this.closedError) return;
    await this.request("session/close", { sessionId }, timeoutMs);
  }

  /** 终止子进程并等待退出；强制停止可升级已开始的普通关闭。 */
  async dispose(force = false): Promise<DshAcpClientExitInfo> {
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

  private writeMessage(message: DshAcpRecord): void {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      const closed = new DshAcpClientClosedError("DSH_ACP_STDIN_FAILED", "DSH ACP 写入失败", error);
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
        this.failProtocol(new DshAcpClientClosedError("DSH_ACP_LINE_TOO_LARGE", "DSH ACP 单行消息超过上限"));
        return;
      }
      if (rawLine.trim()) this.handleLine(rawLine);
      if (this.closedError) return;
      newlineIndex = this.buffer.indexOf("\n");
    }
    // 多行突发先逐行消费，只对仍未闭合的当前超长行做缓冲上限保护。
    if (this.buffer.length > MAX_BUFFERED_CHARS) {
      const error = new DshAcpClientClosedError("DSH_ACP_LINE_TOO_LARGE", "DSH ACP 单行消息超过上限");
      this.failAll(error);
      try { this.child.kill(); } catch { /* 关闭失败由进程退出事件保留。 */ }
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.failProtocol(new DshAcpClientClosedError("DSH_ACP_PROTOCOL_INVALID", "DSH ACP 返回了非法 JSON 消息", error));
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.failProtocol(new DshAcpClientClosedError("DSH_ACP_PROTOCOL_INVALID", "DSH ACP 返回了非对象消息"));
      return;
    }
    const record = message as DshAcpRecord;
    if (typeof record.method === "string") {
      if ("id" in record) {
        void this.handleAgentRequest(record.id as DshAcpJsonRpcId, record.method, asRecord(record.params));
      } else {
        this.handleAgentNotification(record.method, asRecord(record.params));
      }
      return;
    }
    if (record.id !== undefined && typeof record.id !== "object" && record.id !== null) {
      const hasResult = "result" in record;
      const hasError = "error" in record;
      if (!hasResult && !hasError) {
        this.failProtocol(new DshAcpClientClosedError("DSH_ACP_PROTOCOL_INVALID", "DSH ACP 响应缺少 result/error"));
        return;
      }
      if (hasResult && !hasError && (!record.result || typeof record.result !== "object" || Array.isArray(record.result))) {
        this.failProtocol(new DshAcpClientClosedError("DSH_ACP_PROTOCOL_INVALID", "DSH ACP 响应 result 必须为对象"));
        return;
      }
      this.handleResponse(record.id as DshAcpJsonRpcId, record);
    }
  }

  private handleResponse(id: DshAcpJsonRpcId, message: DshAcpRecord): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    const error = asRecord(message.error);
    if (message.error !== undefined) {
      const code = typeof error.code === "number" ? error.code : -32603;
      const text = typeof error.message === "string" ? error.message : "DSH ACP 请求失败";
      pending.reject(new DshAcpRpcError(code, text, error.data, pending.method));
      return;
    }
    pending.resolve(message.result);
  }

  /** 派发有效的会话通知，回调失败时拒绝在途请求并停止传输。 */
  private handleAgentNotification(method: string, params: DshAcpRecord): void {
    if (method !== "session/update") return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const update = asRecord(params.update);
    if (!sessionId || !Object.keys(update).length) return;
    try {
      this.options.onSessionUpdate?.({ sessionId, update });
    } catch (cause) {
      this.failProtocol(new DshAcpClientClosedError("DSH_ACP_SESSION_UPDATE_FAILED", "DSH ACP 会话事件处理失败", cause));
    }
  }

  private async handleAgentRequest(id: DshAcpJsonRpcId, method: string, params: DshAcpRecord): Promise<void> {
    if (!this.options.onRequest) {
      this.writeReplySafely({ jsonrpc: "2.0", id, error: { code: -32601, message: `不支持客户端方法：${method}` } });
      return;
    }
    try {
      const result = await this.options.onRequest(method, params);
      this.writeReplySafely({ jsonrpc: "2.0", id, result: result ?? {} });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof DshAcpRpcError ? error.code : -32603;
      this.writeReplySafely({ jsonrpc: "2.0", id, error: { code, message } });
    }
  }

  /** 进程已退出或回复写入失败时不向外泄漏未处理异常，退出状态由 pending/exit 链路保留。 */
  private writeReplySafely(message: DshAcpRecord): void {
    if (this.closedError) return;
    try {
      this.writeMessage(message);
    } catch {
      // stdin 已关闭时由 close 事件统一结算；此处只避免异步回复抛出未处理拒绝。
    }
  }

  private handleProcessEnd(code: number | null, signal: NodeJS.Signals | null, error: Error | null): void {
    const closed = this.closedError ?? new DshAcpClientClosedError(
      error ? "DSH_ACP_PROCESS_START_FAILED" : "DSH_ACP_PROCESS_EXITED",
      error ? `DSH ACP 启动失败：${error.message}` : `DSH ACP 进程已退出：code=${code ?? "null"}, signal=${signal ?? "null"}`,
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
  private failProtocol(error: DshAcpClientClosedError): void {
    this.failAll(error);
    try { this.child.kill(); } catch { /* 退出状态由 close 事件结算。 */ }
  }

  private failAll(error: DshAcpClientClosedError): void {
    if (!this.closedError) this.closedError = error;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

function asRecord(value: unknown): DshAcpRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as DshAcpRecord : {};
}
