import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const layoutSource = fs.readFileSync("apps/web/src/layouts/mobile/mobile-layout.vue", "utf8");
const historySource = fs.readFileSync("apps/web/src/features/office-h5/components/H5ThreadHistoryPanel.vue", "utf8");
const preferencesSource = fs.readFileSync("apps/web/src/features/office-h5/components/H5ThreadPreferencesPanel.vue", "utf8");
const chatPanelSource = fs.readFileSync("apps/web/src/features/chat/components/chat-panel.vue", "utf8");
const composerSource = fs.readFileSync("apps/web/src/features/composer/components/chat-composer.vue", "utf8");
const messageItemSource = fs.readFileSync("apps/web/src/features/messages/components/items/message-item.vue", "utf8");

test("H5 chat menu exposes history search and conversation preferences", () => {
  assert.match(layoutSource, /搜索会话历史/u);
  assert.match(layoutSource, /会话设置/u);
  assert.match(layoutSource, /openH5ThreadTool\('thread-history'\)/u);
  assert.match(layoutSource, /openH5ThreadTool\('thread-preferences'\)/u);
  assert.match(layoutSource, /<H5ThreadHistoryPanel/u);
  assert.match(layoutSource, /<H5ThreadPreferencesPanel/u);
});

test("history search supports keyword, date scopes, pagination and message location", () => {
  for (const label of ["全部时间", "今天", "近 7 天", "近 30 天", "自定义", "加载更早消息"]) {
    assert.match(historySource, new RegExp(label, "u"));
  }
  assert.match(historySource, /chat\.loadThreadPage/u);
  assert.match(layoutSource, /locateThreadMessage/u);
  // 暴露项可随会话切换需要扩展，但 locateMessage 必须保留，否则历史搜索无法定位消息。
  assert.match(chatPanelSource, /defineExpose\(\{[^}]*\blocateMessage\b[^}]*\}\)/u);
  assert.match(messageItemSource, /:data-message-id="String\(item\.id\)"/u);
});

test("conversation preferences reuse model and thread preference owners without single Agent selection", () => {
  for (const label of ["模型", "推理强度", "计划模式"]) {
    assert.match(preferencesSource, new RegExp(label, "u"));
  }
  assert.doesNotMatch(preferencesSource, /当前会话角色|不使用 Agent|refreshRoles/u, "单 Agent 选择已移除");
  assert.match(preferencesSource, /engines\.refresh/u);
  assert.match(preferencesSource, /chat\.patchThreadPrefs/u);
  assert.match(preferencesSource, /chat\.saveThreadPrefs/u);
  assert.match(preferencesSource, /threadPrefsHydrated/u);
  assert.match(preferencesSource, /chat\.refreshThreadPrefs/u);
  assert.match(preferencesSource, /finally\s*\{/u);
});

test("H5 thread subpages keep a fixed back header and internal scrolling", () => {
  assert.match(layoutSource, /mobile-page__header--centered/u);
  assert.match(layoutSource, /mobile-page__back mobile-page__back--plain/u);
  assert.match(historySource, /height: 100%; min-height: 0/u);
  assert.match(historySource, /overflow-y: auto/u);
  assert.match(preferencesSource, /height: 100%; min-height: 0; overflow-y: auto/u);
});

test("H5 thread detail uses its dedicated header, action sheet and compact composer", () => {
  assert.match(layoutSource, /mobile-page--h5-chat/u);
  assert.match(layoutSource, /h5-thread-menu-drawer/u);
  assert.match(layoutSource, /:surface="isH5Surface \? 'h5' : 'default'"/u);
  assert.match(chatPanelSource, /chat-panel--h5/u);
  assert.match(chatPanelSource, /:surface="props\.surface"/u);
  assert.match(composerSource, /composer--h5/u);
  assert.match(composerSource, /props\.surface !== 'h5'/u);
  assert.match(composerSource, /PaperClipOutlined/u);
  assert.match(composerSource, /SendOutlined/u);
});

test("H5 thread action sheet summarizes real model prefs and closes with correct analytics", () => {
  assert.doesNotMatch(layoutSource, /模型、强度与计划模式/u, "不再使用与设置入口重复的说明文案");
  assert.match(layoutSource, /resolveThreadPrefsWithCatalogDefaults\(engine, prefs\)/u);
  assert.match(layoutSource, /getEngineModelInfo\(engine, modelId\)\?\.displayName/u);
  assert.match(layoutSource, /class="h5-thread-menu__context"[\s\S]*?aria-label="会话设置"[\s\S]*?openH5ThreadTool\('thread-preferences'\)/u);
  assert.match(layoutSource, /<IconClaude[\s\S]*?<IconCodex[\s\S]*?<IconDsh[\s\S]*?<IconAntigravity/u);
  assert.match(layoutSource, /data-analytics-event="mobile_layout_thread_menu_close"/u);
  assert.doesNotMatch(layoutSource, /threadMenuOpen = false" data-analytics-event="mobile_layout_thread_menu_open"/u);
});
