import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { ROLE_SHORT_NAME_MAX_LENGTH } from "@codeflowai/shared";
import { resolveRoleShortName } from "../src/shared/roleAvatar.ts";

const formSource = readFileSync("apps/web/src/features/orchestration/components/role-definition-form.vue", "utf8");
const rosterSource = readFileSync("apps/web/src/features/composer/components/super-agent-roster.vue", "utf8");
const avatarSource = readFileSync("apps/web/src/features/composer/components/super-agent-avatar.vue", "utf8");
const composerSource = readFileSync("apps/web/src/features/composer/components/chat-composer.vue", "utf8");
const draftSource = readFileSync("apps/desktop/client/src/orchestration/assetDraftService.ts", "utf8");
const assistantPanelSource = readFileSync("apps/web/src/features/orchestration/components/AssetAssistantPanel.vue", "utf8");

test("角色简称优先显式值并回退内置映射、限制长度", () => {
  assert.equal(ROLE_SHORT_NAME_MAX_LENGTH, 12);
  assert.equal(resolveRoleShortName(" 内容策划 ", "CodeFlow 内容策划", "role-custom"), "内容策划");
  assert.equal(resolveRoleShortName("123456789012345", "x", "x"), "123456789012");
  assert.equal(resolveRoleShortName("", "评审专家", "role.dev-review"), "Review");
  assert.equal(resolveRoleShortName(null, "自定义角色", "role-custom"), "");
});

test("角色表单支持录入简称并随定义保存", () => {
  assert.match(formSource, /v-model="form\.shortName"/u);
  assert.match(formSource, /:maxlength="ROLE_SHORT_NAME_MAX_LENGTH"/u);
  assert.match(formSource, /shortName: String\(form\.value\.shortName \?\? ""\)\.trim\(\)\.slice\(0, ROLE_SHORT_NAME_MAX_LENGTH\) \|\| null/u);
  assert.match(formSource, /shortName: role\.shortName \?\? ""/u);
});

test("角色头像条展示自定义简称并在缺省时顶对齐", () => {
  assert.match(composerSource, /const shortName = option\?\.shortName \?\? ""/u);
  assert.match(rosterSource, /:short-name="item\.shortName"/u);
  assert.match(rosterSource, /align-items: flex-start/u);
  assert.match(avatarSource, /props\.shortName/u);
  assert.match(avatarSource, /v-if="captionText"/u);
});

test("资产草案保留并归一角色简称", () => {
  assert.match(draftSource, /"shortName"/u);
  assert.match(draftSource, /normalizeRoleShortName\(raw\.shortName\)/u);
  assert.match(draftSource, /shortName: role\.shortName \?\? null/u);
  assert.match(draftSource, /shortName: payload\.draft\.shortName \?\? targetRole\?\.shortName \?\? null/u);
  assert.match(assistantPanelSource, /shortName: role\.shortName \?\? null/u);
});
