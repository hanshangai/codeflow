import { ROLE_SHORT_NAME_MAX_LENGTH } from "@codeflowai/shared";

export { isRoleAvatarChoice, resolveRoleAvatar, ROLE_AVATAR_CHOICES } from "@codeflowai/shared";

/** 由 roleId 稳定生成角色头像底色（色相 0-359），用于无上传头像期的占位。 */
export function roleAvatarColor(roleId: string): string {
  let hash = 0;
  for (let index = 0; index < roleId.length; index += 1) {
    hash = (hash * 31 + roleId.charCodeAt(index)) % 360;
  }
  return `hsl(${hash} 45% 55%)`;
}

/** 角色头像首字；名称缺省时回退 roleId。 */
export function roleAvatarInitial(roleId: string, name?: string | null): string {
  return (String(name ?? "").trim() || roleId).trim().slice(0, 1).toUpperCase();
}

/** 内置角色在头像下展示的英文短名；自定义角色不显示，避免撑开头像行。 */
const ROLE_AVATAR_SHORT_NAMES: Readonly<Record<string, string>> = {
  产品经理: "PM",
  技术专家: "Tech",
  评审专家: "Review",
  代码评审专家: "Review",
  需求分析师: "Req",
  "UI/UX 设计师": "UI",
  架构设计师: "Arch",
  软件工程师: "Dev",
  工程评审师: "Review",
  测试专家: "E2E",
  测试工程师: "E2E",
  交付专员: "Delivery",
};

/** 角色目录尚未加载时，按内置角色 ID 保留简称。 */
const ROLE_AVATAR_SHORT_NAMES_BY_ID: Readonly<Record<string, string>> = {
  "role.dev-review": "Review",
  "role.e2e": "E2E",
};

/** 按角色名或稳定 ID 返回头像下方英文短名；未匹配内置角色时返回空串。 */
export function roleAvatarShortName(name?: string | null, roleId?: string | null): string {
  return ROLE_AVATAR_SHORT_NAMES[String(name ?? "").trim()]
    ?? ROLE_AVATAR_SHORT_NAMES_BY_ID[String(roleId ?? "").trim()]
    ?? "";
}

/** 优先使用角色显式简称，否则回退内置角色名称/ID 简称；超出长度上限时截断。 */
export function resolveRoleShortName(shortName?: string | null, name?: string | null, roleId?: string | null): string {
  const explicit = String(shortName ?? "").trim().slice(0, ROLE_SHORT_NAME_MAX_LENGTH);
  return explicit || roleAvatarShortName(name, roleId);
}
