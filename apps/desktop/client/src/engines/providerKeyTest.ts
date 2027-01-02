import {
  ENGINE_PROVIDER_BASE_URLS,
  getEngineModels,
  getEngineProviderLabel,
  type EngineModelProviderId,
  type EngineType,
} from "@codeflowai/shared";

const MAX_ERROR_DETAIL_LENGTH = 500;
export const PROVIDER_KEY_TEST_TIMEOUT_MS = 15_000;
export const PROVIDER_KEY_TEST_MAX_RESPONSE_BYTES = 64 * 1024;

export type ProviderKeyTestConfig = {
  engine: EngineType;
  providerId: EngineModelProviderId;
  apiKey: string;
  baseUrl: string | null;
};

export type ProviderKeyTestHttpRequest = {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  model?: string;
};

/** 选择该供应商的目录默认模型；测试不依赖用户当前会话模型。 */
export function resolveProviderTestModel(engine: EngineType, providerId: EngineModelProviderId): string | null {
  const models = getEngineModels(engine);
  return (models.find((model) => model.providerId === providerId && model.isDefault)
    ?? models.find((model) => model.providerId === providerId))?.id ?? null;
}

/** 按供应商协议构造请求；指定型号时发送 hi，否则沿用连接探测。 */
export function buildProviderKeyTestRequest(config: ProviderKeyTestConfig, modelId?: string): ProviderKeyTestHttpRequest {
  const baseUrl = (config.baseUrl?.trim() || ENGINE_PROVIDER_BASE_URLS[config.providerId]).replace(/\/+$/u, "");
  if (!baseUrl) throw new Error("缺少 Base URL，无法测试连接");
  const model = modelId ?? resolveProviderTestModel(config.engine, config.providerId);
  if (!model) throw new Error(`供应商 ${getEngineProviderLabel(config.providerId)} 没有可用于测试的模型`);
  const prompt = modelId ? "hi" : "ping";
  if (config.engine === "claude" || config.engine === "dsh") {
    // Claude/DSH 的 DeepSeek 路由均为 Anthropic Messages 兼容协议，固定追加 /v1/messages 并使用 Bearer。
    return {
      url: `${baseUrl}/v1/messages`,
      model,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        // [1m] 是 Claude CLI 的上下文选项，Messages API 使用基础型号。
        model: modelId ? model.replace(/\[1m\]$/u, "") : model,
        max_tokens: modelId ? 256 : 1,
        messages: [{ role: "user", content: prompt }],
      }),
    };
  }
  if (config.engine === "antigravity") {
    // agy 通过 x-goog-api-key 调用 Gemini v1beta generateContent；Base URL 与服务启动口径一致不含 /v1beta。
    const geminiBase = baseUrl.endsWith("/v1beta") ? baseUrl : `${baseUrl}/v1beta`;
    return {
      url: `${geminiBase}/models/${encodeURIComponent(model)}:generateContent`,
      model,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": config.apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: modelId ? 512 : 1 },
      }),
    };
  }
  // Codex 运行时使用 Responses API；用最小请求验证真实端点，不猜测模型列表能力。
  return {
    url: `${baseUrl}/responses`,
    model,
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(modelId ? { model, input: prompt, store: false, max_output_tokens: 512 } : { model, input: prompt }),
  };
}

type ProviderReplyPart = { type?: string; text?: unknown; thought?: boolean };
type ProviderReply = {
  type?: string;
  status?: string;
  error?: unknown;
  content?: ProviderReplyPart[];
  output?: Array<{ type?: string; role?: string; content?: ProviderReplyPart[] }>;
  candidates?: Array<{ content?: { parts?: ProviderReplyPart[] } }>;
};

/** 各协议只认面向用户的可见文本，思考块和工具调用不能算作模型回复。 */
export function assertProviderModelReply(engine: EngineType, responseText: string, apiKey: string): void {
  let reply: ProviderReply | null;
  try {
    reply = responseText.trim() ? JSON.parse(responseText) : null;
  } catch {
    throw Object.assign(new Error("供应商响应不是有效的 JSON"), { code: "MODEL_TEST_BAD_RESPONSE" });
  }
  if (reply?.error != null || reply?.type === "error") {
    throw Object.assign(new Error(summarizeProviderTestFailure(200, responseText, apiKey)), { code: "MODEL_TEST_PROVIDER_ERROR" });
  }
  const hasText = (part: ProviderReplyPart | null) => typeof part?.text === "string" && part.text.trim().length > 0;
  let hasReply = false;
  if (engine === "claude" || engine === "dsh") {
    hasReply = Array.isArray(reply?.content) && reply.content.some(part => part?.type === "text" && hasText(part));
  } else if (engine === "codex") {
    hasReply = (reply?.status == null || reply.status === "completed") && Array.isArray(reply?.output) && reply.output.some(item =>
      item?.type === "message" && item.role === "assistant" && Array.isArray(item.content)
      && item.content.some(part => part?.type === "output_text" && hasText(part)),
    );
  } else {
    hasReply = Array.isArray(reply?.candidates) && reply.candidates.some(item =>
      Array.isArray(item?.content?.parts) && item.content.parts.some(part => part?.thought !== true && hasText(part)),
    );
  }
  if (!hasReply) throw Object.assign(new Error("模型没有返回可见文本"), { code: "MODEL_TEST_NO_REPLY" });
}

/** 有界读取测试响应，避免错误 Base URL 返回超大响应体占满内存。 */
export async function readProviderTestResponseText(
  response: Response,
  maxBytes = PROVIDER_KEY_TEST_MAX_RESPONSE_BYTES,
): Promise<string> {
  const body = response.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      const remaining = maxBytes - total;
      const chunk = value.length > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      total += chunk.length;
      if (value.length > remaining) break;
    }
  } finally {
    try { await reader.cancel(); } catch { /* 读取结束或取消失败不影响已读内容。 */ }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

/** 汇总 fetch 错误链，保留 DNS、TLS、连接拒绝等真实原因。 */
export function describeProviderTestError(error: unknown): string {
  const messages: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (!(current instanceof Error)) {
      messages.push(String(current));
      break;
    }
    const code = (current as { code?: unknown }).code;
    const text = current.message.trim();
    messages.push(`${text}${typeof code === "string" && !text.includes(code) ? ` (${code})` : ""}`.trim());
    current = (current as { cause?: unknown }).cause;
  }
  return [...new Set(messages.filter(Boolean))].join("：") || "未知网络错误";
}

/** 提取供应商错误详情并确保不回显完整 API Key。 */
export function summarizeProviderTestFailure(status: number, responseText: string, apiKey: string): string {
  const text = responseText.trim();
  let detail = "";
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | unknown; message?: unknown };
    const errorValue = parsed?.error;
    detail = String(
      (errorValue && typeof errorValue === "object" ? (errorValue as { message?: unknown }).message : errorValue)
      ?? parsed?.message ?? "",
    ).trim();
  } catch {
    detail = text;
  }
  detail = detail.replace(/[\r\n\t]+/gu, " ").replace(/\s{2,}/gu, " ").trim();
  if (apiKey) detail = detail.split(apiKey).join("***");
  if (detail.length > MAX_ERROR_DETAIL_LENGTH) detail = `${detail.slice(0, MAX_ERROR_DETAIL_LENGTH)}...`;
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status} 请求失败`;
}
