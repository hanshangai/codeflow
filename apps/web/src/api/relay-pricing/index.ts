import { isRetiredEngineModel, type ApiResult, type RelayPricingCurrentResponseBody } from "@codeflowai/shared";

import { requestJson, type ApiRequestContext } from "../request";

/** 匿名也可读取公开模型价目表，不要求账号或 WebSocket 会话。 */
export function getPublicRelayPricingCurrent(ctx: ApiRequestContext): Promise<ApiResult<RelayPricingCurrentResponseBody>> {
  return readActiveRelayPricing(ctx, "/api/public/relay/pricing/current");
}

/** 读取当前登录用户可见的模型价目表，不依赖内置中转是否启用。 */
export function getRelayPricingCurrent(ctx: ApiRequestContext): Promise<ApiResult<RelayPricingCurrentResponseBody>> {
  return readActiveRelayPricing(ctx, "/api/account/relay/pricing/current");
}

/** 价目表只展示当前供应商，旧账单仍通过用量接口读取。 */
async function readActiveRelayPricing(ctx: ApiRequestContext, path: string): Promise<ApiResult<RelayPricingCurrentResponseBody>> {
  const result = await requestJson<RelayPricingCurrentResponseBody>(ctx, { method: "GET", path });
  if (!result.ok) return result;
  return { ...result, rows: result.rows.filter(row => !isRetiredEngineModel(row.modelVersion, row.providerId)) };
}
