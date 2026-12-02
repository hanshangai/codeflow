import type {
  ApiResult,
  GetCompletionHookResponseBody,
  SaveCompletionHookResponseBody,
  TestCompletionHookResponseBody,
  UpdateCompletionHookConfigInput,
} from "@codeflowai/shared";

import type { ApiRequestContext } from "./request";
import { requestJson } from "./request";

/** 读取本机全局会话钩子配置。 */
export function getCompletionHook(
  ctx: ApiRequestContext,
  opts?: { signal?: AbortSignal },
): Promise<ApiResult<GetCompletionHookResponseBody>> {
  return requestJson<GetCompletionHookResponseBody>(ctx, { method: "GET", path: "/api/client/completion-hook", signal: opts?.signal });
}

/** 保存本机全局会话钩子配置。 */
export function saveCompletionHook(
  ctx: ApiRequestContext,
  config: UpdateCompletionHookConfigInput,
): Promise<ApiResult<SaveCompletionHookResponseBody>> {
  return requestJson<SaveCompletionHookResponseBody>(ctx, { method: "POST", path: "/api/client/completion-hook", body: { config } });
}

/** 测试运行当前表单配置；不写投递记录。 */
export function testCompletionHook(
  ctx: ApiRequestContext,
  config: UpdateCompletionHookConfigInput,
  workspaceId: string | null,
): Promise<ApiResult<TestCompletionHookResponseBody>> {
  return requestJson<TestCompletionHookResponseBody>(ctx, {
    method: "POST",
    path: "/api/client/completion-hook/test",
    body: { config, ...(workspaceId ? { workspaceId } : {}) },
  });
}
