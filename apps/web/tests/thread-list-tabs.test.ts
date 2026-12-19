import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { matchesThreadListScope } from "@codeflowai/shared";

test("会话列表不再提供规格 tab，历史选择静默回退到普通会话", () => {
  const source = readFileSync(new URL("../src/features/threads/components/thread-list.vue", import.meta.url), "utf8");
  assert.doesNotMatch(source, /title: "规格会话"/u);
  assert.match(source, /title: "普通会话", payload: \{ name: "普通会话" \}/u);
  assert.match(source, /title: "协作会话", payload: \{ name: "协作会话" \}/u);
  assert.match(source, /title: "归档会话", payload: \{ name: "归档会话" \}/u);
  assert.match(source, /ui\.threadFilterTab = "current"/u);
});

test("知识会话范围包含协作、执行与复检线程", () => {
  for (const threadSubtype of ["knowledge-conversation", "knowledge-assets", "knowledge-review"] as const) {
    assert.equal(matchesThreadListScope({ archived: false, threadSubtype } as any, "knowledge"), true, threadSubtype);
  }
});

test("普通列表沿用已加载顺序，活动时间更新不再触发定时重排", () => {
  const source = readFileSync(new URL("../src/features/threads/components/thread-list.vue", import.meta.url), "utf8");
  assert.match(source, /if \(filter !== "knowledge" && filter !== "all"\) return visible;/u);
  assert.match(source, /return \[\.\.\.visible, \.\.\.cached\]\.sort\(compareThreadsForCurrentSort\);/u);
  assert.doesNotMatch(source, /sortGate|scheduleSortGate|threadSortSignature|SORT_REORDER_INTERVAL_MS/u);
});
