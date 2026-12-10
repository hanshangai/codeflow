import assert from "node:assert/strict";
import test from "node:test";

import { isDesktopShuttingDown, markDesktopShuttingDown } from "../src/services/desktop";

test("退出提示抑制只覆盖收尾窗口并自动过期", () => {
  const now = 1_000_000;
  markDesktopShuttingDown(now);
  assert.equal(isDesktopShuttingDown(now), true);
  assert.equal(isDesktopShuttingDown(now + 14_999), true);
  assert.equal(isDesktopShuttingDown(now + 15_000), false);
  assert.equal(isDesktopShuttingDown(now + 60_000), false);
});
