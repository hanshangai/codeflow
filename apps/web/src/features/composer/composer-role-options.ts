import { resolveRoleAvatar, type RoleDefinition, type WorkspaceId } from "@codeflowai/shared";

import { createApiResultError, type ApiRequestContext } from "../../api/request";
import { listOrchRoles } from "../../api/orchestration";
import { resolveRoleShortName } from "../../shared/roleAvatar";

type RoleWithAvailability = RoleDefinition & {
  availability?: { available?: boolean; message?: string | null };
};

export type ComposerRoleOption = {
  label: string;
  value: string;
  title: string;
  /** 角色头像下方简称：优先角色自定义简称，否则沿用内置角色映射。 */
  shortName: string;
  /** 角色卡通头像（显式配置或按 roleId 生成的默认值）。 */
  avatar: string;
};

export type ComposerRoleListLoader = typeof listOrchRoles;

/** 将目标 Client 的可用角色转为 Super Agent 头像条选项，失败时保持 API 的显式错误语义。 */
export async function loadComposerRoleOptions(
  ctx: ApiRequestContext,
  workspaceId: WorkspaceId,
  loader: ComposerRoleListLoader = listOrchRoles,
): Promise<ComposerRoleOption[]> {
  const result = await loader(ctx, workspaceId, "execution");
  if (!result.ok) throw createApiResultError(result);

  return (result.roles as RoleWithAvailability[])
    .filter((role) => role.availability?.available !== false)
    .map((role) => ({
      label: role.name || role.id,
      value: role.id,
      title: role.description || role.name || role.id,
      shortName: resolveRoleShortName(role.shortName, role.name, role.id),
      avatar: resolveRoleAvatar(role),
    }));
}
