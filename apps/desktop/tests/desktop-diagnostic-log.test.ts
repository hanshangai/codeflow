import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { appendDesktopDiagnosticRecord, DESKTOP_DIAGNOSTIC_LOG_MAX_BYTES, prepareDesktopDiagnosticLine } from "../src/desktopDiagnosticLog.js";

/** 独立临时目录同时验证级别过滤、字段和大小滚动，不触碰真实桌面日志。 */
function fixture(t: test.TestContext): { directory: string; file: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-diagnostic-log-"));
  const previous = process.env.CODEFLOWAI_LOG_LEVEL;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEFLOWAI_LOG_LEVEL;
    else process.env.CODEFLOWAI_LOG_LEVEL = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, file: path.join(directory, "desktop-errors.jsonl") };
}

test("desktop diagnostic log uses the unified CODEFLOWAI_LOG_LEVEL", t => {
  const f = fixture(t);
  process.env.CODEFLOWAI_LOG_LEVEL = "warn";
  assert.equal(appendDesktopDiagnosticRecord(f.file, "info", { errorCode: "INFO_FIXTURE" }), false);
  assert.equal(appendDesktopDiagnosticRecord(f.file, "error", { errorCode: "ERROR_FIXTURE" }), true);
  const rows = fs.readFileSync(f.file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => [row.level, row.errorCode]), [["error", "ERROR_FIXTURE"]]);
});

test("crash evidence bypasses the level gate and startup errors infer error level", t => {
  const f = fixture(t);
  process.env.CODEFLOWAI_LOG_LEVEL = "fatal";
  assert.equal(appendDesktopDiagnosticRecord(f.file, "error", { errorCode: "EVIDENCE" }, { bypassLevel: true }), true);
  assert.equal(appendDesktopDiagnosticRecord(f.file, "info", { errorCode: "INFO" }), false);
  process.env.CODEFLOWAI_LOG_LEVEL = "warn";
  assert.ok(prepareDesktopDiagnosticLine(f.file, JSON.stringify({ event: "desktop_web_renderer", outcome: "gone" })));
  assert.equal(prepareDesktopDiagnosticLine(f.file, JSON.stringify({ event: "desktop_web_navigation", outcome: "finished" })), null);
});

test("desktop diagnostic log rolls old content instead of growing without bound", t => {
  const f = fixture(t);
  process.env.CODEFLOWAI_LOG_LEVEL = "info";
  fs.mkdirSync(path.dirname(f.file), { recursive: true });
  fs.writeFileSync(f.file, "x".repeat(DESKTOP_DIAGNOSTIC_LOG_MAX_BYTES));
  appendDesktopDiagnosticRecord(f.file, "error", { errorCode: "AFTER_ROTATE" });
  assert.equal(fs.existsSync(`${f.file}.1`), true);
  const rows = fs.readFileSync(f.file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.at(-1)?.errorCode, "AFTER_ROTATE");
});
