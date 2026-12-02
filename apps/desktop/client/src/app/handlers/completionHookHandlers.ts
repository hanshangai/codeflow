import type { WorkspaceId } from "@codeflowai/shared";

import { normalizeCompletionHookConfig } from "../../db/repos/completionHookRepo.js";
import type { ApiHandlerContext, ApiRequestMessage } from "../handleApiRequest.js";

/** 读取本机全局会话钩子配置。 */
export function handleCompletionHookGet(ctx: ApiHandlerContext, req: ApiRequestMessage): void {
  try {
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, config: ctx.db.completionHook.getConfig() } });
  } catch (error) {
    ctx.send({
      t: "api.res", id: req.id, status: 500,
      body: { ok: false, code: "COMPLETION_HOOK_CONFIG_INVALID", message: error instanceof Error ? error.message : "会话钩子配置读取失败" },
    });
  }
}

/** 保存本机全局会话钩子配置；校验失败返回 400，不写库。 */
export function handleCompletionHookSave(ctx: ApiHandlerContext, req: ApiRequestMessage): void {
  try {
    const config = ctx.db.completionHook.saveConfig((req.body as any)?.config);
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, config } });
  } catch (error) {
    ctx.send({
      t: "api.res", id: req.id, status: 400,
      body: {
        ok: false,
        code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "COMPLETION_HOOK_CONFIG_INVALID",
        message: error instanceof Error ? error.message : "会话钩子配置无效",
      },
    });
  }
}

/** 测试运行当前表单配置；不写投递记录，不影响任务状态。 */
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
    const config = normalizeCompletionHookConfig((req.body as any)?.config);
    const result = await runner.test(config, workspacePath);
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, ...result } });
  } catch (error) {
    ctx.send({
      t: "api.res", id: req.id, status: 400,
      body: {
        ok: false,
        code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "COMPLETION_HOOK_TEST_FAILED",
        message: error instanceof Error ? error.message : "会话钩子测试运行失败",
      },
    });
  }
}
