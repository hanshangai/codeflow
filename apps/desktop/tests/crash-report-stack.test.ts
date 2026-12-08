import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { assertDesktopCrashReport, digestDesktopCrashReport, type DesktopCrashReport } from "@codeflowai/shared/desktop-crash-report";
import { createDesktopCrashCapture } from "../src/crashReportCapture.js";
import { readClientCrashTimeline } from "../src/crashReportTimeline.js";

const deviceId = "868683b1-e79b-4509-9ca1-97b7786e5344";

test("Client 诊断目录缺失与读取失败分别返回无日志和不可用", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-crash-missing-logs-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const missing = readClientCrashTimeline(path.join(directory, "logs"), "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z");
  assert.deepEqual(missing, { entries: [], failed: false });
});

/** 构造主进程异常报告；摘要覆盖实际字段，用于验证旧报告与堆栈合同。 */
function report(overrides: Partial<Omit<DesktopCrashReport, "payloadSha256">> = {}): DesktopCrashReport {
  const payload = {
    schemaVersion: 1 as const, kind: "crash" as const, reportId: crypto.randomUUID(), deviceId,
    sessionId: "ad0f2a9e-3d9b-4f1a-8f7c-2b0e7e1f8c11", sessionStartedAt: "2026-01-01T00:00:00.000Z",
    event: "main_uncaught_exception" as const, processType: "main" as const, reason: "exception" as const, exitCode: null,
    occurredAt: "2026-01-01T00:00:10.000Z", detectedAt: "2026-01-01T00:00:10.000Z", phase: null,
    errorCode: "DESKTOP_TEST_FAILED", requestId: null, causeCodes: [], recentErrors: [],
    versions: { shellVersion: "1.0.0", webVersion: "1.0.0", clientVersion: "1.0.0", releaseId: null, shellId: null },
    platform: "win32" as const, arch: "x64" as const, ...overrides,
  };
  return { ...payload, payloadSha256: digestDesktopCrashReport(payload) };
}

test("旧报告不带 stack 仍然通过合同校验", () => {
  assert.doesNotThrow(() => assertDesktopCrashReport(report()));
});

test("Client 意外退出码为零时保留进程事实，主动退出不入队", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-client-exit-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const capture = createDesktopCrashCapture({ dataDir: directory, app: new EventEmitter() as never, shellVersion: "1.0.0" });
  t.after(() => capture.dispose());
  capture.initialize();
  const facts = { exitCode: 0, signal: null, status: "ready" as const, wasReady: true, uptimeMs: 1200, requestId: deviceId };
  assert.equal(capture.reportClientExit({ ...facts, expected: true }), null);
  const exited = capture.reportClientExit({ ...facts, expected: false });
  assert.equal(exited?.exitCode, 0);
  assert.equal(exited?.requestId, deviceId);
  assert.deepEqual(exited?.diagnostics?.clientExit, { signal: null, status: "ready", wasReady: true, uptimeMs: 1200 });
  const recoveryRequest = { clientRequestId: deviceId, requestId: crypto.randomUUID(), attempt: 1 };
  const recovery = capture.reportClientRecovery({ ...recoveryRequest, phase: "failed" });
  assert.equal(recovery?.diagnostics?.clientRecovery?.exitReportId, exited?.reportId);
  assert.equal(capture.reportClientRecovery({ ...recoveryRequest, phase: "cancelled" }), null);
  assert.equal(capture.reportClientRecovery({ ...recoveryRequest, requestId: crypto.randomUUID(), phase: "ready" })?.diagnostics?.clientRecovery?.outcome, "ready");
});

test("最后存活记录跨会话保留，正常退出后不补报", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-crash-heartbeat-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const create = () => createDesktopCrashCapture({ dataDir: directory, app: new EventEmitter() as never,
    shellVersion: "1.0.0", now: () => now });
  const first = create();
  t.after(() => first.dispose());
  first.initialize();
  for (let i = 0; i < 18; i++) {
    now += 100;
    first.noteActivity(i % 2 ? "resume" : "suspend");
  }
  first.saveHeartbeat();
  const lastAliveAt = new Date(now).toISOString();
  first.dispose();
  now += 5000;
  const second = create();
  t.after(() => second.dispose());
  const { abnormal } = second.initialize();
  assert.equal(abnormal?.diagnostics?.lastAliveAt, lastAliveAt);
  assert.equal(abnormal?.detectedAt, new Date(now).toISOString());
  assert.equal(abnormal?.diagnostics?.timeline?.length, 16);
  assert.ok(abnormal?.diagnostics?.shellPeakRssBytes);
  second.markClean();
  second.dispose();
  const third = create();
  t.after(() => third.dispose());
  assert.equal(third.initialize().abnormal, null);
});

test("Client 轮转日志只保留当前进程的延迟与等待字段", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-crash-timeline-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const logs = path.join(directory, "logs");
  await fs.mkdir(logs);
  let now = Date.parse("2026-01-01T12:00:00");
  const capture = createDesktopCrashCapture({ dataDir: directory, app: new EventEmitter() as never,
    shellVersion: "1", now: () => now });
  t.after(() => capture.dispose());
  capture.initialize();
  await fs.writeFile(path.join(logs, "client-20260101.log.1"), [
    { time: "2026-01-01 12:00:01.000", module: "event-loop", message: "lag detected", maxMs: 2150.25 },
    { time: "2026-01-01 12:00:02.000", module: "event-writer", errorCode: "CLIENT_DB_LOCK_TIMEOUT", waitingMs: 103, requestId: "writer-1",
      rootCause: "PRIVATE_PATH" },
    { time: "2026-01-01 12:00:03.000", module: "event-writer", pid: 77, errorCode: "CLIENT_DB_LOCK_TIMEOUT", waitingMs: 104 },
  ].map(value => JSON.stringify(value)).join("\n") + "\n{bad-json\n");
  now += 4000;
  const result = capture.reportClientExit({ exitCode: null, expected: false, signal: "SIGTERM", pid: 75, uptimeMs: 4000 });
  assert.deepEqual(result?.diagnostics?.timeline?.map(({ stage, durationMs, requestId }) => [stage, durationMs, requestId]), [
    ["client-event-loop-lag", 2150, undefined], ["sqlite-writer-wait", 103, "writer-1"],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PATH/u);
  assert.ok(result?.causeCodes.includes("DESKTOP_CRASH_TIMELINE_UNAVAILABLE"));
});

test("Client 活动日志中的故障前延迟和 Writer 等待进入崩溃时间线", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-crash-active-log-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const at = "2026-01-01 12:00:02.000";
  await fs.writeFile(path.join(directory, "client.log"), [
    { time: at, module: "event-loop", message: "lag detected", maxMs: 2400.5, pid: 45 },
    { time: at, module: "event-writer", errorCode: "CLIENT_DB_LOCK_WAIT", waitingMs: 860, requestId: "active-writer", pid: 45 },
  ].map(value => JSON.stringify(value)).join("\n") + "\n");
  const result = readClientCrashTimeline(directory, "2026-01-01T04:00:00.000Z", "2026-01-01T04:00:03.000Z", 45);
  assert.deepEqual(result.entries.map(entry => [entry.stage, entry.durationMs, entry.requestId]), [
    ["client-event-loop-lag", 2401, undefined], ["sqlite-writer-wait", 860, "active-writer"],
  ]);
  assert.equal(result.failed, false);
});

test("时间线拒绝任意正文和超出条数的报告", () => {
  const entry = { at: "2026-01-01T00:00:01.000Z", stage: "resume" as const };
  const extraField = { ...entry, message: "raw log" };
  assert.throws(() => assertDesktopCrashReport(report({ diagnostics: { timeline: [extraField] } })), /keys/u);
  assert.throws(() => assertDesktopCrashReport(report({ diagnostics: { timeline: Array(17).fill(entry) } })), /invalid crash timeline/u);
});

test("堆栈只接受调用帧，异常消息会被拒绝", () => {
  assert.doesNotThrow(() => assertDesktopCrashReport(report({
    stack: "at run (file:///app/main.js:1:1)\nat boot (file:///app/boot.js:2:2)",
  })));
  assert.throws(() => assertDesktopCrashReport(report({
    stack: "Error: secret\nat run (file:///app/main.js:1:1)",
  })), /invalid crash stack frame/u);
});

test("采集主进程异常时移除消息和用户目录，只保留调用帧", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-crash-stack-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, "device-identity.json"), JSON.stringify({ deviceId }));
  const capture = createDesktopCrashCapture({ dataDir: directory, app: new EventEmitter() as never, shellVersion: "1.0.0" });
  t.after(() => capture.dispose());
  capture.initialize();
  const error = new Error("secret-message");
  error.stack = "Error: secret-message\n    at run (D:\\Private (App)\\main.js:1:1)\n    at boot (file:///Applications/Private/boot.js:2:2)";
  process.emit("uncaughtExceptionMonitor", error);

  const pending = capture.journal.pending(deviceId);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.stack, "at run (<local>/main.js:1:1)\nat boot (<local>/boot.js:2:2)");
  assert.doesNotMatch(JSON.stringify(pending[0]), /secret-message|Private|Applications/u);
});
