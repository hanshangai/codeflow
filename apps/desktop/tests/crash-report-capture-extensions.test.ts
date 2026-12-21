import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { assertDesktopCrashReport, digestDesktopCrashReport, type DesktopCrashReport } from "@codeflowai/shared/desktop-crash-report";
import { createDesktopCrashCapture } from "../src/crashReportCapture.js";
import { createCrashReportJournal } from "../src/crashReportJournal.js";

const deviceId = "868683b1-e79b-4509-9ca1-97b7786e5344";

async function tempDir(t: test.TestContext): Promise<string> {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "desktop-crash-ext-"));
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  return directory;
}

test("capture records renderer unresponsive and web errors with redacted frames", async t => {
  const directory = await tempDir(t);
  fs.writeFileSync(path.join(directory, "device-identity.json"), JSON.stringify({ deviceId }));
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const capture = createDesktopCrashCapture({ dataDir: directory, app: new EventEmitter() as never, shellVersion: "1.0.0", now: () => now });
  t.after(() => capture.dispose());
  capture.initialize();
  now += 1_000;
  assert.equal(capture.reportRendererUnresponsive("request-1")?.event, "renderer_unresponsive");
  now += 2_000;
  capture.reportWebError({
    kind: "rejection", source: "https://desktop.invalid/assets/chat-panel.js?build=1", line: 12, column: 4,
    stack: "TypeError: PRIVATE_MESSAGE\n    at onClick (https://desktop.invalid/assets/chat-panel.js:12:4)\n    at /home/user/app.js:3:5",
  });
  const pending = capture.journal.pending(deviceId);
  assert.deepEqual(pending.map(item => [item.event, item.reason, item.errorCode]), [
    ["renderer_unresponsive", "unresponsive", "DESKTOP_WEB_RENDERER_UNRESPONSIVE"],
    ["web_error", "web-error", "WEB_UNHANDLED_REJECTION"],
  ]);
  const web = pending[1]!;
  assert.equal(web.processType, "renderer");
  assert.equal(web.diagnostics?.webError?.source, "chat-panel.js");
  assert.equal(web.diagnostics?.webError?.line, 12);
  assert.ok(web.stack?.startsWith("at "));
  assert.doesNotMatch(JSON.stringify(pending), /PRIVATE_MESSAGE|desktop\.invalid|\/home\/user/u);
  assert.match(web.stack ?? "", /<web>\/chat-panel\.js:12:4/u);
  for (const item of pending) assertDesktopCrashReport(item);
});

test("capture adds environment and client runtime snapshot to live reports", async t => {
  const directory = await tempDir(t);
  fs.writeFileSync(path.join(directory, "device-identity.json"), JSON.stringify({ deviceId }));
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  const capture = createDesktopCrashCapture({ dataDir: directory, app: new EventEmitter() as never, shellVersion: "1.0.0", now: () => now,
    readClientRuntime: () => ({ status: "ready", pid: 4242, requestId: "client-request-1",
      health: { protocolVersion: 1, clientVersion: "1.2.3", dbSchemaVersion: 92, database: "ready" } }) });
  t.after(() => capture.dispose());
  capture.initialize();
  const report = capture.reportRendererUnresponsive("request-1");
  assert.ok(report);
  assertDesktopCrashReport(report);
  assert.ok(report.environment);
  assert.equal(report.environment.osRelease, os.release());
  assert.equal(report.environment.nodeVersion, process.versions.node);
  assert.ok((report.environment.totalMemoryBytes ?? 0) > 0);
  assert.ok((report.environment.cpuCount ?? 0) > 0);
  assert.deepEqual(report.diagnostics?.clientRuntime, {
    status: "ready", pid: 4242, requestId: "client-request-1", ready: true, clientVersion: "1.2.3", dbSchemaVersion: 92,
  });
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_HOST|C:\\\\Users/u);
});

test("capture reads recent errors from rotated desktop logs", async t => {
  const directory = await tempDir(t);
  fs.mkdirSync(path.join(directory, "logs"), { recursive: true });
  fs.writeFileSync(path.join(directory, "device-identity.json"), JSON.stringify({ deviceId }));
  fs.writeFileSync(path.join(directory, "logs", "desktop-errors.jsonl.1"), `${JSON.stringify({
    at: "2026-01-01T00:00:01.000Z", errorCode: "DESKTOP_ROTATED_FAILURE", requestId: "request-rotated",
    channel: "runtime", method: "workspaces.list",
  })}\n`);
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const app = new EventEmitter(), capture = createDesktopCrashCapture({ dataDir: directory, app: app as never, shellVersion: "1.0.0", now: () => now });
  t.after(() => capture.dispose());
  capture.initialize();
  now += 2_000;
  app.emit("render-process-gone", {}, {}, { reason: "crashed", exitCode: 5 });
  const [report] = capture.journal.pending(deviceId);
  assert.deepEqual(report?.recentErrors, [{
    at: "2026-01-01T00:00:01.000Z", errorCode: "DESKTOP_ROTATED_FAILURE",
    requestId: "request-rotated", channel: "runtime", method: "workspaces.list",
  }]);
});

test("client exit attaches the matching fatal summary and redacts local paths", async t => {
  const directory = await tempDir(t);
  fs.mkdirSync(path.join(directory, "logs"), { recursive: true });
  fs.writeFileSync(path.join(directory, "device-identity.json"), JSON.stringify({ deviceId }));
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const capture = createDesktopCrashCapture({ dataDir: directory, app: new EventEmitter() as never, shellVersion: "1.0.0", now: () => now });
  t.after(() => capture.dispose());
  capture.initialize();
  now = Date.parse("2026-01-01T00:00:10.000Z");
  const fatalAt = now - 500;
  fs.writeFileSync(path.join(directory, "logs", "client-fatal.json"), JSON.stringify({
    schemaVersion: 1, kind: "rejection", at: new Date(fatalAt).toISOString(), pid: 4242,
    requestId: "client-request-1", errorCode: "CLIENT_DB_WRITER_FAILED",
    stack: ["at write (C:\\Users\\private\\client\\dist\\index.cjs:10:2)"],
  }));
  const record = capture.reportClientExit({ exitCode: 1, signal: null, expected: false, pid: 4242, requestId: "client-request-1", status: "ready", wasReady: true, uptimeMs: 8_000 });
  assert.equal(record?.errorCode, "CLIENT_DB_WRITER_FAILED");
  assert.equal(record?.requestId, "client-request-1");
  assert.equal(record?.stack, "at write (<local>/index.cjs:10:2)");
  assert.deepEqual(record?.recentErrors, [{ at: new Date(fatalAt).toISOString(), errorCode: "CLIENT_DB_WRITER_FAILED",
    requestId: "client-request-1", channel: "client", method: null }]);
  assert.doesNotMatch(JSON.stringify(record), /Users\\\\private/u);
});

test("stale client fatal summary is ignored without reporting collection failure", async t => {
  const directory = await tempDir(t);
  fs.mkdirSync(path.join(directory, "logs"), { recursive: true });
  fs.writeFileSync(path.join(directory, "device-identity.json"), JSON.stringify({ deviceId }));
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const capture = createDesktopCrashCapture({ dataDir: directory, app: new EventEmitter() as never, shellVersion: "1.0.0", now: () => now });
  t.after(() => capture.dispose());
  capture.initialize();
  now = Date.parse("2026-01-01T01:00:00.000Z");
  fs.writeFileSync(path.join(directory, "logs", "client-fatal.json"), JSON.stringify({
    schemaVersion: 1, kind: "rejection", at: "2026-01-01T00:00:20.000Z", pid: 4242,
    requestId: null, errorCode: "CLIENT_DB_WRITER_FAILED", stack: [],
  }));
  const record = capture.reportClientExit({ exitCode: 9, signal: null, expected: false, pid: 4242 });
  assert.equal(record?.errorCode, "DESKTOP_CLIENT_EXIT_ABNORMAL");
  assert.deepEqual(record?.causeCodes, []);
  assert.equal(record?.stack, undefined);
});

test("client exit marks corrupt fatal evidence explicitly", async t => {
  const directory = await tempDir(t);
  fs.mkdirSync(path.join(directory, "logs"), { recursive: true });
  fs.writeFileSync(path.join(directory, "device-identity.json"), JSON.stringify({ deviceId }));
  fs.writeFileSync(path.join(directory, "logs", "client-fatal.json"), '{"bad":1}');
  const capture = createDesktopCrashCapture({ dataDir: directory, app: new EventEmitter() as never, shellVersion: "1.0.0" });
  t.after(() => capture.dispose());
  capture.initialize();
  const record = capture.reportClientExit({ exitCode: 9, signal: null, expected: false });
  assert.ok(record?.causeCodes.includes("DESKTOP_CLIENT_FATAL_EVIDENCE_UNAVAILABLE"));
});

test("unbound crash reports are claimed by the current device on flush", async t => {
  const directory = await tempDir(t);
  const journal = createCrashReportJournal(directory);
  const payload = {
    schemaVersion: 1 as const, kind: "crash" as const, reportId: crypto.randomUUID(), deviceId: null, sessionId: crypto.randomUUID(),
    sessionStartedAt: "2026-01-01T00:00:00.000Z", event: "renderer_process_gone" as const, processType: "renderer" as const,
    reason: "crashed" as const, exitCode: 3, occurredAt: "2026-01-01T00:00:10.000Z", detectedAt: "2026-01-01T00:00:10.000Z",
    phase: null, errorCode: null, requestId: null, causeCodes: [], recentErrors: [],
    versions: { shellVersion: "1.0.0", webVersion: null, clientVersion: null, releaseId: null, shellId: null },
    platform: "win32" as const, arch: "x64" as const,
  };
  const { payloadSha256: _digest, ...draft } = { ...payload, payloadSha256: digestDesktopCrashReport(payload) };
  const original = journal.record(draft as Omit<DesktopCrashReport, "payloadSha256">);
  assert.equal(original.deviceId, null);
  assert.equal(journal.pending(deviceId).length, 1);
  const sent: DesktopCrashReport[] = [];
  await journal.flush(deviceId, async record => {
    sent.push(record);
    return { reportId: record.reportId, deviceId: record.deviceId!, payloadSha256: record.payloadSha256 };
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.reportId, original.reportId);
  assert.equal(sent[0]!.deviceId, deviceId);
  assert.notEqual(sent[0]!.payloadSha256, original.payloadSha256);
  assertDesktopCrashReport(sent[0]!);
  assert.equal(createCrashReportJournal(directory).pendingCount(), 0);
});
