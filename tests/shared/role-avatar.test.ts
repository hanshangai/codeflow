import assert from "node:assert/strict";
import test from "node:test";
import { ROLE_AVATAR_CHOICES, isRoleAvatarChoice, resolveRoleAvatar } from "@codeflowai/shared";

test("角色头像只取角色专属卡通头像，用户头像与非内置值被忽略", () => {
  const choices = ROLE_AVATAR_CHOICES as readonly string[];
  // 角色头像集必须全部来自角色专属目录，不能复用用户头像 /images/avatars/*。
  for (const choice of choices) assert.equal(choice.startsWith("/images/role-avatars/"), true);
  for (const avatar of ["pm-owl.svg", "tech-beaver.svg", "review-lion.svg", "test-woodpecker.svg", "delivery-penguin.svg"]) {
    assert.ok(choices.includes(`/images/role-avatars/${avatar}`), `缺少内置职业头像 ${avatar}`);
  }
  const alpha = resolveRoleAvatar({ id: "role-alpha" });
  assert.ok(choices.includes(alpha));
  const chosen = choices[3]!;
  assert.equal(resolveRoleAvatar({ id: "role-alpha", avatar: chosen }), chosen);
  // 旧 emoji、外部路径与用户头像路径都不是角色专属头像，回退默认值。
  assert.equal(resolveRoleAvatar({ id: "role-alpha", avatar: "🦊" }), alpha);
  assert.equal(resolveRoleAvatar({ id: "role-alpha", avatar: "/images/evil.svg" }), alpha);
  assert.equal(resolveRoleAvatar({ id: "role-alpha", avatar: "/images/avatars/fox.svg" }), alpha);
  assert.ok(choices.includes(resolveRoleAvatar(null)));
  assert.equal(isRoleAvatarChoice(chosen), true);
  assert.equal(isRoleAvatarChoice("🦊"), false);
  assert.equal(isRoleAvatarChoice("/images/avatars/fox.svg"), false);
  assert.equal(isRoleAvatarChoice(null), false);
});
