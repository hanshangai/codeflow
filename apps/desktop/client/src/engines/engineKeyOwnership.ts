import type { EngineType } from "@codeflowai/shared";

/**
 * DeepSeek Key 在 Claude 与 DSH 引擎间共用：统一归属于 claude 引擎存储、启用与切换，
 * DSH 只读复用 claude:deepseek 的配置；其他引擎保持原归属。
 */
export function resolveEngineKeyOwnerEngine(engine: EngineType): EngineType {
  return engine === "dsh" ? "claude" : engine;
}
