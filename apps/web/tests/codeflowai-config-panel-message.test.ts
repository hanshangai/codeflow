import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(
  new URL("../src/features/settings/components/codeflowai-config-panel.vue", import.meta.url),
  "utf8",
);

test("duplicate config load failures replace one message instead of stacking", () => {
  assert.match(source, /const CONFIG_LOAD_ERROR_MESSAGE_KEY = "codeflowai-config-load-error";/u);
  assert.match(
    source,
    /message\.error\(\{\s*content: e instanceof Error \? e\.message : String\(e\),\s*key: CONFIG_LOAD_ERROR_MESSAGE_KEY,\s*duration: 3,/u,
  );
});

test("workspace document directory and file index settings share one configuration card", () => {
  assert.equal((source.match(/class="codeflowai-cfg__group"/gu) ?? []).length, 1);
  const documentIndex = source.indexOf('label="工作区文档目录"');
  const fileIndexSubsection = source.indexOf('class="codeflowai-cfg__subsection"');
  const fileIndexTitle = source.indexOf('class="codeflowai-cfg__group-title"');
  assert.ok(documentIndex >= 0 && fileIndexSubsection > documentIndex && fileIndexTitle > fileIndexSubsection);
  assert.match(source, /\.codeflowai-cfg__subsection \{\s*padding-top: 10px;\s*border-top: 1px solid var\(--app-border\);/u);
});
