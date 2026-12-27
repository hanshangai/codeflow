import assert from "node:assert/strict";
import test from "node:test";

import { isDesktopShuttingDown, markDesktopShuttingDown, shouldSuppressDesktopErrorNotice } from "../src/services/desktop";

test("退出提示抑制只覆盖收尾窗口并自动过期", () => {
  const now = 1_000_000;
  markDesktopShuttingDown(now);
  assert.equal(isDesktopShuttingDown(now), true);
  assert.equal(isDesktopShuttingDown(now + 14_999), true);
  assert.equal(isDesktopShuttingDown(now + 15_000), false);
  assert.equal(isDesktopShuttingDown(now + 60_000), false);
});

test("正常关闭文案被抑制，但退出错误仍可提示", () => {
  const now = 1_000_000;
  markDesktopShuttingDown(now);
  assert.equal(shouldSuppressDesktopErrorNotice("CodeFlow 正在退出"), true);
  assert.equal(shouldSuppressDesktopErrorNotice({ content: "CodeFlow 正在退出" }), true);
  assert.equal(shouldSuppressDesktopErrorNotice("退出应用失败"), false);
});
