import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const imageThumbsSource = readFileSync(
  new URL("../src/features/messages/components/message-image-thumbs.vue", import.meta.url),
  "utf8",
);
const chatPanelSource = readFileSync(
  new URL("../src/features/chat/components/chat-panel.vue", import.meta.url),
  "utf8",
);
const composerStoreSource = readFileSync(new URL("../src/store/composer.ts", import.meta.url), "utf8");

test("消息图片预览右键菜单复用聊天右键菜单并提供复制与添加到会话", () => {
  assert.match(imageThumbsSource, /<ChatContextMenu/u);
  assert.match(imageThumbsSource, /label: "复制"/u);
  assert.match(imageThumbsSource, /label: "添加到会话"/u);
  assert.match(imageThumbsSource, /@contextmenu="openImageMenu"/u);
  assert.match(imageThumbsSource, /kind: "attach-image"/u);
});

test("图片外部动作由会话壳转交给 Composer 附件队列", () => {
  assert.match(chatPanelSource, /action\.kind === "attach-image"/u);
  assert.match(chatPanelSource, /attachImage\?\.\(action\.image\)/u);
  assert.match(composerStoreSource, /kind: "attach-image"/u);
  assert.match(composerStoreSource, /image: ComposerImageAttachmentInput/u);
});
