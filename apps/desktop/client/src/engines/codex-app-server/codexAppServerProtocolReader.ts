import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import type { CodexAppServerMessage } from "./codexAppServerWorkspace.js";
import { CODEX_APP_SERVER_MAX_LINE_BYTES, CodexAppServerLineReader } from "./codexAppServerLineReader.js";

const SYNC_FRAME_BYTES = 256 * 1024;
type Frame = { chunks: Buffer[]; bytes: number };
type Options = {
  onMessage?(message: CodexAppServerMessage, bytes: number): void;
  onText?(text: string): void;
  onFailure(error: unknown): void;
  onBackpressure?(paused: boolean): void;
  maxLineBytes?: number;
  workerPath?: string;
};

/** 只接受对象协议帧；空行忽略，损坏JSON保持原SyntaxError交原进程owner处理。 */
export function parseCodexProtocolLine(line: string): CodexAppServerMessage | null {
  if (!line.trim()) return null;
  const value: unknown = JSON.parse(line);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("codex_app_server_protocol_invalid");
  return value as CodexAppServerMessage;
}

/** 有界分帧保持线序，大帧在独立Worker解码，Worker等待不占用主线程。 */
export class CodexAppServerProtocolReader {
  private readonly reader: CodexAppServerLineReader;
  private readonly queue: Frame[] = [];
  private bytes = 0;
  private framedBytes = 0;
  private paused = false;
  private busy = false;
  private ended = false;
  private closed = false;
  private failed = false;
  private closePromise: Promise<void> | undefined;
  private worker: Worker | undefined;
  private scheduled: ReturnType<typeof setImmediate> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Frame | undefined;
  private resolveEnd!: () => void;
  private rejectEnd!: (error: unknown) => void;
  private readonly drained = new Promise<void>((resolve, reject) => { this.resolveEnd = resolve; this.rejectEnd = reject; });

  /** 背压只针对原始解码积压，不等待业务通知，控制RPC不会形成相互等待。 */
  constructor(private readonly options: Options) {
    if (Boolean(options.onMessage) === Boolean(options.onText)) throw new Error("codex_app_server_decode_consumer_invalid");
    this.reader = new CodexAppServerLineReader({ onFrame: (chunks, bytes) => {
      if (this.queue.length >= 8192) { this.fail(new Error("codex_app_server_decode_capacity_exceeded")); return; }
      this.queue.push({ chunks, bytes }); this.framedBytes += bytes;
    } },
      limit => this.fail(Object.assign(new Error("codex_app_server_protocol_line_too_large"), { ...limit })), options.maxLineBytes);
    // 原故障立即交onFailure；EOF调用方另消费同一个失败，不产生无人接管的拒绝。
    void this.drained.then(undefined, () => undefined);
  }

  /** 同步只分帧及处理小帧，积压超过硬上限显式失败，绝不无限缓存。 */
  push(chunk: Buffer): void {
    if (this.closed || this.failed || this.ended) return;
    this.bytes += chunk.length;
    if (this.bytes > 2 * CODEX_APP_SERVER_MAX_LINE_BYTES) { this.fail(new Error("codex_app_server_decode_capacity_exceeded")); return; }
    try { this.reader.push(chunk); this.backpressure(); this.pump(); }
    catch (error) { if (this.failed) throw error; this.fail(error); }
  }

  /** EOF先交付末帧，再等待在途解码及原顺序回调全部结束。 */
  end(): Promise<void> {
    if (!this.ended && !this.closed && !this.failed) {
      this.ended = true;
      try { this.reader.end(); this.pump(); }
      catch (error) { if (this.failed) throw error; this.fail(error); }
    }
    return this.drained;
  }

  /** 主动退休不再交付旧代结果，真实Worker终止失败继续向关闭owner抛出。 */
  close(): Promise<void> {
    return this.closePromise ??= this.closeWorker();
  }

  /** 关闭只执行一次，EOF和进程close可共同等待真实线程退出。 */
  private async closeWorker(): Promise<void> {
    this.closed = true; this.reader.close(); this.queue.length = 0; this.bytes = 0; this.framedBytes = 0; this.active = undefined;
    if (this.scheduled) clearImmediate(this.scheduled);
    clearTimeout(this.timer);
    if (!this.failed) this.resolveEnd();
    if (this.worker) { const worker = this.worker; this.worker = undefined; await worker.terminate(); }
  }

  /** 每轮小帧处理按4ms让出；大帧只启动一个Worker请求，后续帧不能超车。 */
  private pump(): void {
    if (this.closed || this.failed || this.busy || this.scheduled) return;
    const deadline = performance.now() + 4;
    while (this.queue.length && !this.closed && !this.failed) {
      const frame = this.queue.shift()!;
      if (frame.bytes > SYNC_FRAME_BYTES) { this.decode(frame); return; }
      const text = Buffer.concat(frame.chunks, frame.bytes).toString("utf8").replace(/\r$/, "");
      this.deliver(this.options.onText ? text : parseCodexProtocolLine(text), frame);
      if (performance.now() >= deadline) { this.schedule(); return; }
    }
    if (this.ended && !this.busy) this.resolveEnd();
  }

  /** 解码结果保留原字节数，后续通知调度无需重新编码大字符串。 */
  private deliver(message: CodexAppServerMessage | string | null, frame: Frame): void {
    this.bytes = Math.max(0, this.bytes - frame.bytes - 1);
    this.framedBytes -= frame.bytes;
    this.backpressure();
    if (typeof message === "string") this.options.onText!(message);
    else if (message) this.options.onMessage!(message, frame.bytes);
  }

  /** transfer按128KiB分片并逐轮让出，避免发送大帧时在主线程集中复制。 */
  private decode(frame: Frame): void {
    this.busy = true; this.active = frame;
    if (!this.worker) this.worker = this.createWorker();
    const worker = this.worker;
    this.timer = setTimeout(() => this.fail(new Error("codex_app_server_decode_timeout")), 30_000);
    let index = 0, offset = 0;
    const send = (): void => {
      if (this.closed || this.failed) return;
      try {
        let budget = 4;
        while (index < frame.chunks.length && budget-- > 0) {
          const chunk = frame.chunks[index]!;
          const end = Math.min(chunk.length, offset + 128 * 1024);
          const owned = Uint8Array.from(chunk.subarray(offset, end));
          worker.postMessage({ type: "chunk", bytes: owned }, [owned.buffer]);
          offset = end; if (offset === chunk.length) { index++; offset = 0; }
        }
        if (index === frame.chunks.length) worker.postMessage({ type: "decode", textOnly: Boolean(this.options.onText) });
        else this.scheduled = setImmediate(() => { this.scheduled = undefined; send(); });
      } catch (error) { if (this.failed) throw error; this.fail(error); }
    };
    send();
  }

  /** 懒启动沿Client既有开发/打包Worker入口，线程异常显式交所属会话失败边界。 */
  private createWorker(): Worker {
    const bundle = typeof __filename === "string" ? path.dirname(__filename) : path.dirname(path.resolve(process.argv[1] ?? ""));
    const candidates = this.options.workerPath ? [this.options.workerPath] : [path.join(bundle, "codexAppServerDecodeWorker.cjs"),
      path.resolve("src/engines/codex-app-server/codexAppServerDecodeWorker.ts"), path.resolve("apps/desktop/client/src/engines/codex-app-server/codexAppServerDecodeWorker.ts")];
    const entry = candidates.find(candidate => fs.existsSync(candidate));
    if (!entry) throw new Error("codex_app_server_decode_entry_missing");
    const require = createRequire(path.resolve(process.argv[1] ?? "package.json"));
    const worker = entry.endsWith(".ts") ? new Worker(new URL(`data:text/javascript,${encodeURIComponent(`import {tsImport} from ${JSON.stringify(pathToFileURL(require.resolve("tsx/esm/api")).href)}; await tsImport(${JSON.stringify(pathToFileURL(entry).href)},import.meta.url);`)}`),
      { execArgv: ["--conditions", "development"] }) : new Worker(pathToFileURL(entry));
    worker.on("message", (reply: { type: string; message?: CodexAppServerMessage | string | null; error?: Error }) => {
      if (this.closed || this.failed) return;
      try {
        if (!this.busy || !this.active || reply.type !== "result") throw reply.error ?? new Error("codex_app_server_decode_protocol_invalid");
        clearTimeout(this.timer); this.busy = false;
        const frame = this.active; this.active = undefined;
        this.deliver(reply.message ?? null, frame); this.schedule();
      } catch (error) { if (this.failed) throw error; this.fail(error); }
    });
    worker.on("error", error => this.fail(error));
    worker.on("exit", () => { if (!this.closed && !this.failed) this.fail(new Error("codex_app_server_decode_worker_exited")); });
    return worker;
  }

  /** 回到事件循环后继续排队帧，异常保留给原故障owner。 */
  private schedule(): void {
    if (this.scheduled || this.closed || this.failed) return;
    this.scheduled = setImmediate(() => { this.scheduled = undefined; try { this.pump(); } catch (error) { if (this.failed) throw error; this.fail(error); } });
  }

  /** 解码独立高低水位避免与通知队列互相等待。 */
  private backpressure(): void {
    const paused = this.framedBytes >= 8 * 1024 * 1024 ? true : this.framedBytes <= 4 * 1024 * 1024 ? false : this.paused;
    if (paused !== this.paused) { this.paused = paused; this.options.onBackpressure?.(paused); }
  }

  /** 首错停止新帧并通知原owner；不把解析或线程失败替换为成功空结果。 */
  private fail(error: unknown): void {
    if (this.closed || this.failed) return;
    this.failed = true; this.reader.close(); this.queue.length = 0;
    clearTimeout(this.timer);
    if (this.scheduled) clearImmediate(this.scheduled);
    try { this.options.onFailure(error); }
    catch (diagnostic) {
      const failure = new AggregateError([error, diagnostic], "codex_app_server_decode_failure_report_failed", { cause: error });
      this.rejectEnd(failure); throw failure;
    }
    this.rejectEnd(error);
  }
}
