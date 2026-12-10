import type { WorkspaceId } from "@codeflowai/shared";

import { normalizeCompletionHookInput } from "../../db/repos/completionHookRepo.js";
import type { ApiHandlerContext, ApiRequestMessage } from "../handleApiRequest.js";

/** 按配置错误码映射 HTTP 状态，未知错误保持 400 显式失败。 */
function errorStatus(error: unknown): number {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "COMPLETION_HOOK_NOT_FOUND") return 404;
  if (code === "COMPLETION_HOOK_LIMIT_EXCEEDED") return 409;
  return 400;
}

function errorCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : fallback;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** 返回全部钩子，按排序展示。 */
export function handleCompletionHookList(ctx: ApiHandlerContext, req: ApiRequestMessage): void {
  try {
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, hooks: ctx.db.completionHook.list() } });
  } catch (error) {
    ctx.send({ t: "api.res", id: req.id, status: 500, body: { ok: false, code: errorCode(error, "COMPLETION_HOOK_LIST_FAILED"), message: errorMessage(error, "会话钩子读取失败") } });
  }
}

/** 新建或更新单个钩子；超过数量上限返回 409。 */
export function handleCompletionHookUpsert(ctx: ApiHandlerContext, req: ApiRequestMessage): void {
  try {
    const hook = ctx.db.completionHook.upsert((req.body as any)?.hook);
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, hook } });
  } catch (error) {
    ctx.send({ t: "api.res", id: req.id, status: errorStatus(error), body: { ok: false, code: errorCode(error, "COMPLETION_HOOK_CONFIG_INVALID"), message: errorMessage(error, "会话钩子配置无效") } });
  }
}

/** 删除钩子；运行记录保留。 */
export function handleCompletionHookDelete(ctx: ApiHandlerContext, req: ApiRequestMessage): void {
  try {
    const deleted = ctx.db.completionHook.delete(String((req.body as any)?.id ?? ""));
    if (!deleted) {
      ctx.send({ t: "api.res", id: req.id, status: 404, body: { ok: false, code: "COMPLETION_HOOK_NOT_FOUND", message: "会话钩子不存在" } });
      return;
    }
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, deleted } });
  } catch (error) {
    ctx.send({ t: "api.res", id: req.id, status: errorStatus(error), body: { ok: false, code: errorCode(error, "COMPLETION_HOOK_DELETE_FAILED"), message: errorMessage(error, "会话钩子删除失败") } });
  }
}

/** 只切换启用位。 */
export function handleCompletionHookSetEnabled(ctx: ApiHandlerContext, req: ApiRequestMessage): void {
  try {
    const hook = ctx.db.completionHook.setEnabled(String((req.body as any)?.id ?? ""), Boolean((req.body as any)?.enabled));
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, hook } });
  } catch (error) {
    ctx.send({ t: "api.res", id: req.id, status: errorStatus(error), body: { ok: false, code: errorCode(error, "COMPLETION_HOOK_TOGGLE_FAILED"), message: errorMessage(error, "会话钩子状态更新失败") } });
  }
}

/** 运行记录分页；可按钩子过滤。 */
export function handleCompletionHookRuns(ctx: ApiHandlerContext, req: ApiRequestMessage): void {
  try {
    const body = (req.body ?? {}) as { hookId?: unknown; offset?: unknown; limit?: unknown };
    const result = ctx.db.completionHook.listRuns({
      hookId: typeof body.hookId === "string" ? body.hookId : null,
      offset: typeof body.offset === "number" ? body.offset : 0,
      limit: typeof body.limit === "number" ? body.limit : 50,
    });
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, ...result } });
  } catch (error) {
    ctx.send({ t: "api.res", id: req.id, status: 500, body: { ok: false, code: errorCode(error, "COMPLETION_HOOK_RUNS_FAILED"), message: errorMessage(error, "会话钩子运行记录读取失败") } });
  }
}

/** 测试运行当前表单配置；不写投递记录。 */
export async function handleCompletionHookTest(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const runner = ctx.completionHookRunner;
  if (!runner) {
    ctx.send({ t: "api.res", id: req.id, status: 503, body: { ok: false, code: "COMPLETION_HOOK_RUNNER_UNAVAILABLE", message: "会话钩子执行器未就绪" } });
    return;
  }
  const workspaceId = String((req.body as any)?.workspaceId ?? "").trim();
  let workspacePath: string | null = null;
  if (workspaceId) {
    if (!ctx.workspaces.has(workspaceId as WorkspaceId)) {
      ctx.send({ t: "api.res", id: req.id, status: 404, body: { ok: false, code: "WORKSPACE_NOT_FOUND", message: `未知 workspaceId：${workspaceId}` } });
      return;
    }
    workspacePath = ctx.workspaces.get(workspaceId as WorkspaceId) ?? null;
  }
  try {
    const raw = (req.body as any)?.hook;
    // 测试运行只验证脚本，未命名表单使用默认名称，避免被保存校验拦住。
    const hook = normalizeCompletionHookInput({
      ...(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}),
      name: String((raw as { name?: unknown } | null)?.name ?? "").trim() || "测试钩子",
    });
    const result = await runner.test(hook, workspacePath);
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, ...result } });
  } catch (error) {
    ctx.send({ t: "api.res", id: req.id, status: 400, body: { ok: false, code: errorCode(error, "COMPLETION_HOOK_TEST_FAILED"), message: errorMessage(error, "会话钩子测试运行失败") } });
  }
}
