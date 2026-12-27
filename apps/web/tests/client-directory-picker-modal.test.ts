import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync("apps/web/src/features/workspaces/components/client-directory-picker-modal.vue", "utf8");

test("刷新 Client 目录时不把鼠标事件对象当作加载序号", () => {
  assert.match(source, /@click="loadRoot\(\)"/u);
  assert.doesNotMatch(source, /@click="loadRoot"/u);
});
