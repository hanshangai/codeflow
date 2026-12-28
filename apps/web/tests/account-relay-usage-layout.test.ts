import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const layoutSource = readFileSync(new URL("../src/features/admin/components/admin-layout.vue", import.meta.url), "utf8");

test("relay usage table keeps horizontal scroll inside the admin content viewport", () => {
  const internalScrollPanels = layoutSource.match(/const internalScrollPanels = new Set<AdminPanel>\(\[([\s\S]*?)\]\);/u)?.[1] ?? "";
  const contentRule = layoutSource.match(/\.admin-layout__content \{([\s\S]*?)\n\}/u)?.[1] ?? "";
  const panelSource = readFileSync(new URL("../src/features/admin/components/account-relay-usage-panel.vue", import.meta.url), "utf8");

  assert.match(internalScrollPanels, /"relay-self-usage"/u);
  assert.match(contentRule, /min-height: 0;/u);
  assert.match(contentRule, /overflow: auto;/u);
  assert.match(layoutSource, /\.admin-layout__content--internal-scroll \{\s*overflow: hidden;/u);
  assert.match(panelSource, /:scroll="\{ x: 'max-content', y: '100%' \}"/u);
  assert.match(panelSource, /\.relay-self-usage__table :deep\(\.ant-table-body\) \{\s*flex: 1 1 auto;\s*min-height: 0;\s*overflow: auto !important;/u);
});
