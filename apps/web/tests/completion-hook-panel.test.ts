import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");

function read(relativePath: string): string {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

test("会话钩子面板包含使用说明、变量与测试运行", () => {
  const source = read("src/features/settings/components/completion-hook-panel.vue");
  assert.match(source, /使用说明/);
  assert.match(source, /CODEFLOW_HOOK_SOURCE/);
  assert.match(source, /CODEFLOW_WORKSPACE_PATH/);
  assert.match(source, /测试运行/);
  assert.match(source, /不继承 API Key/);
  assert.match(source, /会话、编排与定时任务|会话：正常完成/);
});

test("会话钩子面板配置待补充触发并默认开启", () => {
  const source = read("src/features/settings/components/completion-hook-panel.vue");
  assert.match(source, /turnAwaitingInput: true/);
  assert.match(source, /form\.turnAwaitingInput = hook\.triggers\.turn\.awaitingInput/);
  assert.match(source, /awaitingInput: form\.turnAwaitingInput/);
  assert.match(source, /v-model:checked="form\.turnAwaitingInput">待补充<\/a-checkbox>/);
  assert.match(source, /t\.turn\.awaitingInput \? "待补充" : ""/);
});

test("会话钩子面板支持列表、新建编辑与运行记录", () => {
  const source = read("src/features/settings/components/completion-hook-panel.vue");
  assert.match(source, /PlusOutlined/);
  assert.match(source, /ReloadOutlined/);
  assert.match(source, /<a-popover/);
  assert.match(source, /aria-label="使用说明"/);
  assert.match(source, /key="hooks" tab="会话钩子"/);
  assert.match(source, /key="runs" tab="运行记录"/);
  assert.match(source, /<a-table/);
  assert.match(source, /setCompletionHookEnabled/);
  assert.match(source, /deleteCompletionHook/);
  assert.match(source, /listCompletionHookRuns/);
  assert.match(source, /记录/);
  // Ant Alert 只渲染 message/description 插槽，输出必须放在 description 才能显示。
  assert.match(source, /<template #description>[\s\S]*completion-hook__output/u);
});

test("系统设置面板提供会话钩子菜单与渲染", () => {
  const access = read("src/features/admin/systemPanelAccess.ts");
  assert.match(access, /"completion-hook": \{ key: "completion-hook", label: "会话钩子", group: "settings" \}/);
  assert.match(access, /"scheduled-tasks", "completion-hook"/);
  const layout = read("src/features/admin/components/admin-layout.vue");
  assert.match(layout, /import CompletionHookPanel/);
  assert.match(layout, /admin\.activePanel === 'completion-hook'/);
});

test("面板类型包含会话钩子", () => {
  const source = read("src/store/admin.ts");
  assert.match(source, /"completion-hook"/);
});

test("移动端设置提供会话钩子入口并跳转系统设置面板", () => {
  const tabSource = read("src/layouts/mobile/mobile-settings-tab.vue");
  assert.match(tabSource, /panel: 'completion-hook'/);
  assert.match(tabSource, /会话钩子/);
});

test("会话钩子宽表格在内容视口内滚动以保留横向滚动条", () => {
  const source = read("src/features/settings/components/completion-hook-panel.vue");
  const layout = read("src/features/admin/components/admin-layout.vue");
  assert.match(source, /wrapper-class-name="completion-hook__body"/u);
  assert.match(source, /class="completion-hook__table"/u);
  assert.match(source, /:scroll="\{ x: 1000, y: '100%' \}"/u);
  assert.match(source, /:scroll="\{ x: 900, y: '100%' \}"/u);
  assert.match(source, /\.completion-hook__table :deep\(\.ant-table-body\) \{\s*flex: 1 1 auto;\s*min-height: 0;\s*overflow: auto !important;/u);
  assert.match(layout, /const internalScrollPanels = new Set<AdminPanel>\(\[[\s\S]*?"completion-hook"/u);
});
