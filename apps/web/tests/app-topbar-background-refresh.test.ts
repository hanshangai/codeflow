import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync(new URL("../src/components/app-shell/app-topbar.vue", import.meta.url), "utf8");

test("顶部栏后台账号摘要刷新不再向未处理拒绝抛出失败", () => {
  const calls = source.match(/account\.loadMeSummary\(true, \{ silent: true, maxAgeMs: TOPBAR_ME_SUMMARY_BACKGROUND_MAX_AGE_MS, background: true \}\)/gu) ?? [];
  assert.equal(calls.length, 2);
  assert.match(source, /function handleRedemptionSuccess\(\): void \{\s*void account\.loadMeSummary\(true, \{ silent: true, background: true \}\);/u);
});

test("顶部栏站内通知刷新收敛网络与导入失败并记录根因", () => {
  assert.match(source, /async function refreshInAppNotices\(\): Promise<void> \{[\s\S]*?try \{\s*const api = await loadActiveInAppNotices\(\);[\s\S]*?activeInAppNotices\.value = result\.items;\s*\} catch \(error\) \{\s*if \(isCancelledRequestError\(error\)\) return;\s*handleInAppNoticeLoadFailure\(\{ code: "IN_APP_NOTICE_REQUEST_FAILED" \}, error instanceof Error \? error\.message : String\(error\)\);/u);
  assert.match(source, /function handleInAppNoticeLoadFailure\(result: \{ code\?: string; details\?: unknown \}, rootCause\?: string\): void \{/u);
  assert.match(source, /\.\.\.\(rootCause \? \{ rootCause \} : \{\}\),/u);
});
