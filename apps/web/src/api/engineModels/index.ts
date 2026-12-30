import type {
  DeleteEngineCustomModelRequestBody,
  EngineCustomModelEntry,
  EngineType,
  ListEngineCustomModelsResponseBody,
  UpsertEngineCustomModelRequestBody,
} from "@codeflowai/shared";

import { requestJson, type ApiRequestContext } from "../request";
import { requestDesktopApi } from "../../services/desktop";

/** 仅通过桌面本机桥测试指定模型，凭据由 Client 按目录读取。 */
export function testEngineModel(workspaceId: string, engine: EngineType, modelId: string) {
  return requestDesktopApi<{ model: string; latencyMs: number }>({
    method: "engineKeys.testModel", body: { workspaceId, engine, modelId },
  });
}

/** 列出当前 Client 的自定义模型目录。 */
export function listEngineCustomModels(ctx: ApiRequestContext, workspaceId?: string) {
  const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  return requestJson<ListEngineCustomModelsResponseBody>(ctx, { method: "GET", path: `/api/engine-keys/models${qs}` });
}

/** 新增或更新当前 Client 的自定义模型。 */
export function upsertEngineCustomModel(ctx: ApiRequestContext, body: UpsertEngineCustomModelRequestBody, workspaceId?: string) {
  const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  return requestJson<{ ok: boolean; model?: EngineCustomModelEntry }>(ctx, { method: "POST", path: `/api/engine-keys/models${qs}`, body });
}

/** 删除当前 Client 的自定义模型。 */
export function deleteEngineCustomModel(ctx: ApiRequestContext, body: DeleteEngineCustomModelRequestBody, workspaceId?: string) {
  const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  return requestJson<{ ok: boolean }>(ctx, { method: "POST", path: `/api/engine-keys/models/delete${qs}`, body });
}
