import assert from "node:assert/strict";
import test from "node:test";

import { reportWebError } from "../src/utils/webErrorReporting.ts";

test("Web 异常通过桌面桥限频上报并只保留资源文件名", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { href: "https://desktop.invalid/" },
    codeflowDesktop: { reportWebError: async (payload: Record<string, unknown>) => { calls.push(payload); } },
  };
  try {
    const error = Object.assign(new Error("boom"), { stack: "Error: boom\n    at render (https://desktop.invalid/assets/app.js:3:9)" });
    reportWebError("vue", error, "render function", { line: 10, column: 2 });
    reportWebError("vue", error, "render function", { line: 10, column: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.kind, "vue");
    assert.equal(calls[0]!.line, 10);
    assert.equal(calls[0]!.column, 2);
    assert.match(String(calls[0]!.stack), /desktop\.invalid/u);
  } finally {
    if (previous === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previous;
  }
});
