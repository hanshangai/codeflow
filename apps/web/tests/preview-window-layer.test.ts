import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const previewWindowSource = readFileSync(
  new URL("../src/features/explorer/components/explorer-preview-window.vue", import.meta.url),
  "utf8",
);
const appSource = readFileSync(new URL("../src/App.vue", import.meta.url), "utf8");
const fileChangesSource = readFileSync(
  new URL("../src/features/chat/components/file-changes-panel.vue", import.meta.url),
  "utf8",
);
const chatWorkflowSource = readFileSync(
  new URL("../src/features/chat/components/chat-workflow-panel.vue", import.meta.url),
  "utf8",
);
const chatArtifactPreviewSource = readFileSync(
  new URL("../src/features/chat/components/chat-artifact-preview.vue", import.meta.url),
  "utf8",
);
const artifactBrowserSource = readFileSync(
  new URL("../src/features/orchestration/components/artifact-browser.vue", import.meta.url),
  "utf8",
);
const nodeDetailSource = readFileSync(
  new URL("../src/features/orchestration/components/node-execution-detail.vue", import.meta.url),
  "utf8",
);
const knowledgePickerSource = readFileSync(
  new URL("../src/features/orchestration/components/knowledge-source-picker-modal.vue", import.meta.url),
  "utf8",
);
const composerSource = readFileSync(
  new URL("../src/features/composer/components/chat-composer.vue", import.meta.url),
  "utf8",
);
const messageItemSource = readFileSync(
  new URL("../src/features/messages/components/items/message-item.vue", import.meta.url),
  "utf8",
);

test("desktop fullscreen preview leaves the 44px app topbar uncovered and reaches the bottom", () => {
  assert.match(previewWindowSource, /explorer-preview-modal--desktop-fullscreen/u);
  assert.match(previewWindowSource, /top: 44px !important/u);
  assert.match(previewWindowSource, /bottom: 0 !important/u);
  assert.doesNotMatch(previewWindowSource, /calc\(100dvh - 44px\)/u);
});

test("preview window renders title actions without the default modal close button", () => {
  assert.match(previewWindowSource, /closable: false/u);
  assert.match(previewWindowSource, /aria-label="关闭预览"/u);
});

test("file changes fullscreen modals also start below the desktop topbar", () => {
  assert.match(fileChangesSource, /file-changes-diff-modal--desktop-fullscreen/u);
  assert.match(fileChangesSource, /file-changes-preview-modal--desktop-fullscreen/u);
  assert.match(fileChangesSource, /top: 44px !important/u);
  assert.match(fileChangesSource, /bottom: 0 !important/u);
  assert.doesNotMatch(fileChangesSource, /calc\(100dvh - (?:44|56)px\)/u);
  assert.match(fileChangesSource, /file-changes-diff-modal--desktop-fullscreen \.ant-modal > div:first-child/u);
  assert.match(fileChangesSource, /aria-label="关闭文件差异弹框"/u);
  assert.match(fileChangesSource, /aria-label="关闭文件预览弹框"/u);
});

test("同类全屏预览弹窗统一使用自定义标题栏与完整高度链", () => {
  const modalSources = [
    ["file-changes-panel", fileChangesSource],
    ["artifact-browser", artifactBrowserSource],
    ["node-execution-detail", nodeDetailSource],
    ["knowledge-source-picker", knowledgePickerSource],
    ["chat-composer", composerSource],
    ["message-item", messageItemSource],
  ];
  for (const [name, source] of modalSources) {
    assert.match(source, /:closable="false"/u, `${name} 关闭按钮应放进自定义标题栏`);
    assert.match(source, /aria-label="关闭[^"]*"/u, `${name} 自定义关闭按钮缺少 aria-label`);
    assert.match(source, /min-height: 56px;\s*padding: 0;/u, `${name} 标题栏高度应为 56px，窗口态左内边距由内容内边距承担`);
    assert.match(source, /--fullscreen \.ant-modal-header[\s\S]*?padding: 0 24px;/u, `${name} 全屏态标题栏需补齐左内边距`);
    assert.match(source, /--desktop-fullscreen/u, `${name} 需要桌面全屏顶栏偏移`);
    assert.match(source, /top: 44px !important;\s*bottom: 0 !important;\s*height: auto !important;/u, `${name} 桌面全屏应使用 top/bottom 锚定`);
    assert.match(source, /--desktop-fullscreen \.ant-modal > div:first-child/u, `${name} 需补齐焦点容器高度`);
    assert.match(source, /\.ant-modal-body\)\s*\{\s*display: flex;\s*flex-direction: column;/u, `${name} 全屏 body 需为纵向 flex 容器`);
    assert.doesNotMatch(source, /calc\(100% - 44px\)/u, `${name} 不应再为默认关闭按钮预留 44px`);
    assert.doesNotMatch(source, /calc\(100dvh - (?:44|56)px\)/u, `${name} 全屏高度不应按视口/标题高度硬算`);
  }
  assert.match(artifactBrowserSource, /aria-label="关闭结果版本对比弹框"/u);
  assert.match(nodeDetailSource, /aria-label="关闭节点产出版本对比弹框"/u);
  assert.match(nodeDetailSource, /aria-label="关闭交付物 Git 差异弹框"/u);
  assert.match(knowledgePickerSource, /aria-label="关闭知识源选择弹框"/u);
  assert.match(composerSource, /aria-label="关闭附件预览"/u);
  assert.match(messageItemSource, /aria-label="关闭附件预览"/u);
});

test("file changes toolbar chip has no caret and popup provides a close button", () => {
  assert.doesNotMatch(fileChangesSource, /fc-bar__chip-toggle/u);
  assert.match(fileChangesSource, /class="fc-bar__close"/u);
});

test("workflow artifact and node detail fullscreen modals stay below the desktop topbar", () => {
  assert.match(chatArtifactPreviewSource, /chat-workflow__preview-modal--desktop-fullscreen/u);
  assert.match(chatWorkflowSource, /chat-workflow__node-detail-modal--desktop-fullscreen/u);
  assert.match(chatWorkflowSource, /top: 44px !important/u);
  assert.match(chatWorkflowSource, /bottom: 0 !important/u);
  assert.doesNotMatch(chatWorkflowSource, /calc\(100dvh - 44px\)/u, "桌面全屏用 top/bottom 锚定，避免视口单位缝隙");
  // 补齐 Ant Design 焦点容器高度并让 body 成为纵向 flex，预览内容才有确定高度可滚动。
  assert.match(chatArtifactPreviewSource, /chat-workflow__preview-modal--desktop-fullscreen \.ant-modal > div:first-child/u);
  assert.match(chatArtifactPreviewSource, /chat-workflow__preview-modal--fullscreen \.ant-modal-body\) \{ display: flex; flex-direction: column;/u);
  assert.match(chatWorkflowSource, /chat-workflow__node-detail-modal--fullscreen \.ant-modal-body\) \{ display: flex; flex-direction: column;/u);
});

test("workflow preview modals use a styled titlebar with grouped fullscreen and close actions", () => {
  assert.match(chatWorkflowSource, /:closable="false"/u, "关闭按钮统一放进自定义标题栏，避免与默认按钮错位");
  assert.match(chatArtifactPreviewSource, /chat-workflow__preview-actions/u);
  assert.match(chatWorkflowSource, /chat-workflow__node-detail-actions/u);
  assert.match(chatArtifactPreviewSource, /aria-label="关闭产物预览弹框"/u);
  assert.match(chatWorkflowSource, /aria-label="关闭节点详情弹框"/u);
  assert.match(chatArtifactPreviewSource, /chat-workflow__preview-modal \.ant-modal-header/u);
  assert.match(chatWorkflowSource, /min-height: 56px; padding: 0;/u, "窗口态标题栏左内边距由弹窗内容内边距承担");
  assert.match(chatArtifactPreviewSource, /chat-workflow__preview-modal--fullscreen \.ant-modal-header[\s\S]*?padding: 0 24px;/u, "全屏态标题栏补齐左内边距");
});

test("keeps desktop preview windows above the global preview taskbar layer", () => {
  const baseZ = Number(previewWindowSource.match(/const BASE_Z = (\d+);/u)?.[1]);
  const fullscreenBaseZ = Number(previewWindowSource.match(/const FULLSCREEN_BASE_Z = (\d+);/u)?.[1]);
  const taskbarZ = Number(appSource.match(/\.preview-taskbar\s*\{[\s\S]*?z-index:\s*(\d+);/u)?.[1]);

  assert.ok(Number.isFinite(baseZ));
  assert.ok(Number.isFinite(fullscreenBaseZ));
  assert.ok(Number.isFinite(taskbarZ));
  assert.ok(baseZ > taskbarZ);
  assert.ok(fullscreenBaseZ > baseZ);
});
