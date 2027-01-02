import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const messagesCss = fs.readFileSync("apps/web/src/styles/messages.css", "utf8");
const reasoningSource = fs.readFileSync("apps/web/src/features/messages/components/items/reasoning-item.vue", "utf8");
const reviewSource = fs.readFileSync("apps/web/src/features/messages/components/items/review-item.vue", "utf8");
const exploreSource = fs.readFileSync("apps/web/src/features/messages/components/items/explore-item.vue", "utf8");
const approvalSource = fs.readFileSync("apps/web/src/features/messages/components/items/approval-request-item.vue", "utf8");
const processDetailsSource = fs.readFileSync("apps/web/src/features/messages/components/process-details.vue", "utf8");

/** 读取样式声明块，验证摘要行不再使用固定宽度限制。 */
function ruleBody(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  if (start < 0) return "";
  const end = source.indexOf("}", start);
  return end < 0 ? "" : source.slice(start, end);
}

test("消息摘要预览按可用空间展示，空间不足时才省略", () => {
  const summaryLeft = ruleBody(messagesCss, ".msg__summary-left");
  assert.match(summaryLeft, /flex: 1 1 auto/u);
  const preview = ruleBody(messagesCss, ".msg__summary-preview");
  assert.doesNotMatch(preview, /max-width:\s*220px/u);
  assert.match(preview, /flex: 1 1 auto/u);
  assert.match(preview, /min-width: 0/u);
  assert.match(preview, /text-overflow: ellipsis/u);
  const planPreview = ruleBody(approvalSource, ".msg__approval-plan-preview");
  assert.match(planPreview, /flex: 1 1 auto/u);
});

test("过程摘要状态区宽屏不收缩不折行，仅窄屏允许折行", () => {
  const statuses = ruleBody(processDetailsSource, ".process-statuses");
  assert.match(statuses, /flex-shrink:\s*0/u);
  assert.match(statuses, /flex-wrap:\s*nowrap/u);
  const mediaStart = processDetailsSource.indexOf("@media (max-width: 767px)");
  assert.ok(mediaStart > 0, "应保留窄屏断点");
  assert.match(ruleBody(processDetailsSource.slice(mediaStart), ".process-statuses"), /flex-wrap:\s*wrap/u);
});

test("推理、审查、探索和计划摘要不再按固定字符数截断", () => {
  assert.doesNotMatch(reasoningSource, /slice\(0, 45\)/u);
  assert.doesNotMatch(reviewSource, /slice\(0, 45\)/u);
  assert.doesNotMatch(exploreSource, /entries\.slice\(0, 3\)/u);
  assert.doesNotMatch(approvalSource, /slice\(0, 57\)/u);
});
