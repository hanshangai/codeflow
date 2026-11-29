import type { EngineType } from "./engine";

/**
 * 引擎调用追踪（用于排障与复现）。
 * - 绑定到 user message item 下展示“完整参数”
 * - 事件会随 `EngineEventEnvelope` 落库（Client SQLite）
 * - stdin trace 保留发送给引擎的原始内容，便于完整复现
 */
export type EngineCallTrace =
  | EngineCallTraceSpawn
  | EngineCallTraceJsonRpc;

export type EngineCallTraceSpawn = {
  kind: "spawn";
  engine: EngineType;
  cwd: string;
  command: string;
  args: string[];
  stdin: EngineCallStdinTrace;
};

export type EngineCallStdinTrace =
  | { kind: "none" }
  | { kind: "text"; text: string }
  | {
      kind: "stream-json";
      /** 单行 JSON，与发送给引擎的 stdin 内容一致。 */
      line: string;
    };

export type EngineCallTraceJsonRpc = {
  kind: "jsonrpc";
  engine: EngineType;
  transport: "codex-app-server";
  cwd: string;
  requests: Array<{
    method: string;
    params?: unknown;
  }>;
};

