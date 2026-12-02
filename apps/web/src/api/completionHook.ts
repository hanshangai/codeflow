import type {
  ApiResult,
  CompletionHookInput,
  DeleteCompletionHookResponseBody,
  ListCompletionHookRunsRequestBody,
  ListCompletionHookRunsResponseBody,
  ListCompletionHooksResponseBody,
  SetCompletionHookEnabledResponseBody,
  TestCompletionHookResponseBody,
  UpsertCompletionHookResponseBody,
} from "@codeflowai/shared";

import { requestDesktopApi } from "../services/desktop";

/** 读取本机全部会话钩子。 */
export function listCompletionHooks(): Promise<ApiResult<ListCompletionHooksResponseBody>> {
  return requestDesktopApi<ListCompletionHooksResponseBody>({ method: "completionHook.list", body: {} });
}

/** 新建或更新一个会话钩子。 */
export function upsertCompletionHook(hook: CompletionHookInput): Promise<ApiResult<UpsertCompletionHookResponseBody>> {
  return requestDesktopApi<UpsertCompletionHookResponseBody>({ method: "completionHook.upsert", body: { hook } });
}

/** 删除钩子，运行记录保留。 */
export function deleteCompletionHook(id: string): Promise<ApiResult<DeleteCompletionHookResponseBody>> {
  return requestDesktopApi<DeleteCompletionHookResponseBody>({ method: "completionHook.delete", body: { id } });
}

/** 只切换启用状态。 */
export function setCompletionHookEnabled(id: string, enabled: boolean): Promise<ApiResult<SetCompletionHookEnabledResponseBody>> {
  return requestDesktopApi<SetCompletionHookEnabledResponseBody>({ method: "completionHook.setEnabled", body: { id, enabled } });
}

/** 分页读取运行记录，可按钩子过滤。 */
export function listCompletionHookRuns(body: ListCompletionHookRunsRequestBody): Promise<ApiResult<ListCompletionHookRunsResponseBody>> {
  return requestDesktopApi<ListCompletionHookRunsResponseBody>({ method: "completionHook.runs", body });
}

/** 测试运行当前表单，不写投递记录。 */
export function testCompletionHook(hook: CompletionHookInput, workspaceId: string | null): Promise<ApiResult<TestCompletionHookResponseBody>> {
  return requestDesktopApi<TestCompletionHookResponseBody>({
    method: "completionHook.test",
    body: { hook, ...(workspaceId ? { workspaceId } : {}) },
  });
}
