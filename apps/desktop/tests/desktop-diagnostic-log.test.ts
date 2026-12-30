import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import * as diagnostics from "../src/desktopDiagnosticLog.js";
const { appendDesktopDiagnosticRecord, DESKTOP_DIAGNOSTIC_LOG_MAX_BYTES, prepareDesktopDiagnosticLine } = diagnostics;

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

test("rotation failure is recorded in the same diagnostic log without recreating legacy runtime log", t => {
  const f = fixture(t);
  process.env.CODEFLOWAI_LOG_LEVEL = "info";
  fs.mkdirSync(path.dirname(f.file), { recursive: true });
  fs.writeFileSync(f.file, `${"x".repeat(DESKTOP_DIAGNOSTIC_LOG_MAX_BYTES - 1)}\n`);
  // 让最旧轮转文件的 unlink 失败，触发轮转失败分支。
  fs.mkdirSync(`${f.file}.5`);
  assert.equal(appendDesktopDiagnosticRecord(f.file, "error", { errorCode: "AFTER_FAILED_ROTATE" }), true);
  const rows = fs.readFileSync(f.file, "utf8").trim().split("\n").slice(-2).map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.errorCode), ["DESKTOP_DIAGNOSTIC_LOG_ROTATE_FAILED", "AFTER_FAILED_ROTATE"]);
  assert.equal(fs.existsSync(path.join(path.dirname(f.file), "desktop-runtime-errors.jsonl")), false);
});

test("历史分页诊断按 INFO 持久化固定字段", t => {
  const f = fixture(t);
  const traceId = "12345678-1234-4000-8000-123456789abc";
  const line = `[chat-history.load] ${traceId} loaded thread_4f6b3f8f-38b9-4269-9d1a-5a72cd9230f0 near-top 6964 6935 1 0 0 10 500 400 97 process:reasoning_1 42`;
  process.env.CODEFLOWAI_LOG_LEVEL = "warn";
  assert.equal(diagnostics.appendChatHistoryLoadDiagnostic(f.file, line), false);
  process.env.CODEFLOWAI_LOG_LEVEL = "info";
  assert.equal(diagnostics.appendChatHistoryLoadDiagnostic(f.file, `${line} PRIVATE_BODY`), false);
  assert.equal(diagnostics.appendChatHistoryLoadDiagnostic(f.file, line), true);
  const record = JSON.parse(fs.readFileSync(f.file, "utf8"));
  assert.deepEqual({ ...record, at: undefined }, {
    at: undefined, event: "chat_history_load", traceId, phase: "loaded",
    threadId: "thread_4f6b3f8f-38b9-4269-9d1a-5a72cd9230f0", reason: "near-top",
    beforePosition: 6964, oldestPosition: 6935, hasMore: true, loadingMore: false, blocking: false,
    scrollTop: 10, scrollHeight: 500, clientHeight: 400, displayCount: 97, firstId: "process:reasoning_1",
    elapsedMs: 42, level: "info",
  });
});

test("会话刷新诊断只在 DEBUG 持久化固定字段", t => {
  const f = fixture(t);
  const requestId = "12345678-1234-4000-8000-123456789abc";
  const line = `[thread-list.refresh] ${requestId} current groups 42 success`;
  process.env.CODEFLOWAI_LOG_LEVEL = "info";
  assert.equal(diagnostics.appendThreadListRefreshDiagnostic(f.file, line), false);
  process.env.CODEFLOWAI_LOG_LEVEL = "debug";
  assert.equal(diagnostics.appendThreadListRefreshDiagnostic(f.file, `${line} PRIVATE_BODY`), false);
  assert.equal(diagnostics.appendThreadListRefreshDiagnostic(f.file, line), true);
  const record = JSON.parse(fs.readFileSync(f.file, "utf8"));
  assert.deepEqual({ ...record, at: undefined }, { at: undefined, event: "thread_list_refresh", requestId, tab: "current", phase: "groups", elapsedMs: 42, outcome: "success", level: "debug" });
});
