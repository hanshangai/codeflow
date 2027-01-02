import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("new conversation defaults to Claude and keeps Claude first", () => {
  const modalSource = fs.readFileSync("apps/web/src/features/threads/components/create-thread-modal.vue", "utf8");
  const listSource = fs.readFileSync("apps/web/src/features/threads/components/thread-list.vue", "utf8");

  assert.match(modalSource, /const ENGINE_CREATE_ORDER: EngineType\[\] = \["claude", "codex", "antigravity", "dsh"\]/u);
  assert.match(modalSource, /const engine = ref<EngineType>\("claude"\)/u);
  assert.match(modalSource, /resolveInitialEngine\(props\.defaultEngine \?\? "claude"\)/u);
  assert.ok(
    modalSource.indexOf('<a-radio value="claude"') < modalSource.indexOf('<a-radio value="codex"'),
    "Claude should be listed before Codex in the create conversation modal",
  );
  assert.match(listSource, /<CreateThreadModal[\s\S]*?default-engine="claude"/u);
});

test("composer settings uses an accessible icon button", () => {
  const source = fs.readFileSync("apps/web/src/features/composer/components/chat-composer.vue", "utf8");

  assert.match(source, /SettingOutlined/u);
  assert.match(source, /<a-button[^>]*aria-label="设置"[^>]*title="设置"[\s\S]*?<SettingOutlined/u);
  assert.doesNotMatch(source, />⚙<\/a-button>/u);
});

// 会话面板顶部标题栏已移除，重启 Codex 入口自此只由会话列表菜单提供。
test("Codex app-server restart is exposed only from the thread list menus", () => {
  const listSource = fs.readFileSync("apps/web/src/features/threads/components/thread-list.vue", "utf8");

  assert.match(listSource, /function confirmRestartCodexAppServer\(item: ThreadSummary\)/u);
  assert.match(listSource, /function isLocalCodexThread\(item: ThreadSummary\)/u);
  assert.match(listSource, /重启 Codex（CodeFlow 未连接）/u);
  assert.match(listSource, /<a-menu-item[^>]*@click="confirmRestartCodexAppServer\(item\)"[^>]*>[\s\S]*?restartCodexMenuLabel\(\)[\s\S]*?<\/a-menu-item>/u);

  const actionMenus = [...listSource.matchAll(/<a-menu>[\s\S]*?@click="confirmClear\(item\)"[\s\S]*?<\/a-menu>/gu)].map((match) => match[0]);
  assert.equal(actionMenus.length, 2, "both thread-list layouts should expose the action menu");
  for (const menuSource of actionMenus) {
    const clearIndex = menuSource.indexOf('@click="confirmClear(item)"');
    const inspectorIndex = menuSource.indexOf('@click="toggleInspector"');
    const restartIndex = menuSource.indexOf('@click="confirmRestartCodexAppServer(item)"');
    const deleteIndex = menuSource.indexOf('@click="confirmDelete(item)"', clearIndex);
    assert.ok(clearIndex < inspectorIndex, "debug should follow clear history");
    assert.ok(inspectorIndex < restartIndex, "restart Codex should follow debug");
    assert.ok(deleteIndex >= 0, "delete should remain available for writable sessions");
    if (restartIndex >= 0) assert.ok(restartIndex < deleteIndex, "delete should remain after restart Codex");
  }
});

test("知识协作与孤立知识执行会话提供手动删除入口", () => {
  const source = fs.readFileSync("apps/web/src/features/threads/components/thread-list.vue", "utf8");
  assert.match(source, /<a-menu-item v-if="canDeleteThread\(item\)" @click="confirmDelete\(item\)">[\s\S]*?删除/u);
  const orphanSection = source.slice(source.indexOf("其他编排会话"), source.indexOf("ui.threadFilterTab === 'knowledge'"));
  assert.match(orphanSection, /@click="confirmDelete\(item\)"/u);
});

test("thread load 回放不会用空 binding 覆盖已有引擎会话 ID", () => {
  const source = fs.readFileSync("apps/web/src/store/chat.ts", "utf8");

  assert.match(source, /assignLoadedConversationState\(state, replayed\.state\);/u);
  assert.match(source, /assignLoadedConversationState\(currentState, replayed\.state\);/u);
  assert.match(source, /const previousEngineSessionId = String\(target\.engineSessionId \?\? ""\)\.trim\(\);[\s\S]*?const replayedEngineSessionId = String\(target\.engineSessionId \?\? ""\)\.trim\(\);[\s\S]*?target\.engineSessionId = replayedEngineSessionId \|\| previousEngineSessionId \|\| null;/u);
  assert.match(source, /assignConversationState\(state, createEmptyConversationState\(threadId\)\);/u);
});

test("engine key list renders the complete key with wrapping", () => {
  const source = fs.readFileSync("apps/web/src/features/settings/components/engine-keys-panel.vue", "utf8");

  assert.match(source, /<span class="ek-panel__item-key mono">\{\{ k\.apiKey\.trim\(\) \? k\.apiKey :/u);
  assert.doesNotMatch(source, /function maskKey\(/u);
  assert.match(source, /\.ek-panel__item-key \{[\s\S]*?overflow-wrap: anywhere;[\s\S]*?word-break: break-all;/u);
});
