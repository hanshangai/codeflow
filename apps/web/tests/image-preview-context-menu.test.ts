import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const imagePreviewSource = readFileSync(
  new URL("../src/shared/components/ImagePreview.vue", import.meta.url),
  "utf8",
);

test("会话框图片附件预览右键菜单提供复制图片", () => {
  assert.match(imagePreviewSource, /<ChatContextMenu/u);
  assert.match(imagePreviewSource, /label: "复制"/u);
  assert.match(imagePreviewSource, /@contextmenu="openImageMenu"/u);
  assert.match(imagePreviewSource, /copyImageToClipboard/);
  assert.match(imagePreviewSource, /已复制图片/u);
  assert.match(imagePreviewSource, /document\.addEventListener\("mousedown", onImageMenuDismiss/u);
});
