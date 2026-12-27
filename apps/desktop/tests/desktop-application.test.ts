import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { DESKTOP_STARTUP_CAPABILITY_PATH, type DesktopBridgeApi, type DesktopEvent } from "@codeflowai/shared";

import { createDesktopApplication, DesktopStartupCleanupError, type DesktopHost } from "../src/desktopApplication.js";
import type { ClientRuntime } from "../src/clientRuntime.js";
import { createClientRuntime } from "../src/clientRuntime.js";
import { readActivePointer } from "../src/releaseBundleCoordinator.js";
import { readPendingRelease, savePendingRelease } from "../src/pendingRelease.js";
import { loadOrCreateDeviceIdentity } from "../src/deviceIdentity.js";
import { createLegacyClientMigration, type LegacyClientMigration } from "../src/legacyClientMigration.js";
import { loadWeb } from "../src/webLoader.js";
import { signReleaseBundleManifest, readReleaseBundleFiles, computeReleaseDirectorySha256, computeReleasePackageSha256 } from "@codeflowai/shared/desktop-release-signing";
import { signShellReleaseManifest } from "@codeflowai/shared/desktop-shell-release-signing";
import { desktopDevicePublicKeySha256, readDesktopDeviceHeaders } from "@codeflowai/shared/desktop-device-auth";
import { createDesktopUpdateReceipt } from "@codeflowai/shared/desktop-update-receipt";
import { createUpdateFailureJournal } from "../src/updateFailureJournal.js";
import { createUpdateReceiptJournal } from "../src/updateReceiptJournal.js";
import * as shellLaunch from "../src/shellLaunchState.js";
import { createShellUpdateAttemptStore, createShellUpdateAttemptNetworkAdapter, type ShellUpdateAttemptV2 } from "../src/shellUpdateAttempt.js";
import type { ShellUpdateOperationBoundary } from "../src/shellUpdateOperation.js";
import type { ChildProcess } from "node:child_process";
import * as tar from "tar";
import vm from "node:vm";
import ts from "typescript";

const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
const trustedReleaseKeys = { fixture: publicKey };

for (const cancelled of [false, true]) test(`one explicit restart preserves the combined update decision: cancelled=${cancelled}`, async () => {
  const file = new URL("../src/desktopApplication.ts", import.meta.url);
  const source = ts.createSourceFile(file.pathname, await fs.readFile(file, "utf8"), ts.ScriptTarget.Latest, true);
  let method: ts.MethodDeclaration | undefined;
  /** 执行产品重启入口，确认待更新资源不会绕过已准备的原生壳。 */
  const visit = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node) && node.name.getText(source) === "restartForUpdate") method = node;
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(method);
  const calls: string[] = [];
  const context = {
    operation: "idle", window: {} as unknown, preparedUpdate: { manifest: { releaseId: "resource-2" } },
    combinedDetails: undefined,
    shellDetails: { result: "prepared" }, shellOwner: undefined as unknown, runtime: {}, restartRequested: false,
    updateCheckFailure: null, shellUpdateFailure: null, updatesSuppressed: false,
    input: { shellUpdate: { boundary: {} }, host: { relaunch() {} } },
    async beginUpdateCheck(manual: boolean, allowRestart: boolean) {
      assert.equal(manual, true); assert.equal(allowRestart, true);
      calls.push("native transfer with pending resource");
      if (cancelled) context.updatesSuppressed = true;
      else { context.shellOwner = {}; context.window = null; }
    },
    async controlUpdate() { return { hasRunningSessions: false }; },
    application: { async exit() { calls.push("wrong resource-only restart"); } },
  };
  const compiled = ts.transpileModule(`({${method.getText(source)}}).restartForUpdate;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  await vm.runInNewContext(compiled, context)();
  assert.deepEqual(calls, ["native transfer with pending resource"]);
});

test("successful shell recovery releases the application owner before the next exit", async () => {
  const source = ts.createSourceFile("desktopApplication.ts",
    await fs.readFile(new URL("../src/desktopApplication.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  let exit: ts.MethodDeclaration | undefined;
  /** 运行真实退出入口，只替换执行器和宿主进程。 */
  const visit = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node) && node.name.getText(source) === "exit" && node.getText(source).includes("shellOwner")) exit = node;
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(exit);
  const failure = Object.assign(new Error("DESKTOP_SHELL_OPERATION_FAILED"), { recovery: "restored" });
  let quits = 0;
  const context = {
    exitFlight: undefined, startupExitFlight: undefined, startupExitRequested: false, window: {}, operation: "idle",
    stoppingUpdates: false, automaticUpdates: false, telemetryTimer: undefined, updateTimer: undefined,
    presenceTimer: undefined, presenceTransport: undefined, migration: undefined, updateFlight: undefined,
    restartRequested: false, shellDrainedRuntime: undefined, shellUpdateFailure: null,
    shellOwner: { check() { throw failure; }, async recover() { return failure; } },
    runtime: { async drain() {} }, input: { host: { quit() { quits++; } } },
    recoveryStopped: false, recoveryFlight: undefined, cancelClientRecovery() {},
    destroyShell() {}, cancelCloudLinkPreparation() {}, readReceiptErrorRequestId: () => "request",
    reportShellFailure: (error: unknown) => error, scheduleUpdateCheck() {},
    Error, Object, crypto, EXIT_PREPARATION_TIMEOUT_MS: 30_000, tray: null,
  };
  const compiled = ts.transpileModule(`({${exit.getText(source)}}).exit;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const close = vm.runInNewContext(compiled, context);
  await assert.rejects(close(), error => error === failure);
  assert.equal(context.shellOwner, undefined);
  await close();
  assert.equal(quits, 1);
});

test("native shell executor failure restarts only its original Client", async () => {
  const file = new URL("../src/desktopApplication.ts", import.meta.url);
  const source = ts.createSourceFile(file.pathname, await fs.readFile(file, "utf8"), ts.ScriptTarget.Latest, true);
  let initializer: ts.Expression | undefined;
  /** 抽取实际应用接线，外部执行器失败仍经过产品自身的恢复 hook。 */
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "checkShellInternal") initializer = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(initializer);
  const calls: string[] = [];
  let status = "ready";
  const runtime = {
    snapshot: () => ({ status, pid: status === "ready" ? 123 : null }),
    async drain(_timeoutMs?: number, options?: { force: boolean }) {
      assert.notEqual(options?.force, true, "升级交接不得强杀正在收尾的 Client");
      status = "stopped"; calls.push("drain active resource/schema90");
    },
    async start() { status = "ready"; calls.push("start active resource/schema90"); },
    async waitReady() { calls.push("ready active resource/schema90"); },
  };
  const context = {
    input: { shellUpdate: { facts: {}, boundary: {} }, dataDir: "data", initialReleaseDir: "installation/schema88", host: {} },
    runtime, performance, identity: { deviceId: "device" }, initialExpectation: { dbSchemaVersion: 88 }, startupHeldId: undefined,
    shellDrainedRuntime: undefined, shellDetails: {}, shellOwner: undefined, switchCommitted: false,
    cancelClientRecovery() {},
    async stopSessionsForUpdate() {},
    async resolveActiveRelease() { throw new Error("shell preparation must not require business resources"); },
    async discoverUpdatesInternal() { return {}; },
    async readPendingRelease() { return null; }, async clearPendingRelease() {},
    async controlUpdate(_runtime: unknown, method: string) {
      if (method === "runtime.update.cancel") calls.push("cancel admission");
      return { hasRunningSessions: false };
    },
    async restartClient(directory: string) { calls.push(`wrong new runtime:${directory}`); },
    async runShellUpdateOperation(input: any) {
      assert.equal(await input.hooks.prepare(), true);
      try { await input.hooks.drain(); }
      catch (cause) { await input.hooks.resume(); throw cause; }
      await input.hooks.resume();
      throw new Error("EXECUTOR_START_FAILED");
    },
  };
  const compiled = ts.transpileModule(`const operation = ${initializer.getText(source)}; operation;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const operation = vm.runInNewContext(compiled, context);
  await assert.rejects(operation(crypto.randomUUID(), new AbortController().signal, true, true), /EXECUTOR_START_FAILED/u);
  assert.deepEqual(calls, ["drain active resource/schema90", "start active resource/schema90", "ready active resource/schema90"]);
  assert.equal(context.shellDrainedRuntime, undefined, "resumed Client must be drained normally on the next exit");
});

/** 云关联测试复用真实壳身份与业务桥，不依赖配置更新源或运行中的桌面实例。 */
async function cloudRegistrationFixture(t: test.TestContext) {
  const f = await fixture(t);
  let bridge!: DesktopBridgeApi;
  const calls: string[] = [];
  f.host.registerBridge = value => { bridge = value; return () => {}; };
  f.runtime.request = async request => {
    calls.push(request.method);
    return { status: 200, body: { ok: true, account: { status: request.method.endsWith("unlink") ? "unlinked" : "linked", generation: 1 } } };
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  t.after(() => app.exit());
  return { ...f, app, calls, bridge };
}

test("云关联先撤销旧账号并在账号Server完成签名登记，本地请求不等待登记", async t => {
  const f = await cloudRegistrationFixture(t);
  assert.equal((await f.bridge.getState()).cloudAccountTakeover, true);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const originalRequest = f.runtime.request;
  const linkBody = { serverOrigin: "http://account-server.invalid:39280", sessionToken: "session-A", expectedUserId: "user-A", takeover: true };
  f.runtime.request = async request => {
    if (request.method === "runtime.cloudAccount.link") assert.deepEqual(request.body, linkBody);
    return await originalRequest(request);
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, options: RequestInit) => {
    assert.equal(String(url), "http://account-server.invalid:39280/api/software/desktop/devices/register");
    assert.equal(f.calls[0], "runtime.cloudAccount.unlink");
    assert.equal(f.calls.includes("runtime.cloudAccount.link"), false);
    const body = JSON.parse(Buffer.from(options.body as Buffer).toString("utf8"));
    assert.equal(body.deviceId, identity.deviceId);
    assert.equal((options.headers as Record<string, string>).authorization, undefined);
    await gate;
    return Response.json({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) });
  });
  const pending = f.bridge.request({ method: "runtime.cloudAccount.link", body: linkBody });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.calls, ["runtime.cloudAccount.unlink"]);
    await f.bridge.request({ method: "workspaces.list" });
    assert.equal(f.calls.includes("runtime.cloudAccount.link"), false);
  } finally { release(); await pending; }
  assert.deepEqual(f.calls, ["runtime.cloudAccount.unlink", "workspaces.list", "runtime.cloudAccount.link"]);
});

test("设备登记失败显式拒绝云关联，下一次请求重新登记后才允许link", async t => {
  const f = await cloudRegistrationFixture(t), identity = await loadOrCreateDeviceIdentity(f.dataDir);
  let healthy = false, registrations = 0;
  t.mock.method(globalThis, "fetch", async () => {
    registrations++;
    return healthy ? Response.json({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) })
      : Response.json({ ok: false, code: "DESKTOP_DEVICE_REVOKED", message: "private server body" }, { status: 403 });
  });
  const request = { method: "runtime.cloudAccount.link" as const, body: { serverOrigin: "https://account-server.invalid", sessionToken: "session-A" } };
  await assert.rejects(f.bridge.request(request), (error: any) => {
    assert.equal(error.code, "DESKTOP_DEVICE_REVOKED");
    assert.equal(error.deviceId, identity.deviceId);
    assert.equal(error.registrationRequestId, error.requestId);
    assert.equal(String(error).includes("private server body"), false);
    return true;
  });
  assert.deepEqual(f.calls, ["runtime.cloudAccount.unlink"]);
  healthy = true;
  await f.bridge.request(request);
  assert.equal(registrations, 2);
  assert.deepEqual(f.calls, ["runtime.cloudAccount.unlink", "runtime.cloudAccount.unlink", "runtime.cloudAccount.link"]);
});

test("断线后同一登录重新签名登记且不退出，设备拒绝或切换时清理旧账号", async t => {
  const f = await cloudRegistrationFixture(t), identity = await loadOrCreateDeviceIdentity(f.dataDir);
  let failure: "network" | "revoked" | null = null;
  t.mock.method(globalThis, "fetch", async () => {
    if (failure === "network") throw new Error("isolated network failure");
    if (failure === "revoked") return Response.json({ ok: false, code: "DESKTOP_DEVICE_REVOKED" }, { status: 403 });
    return Response.json({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) });
  });
  const originalRequest = f.runtime.request;
  f.runtime.request = async request => {
    if (request.method !== "runtime.cloudAccount.status") return await originalRequest(request);
    f.calls.push(request.method);
    return { status: 200, body: { ok: true, account: { status: "failed" } } };
  };
  const request = { method: "runtime.cloudAccount.link" as const, body: { serverOrigin: "https://account-server.invalid", sessionToken: "session-A" } };
  await f.bridge.request(request);
  f.calls.length = 0;
  failure = "network";
  await assert.rejects(f.bridge.request(request), { code: "DESKTOP_UPDATE_TRANSPORT_FAILED" });
  assert.deepEqual(f.calls.splice(0), ["runtime.cloudAccount.status"]);
  failure = null;
  await f.bridge.request(request);
  assert.deepEqual(f.calls.splice(0), ["runtime.cloudAccount.status", "runtime.cloudAccount.link"]);
  failure = "revoked";
  await assert.rejects(f.bridge.request(request), { code: "DESKTOP_DEVICE_REVOKED" });
  assert.deepEqual(f.calls.splice(0), ["runtime.cloudAccount.status", "runtime.cloudAccount.unlink"]);
  failure = null;
  await f.bridge.request(request);
  f.calls.length = 0;
  await f.bridge.request({ ...request, body: { ...request.body, sessionToken: "session-B" } });
  assert.deepEqual(f.calls, ["runtime.cloudAccount.unlink", "runtime.cloudAccount.link"]);
});

for (const action of ["unlink", "switch", "exit"] as const) test(`登记期间${action}取消旧关联，迟到登记不能恢复旧账号`, async t => {
  const f = await cloudRegistrationFixture(t), identity = await loadOrCreateDeviceIdentity(f.dataDir);
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  let registrations = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++registrations === 1) { started(); await gate; }
    return Response.json({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) });
  });
  const pending = f.bridge.request({ method: "runtime.cloudAccount.link", body: { serverOrigin: "https://account-server.invalid", sessionToken: "session-A" } });
  const rejected = assert.rejects(pending, /DESKTOP_CLOUD_LINK_CANCELLED/u);
  try {
    await Promise.race([entered, new Promise<void>((_, reject) => { const timer = setTimeout(() => reject(new Error("registration did not start")), 2000); timer.unref(); })]);
    if (action === "exit") await f.app.exit();
    else if (action === "unlink") await f.bridge.request({ method: "runtime.cloudAccount.unlink" });
    else await f.bridge.request({ method: "runtime.cloudAccount.link", body: { serverOrigin: "https://account-server.invalid", sessionToken: "session-B" } });
  } finally { release(); await rejected; }
  assert.equal(f.calls.filter(method => method === "runtime.cloudAccount.link").length, action === "switch" ? 1 : 0);
});

test("旧账号撤销失败不会登记设备或关联新账号", async t => {
  const f = await cloudRegistrationFixture(t);
  const failure = { status: 500, body: { ok: false, code: "DESKTOP_CREDENTIAL_RELEASE_FAILED" } };
  f.runtime.request = async () => failure;
  t.mock.method(globalThis, "fetch", async () => { assert.fail("failed revocation must stop registration"); });
  assert.equal(await f.bridge.request({ method: "runtime.cloudAccount.link", body: { serverOrigin: "https://account-server.invalid", sessionToken: "session-A" } }), failure);
});

test("登记确认不匹配不能关联，原账号撤销响应不完整也不能继续登记", async t => {
  const f = await cloudRegistrationFixture(t);
  let registrations = 0;
  t.mock.method(globalThis, "fetch", async () => {
    registrations++;
    return Response.json({ ok: true, deviceId: "other-device", publicKeySha256: "a".repeat(64) });
  });
  const request = { method: "runtime.cloudAccount.link" as const, body: { serverOrigin: "https://account-server.invalid", sessionToken: "session-A" } };
  await assert.rejects(f.bridge.request(request), /DESKTOP_DEVICE_REGISTRATION_ACK_INVALID/u);
  assert.deepEqual(f.calls, ["runtime.cloudAccount.unlink"]);
  f.runtime.request = async () => ({ status: 200, body: { ok: true, account: { status: "linked" } } });
  await assert.rejects(f.bridge.request(request), /DESKTOP_CLOUD_ACCOUNT_STATE_INVALID/u);
  assert.equal(registrations, 1);
});

test("非法云关联参数在撤销账号或设备登记之前拒绝", async t => {
  const f = await cloudRegistrationFixture(t);
  t.mock.method(globalThis, "fetch", async () => { assert.fail("invalid input must not register"); });
  for (const serverOrigin of ["invalid", "https://user:private@server.invalid", "https://server.invalid/private", "file:///private"]) {
    await assert.rejects(f.bridge.request({ method: "runtime.cloudAccount.link", body: { serverOrigin, sessionToken: "session-A" } }), /DESKTOP_CLOUD_ORIGIN_INVALID/u);
  }
  await assert.rejects(f.bridge.request({ method: "runtime.cloudAccount.link", body: { serverOrigin: "https://account-server.invalid", sessionToken: "private\r\nvalue" } }), /DESKTOP_CLOUD_SESSION_INVALID/u);
  await assert.rejects(f.bridge.request({ method: "runtime.cloudAccount.link", body: { serverOrigin: "https://account-server.invalid", sessionToken: "session-A", deviceId: "forged" } }), /DESKTOP_API_REQUEST_INVALID/u);
  assert.deepEqual(f.calls, []);
});

test("壳启动页先于资源校验显示，校验失败销毁同一窗口且不启动Client", async t => {
  const f = await fixture(t);
  f.host.loadStartup = async () => { f.actions.push("startup-page"); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, requireBaseline: true,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime });
  await assert.rejects(app.start(), /DESKTOP_RELEASE_BASELINE_MISSING/u);
  assert.ok(f.actions.indexOf("startup-page") >= 0);
  assert.ok(f.actions.indexOf("show") > f.actions.indexOf("startup-page"));
  assert.ok(f.actions.indexOf("window-destroy") > f.actions.indexOf("show"));
  assert.equal(f.actions.includes("start"), false);
  assert.equal(f.actions.includes("load-web"), false);
});

test("慢Client启动前已显示启动页，业务就绪复用同一窗口", async t => {
  const f = await fixture(t);
  let release!: () => void, entered!: () => void, windows = 0;
  const preparing = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.host.createWindow = () => { windows++; return f.window; };
  f.host.loadStartup = async () => { f.actions.push("startup-page"); };
  f.runtime.start = async () => { f.actions.push("start"); entered(); await gate; };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  const starting = app.start();
  await preparing;
  try {
    assert.ok(f.actions.indexOf("show") >= 0 && f.actions.indexOf("show") < f.actions.indexOf("start"));
    assert.equal(f.actions.includes("load-web"), false);
  } finally { release(); await starting; await app.exit(); }
  assert.equal(windows, 1);
});

test("独立启动页窗口接管显示时主窗口在业务就绪后才显示", async t => {
  const f = await fixture(t);
  let release!: () => void, entered!: () => void;
  const preparing = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.host.startupWindowManaged = true;
  f.host.loadStartup = async () => { f.actions.push("startup-page"); };
  f.runtime.start = async () => { f.actions.push("start"); entered(); await gate; };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  const starting = app.start();
  await preparing;
  try {
    assert.ok(f.actions.includes("startup-page"));
    assert.equal(f.actions.includes("show"), false);
  } finally { release(); await starting; await app.exit(); }
  assert.ok(f.actions.indexOf("show") > f.actions.indexOf("start"));
});

test("壳启动页加载失败显式失败并清理，不继续启动Client", async t => {
  const f = await fixture(t), failure = new Error("STARTUP_PAGE_FAILED");
  f.host.loadStartup = async () => { throw failure; };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await assert.rejects(app.start(), error => error === failure);
  assert.equal(f.actions.includes("start"), false);
  assert.equal(f.actions.filter(action => action === "window-destroy").length, 1);
});

test("普通与held启动均不重哈希资源正文", async t => {
  const f = await heldApplicationFixture(t);
  await fs.appendFile(path.join(f.baseline, "client/dist/index.cjs"), "changed client bytes", "utf8");
  await fs.appendFile(path.join(f.baseline, "web/index.html"), "changed web bytes", "utf8");
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime });
  await app.start(); await app.exit();
  let authorized = false;
  const held = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime,
    startupContinuation: { continuationId: "candidate-1", async authorizeReady() { authorized = true; } } });
  await held.start();
  assert.equal(authorized, true, "签名、固定入口类型和held marker仍通过而普通正文无需重哈希");
  await held.exit();
});

test("壳交接启动同样先检查数据库迁移围栏，不启动不兼容旧Client", async t => {
  const f = await heldApplicationFixture(t);
  const staging = path.join(f.dataDir, ".staging", "next");
  await fs.mkdir(staging, { recursive: true });
  await fs.writeFile(path.join(f.dataDir, "pending-release.json"), JSON.stringify({ schemaVersion: 1,
    requestId: "a795cc4e-2c1f-4a3f-8611-31c54f0943d3", releaseId: "next", stagingName: "next", databaseSchemaVersion: 89 }));
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime,
    startupContinuation: { continuationId: "candidate-1", async authorizeReady() { assert.fail("incompatible database"); } } });
  await assert.rejects(app.start(), /DESKTOP_DB_SCHEMA_FORWARD_ONLY/u);
  assert.equal(f.actions.includes("start"), false);
});

for (const mode of ["continuation", "preparing"] as const) test(`数据库修复只服从真实交接授权，历史壳${mode}不新增启动围栏`, async t => {
  const f = await heldApplicationFixture(t, { dbSchemaVersion: 89 });
  await createHeldRelease(path.join(f.dataDir, "releases", "active-1"), { releaseId: "active-1", dbSchemaVersion: 88 });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }));
  await fs.mkdir(path.join(f.dataDir, ".staging", "next"), { recursive: true });
  const pending = { schemaVersion: 1, requestId: "a795cc4e-2c1f-4a3f-8611-31c54f0943d3",
    releaseId: "next", stagingName: "next", databaseSchemaVersion: 89 };
  await fs.writeFile(path.join(f.dataDir, "pending-release.json"), JSON.stringify(pending));
  const options: Parameters<typeof createDesktopApplication>[0] = { dataDir: f.dataDir, initialReleaseDir: f.baseline,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime };
  let attempt: ShellUpdateAttemptV2 | undefined;
  if (mode === "continuation") {
    options.startupContinuation = { continuationId: "candidate-1", async authorizeReady() { assert.fail("repair must precede shell handoff"); } };
  } else {
    const originalState = { activeShellId: "old", previousShellId: null, baselineShellId: "baseline" };
    attempt = { schemaVersion: 2, requestId: crypto.randomUUID(), revision: 0, installationDir: f.baseline,
      dataDir: f.dataDir, userDataDir: f.dataDir, sessionDataDir: f.dataDir, originalState,
      candidateState: { ...originalState, activeShellId: "new", previousShellId: "old" }, phase: "preparing",
      target: { shellId: "new", manifestSha256: "a".repeat(64), installerSha256: "b".repeat(64), installerSize: 1 },
      binding: { kind: "active", releaseId: "active-1", packageSha256: "c".repeat(64), health: f.runtime.snapshot().health! },
      retriesUsed: 0, network: null };
    await createShellUpdateAttemptStore(f.dataDir).replace(null, attempt);
    options.shellUpdate = { facts: { installationDir: f.baseline, userDataDir: f.dataDir, sessionDataDir: f.dataDir,
      main: { pid: 101, parentPid: 90, created: 1101, executable: path.join(f.baseline, "CodeFlowAI.exe"), commandLine: "main" } } };
  }
  const app = createDesktopApplication(options);
  if (mode === 'preparing') {
    await app.start();
    assert.equal(app.getRuntimeState().status, 'ready');
    assert.equal(await readActivePointer(f.dataDir), null);
    assert.equal(await readPendingRelease(f.dataDir), null);
    assert.deepEqual(await createShellUpdateAttemptStore(f.dataDir).read(), attempt);
    await app.exit();
    return;
  }
  await assert.rejects(app.start(), /DESKTOP_DB_SCHEMA_FORWARD_ONLY/u);
  assert.equal(f.actions.includes("start"), false);
  assert.equal(f.actions.includes("continue"), false);
  assert.equal(await readActivePointer(f.dataDir), "active-1");
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.dataDir, "pending-release.json"), "utf8")), pending);
  if (attempt) assert.deepEqual(await createShellUpdateAttemptStore(f.dataDir).read(), attempt);
});

test("关闭壳启动页后迟到加载不再启动Client或重开窗口", { timeout: 3000 }, async t => {
  const f = await fixture(t);
  let release!: () => void, entered!: () => void, quit!: () => void;
  const loading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const quitting = new Promise<void>(resolve => { quit = resolve; });
  f.host.loadStartup = async () => { entered(); await gate; };
  f.host.quit = () => { f.actions.push("quit"); quit(); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  const starting = assert.rejects(app.start(), /DESKTOP_STARTUP_STOPPED/u);
  await loading;
  f.window.emit("close", { preventDefault() {} });
  await quitting;
  release();
  await starting;
  assert.equal(f.actions.includes("start"), false);
  assert.equal(f.actions.includes("show"), false);
  assert.equal(f.actions.filter(action => action === "drain").length, 1);
});

test("业务页加载期间关闭窗口取消启动，页面迟到完成不会重显", async t => {
  const f = await fixture(t);
  let release!: () => void, entered!: () => void, quit!: () => void;
  const loading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const quitting = new Promise<void>(resolve => { quit = resolve; });
  f.host.loadStartup = async () => {};
  f.host.loadWeb = async () => { entered(); await gate; };
  f.host.quit = () => { f.actions.push("quit"); quit(); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  const starting = assert.rejects(app.start(), /DESKTOP_STARTUP_STOPPED/u);
  await loading;
  const shown = f.actions.filter(action => action === "show").length;
  f.window.emit("close", { preventDefault() {} });
  release();
  await starting; await quitting;
  assert.equal(f.actions.filter(action => action === "show").length, shown);
});

test("启动页取消等待原退出结果，清理失败保留 owner 并可从窗口重试", async t => {
  const f = await fixture(t), cleanup = new Error("DRAIN_FAILED");
  let release!: () => void, entered!: () => void, failed!: () => void;
  const loading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const failureShown = new Promise<void>(resolve => { failed = resolve; });
  f.host.loadStartup = async () => { entered(); await gate; };
  f.host.onMigrationError = error => { assert.equal(error, cleanup); failed(); };
  f.runtime.drain = async () => { throw cleanup; };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  const starting = assert.rejects(app.start(), error => error instanceof DesktopStartupCleanupError && error.errors.includes(cleanup));
  await loading; f.window.emit("close", { preventDefault() {} }); await failureShown;
  release(); await starting;
  assert.equal(f.actions.includes("quit"), false);
  let quit!: () => void;
  const quitting = new Promise<void>(resolve => { quit = resolve; });
  f.runtime.drain = async () => { f.actions.push("drain"); };
  f.host.quit = () => { f.actions.push("quit"); quit(); };
  f.window.emit("close", { preventDefault() {} }); await quitting;
});

test("关闭启动页导致导航明确取消时正常收口", async t => {
  const f = await fixture(t);
  let rejectLoad!: (error: unknown) => void, entered!: () => void;
  const loading = new Promise<void>(resolve => { entered = resolve; });
  f.host.loadStartup = async () => { entered(); await new Promise<void>((_resolve, reject) => { rejectLoad = reject; }); };
  f.window.destroy = () => { f.actions.push("window-destroy"); rejectLoad(Object.assign(new Error("navigation aborted"), { code: "ERR_ABORTED" })); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  const starting = assert.rejects(app.start(), /DESKTOP_STARTUP_STOPPED/u);
  await loading; await app.exit(); await starting;
});

for (const stage of ["startup", "web"]) test(`覆盖安装在${stage}期间的关闭与窗口关闭共用有序停机`, async t => {
  const f = await fixture(t);
  let entered!: () => void, release!: () => void;
  const loading = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const load = async () => { entered(); await pending; };
  if (stage === "startup") f.host.loadStartup = load;
  else f.host.loadWeb = load;
  let drains = 0;
  f.runtime.drain = async (_timeout, options) => { assert.notEqual(options?.force, true); drains++; };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  const starting = app.start();
  await loading;
  const exiting = app.exit({ forUpdate: true });
  f.window.emit("close", { preventDefault() {} });
  release();
  await exiting;
  await assert.rejects(starting);
  assert.equal(drains, 1);
  assert.equal(f.actions.filter(action => action === "quit").length, 1);
});

test("迁移提示先加载同一窗口，明确选择前不启动Client，业务IPC不能绕过", async t => {
  const f = await fixture(t);
  let bridge!: DesktopBridgeApi;
  let migration!: LegacyClientMigration;
  f.host.registerBridge = value => { bridge = value; return () => {}; };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    createRuntime: () => f.runtime,
    createMigration: ({ identity }) => (migration = createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: "unused",
      execute: async () => ({ candidateId: "source-1", workspaceCount: 2 }) })) });
  const starting = app.start();
  while (!migration) await new Promise(resolve => setImmediate(resolve));
  await migration.whenDiscovered();
  assert.equal(f.actions.includes("load-web"), true);
  assert.equal(f.actions.includes("show"), true);
  assert.equal(f.actions.includes("start"), false);
  await assert.rejects(bridge.request({ method: "workspaces.list" }), /DESKTOP_MIGRATION_IN_PROGRESS/u);
  await bridge.deferMigration!();
  await starting;
  assert.equal(f.actions.includes("start"), true);
  assert.equal((await bridge.getMigrationState!()).status, "ready");
  await app.exit();
});

for (const reopened of [false, true]) for (const journalExists of [false, true]) test(`迁移失败后可跳过并开放正常账号IPC：重启=${reopened}，journal=${journalExists}`, { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  let bridge!: DesktopBridgeApi, migration!: LegacyClientMigration;
  f.host.registerBridge = value => { bridge = value; return () => {}; };
  f.runtime.request = async request => {
    assert.equal(request.method, "runtime.cloudAccount.status");
    return { status: 200, body: { ok: true, currentAccount: "desktop-account" } };
  };
  if (reopened) {
    const identity = await loadOrCreateDeviceIdentity(f.dataDir);
    await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-account.json"), JSON.stringify({ schemaVersion: 1,
      targetClientId: "local_existing", migrationId: identity.deviceId, nonce: identity.deviceId, cancelled: false, delivered: false }));
  }
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    createRuntime: () => f.runtime,
    createMigration: ({ identity }) => (migration = createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: "unused",
      execute: async request => {
        if (journalExists && request.action === "defer") return { candidateId: null, workspaceCount: 0, migrationId: request.migrationId, deferred: true };
        if (journalExists && request.action === "discover" && await fs.stat(path.join(f.dataDir, "legacy-client-migration-journal.json")).then(() => true, error => {
          if (error.code === "ENOENT") return false; throw error;
        })) return { candidateId: "source-1", workspaceCount: 1, migrationId: request.migrationId, resume: true, canDefer: true };
        if (request.action === "discover") return { candidateId: "source-1", workspaceCount: 1 };
        if (journalExists) await fs.writeFile(path.join(f.dataDir, "legacy-client-migration-journal.json"), "fixture prepublication journal");
        throw Object.assign(new Error("target conflict"), { code: "TARGET_CONFLICT" });
      }, restoreAccount: async () => { assert.fail("不能恢复旧Client账号"); } })) });
  const starting = app.start();
  const started = assert.doesNotReject(starting);
  try {
    while (!migration) await new Promise(resolve => setImmediate(resolve));
    await migration.whenDiscovered();
    if (!reopened || journalExists) await assert.rejects(bridge.startMigration!("source-1"), /target conflict/u);
    assert.equal((await bridge.getMigrationState!()).canDefer, true);
    await bridge.deferMigration!();
    await started;
    assert.equal(f.actions.includes("start"), true);
    assert.equal((await bridge.getState()).status, "ready");
    assert.deepEqual(await bridge.request({ method: "runtime.cloudAccount.status" }),
      { status: 200, body: { ok: true, currentAccount: "desktop-account" } });
  } finally { await app.exit(); await started; }
});

test("目标已使用判定不阻塞启动并开放正常账号IPC", { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  let bridge!: DesktopBridgeApi;
  f.host.registerBridge = value => { bridge = value; return () => {}; };
  f.runtime.request = async request => {
    assert.equal(request.method, "runtime.cloudAccount.status");
    return { status: 200, body: { ok: true, currentAccount: "desktop-account" } };
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    createRuntime: () => f.runtime,
    createMigration: ({ identity }) => createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: "unused",
      execute: async request => request.action === "discover"
        ? { candidateId: null, workspaceCount: 0, targetInUse: { reason: "business_data", table: "engine_keys" } }
        : (() => { throw new Error("unexpected migration request"); })() }) });
  let started: Promise<void> | undefined;
  try {
    started = app.start();
    await started;
    assert.equal(f.actions.includes("load-web"), true);
    assert.equal(f.actions.includes("start"), true);
    assert.equal((await bridge.getMigrationState!()).status, "ready");
    assert.equal((await bridge.getMigrationState!()).errorCode, "TARGET_IN_USE");
    assert.deepEqual(await bridge.request({ method: "runtime.cloudAccount.status" }),
      { status: 200, body: { ok: true, currentAccount: "desktop-account" } });
  } finally { await app.exit(); if (started) await started.catch(() => {}); }
});

test("迁移与标准页面就绪并行，页面可等待迁移及Client真正完成启动", { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  let migration!: LegacyClientMigration;
  f.host.loadWeb = async () => {
    await migration.whenDiscovered();
    if (migration.snapshot().status !== "ready") await new Promise<void>(resolve => {
      const unsubscribe = migration.subscribe(state => { if (state.status === "ready") { unsubscribe(); resolve(); } });
    });
    f.actions.push("web-ready");
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    createRuntime: () => f.runtime,
    createMigration: ({ identity }) => (migration = createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: "unused",
      execute: async () => ({ candidateId: null, workspaceCount: 0 }) })) });
  await app.start();
  assert.ok(f.actions.includes("web-ready"));
  assert.ok(f.actions.includes("start"));
  await app.exit();
});

for (const candidateFails of [false, true]) test(`启动迁移与待更新资源并行时就绪屏障不会互锁：候选失败=${candidateFails}`, { timeout: 5_000 }, async t => {
  const f = await heldApplicationFixture(t);
  const releaseId = "startup-resource";
  const stagingDir = path.join(f.dataDir, ".staging", releaseId);
  const candidate = await createHeldRelease(stagingDir, { releaseId, version: "2.0.0" });
  await savePendingRelease(f.dataDir, { requestId: crypto.randomUUID(), releaseId, stagingDir });

  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const serverErrors: unknown[] = [];
  const server = http.createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const metadata = readDesktopDeviceHeaders(request.rawHeaders);
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/software/desktop/devices/register") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        response.end(JSON.stringify({ ok: true, deviceId: body.deviceId, publicKeySha256: desktopDevicePublicKeySha256(body.publicKeyBase64) }));
        return;
      }
      assert.equal(request.url, `/api/software/desktop/releases/${releaseId}/switch-authorization`);
      response.end(JSON.stringify({ ok: true, authorized: true, deviceId: identity.deviceId,
        requestId: metadata.requestId, releaseId, archiveSha256: candidate.archiveSha256 }));
    })().catch(error => { serverErrors.push(error); response.writeHead(500); response.end("{}"); });
  });
  server.on("error", error => { serverErrors.push(error); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.deepEqual(serverErrors, []);
  });

  const originalSnapshot = f.runtime.snapshot;
  let runtimeReleaseId: string | null = null;
  let heldId: string | undefined;
  f.runtime.snapshot = () => {
    const { startup: _startup, ...snapshot } = originalSnapshot();
    return { ...snapshot, releaseId: runtimeReleaseId,
      ...(heldId ? { startup: { continuationId: heldId, admission: "paused" as const } } : {}) };
  };
  f.runtime.request = async request => {
    assert.equal(request.method, "runtime.startup.continue");
    return { status: 200, body: { ok: true } };
  };

  let migration!: LegacyClientMigration;
  const loaded: string[] = [];
  f.host.loadWeb = async (_window, directory, options) => {
    loaded.push(directory);
    if (candidateFails && directory.endsWith(path.join("releases", releaseId))) throw new Error("CANDIDATE_WEB_NAVIGATION_FAILED");
    await loadWeb({ loadURL: async () => {}, webContents: { executeJavaScript: async () => migration.snapshot().status === "ready" } },
      "codeflow://desktop/", { requireReady: true, timeoutMs: 30, beforeReady: options?.beforeReady });
  };

  const address = server.address(); assert.ok(address && typeof address === "object");
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, configuredServerOrigin: `http://127.0.0.1:${address.port}`,
    createRuntime: (_entry, expectation, startup) => {
      runtimeReleaseId = expectation?.releaseId ?? null;
      heldId = startup?.mode === "held" ? startup.continuationId : undefined;
      return f.runtime;
    },
    createMigration: ({ identity }) => (migration = createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: "unused",
      execute: async () => ({ candidateId: null, workspaceCount: 0 }) })) });

  await app.start();
  assert.equal(migration.snapshot().status, "ready");
  assert.equal(await readActivePointer(f.dataDir), candidateFails ? null : releaseId,
    JSON.stringify({ pending: await readPendingRelease(f.dataDir), details: await app.getUpdateDetails(), actions: f.actions }));
  assert.equal(await readPendingRelease(f.dataDir), null);
  assert.ok(loaded.some(directory => directory.endsWith(path.join("releases", releaseId))));
  if (candidateFails) assert.ok(loaded.includes(f.baseline), "rollback Web receives the same migration ready barrier");
  assert.equal((await app.getUpdateDetails()).bundle.result, candidateFails ? "restored" : "healthy");
  assert.equal(f.actions.includes("runtime.startup.continue"), false);
  await app.exit();
});

test("自动续迁账号恢复不消耗Web预算，账号失败仍可完成本地启动", { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  let migration!: LegacyClientMigration, restore!: () => void, entered!: () => void;
  const restoring = new Promise<void>(resolve => { entered = resolve; });
  const account = new Promise<void>(resolve => { restore = resolve; });
  f.host.loadWeb = async (_window, _releaseDir, options) => loadWeb({ loadURL: async () => {},
    webContents: { executeJavaScript: async () => migration.snapshot().status === "ready" } }, "codeflow://desktop/",
    { requireReady: true, timeoutMs: 20, beforeReady: options?.beforeReady });
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    createRuntime: () => f.runtime,
    createMigration: ({ identity }) => (migration = createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: "unused",
      execute: async () => ({ candidateId: "source-1", workspaceCount: 1, completed: true,
        accountSource: { sourceClientId: "legacy", apiKey: "fixture-key", serverWs: "wss://example.test/ws/client" } }),
      restoreAccount: async () => { entered(); await account; throw new Error("ACCOUNT_OFFLINE"); } })) });
  const starting = app.start();
  const started = assert.doesNotReject(starting);
  try {
    await restoring;
    await new Promise(resolve => setTimeout(resolve, 40));
  } finally { restore(); await started; }
  assert.equal(migration.snapshot().status, "ready");
  assert.equal(migration.snapshot().account.status, "failed");
  assert.equal(f.actions.includes("window-destroy"), false);
  await app.exit();
});

test("页面真实就绪但启动授权尚未完成时只投影starting，结束后才开放业务", async t => {
  const f = await heldApplicationFixture(t);
  f.host.loadStartup = async () => { assert.fail("held must preserve its display gate"); };
  let bridge!: DesktopBridgeApi;
  f.host.registerBridge = value => { bridge = value; return () => {}; };
  f.host.loadWeb = async () => { assert.equal((await bridge.getState()).status, "starting"); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, trustedReleaseKeys, host: f.host,
    createRuntime: () => f.runtime,
    startupContinuation: { continuationId: "candidate-1", async authorizeReady() {
      assert.equal((await bridge.getState()).status, "starting");
      await assert.rejects(bridge.request({ method: "workspaces.list" }), /DESKTOP_STARTUP_HELD/u);
    } } });
  await app.start();
  assert.equal((await bridge.getState()).status, "ready");
  await app.exit();
});

test("迁移发现仍在等待用户时页面失败会停止原迁移，不遗留继续启动Client的任务", async t => {
  const f = await fixture(t);
  let migration!: LegacyClientMigration;
  f.host.loadWeb = async (_window, _releaseDir, options) => {
    await migration.whenDiscovered(); await options?.beforeReady?.(); throw new Error("WEB_READY_FAILED");
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    createRuntime: () => f.runtime,
    createMigration: ({ identity }) => (migration = createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: "unused",
      execute: async () => ({ candidateId: "source-1", workspaceCount: 2 }) })) });
  await assert.rejects(app.start(), /WEB_READY_FAILED/u);
  assert.equal(f.actions.includes("start"), false);
  assert.equal(f.actions.filter(action => action === "drain").length, 1);
  await assert.rejects(migration.defer(), /MIGRATION_DECISION_INVALID/u);
});

test("迁移停止失败立即保留清理owner与原错，退出可重试且不等待仍在运行的Worker", { timeout: 5_000 }, async t => {
  const f = await fixture(t), webFailure = new Error("WEB_READY_FAILED"), stopFailure = new Error("WORKER_STOP_FAILED");
  let complete!: (value: { candidateId: null; workspaceCount: number }) => void;
  const worker = new Promise<{ candidateId: null; workspaceCount: number }>(resolve => { complete = resolve; });
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    createRuntime: () => f.runtime, createMigration: ({ identity }) => {
      const owner = createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: "unused", execute: async () => worker });
      const stop = owner.stop;
      let first = true;
      t.mock.method(owner, "stop", async () => { if (first) { first = false; throw stopFailure; } await stop(); });
      return owner;
    } });
  f.host.loadWeb = async () => { throw webFailure; };
  const starting = app.start();
  let failed = false;
  const rejected = assert.rejects(starting, error => {
    assert.ok(error instanceof DesktopStartupCleanupError);
    assert.deepEqual(error.errors, [webFailure, stopFailure]);
    failed = true; return true;
  });
  t.after(async () => { complete({ candidateId: null, workspaceCount: 0 }); await app.exit(); await rejected; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(failed, true, "停止失败必须立即返回，不能无限等待未退出的Worker");
  assert.equal(f.actions.includes("window-destroy"), false);
  assert.equal(f.actions.includes("drain"), false);
});

for (const closeMethod of ["exit", "window_close"] as const) test(`迁移提示期间退出只清理一次且不启动Client：${closeMethod}`, async t => {
  const f = await fixture(t);
  let quit!: () => void;
  const quitDone = new Promise<void>(resolve => { quit = resolve; });
  f.host.quit = () => { f.actions.push("quit"); quit(); };
  let migration!: LegacyClientMigration;
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    createRuntime: () => f.runtime,
    createMigration: ({ identity }) => (migration = createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: "unused",
      execute: async () => ({ candidateId: "source-1", workspaceCount: 2 }) })) });
  const starting = app.start();
  while (!migration) await new Promise(resolve => setImmediate(resolve));
  await migration.whenDiscovered();
  const failure = assert.rejects(starting, /MIGRATION_STOPPED/u);
  if (closeMethod === "exit") await app.exit();
  else f.window.emit("close", { preventDefault() {} });
  await failure;
  await quitDone;
  assert.equal(f.actions.includes("start"), false);
  assert.equal(f.actions.filter(action => action === "drain").length, 1);
});

for (const phase of ["spawn", "ready"] as const) for (const shutdown of ["normal", "failed"] as const) {
  test(`迁移放行后启动中退出区分主动停止和真实清理失败：${phase}/${shutdown}`, { timeout: 5_000 }, async t => {
    const f = await fixture(t);
    let spawned!: () => void;
    const spawnEntered = new Promise<void>(resolve => { spawned = resolve; });
    const stopFailure = new Error('review-shutdown-failed');
    const child = Object.assign(new EventEmitter(), { pid: 123,
      /** 只替代系统进程，应用与 Runtime 启停、错误处理均使用真实实现。 */
      send(message: unknown, callback: (error: Error | null) => void): boolean {
        assert.equal((message as { t: string }).t, 'desktop.shutdown');
        f.actions.push('shutdown'); callback(shutdown === 'failed' ? stopFailure : null);
        if (shutdown === 'normal') queueMicrotask(() => { child.emit('exit', 0, null); child.emit('close', 0, null); });
        return true;
      } });
    let runtime!: ClientRuntime, migration!: LegacyClientMigration;
    const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
      createRuntime: entry => (runtime = createClientRuntime({ entry, dataDir: f.dataDir,
        forceKill: async () => { throw new Error('fixture-force-stop-denied'); }, spawn: () => {
        spawned(); if (phase === 'ready') queueMicrotask(() => child.emit('spawn')); return child;
      } })),
      createMigration: ({ identity }) => (migration = createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: 'unused',
        execute: async () => ({ candidateId: 'source-1', workspaceCount: 1 }) })) });
    const starting = app.start();
    const result = starting.then(() => null, error => error as Error & { code?: string });
    while (!migration) await new Promise(resolve => setImmediate(resolve));
    await migration.whenDiscovered(); await migration.defer(); await spawnEntered;
    await new Promise(resolve => setImmediate(resolve));
    if (shutdown === 'normal') await app.exit();
    else {
      await assert.rejects(app.exit(), (error: any) => {
        assert.match(error.message, /review-shutdown-failed/u);
        assert.equal(error.errors, undefined); return true;
      });
      child.emit('exit', 0, null); child.emit('close', 0, null);
    }
    const error = await result; assert.ok(error);
    if (shutdown === 'normal') {
      assert.equal(error.code, 'MIGRATION_STOPPED');
      assert.equal(fsSync.existsSync(path.join(f.dataDir, 'logs', 'desktop-errors.jsonl')), false);
      assert.equal(f.actions.filter(action => action === 'quit').length, 1);
    } else {
      assert.notEqual(error.code, 'MIGRATION_STOPPED');
      assert.equal(f.actions.includes('quit'), false);
      assert.match(await fs.readFile(path.join(f.dataDir, 'logs', 'desktop-errors.jsonl'), 'utf8'), /review-shutdown-failed/u);
    }
    assert.equal(f.actions.filter(action => action === 'shutdown').length, 1);
    assert.equal(runtime.snapshot().pid, null);
    assert.equal(child.listenerCount('message'), 0);
  });
}

for (const failure of ["none", "frame", "authorize", "ack", "ready"] as const) test(`trusted startup continuation follows held ready, frame, authorization and strict ACK: ${failure}`, async t => {
  const f = await heldApplicationFixture(t); let bridge!: DesktopBridgeApi, startup: unknown;
  const originalSnapshot = f.runtime.snapshot;
  f.runtime.snapshot = () => ({ ...originalSnapshot(), startup: { continuationId: failure === "ready" ? "wrong" : "candidate-1", admission: "paused" } });
  f.host.loadWeb = async () => { f.actions.push("frame"); if (failure === "frame") throw new Error("frame failed"); };
  f.host.registerBridge = value => { bridge = value; return () => f.actions.push("unregister"); };
  f.runtime.request = async request => { assert.equal(request.method, "runtime.startup.continue"); assert.deepEqual(request.body, { continuationId: "candidate-1" }); f.actions.push("continue"); return { status: 200, body: { ok: true, ...(failure === "ack" ? { extra: true } : {}) } }; };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, host: f.host, trustedReleaseKeys,
    createRuntime: (_entry, _expected, mode) => { startup = mode; return f.runtime; },
    startupContinuation: { continuationId: "candidate-1", async authorizeReady(facts) { f.actions.push("authorize"); assert.equal(facts.client.startup?.continuationId, "candidate-1");
      assert.deepEqual(facts.baseline.manifest, f.manifest); assert.equal(facts.active, null);
      assert.deepEqual(facts.web, { loaded: true, releaseDir: f.baseline }); assert.equal(typeof facts.continueRequestId, "string");
      if (failure === "authorize") throw new Error("authorize failed"); } } });
  if (failure !== "none") {
    await assert.rejects(app.start()); assert.equal(f.actions.includes("continue"), failure === "ack"); assert.equal(f.actions.includes("show"), false);
    if (failure === "ready" || failure === "frame") assert.equal(f.actions.includes("authorize"), false);
    assert.equal(f.actions.includes("drain"), true); return;
  }
  await app.start(); assert.deepEqual(startup, { mode: "held", continuationId: "candidate-1" });
  assert.equal((await bridge.getMigrationState!()).status, "ready", "preload advertises migration state during held startup too");
  assert.equal(await bridge.takeMigrationAccount!(), null);
  await bridge.cancelMigrationAccount!();
  assert.deepEqual(f.actions.slice(0, 6), ["start", "ready", "frame", "authorize", "continue", "show"]);
  await assert.rejects(bridge.request({ method: "runtime.startup.continue", body: { continuationId: "candidate-1" } } as never), /DESKTOP_STARTUP_CONTROL_FORBIDDEN/u);
  await app.exit();
});

/** 每份工件都独立签实际库存，marker失败不会被不匹配的签名提前掩盖。 */
async function createHeldRelease(directory: string, options: { releaseId?: string; version?: string; webVersion?: string; baseline?: boolean; marker?: Record<string, unknown> | false; clientVersion?: string; dbSchemaVersion?: number } = {}) {
  await fs.mkdir(path.join(directory, "web"), { recursive: true }); await fs.mkdir(path.join(directory, "client", "dist"), { recursive: true });
  const source = "held-client";
  await fs.writeFile(path.join(directory, "web", "index.html"), "held-web", "utf8"); await fs.writeFile(path.join(directory, "client", "dist", "index.cjs"), source, "utf8");
  if (options.marker !== false) await fs.writeFile(path.join(directory, DESKTOP_STARTUP_CAPABILITY_PATH), JSON.stringify({ schemaVersion: 1, heldStartupProtocol: 1,
    clientEntrySha256: crypto.createHash("sha256").update(source).digest("hex"), ...options.marker }), "utf8");
  const files = await readReleaseBundleFiles(directory), webSha256 = computeReleaseDirectorySha256(files, "web"), clientSha256 = computeReleaseDirectorySha256(files, "client");
  const manifest = signReleaseBundleManifest({ schemaVersion: 2, releaseId: options.releaseId ?? "baseline", version: options.version ?? "1.0.0", webVersion: options.webVersion ?? options.version ?? "1.0.0", clientVersion: options.clientVersion ?? "1.0.0",
    protocolVersion: 1, capabilityVersion: 1, dbSchemaVersion: options.dbSchemaVersion ?? 88, platform: process.platform, arch: process.arch, keyId: "fixture",
    archiveSha256: "e".repeat(64), archiveSize: 100, files, webSha256, clientSha256, packageSha256: computeReleasePackageSha256(webSha256, clientSha256),
    createdAt: "2026-10-24T00:00:00.000Z", expiresAt: "2099-10-24T00:00:00.000Z" }, privateKey);
  await fs.writeFile(path.join(directory, options.baseline ? "baseline-release-manifest.json" : "manifest.json"), JSON.stringify(manifest), "utf8");
  return manifest;
}

/** held用固定安装目录及可信签名，automatic原夹具继续不需要proof。 */
async function heldApplicationFixture(t: test.TestContext, options: Parameters<typeof createHeldRelease>[1] = {}) {
  const f = await fixture(t); await loadOrCreateDeviceIdentity(f.dataDir);
  const baseline = path.join(f.dataDir, "installation"), manifest = await createHeldRelease(baseline, { ...options, baseline: true });
  const snapshot = f.runtime.snapshot;
  f.runtime.snapshot = () => ({ ...snapshot(), startup: { continuationId: "candidate-1", admission: "paused" } });
  f.runtime.request = async request => { assert.equal(request.method, "runtime.startup.continue"); f.actions.push("continue"); return { status: 200, body: { ok: true } }; };
  return { ...f, baseline, manifest };
}

for (const scenario of [
  { baseline: "2026.11.19.02", active: "2026.11.18.02", selected: "baseline", held: false },
  { baseline: "2026.11.19.02", active: "2026.11.20.01", selected: "active-1", held: false },
  { baseline: "2026.11.19.02", active: "2026.11.19.02", selected: "active-1", held: false },
  { baseline: "2026.11.19.02", active: "2026.11.18.02", selected: "active-1", held: true },
] as const) test(`完整安装按资源版本选择且交接保持原绑定：${JSON.stringify(scenario)}`, async t => {
  const f = await heldApplicationFixture(t, { version: scenario.baseline });
  const activeDir = path.join(f.dataDir, "releases", "active-1");
  await createHeldRelease(activeDir, { releaseId: "active-1", version: scenario.active });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }), "utf8");
  let selectedEntry: string | undefined, selectedRelease: string | undefined, loadedDir: string | undefined;
  f.host.loadWeb = async (_window, directory) => { loadedDir = directory; };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys,
    createRuntime: (entry, expectation) => { selectedEntry = entry; selectedRelease = expectation?.releaseId; return f.runtime; },
    ...(scenario.held ? { startupContinuation: { continuationId: "candidate-1", async authorizeReady(facts) {
      assert.equal(facts.active?.releaseId, "active-1"); assert.equal(facts.web.releaseDir, activeDir);
    } } } : {}) });
  await app.start();
  const selectedDir = scenario.selected === "baseline" ? f.baseline : activeDir;
  assert.equal(selectedRelease, scenario.selected);
  assert.equal(selectedEntry, path.join(selectedDir, "client", "dist", "index.cjs"));
  assert.equal(loadedDir, selectedDir);
  assert.equal(await readActivePointer(f.dataDir), scenario.selected === "baseline" ? null : "active-1");
  assert.equal((await app.getUpdateDetails()).current.bundle?.version, scenario.selected === "baseline" ? scenario.baseline : scenario.active);
  await app.exit();
});

for (const corruption of ["signature", "missing-payload", "previous-pointer"] as const) test(`基线或历史指针损坏时沿用已验证的活动资源：${corruption}`, async t => {
  const f = await heldApplicationFixture(t, { version: "2.0.0" });
  await createHeldRelease(path.join(f.dataDir, "releases", "active-1"), { releaseId: "active-1" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }), "utf8");
  const proof = path.join(f.baseline, "baseline-release-manifest.json");
  if (corruption === "signature") await fs.writeFile(proof, JSON.stringify({ ...f.manifest, version: "3.0.0" }), "utf8");
  if (corruption === "missing-payload") await fs.rm(path.join(f.baseline, "client", "dist", "index.cjs"));
  if (corruption === "previous-pointer") {
    await fs.writeFile(path.join(f.dataDir, "previous-release.json"), "{");
    await fs.rm(proof);
  }
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime });
  await app.start();
  assert.equal(f.actions.includes("start"), true);
  assert.equal((await app.getUpdateDetails()).current.bundle?.releaseId, "active-1");
  assert.equal(await readActivePointer(f.dataDir), "active-1");
  await app.exit();
});

for (const state of ["healthy", "web-failed", "database-ahead", "baseline-invalid"] as const) test(`活动资源损坏时按独立签名基线恢复：${state}`, async t => {
  const f = await heldApplicationFixture(t);
  const activeDir = path.join(f.dataDir, "releases", "active-1");
  await createHeldRelease(activeDir, { releaseId: "active-1" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }));
  await fs.unlink(path.join(activeDir, "client", "dist", "index.cjs"));
  if (state === "baseline-invalid") await fs.unlink(path.join(f.baseline, "baseline-release-manifest.json"));
  if (state === "database-ahead") {
    const db = new DatabaseSync(path.join(f.dataDir, "codeflowai.db"));
    try { db.exec("PRAGMA user_version=89"); } finally { db.close(); }
  }
  const diagnostics: unknown[] = [];
  f.host.onUpdateError = (error, context) => { diagnostics.push({ error, ...context }); };
  f.host.loadWeb = async (_window, directory) => {
    assert.equal(directory, f.baseline);
    assert.equal(await readActivePointer(f.dataDir), "active-1");
    if (state === "web-failed") throw new Error("REPAIR_WEB_FAILED");
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime });
  if (state !== "healthy") {
    const error = state === "web-failed" ? (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors[0].code, "ENOENT");
      assert.equal(error.errors[1].message, "REPAIR_WEB_FAILED");
      return true;
    } : state === "database-ahead"
      ? /DESKTOP_DB_SCHEMA_FORWARD_ONLY/u : /DESKTOP_RELEASE_RECOVERY_UNAVAILABLE/u;
    await assert.rejects(app.start(), error);
    assert.equal(await readActivePointer(f.dataDir), "active-1");
    if (state !== "web-failed") assert.equal(f.actions.includes("start"), false);
    return;
  }
  await app.start();
  assert.equal(await readActivePointer(f.dataDir), null);
  assert.equal((await app.getUpdateDetails()).current.bundle?.releaseId, f.manifest.releaseId);
  assert.equal(diagnostics.length, 1);
  await app.exit();
});

test("完整安装用更新基线接管active时不重哈希资源正文", async t => {
  const f = await heldApplicationFixture(t, { version: "2.0.0" });
  await createHeldRelease(path.join(f.dataDir, "releases", "active-1"), { releaseId: "active-1", version: "1.0.0" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }), "utf8");
  await fs.appendFile(path.join(f.baseline, "client", "dist", "index.cjs"), "changed signed payload", "utf8");
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime });
  await app.start();
  assert.equal(f.actions.includes("start"), true);
  assert.equal(await readActivePointer(f.dataDir), null);
  await app.exit();
});

for (const invalid of ["baseline", "active"] as const) test(`完整安装不把非数字${invalid}资源版本当作可比较版本`, async t => {
  const f = await heldApplicationFixture(t, { version: invalid === "baseline" ? "invalid" : "2.0.0" });
  await createHeldRelease(path.join(f.dataDir, "releases", "active-1"), { releaseId: "active-1", version: invalid === "active" ? "invalid" : "1.0.0" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }), "utf8");
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime });
  await assert.rejects(app.start(), /DESKTOP_RESOURCE_VERSION_INVALID/u);
  assert.equal(f.actions.includes("start"), false);
  assert.equal(await readActivePointer(f.dataDir), "active-1");
});

test("完整安装较新基线不得降低active数据库结构", async t => {
  const f = await heldApplicationFixture(t, { version: "2.0.0", dbSchemaVersion: 88 });
  await createHeldRelease(path.join(f.dataDir, "releases", "active-1"), { releaseId: "active-1", dbSchemaVersion: 89 });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }), "utf8");
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime });
  await assert.rejects(app.start(), /DESKTOP_DB_SCHEMA_DOWNGRADE_FORBIDDEN/u);
  assert.equal(f.actions.includes("start"), false);
  assert.equal(await readActivePointer(f.dataDir), "active-1");
});

test("完整安装仍服从比基线更高的持久数据库围栏", async t => {
  const f = await heldApplicationFixture(t, { version: "2.0.0", dbSchemaVersion: 89 });
  await createHeldRelease(path.join(f.dataDir, "releases", "active-1"), { releaseId: "active-1" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }), "utf8");
  await fs.writeFile(path.join(f.dataDir, "pending-release.json"), JSON.stringify({ schemaVersion: 1,
    requestId: "a795cc4e-2c1f-4a3f-8611-31c54f0943d3", releaseId: "active-1", stagingName: "active-1", databaseSchemaVersion: 90 }), "utf8");
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, createRuntime: () => f.runtime });
  await assert.rejects(app.start(), /DESKTOP_DB_SCHEMA_FORWARD_ONLY/u);
  assert.equal(f.actions.includes("start"), false);
  assert.equal(await readActivePointer(f.dataDir), "active-1");
  assert.equal((await readPendingRelease(f.dataDir))?.databaseSchemaVersion, 90);
});

test("完整安装升级数据库时Client失败只中止，不自动启动旧active", async t => {
  const f = await heldApplicationFixture(t, { version: "2.0.0", dbSchemaVersion: 89 });
  await createHeldRelease(path.join(f.dataDir, "releases", "active-1"), { releaseId: "active-1" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }), "utf8");
  const started: string[] = [];
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, createRuntime: (_entry, expectation) => {
      f.runtime.start = async () => { started.push(expectation!.releaseId); throw new Error("BASELINE_CLIENT_FAILED"); };
      return f.runtime;
    } });
  await assert.rejects(app.start(), /BASELINE_CLIENT_FAILED/u);
  assert.deepEqual(started, ["baseline"]);
  assert.equal(await readActivePointer(f.dataDir), "active-1");
});

test("完整安装基线失败保留旧指针，健康后清理再收口旧active的pending", async t => {
  const f = await heldApplicationFixture(t, { version: "2.0.0" });
  const activeDir = path.join(f.dataDir, "releases", "active-1");
  await createHeldRelease(activeDir, { releaseId: "active-1" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }), "utf8");
  await fs.writeFile(path.join(f.dataDir, "pending-release.json"), JSON.stringify({ schemaVersion: 1,
    requestId: "a795cc4e-2c1f-4a3f-8611-31c54f0943d3", releaseId: "active-1", stagingName: "active-1" }), "utf8");
  let failWeb = true;
  const entries: string[] = [], receipts: string[] = [];
  f.host.loadWeb = async (_window, directory) => {
    assert.equal(directory, f.baseline);
    assert.equal(await readActivePointer(f.dataDir), "active-1");
    if (failWeb) throw new Error("BASELINE_WEB_FAILED");
  };
  const options: Parameters<typeof createDesktopApplication>[0] = { dataDir: f.dataDir, initialReleaseDir: f.baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, reportReceipt: async receipt => { receipts.push(receipt.stage); },
    createRuntime: (entry, _expectation, startup) => {
      entries.push(entry);
      f.runtime.snapshot = () => ({ status: "ready", requestId: "ready", releaseId: "baseline", errorCode: null, pid: 123,
        health: { protocolVersion: 1, clientVersion: "1.0.0", dbSchemaVersion: 88, database: "ready" },
        ...(startup?.mode === "held" ? { startup: { continuationId: startup.continuationId, admission: "paused" } } : {}) });
      return f.runtime;
    } };
  await assert.rejects(createDesktopApplication(options).start(), /BASELINE_WEB_FAILED/u);
  assert.equal(await readActivePointer(f.dataDir), "active-1");
  assert.ok(await readPendingRelease(f.dataDir));
  failWeb = false;
  const app = createDesktopApplication(options);
  await app.start();
  assert.equal(entries.every(entry => entry === path.join(f.baseline, "client", "dist", "index.cjs")), true);
  assert.equal(await readActivePointer(f.dataDir), null);
  assert.equal(await readPendingRelease(f.dataDir), null);
  assert.equal((await app.getUpdateDetails()).bundle.result, "same");
  assert.deepEqual(receipts, []);
  await app.exit();
});

for (const stagedState of ["empty", "invalid-manifest", "database-ahead", "no-active", "continue-failed"] as const) test(`pending ${stagedState} follows the signed installation baseline recovery policy`, async t => {
  const f = await fixture(t);
  await loadOrCreateDeviceIdentity(f.dataDir);
  const baseline = path.join(f.dataDir, "installation");
  const baselineManifest = await createHeldRelease(baseline, { baseline: true, releaseId: "desktop-new", version: "2.0.0" });
  if (stagedState !== "no-active") {
    const activeDir = path.join(f.dataDir, "releases", "active-1");
    await createHeldRelease(activeDir, { releaseId: "active-1", version: "1.0.0" });
    await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }));
  }

  const stagingDir = path.join(f.dataDir, ".staging", baselineManifest.releaseId);
  await fs.mkdir(stagingDir, { recursive: true });
  if (stagedState === "invalid-manifest") await fs.writeFile(path.join(stagingDir, "manifest.json"), "{");
  const expectedFailureCode = stagedState === "invalid-manifest" ? "DESKTOP_RELEASE_MANIFEST_INVALID" : "ENOENT";
  await savePendingRelease(f.dataDir, { requestId: crypto.randomUUID(), releaseId: baselineManifest.releaseId, stagingDir });
  if (stagedState === "database-ahead") {
    const database = new DatabaseSync(path.join(f.dataDir, "codeflowai.db"));
    database.exec("PRAGMA user_version = 89");
    database.close();
  }

  const loaded: string[] = [];
  const failures: Array<{ error: unknown; logOnly?: boolean }> = [];
  const receipts: string[] = [];
  let migration!: LegacyClientMigration;
  f.host.loadWeb = async (_window, directory, options) => {
    loaded.push(directory);
    await loadWeb({ loadURL: async () => {}, webContents: { executeJavaScript: async () => migration.snapshot().status === "ready" } },
      "codeflow://desktop/", { requireReady: true, timeoutMs: 100, beforeReady: options?.beforeReady });
  };
  f.host.onUpdateError = (error, context) => { failures.push({ error, logOnly: context.logOnly }); };
  const runtimes: Array<{ entry: string; releaseId?: string; startup?: { mode: string } }> = [];
  const originalSnapshot = f.runtime.snapshot;
  let heldId: string | undefined;
  f.runtime.snapshot = () => ({ ...originalSnapshot(),
    ...(heldId ? { startup: { continuationId: heldId, admission: "paused" as const } } : {}) });
  f.runtime.request = async request => {
    assert.equal(request.method, "runtime.startup.continue");
    f.actions.push("continue");
    assert.ok(await readPendingRelease(f.dataDir));
    if (stagedState === "continue-failed") return { status: 500, body: { ok: false } };
    return { status: 200, body: { ok: true } };
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys,
    reportReceipt: async receipt => { receipts.push(receipt.stage); },
    createRuntime: (entry, expectation, startup) => {
      runtimes.push({ entry, releaseId: expectation?.releaseId, startup });
      heldId = startup?.mode === "held" ? startup.continuationId : undefined;
      return f.runtime;
    },
    createMigration: ({ identity }) => (migration = createLegacyClientMigration({ dataDir: f.dataDir, identity, workerEntry: "unused",
      execute: async () => ({ candidateId: null, workspaceCount: 0 }) })) });

  if (stagedState === "database-ahead") {
    await assert.rejects(app.start(), (error: { code?: string; databaseSchemaVersion?: number; targetDatabaseSchemaVersion?: number }) => {
      assert.equal(error.code, "DESKTOP_DB_SCHEMA_FORWARD_ONLY");
      assert.equal(error.databaseSchemaVersion, 89);
      assert.equal(error.targetDatabaseSchemaVersion, baselineManifest.dbSchemaVersion);
      return true;
    });
    assert.ok(await readPendingRelease(f.dataDir));
    assert.equal(await readActivePointer(f.dataDir), "active-1");
    assert.deepEqual(loaded, [baseline]);
    assert.equal(f.actions.includes("start"), false);
    assert.equal(f.actions.includes("continue"), false);
    return;
  }

  if (stagedState === "continue-failed") {
    await assert.rejects(app.start(), /DESKTOP_STARTUP_CONTINUATION_FAILED/u);
    assert.ok(await readPendingRelease(f.dataDir));
    assert.equal(await readActivePointer(f.dataDir), "active-1");
    assert.deepEqual(loaded, [baseline]);
    return;
  }

  await app.start();
  assert.equal(runtimes.at(-1)?.entry, path.join(baseline, "client", "dist", "index.cjs"));
  assert.equal(runtimes.at(-1)?.releaseId, baselineManifest.releaseId);
  assert.equal(runtimes.at(-1)?.startup?.mode, "held");
  assert.deepEqual(loaded, [baseline]);
  assert.equal((await app.getUpdateDetails()).bundle.result, "restored");
  assert.equal(await readPendingRelease(f.dataDir), null);
  assert.equal(await readActivePointer(f.dataDir), null);
  assert.equal(f.actions.filter(action => action === "continue").length, 1);
  assert.equal(migration.snapshot().status, "ready");
  assert.deepEqual(receipts, []);
  assert.equal(app.updateCheckFailure, null);
  assert.equal(failures.length, 1);
  assert.equal((failures[0]?.error as { code?: string }).code, expectedFailureCode);
  assert.equal(failures[0]?.logOnly, true);
  await app.exit();
});

for (const mode of ["missing-baseline", "wrong-baseline", "old-baseline", "wrong-baseline-marker", "old-active", "wrong-active-marker", "wrong-active-signature"] as const) {
  test(`held artifact gate rejects ${mode} before spawning and preserves the active binding`, async t => {
    const f = await heldApplicationFixture(t, { marker: mode === "old-baseline" ? false : mode === "wrong-baseline-marker" ? { heldStartupProtocol: 2 } : undefined });
    const active = path.join(f.dataDir, "releases", "active-1");
    await createHeldRelease(active, { releaseId: "active-1", marker: mode === "old-active" ? false : mode === "wrong-active-marker" ? { clientEntrySha256: "0".repeat(64) } : undefined });
    const pointer = path.join(f.dataDir, "active-release.json"), originalPointer = JSON.stringify({ releaseId: "active-1" }); await fs.writeFile(pointer, originalPointer, "utf8");
    if (mode === "missing-baseline") await fs.rm(path.join(f.baseline, "baseline-release-manifest.json"));
    if (mode === "wrong-baseline" || mode === "wrong-active-signature") {
      const file = mode === "wrong-baseline" ? path.join(f.baseline, "baseline-release-manifest.json") : path.join(active, "manifest.json");
      await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, "utf8")), clientVersion: "tampered" }), "utf8");
    }
    const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime,
      startupContinuation: { continuationId: "candidate-1", async authorizeReady() { f.actions.push("authorize"); } } });
    await assert.rejects(app.start()); assert.equal(f.actions.includes("start"), false); assert.equal(f.actions.includes("authorize"), false); assert.equal(f.actions.includes("continue"), false);
    assert.equal(await fs.readFile(pointer, "utf8"), originalPointer);
  });
}

for (const hasActive of [false, true]) test(`held artifact gate passes trusted ${hasActive ? "active" : "baseline"} health expectations before startup`, async t => {
  const f = await heldApplicationFixture(t, { clientVersion: "2026.10.28.01", dbSchemaVersion: 96 }), calls: unknown[] = [];
  let expected = f.manifest;
  if (hasActive) {
    expected = await createHeldRelease(path.join(f.dataDir, "releases", "active-1"), { releaseId: "active-1", clientVersion: "2026.10.28.02", dbSchemaVersion: 97 });
    await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-1" }), "utf8");
  }
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, trustedReleaseKeys, host: f.host,
    createRuntime: (entry, expectation) => { calls.push({ entry, expectation }); f.runtime.start = async () => { assert.equal(expectation?.releaseId, expected.releaseId); assert.equal(expectation?.clientVersion, expected.clientVersion); assert.equal(expectation?.dbSchemaVersion, expected.dbSchemaVersion); assert.equal(expectation?.protocolVersion, expected.protocolVersion); f.actions.push("start"); }; return f.runtime; },
    startupContinuation: { continuationId: "candidate-1", async authorizeReady() { f.actions.push("authorize"); } } });
  await app.start(); assert.equal(f.actions.filter(action => action === "continue").length, 1); assert.equal(f.actions.indexOf("load-web") < f.actions.indexOf("authorize"), true);
  const chosen = calls.at(-1) as { entry: string }; assert.equal(chosen.entry, path.join(hasActive ? path.join(f.dataDir, "releases", "active-1") : f.baseline, "client", "dist", "index.cjs"));
  await app.exit();
});

for (const phase of ["frame", "authorize"] as const) for (const change of ["baseline-manifest", "active-manifest", "active-pointer", "active-removed", "active-added"] as const) {
  test(`held artifact gate detects ${change} drift during ${phase} before continuing`, async t => {
    const f = await heldApplicationFixture(t), active = path.join(f.dataDir, "releases", "active-1");
    await createHeldRelease(active, { releaseId: "active-1" }); await createHeldRelease(path.join(f.dataDir, "releases", "active-2"), { releaseId: "active-2" });
    const pointer = path.join(f.dataDir, "active-release.json"); if (change !== "active-added") await fs.writeFile(pointer, JSON.stringify({ releaseId: "active-1" }), "utf8");
    /** 修改发生在真实异步边界；签名替换与裸payload损坏分开验证。 */
    const mutate = async () => {
      if (change === "baseline-manifest") await createHeldRelease(f.baseline, { baseline: true, clientVersion: "changed" });
      else if (change === "active-manifest") await createHeldRelease(active, { releaseId: "active-1", clientVersion: "changed" });
      else if (change === "active-pointer" || change === "active-added") await fs.writeFile(pointer, JSON.stringify({ releaseId: "active-2" }), "utf8");
      else if (change === "active-removed") await fs.rm(pointer);
      else await fs.writeFile(path.join(change === "baseline-payload" ? f.baseline : active, "client", "dist", "index.cjs"), "tampered", "utf8");
    };
    f.host.loadWeb = async () => { f.actions.push("frame"); if (phase === "frame") await mutate(); };
    const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime,
      startupContinuation: { continuationId: "candidate-1", async authorizeReady() { f.actions.push("authorize"); if (phase === "authorize") await mutate(); } } });
    await assert.rejects(app.start()); assert.equal(f.actions.includes("continue"), false); assert.equal(f.actions.includes("show"), false); assert.equal(f.actions.includes("drain"), true);
    assert.equal(f.actions.includes("authorize"), phase === "authorize");
    if (change === "active-removed") await assert.rejects(fs.stat(pointer), { code: "ENOENT" });
    else assert.equal(await fs.readFile(pointer, "utf8"), JSON.stringify({ releaseId: change === "active-pointer" || change === "active-added" ? "active-2" : "active-1" }));
  });
}

test("held artifact drift retains its primary failure when original Client cleanup also fails", async t => {
  const f = await heldApplicationFixture(t), cleanupCause = new Error("cleanup failed");
  f.runtime.drain = async () => { f.actions.push("drain"); throw cleanupCause; };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.baseline, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime,
    startupContinuation: { continuationId: "candidate-1", async authorizeReady() { await createHeldRelease(f.baseline, { baseline: true, clientVersion: "changed" }); } } });
  await assert.rejects(app.start(), error => {
    assert.ok(error instanceof DesktopStartupCleanupError); assert.equal(error.errors[0].message, "DESKTOP_STARTUP_ARTIFACT_CHANGED"); assert.equal(error.errors[1], cleanupCause); return true;
  });
  assert.equal(f.actions.includes("continue"), false); assert.equal(f.actions.includes("window-destroy"), false);
  f.runtime.drain = async () => { f.actions.push("drain"); }; await app.exit();
});

for (const failUpdate of [false, true]) test(`default runtime starts without asset authorization through update and rollback: ${failUpdate}`, async t => {
  const f = await fixture(t), entryDir = path.join(f.dataDir, "client", "dist"); await fs.mkdir(entryDir, { recursive: true });
  /** 临时子进程只模拟健康/API协议，实际runtime、切换和回退均用默认入口。 */
  const source = (version: string) => `const fs=require('node:fs'); const path=require('node:path'); const requestId=process.env.CODEFLOWAI_DESKTOP_REQUEST_ID;
fs.appendFileSync(path.join(process.cwd(),'observed-runtime.jsonl'),JSON.stringify({version:${JSON.stringify(version)}})+String.fromCharCode(10));
process.on('message',m=>{if(m.t==='desktop.api.req'){process.send({t:'desktop.api.res',requestId,id:m.id,response:{status:200,body:{ok:true,...(m.request.method==='runtime.update.prepare'?{hasRunningSessions:false}:{})}}});}else if(m.t==='desktop.shutdown'){process.exit(0);}});
process.send({t:'desktop.ready',requestId,health:{protocolVersion:1,clientVersion:${JSON.stringify(version)},dbSchemaVersion:94,database:'ready'}});`;
  await fs.writeFile(path.join(entryDir, "index.cjs"), source("1.0.0"), "utf8");
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, trustedReleaseKeys });
  await app.start();
  const directory = await createUpdatePackage(f.dataDir, 94, "new-release", source(failUpdate ? "wrong" : "2.2.0"));
  if (failUpdate) await assert.rejects(app.applyRelease(directory)); else assert.equal((await app.applyRelease(directory))?.releaseId, "new-release");
  await app.exit();
  const snapshots = (await fs.readFile(path.join(f.dataDir, "observed-runtime.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(snapshots.map(snapshot => snapshot.version), failUpdate ? ["1.0.0", "wrong", "1.0.0"] : ["1.0.0", "2.2.0"]);
});

/** 使用轻量窗口和运行时替身，验证壳的清理顺序。 */
async function fixture(t: test.TestContext) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codeflow-desktop-app-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const actions: string[] = [];
  const eventListeners = new Set<(event: DesktopEvent) => void>();
  const window = Object.assign(new EventEmitter(), {
    show: () => { actions.push("show"); }, focus: () => {}, hide: () => { actions.push("hide"); },
    destroy: () => { actions.push("window-destroy"); },
  });
  const runtime: ClientRuntime = {
    start: async () => { actions.push("start"); }, waitReady: async () => { actions.push("ready"); },
    stop: async () => {}, drain: async () => { actions.push("drain"); },
    request: async (request) => {
      if (request.method === "runtime.update.prepare") return { status: 200, body: { ok: true, hasRunningSessions: false } };
      if (request.method === "runtime.update.cancel" || request.method === "runtime.update.interrupt") return { status: 200, body: { ok: true } };
      throw new Error("unexpected request");
    },
    onEvent: (listener) => { eventListeners.add(listener); return () => { eventListeners.delete(listener); }; },
    snapshot: () => ({ status: "ready", requestId: null, releaseId: null, errorCode: null, pid: 123,
      health: { protocolVersion: 1, clientVersion: "1.0.0", dbSchemaVersion: 88, database: "ready" } }),
  };
  const host: DesktopHost = {
    createWindow: () => window,
    loadWeb: async () => { actions.push("load-web"); },
    createTray: () => ({ destroy: () => { actions.push("tray-destroy"); } }),
    registerBridge: () => () => { actions.push("unregister"); },
    quit: () => { actions.push("quit"); },
  };
  return { dataDir, actions, window, runtime, host, eventListeners };
}

/** Drives the application with real lifecycle methods and a Client whose exits are controlled by the test. */
async function clientRecoveryFixture(t: test.TestContext) {
  const f = await fixture(t);
  const runtimes: Array<{ crash: (expected?: boolean) => void; runtime: ClientRuntime; entry: string }> = [];
  const diagnostics: string[] = [];
  const exitExpectations: boolean[] = [];
  const recoveryClientRequestIds: Array<string | null> = [];
  let bridge!: DesktopBridgeApi;
  const controls = { drain: async () => {}, ready: async () => {}, receipt: async () => {}, calls: 0 };
  f.host.registerBridge = value => { bridge = value; return () => {}; };
  const host: DesktopHost = { ...f.host, onClientRecovery: state => {
    diagnostics.push(state.phase);
    recoveryClientRequestIds.push(state.clientRequestId);
  } };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host, reportReceipt: () => controls.receipt(),
    onClientExit: facts => exitExpectations.push(facts.expected),
    createRuntime(entry, _release, _startup, onExit) {
      let exited = false;
      const requestId = `client-${runtimes.length}`;
      const runtime: ClientRuntime = { ...f.runtime,
        start: async () => { controls.calls++; }, waitReady: () => controls.ready(), drain: () => controls.drain(),
        snapshot: () => ({ ...f.runtime.snapshot(), requestId, ...(exited ? { status: 'failed' as const } : {}) }),
        request: async () => ({ status: 200, body: { ok: true } }),
      };
      runtimes.push({ entry, runtime, crash(expected = false) { exited = true; onExit?.({ exitCode: 0, signal: null, expected }); } });
      return runtime;
    },
  });
  await app.start();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  return { app, f, controls, diagnostics, runtimes, bridge, recoveryClientRequestIds, exitExpectations };
}

test('an unexpected zero exit relaunches the same Client after backoff', async t => {
  const { app, controls, diagnostics, runtimes, bridge, recoveryClientRequestIds } = await clientRecoveryFixture(t);
  runtimes[0]!.crash();
  t.mock.timers.tick(1_999);
  assert.equal(controls.calls, 1);
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(controls.calls, 2);
  assert.equal(runtimes[1]!.entry, runtimes[0]!.entry);
  assert.equal(diagnostics.at(-1), 'ready');
  assert.deepEqual(recoveryClientRequestIds, ["client-0", "client-0", "client-0"]);
  assert.equal((await bridge.request({ method: 'workspaces.list' })).status, 200);
  await app.exit();
});

test('session cancellation resumes a pending crash, while explicit quit cancels it', async t => {
  const { app, controls, runtimes, exitExpectations } = await clientRecoveryFixture(t);
  app.setSystemSessionEnding('pending');
  runtimes[0]!.crash();
  assert.deepEqual(exitExpectations, [false]);
  t.mock.timers.tick(30_000);
  assert.equal(controls.calls, 1);
  app.setSystemSessionEnding('cancelled');
  t.mock.timers.tick(2_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(controls.calls, 2);
  runtimes[1]!.crash();
  await app.exit();
  t.mock.timers.tick(30_000);
  assert.equal(controls.calls, 2);
});

for (const stop of ['quit', 'system-session'] as const) test(`Client recovery never goes ready during ${stop}`, async t => {
  const { app, controls, diagnostics, runtimes, bridge } = await clientRecoveryFixture(t);
  let ready!: () => void;
  const readiness = new Promise<void>(resolve => { ready = resolve; });
  controls.ready = () => readiness;
  runtimes[0]!.crash();
  t.mock.timers.tick(2_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(controls.calls, 2);
  if (stop === 'system-session') {
    app.setSystemSessionEnding('ending');
    app.setSystemSessionEnding('cancelled');
  }
  const exiting = app.exit();
  assert.match(JSON.stringify(await bridge.request({ method: 'workspaces.list' })), /APP_SHUTTING_DOWN/u);
  ready();
  await exiting;
  assert.deepEqual(diagnostics, ['waiting', 'starting', 'cancelled']);
  t.mock.timers.tick(30_000);
  assert.equal(controls.calls, 2);
});

test('a new Windows session query keeps a ready recovery fenced after an older query is cancelled', async t => {
  const { app, controls, diagnostics, runtimes } = await clientRecoveryFixture(t);
  let ready!: () => void;
  const readiness = new Promise<void>(resolve => { ready = resolve; });
  controls.ready = () => readiness;
  runtimes[0]!.crash();
  t.mock.timers.tick(2_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  app.setSystemSessionEnding('pending');
  ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  app.setSystemSessionEnding('cancelled');
  app.setSystemSessionEnding('pending');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(diagnostics, ['waiting', 'starting']);
  app.setSystemSessionEnding('cancelled');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(diagnostics.at(-1), 'ready');
  assert.equal(controls.calls, 2);
  await app.exit();
});

test('three launch failures exhaust recovery and a manual retry opens a new budget', async t => {
  const { app, controls, diagnostics, runtimes, bridge } = await clientRecoveryFixture(t);
  controls.ready = async () => { throw new Error('fixture startup failure'); };
  runtimes[0]!.crash();
  for (const delay of [2_000, 5_000, 15_000]) {
    t.mock.timers.tick(delay);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.equal(diagnostics.at(-1), 'failed');
  t.mock.timers.tick(30_000);
  assert.equal(controls.calls, 4);
  assert.match(JSON.stringify(await bridge.request({ method: 'workspaces.list' })), /DESKTOP_CLIENT_RECOVERY_FAILED/u);
  controls.ready = async () => {};
  app.retryClient();
  t.mock.timers.tick(2_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(controls.calls, 5);
  assert.equal(diagnostics.at(-1), 'ready');
  await app.exit();
});

test('unconfirmed Client cleanup blocks recovery before spawning', async t => {
  const { app, controls, diagnostics, runtimes } = await clientRecoveryFixture(t);
  controls.drain = async () => { throw new Error('fixture cleanup failure'); };
  runtimes[0]!.crash();
  t.mock.timers.tick(2_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(30_000);
  assert.equal(diagnostics.at(-1), 'failed');
  assert.equal(controls.calls, 1);
  await assert.rejects(app.exit(), /fixture cleanup failure/u);
});

for (const queryFailures of [1, 3]) test(`旧 Client 进程树查询失败后有界重查（${queryFailures} 次）`, async t => {
  const { app, controls, diagnostics, runtimes, bridge } = await clientRecoveryFixture(t);
  let checks = 0;
  controls.drain = async () => {
    if (++checks <= queryFailures) throw Object.assign(new Error("CLIENT_EXIT_TREE_UNCONFIRMED"), {
      code: "CLIENT_EXIT_TREE_UNCONFIRMED", retryable: true,
    });
  };
  runtimes[0]!.crash();
  for (const delay of [2_000, 5_000, 15_000].slice(0, queryFailures + 1)) {
    t.mock.timers.tick(delay - 1);
    assert.equal(controls.calls, 1, "确认前不能启动新 Client");
    t.mock.timers.tick(1);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  if (queryFailures === 1) {
    assert.deepEqual(diagnostics, ["waiting", "retrying", "starting", "ready"]);
    assert.equal(checks, 2);
    assert.equal(controls.calls, 2);
  } else {
    t.mock.timers.tick(30_000);
    assert.deepEqual(diagnostics, ["waiting", "retrying", "retrying", "failed"]);
    assert.equal(checks, 3);
    assert.equal(controls.calls, 1);
    assert.match(JSON.stringify(await bridge.request({ method: "workspaces.list" })), /DESKTOP_CLIENT_RECOVERY_FAILED/u);
  }
  await app.exit();
});

test('a crash waits for receipt delivery to release the lifecycle', { timeout: 5_000 }, async t => {
  const { app, f, controls, diagnostics, runtimes } = await clientRecoveryFixture(t);
  const receipt = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: (await loadOrCreateDeviceIdentity(f.dataDir)).deviceId,
    requestId: crypto.randomUUID(), releaseId: 'release-1', archiveSha256: 'a'.repeat(64), stage: 'received',
    at: new Date().toISOString(), errorCode: null, errorId: null });
  let release!: () => void, entered!: () => void;
  const delivery = new Promise<void>(resolve => { entered = resolve; });
  controls.receipt = () => new Promise<void>(resolve => { release = resolve; entered(); });
  const reporting = app.reportReceipt(receipt);
  await Promise.race([reporting, delivery]);
  runtimes[0]!.crash();
  t.mock.timers.tick(30_000);
  assert.equal(controls.calls, 1);
  release();
  await reporting;
  t.mock.timers.tick(2_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(controls.calls, 2);
  assert.equal(diagnostics.at(-1), 'ready');
  await app.exit();
});

test('quit during receipt delivery cancels recovery before the busy operation settles', { timeout: 5_000 }, async t => {
  const { app, f, controls, diagnostics, runtimes, bridge } = await clientRecoveryFixture(t);
  const receipt = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: (await loadOrCreateDeviceIdentity(f.dataDir)).deviceId,
    requestId: crypto.randomUUID(), releaseId: 'release-1', archiveSha256: 'a'.repeat(64), stage: 'received',
    at: new Date().toISOString(), errorCode: null, errorId: null });
  let release!: () => void, entered!: () => void;
  const delivery = new Promise<void>(resolve => { entered = resolve; });
  controls.receipt = () => new Promise<void>(resolve => { release = resolve; entered(); });
  const reporting = app.reportReceipt(receipt);
  await Promise.race([reporting, delivery]);
  const exiting = app.exit();
  assert.equal(f.actions.includes('quit'), false);
  runtimes[0]!.crash();
  release();
  await reporting;
  await exiting;
  assert.match(JSON.stringify(await bridge.request({ method: 'workspaces.list' })), /APP_SHUTTING_DOWN/u);
  t.mock.timers.tick(30_000);
  assert.equal(controls.calls, 1);
  assert.deepEqual(diagnostics, []);
  assert.ok(f.actions.includes('quit'));
});

test("退出准备超时保留原回执所有者，结算后可重试退出", { timeout: 5_000 }, async t => {
  const { app, f, controls } = await clientRecoveryFixture(t);
  const receipt = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: (await loadOrCreateDeviceIdentity(f.dataDir)).deviceId,
    requestId: crypto.randomUUID(), releaseId: "release-1", archiveSha256: "a".repeat(64), stage: "received",
    at: new Date().toISOString(), errorCode: null, errorId: null });
  let release!: () => void, entered!: () => void;
  const delivery = new Promise<void>(resolve => { entered = resolve; });
  controls.receipt = () => new Promise<void>(resolve => { release = resolve; entered(); });
  const reporting = app.reportReceipt(receipt);
  await Promise.race([reporting, delivery]);
  try {
    const exiting = assert.rejects(app.exit(), { code: "DESKTOP_EXIT_PREPARATION_TIMEOUT", phase: "flushing" });
    t.mock.timers.tick(30_000);
    await exiting;
    assert.equal(f.actions.includes("quit"), false);
    await assert.rejects(app.reportReceipt(receipt), /DESKTOP_OPERATION_IN_PROGRESS/);
  } finally {
    release();
    await reporting;
  }
  await app.exit();
  assert.equal(f.actions.at(-1), "quit");
});

test('only a full stable interval replenishes the Client recovery budget', async t => {
  const { app, controls, runtimes } = await clientRecoveryFixture(t);
  for (const [generation, delay] of [2_000, 5_000, 2_000].entries()) {
    if (generation === 1) t.mock.timers.tick(599_999);
    if (generation === 2) t.mock.timers.tick(600_000);
    runtimes[generation]!.crash();
    t.mock.timers.tick(delay - 1);
    assert.equal(controls.calls, generation + 1);
    t.mock.timers.tick(1);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(controls.calls, generation + 2);
  }
  runtimes[0]!.crash();
  runtimes[3]!.crash(true);
  t.mock.timers.tick(30_000);
  assert.equal(controls.calls, 4, 'stale and expected exits never schedule recovery');
  await app.exit();
});

test('exit drain returns a structured shutdown response and keeps the exit fence', async t => {
  const f = await fixture(t); let bridge!: DesktopBridgeApi, release!: () => void, entered!: () => void;
  const draining = new Promise<void>(resolve => { entered = resolve; });
  f.host.registerBridge = value => { bridge = value; return () => {}; };
  f.runtime.drain = async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const exiting = app.exit(); await draining;
  try {
    const response = await bridge.request({ method: 'workspaces.list' });
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { ok: false, code: 'APP_SHUTTING_DOWN', message: 'CodeFlow 正在退出' });
    assert.equal(f.actions.includes('quit'), false);
  } finally { release(); await exiting; }
  assert.equal(f.actions.includes('quit'), true);
});

/** 真实资源准备与shell store/INI/binding；外部进程受控，显式重启仍走原退出边界。 */
async function shellApplicationFixture(t: test.TestContext, hotUpdate = false, resourceVersion = '2.0.0', resourceWebVersion?: string, combined = false) {
  const f = await fixture(t), installationDir = path.join(f.dataDir, "installation"), userDataDir = path.join(f.dataDir, "user"), sessionDataDir = path.join(f.dataDir, "session");
  for (const directory of [userDataDir, sessionDataDir]) await fs.mkdir(directory);
  for (const shell of ["old", "new", "baseline"]) { const directory = path.join(installationDir, "shells", shell); await fs.mkdir(directory, { recursive: true }); await fs.writeFile(path.join(directory, "CodeFlowAI.exe"), "fixture"); }
  const initialReleaseDir = path.join(installationDir, "shells", "baseline", "resources"), manifest = await createHeldRelease(initialReleaseDir, { baseline: true });
  await fs.writeFile(path.join(initialReleaseDir, "release-trust.json"), "{}");
  const originalState = { activeShellId: "old", previousShellId: null, baselineShellId: "baseline" };
  await fs.writeFile(path.join(installationDir, "shell-launch.ini"), shellLaunch.serializeShellLaunchState(originalState));
  const main = { pid: 101, parentPid: 90, created: 1101, executable: path.join(installationDir, "shells", "old", "CodeFlowAI.exe"), commandLine: "main" };
  const helper = { ...main, pid: 103, parentPid: main.pid, created: 1103, commandLine: "helper" };
  let client = { ...main, pid: 123, parentPid: main.pid, created: 1123, commandLine: "client" };
  const health = f.runtime.snapshot().health!;
  let runtimeReleaseId: string | null = null;
  let heldId: string | undefined;
  f.runtime.snapshot = () => ({ status: "ready", requestId: "client-ready-1", releaseId: runtimeReleaseId, errorCode: null, pid: client.pid, health,
    ...(heldId ? { startup: { continuationId: heldId, admission: "paused" as const } } : {}) });
  const store = createShellUpdateAttemptStore(f.dataDir), identity = await loadOrCreateDeviceIdentity(f.dataDir), errors: unknown[] = [], serverErrors: unknown[] = [];
  const control = { available: true, hotAvailable: hotUpdate, resourceAuthorized: true, busy: false, fail: "", spawned: false, closed: false, drained: false, failHot: false, quitFail: false,
    shellChannelFailed: false, resourceChannelFailed: false, shellManifestInvalid: false, shellSignatureInvalid: false, resourceSignatureInvalid: false,
    installerAvailable: false, jointTarget: true, installerOpenFails: false,
    holdHealth: undefined as (() => Promise<void>) | undefined, holdDrain: undefined as (() => Promise<void>) | undefined };
  let hotManifest = manifest, archive: Buffer = Buffer.alloc(0);
  if (hotUpdate) {
    const packageDir = path.join(f.dataDir, "hot-incoming"), original = await createHeldRelease(packageDir, { releaseId: "hot-release", version: resourceVersion, webVersion: resourceWebVersion }), archiveFile = path.join(f.dataDir, "hot.tar.gz");
    await tar.c({ cwd: packageDir, file: archiveFile, gzip: true, portable: true }, ["web", "client"]);
    archive = await fs.readFile(archiveFile); const { signature: _signature, ...payload } = original;
    hotManifest = signReleaseBundleManifest({ ...payload, archiveSha256: crypto.createHash("sha256").update(archive).digest("hex"), archiveSize: archive.length }, privateKey);
  }
  const requestPaths: string[] = [];
  const installerBytes = Buffer.from("signed installer fixture");
  const installerSha256 = crypto.createHash("sha256").update(installerBytes).digest("hex");
  const server = http.createServer((request, response) => { void (async () => {
    requestPaths.push(request.url ?? '');
    const meta = readDesktopDeviceHeaders(request.rawHeaders); response.setHeader("content-type", "application/json");
    if (request.url?.endsWith("/devices/register")) { for await (const _chunk of request) { /* 完整消费登记体。 */ } response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) })); return; }
    if (request.url?.endsWith("/archive")) { response.writeHead(200, { etag: `"${hotManifest.archiveSha256}"`, "content-length": archive.length }); response.end(archive); return; }
    if (request.url?.endsWith("/update-installer")) {
      assert.equal(request.headers["if-match"], `"${installerSha256}"`);
      response.writeHead(200, { etag: `"${installerSha256}"`, "content-length": installerBytes.length });
      response.end(installerBytes); return;
    }
    if (request.url?.endsWith("/update-receipts")) { const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); const receipt = JSON.parse(Buffer.concat(chunks).toString("utf8")); response.end(JSON.stringify({ ok: true, deviceId: receipt.deviceId, requestId: receipt.requestId, releaseId: receipt.releaseId, archiveSha256: receipt.archiveSha256, stage: receipt.stage, at: receipt.at, payloadSha256: receipt.payloadSha256 })); return; }
    if (request.url?.endsWith("/update-failures")) { const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); const record = JSON.parse(Buffer.concat(chunks).toString("utf8")); response.end(JSON.stringify({ ok: true, deviceId: record.deviceId, errorId: record.errorId, payloadSha256: record.payloadSha256 })); return; }
    if (request.url?.endsWith("/switch-authorization")) { response.end(JSON.stringify({ ok: true, authorized: control.resourceAuthorized, deviceId: identity.deviceId, requestId: meta.requestId, releaseId: hotManifest.releaseId,
      ...(control.resourceAuthorized ? { archiveSha256: hotManifest.archiveSha256 } : {}) })); return; }
    f.actions.push("hot-discover");
    if (control.failHot) { response.writeHead(403); response.end("{}"); return; }
    const v2 = request.url?.endsWith('/update-availability-v2');
    response.end(JSON.stringify(request.url?.endsWith('/update-availability') || v2
      ? { ok: true, deviceId: identity.deviceId, requestId: meta.requestId,
        ...(v2 ? { combined: control.jointTarget ? { shellVersion: "1.1", installer: control.installerAvailable ? {
          shellVersion: "1.1", releaseId: hotManifest.releaseId, version: hotManifest.version, platform: process.platform,
          arch: process.arch, sha256: installerSha256, size: installerBytes.length, archiveSha256: hotManifest.archiveSha256,
          fileName: process.platform === "darwin" ? "CodeFlow-test.dmg" : "CodeFlow-test.exe" } : null } : null } : {}),
        resource: control.resourceChannelFailed ? { available: false, error: { code: 'DESKTOP_UPDATE_UNAVAILABLE', requestId: meta.requestId } }
          : control.hotAvailable ? { available: true, manifest: control.resourceSignatureInvalid ? { ...hotManifest, signature: Buffer.alloc(64).toString("base64") } : hotManifest } : { available: false },
        shell: control.shellChannelFailed ? { available: false, error: { code: 'DESKTOP_SHELL_ARTIFACT_EXPIRED', requestId: meta.requestId } }
          : control.available ? { available: true, manifest: control.shellManifestInvalid ? { ...shellManifest, schemaVersion: 99 }
            : control.shellSignatureInvalid ? { ...shellManifest, signature: Buffer.alloc(64).toString("base64") } : shellManifest } : { available: false } }
      : { ok: true, available: control.hotAvailable, ...(control.hotAvailable ? { manifest: hotManifest } : {}), deviceId: identity.deviceId, requestId: meta.requestId }));
  })().catch(error => { serverErrors.push(error); response.writeHead(500); response.end("{}"); }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); assert.deepEqual(serverErrors, []); });
  const shellManifest = signShellReleaseManifest({ schemaVersion: 1, protocol: 'codeflow-desktop-shell-v1', shellId: 'new', version: '1.1',
    platform: 'win32', arch: 'x64', installerSha256: 'b'.repeat(64), installerSize: 1, keyId: 'fixture',
    files: ['CodeFlowAI.exe', 'resources/app.asar', 'resources/release-trust.json'].map(path => ({ path, size: 1, sha256: 'a'.repeat(64) })),
    createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z' }, privateKey);
  const channel = Object.assign(new EventEmitter(), { pid: helper.pid, connected: true,
    /** 响应沿同一真实store接线；禁止在旧main退出前伪造候选进程。 */
    send(message: any, callback: (error: Error | null) => void) { f.actions.push(message.kind); callback(null); queueMicrotask(() => { void (async () => {
      const kind = message.kind === "arm" ? "armed" : message.kind === "accept" ? "accepted" : "exit-request";
      let revision = message.revision;
      if (message.kind === "drained") {
        const adapter = createShellUpdateAttemptNetworkAdapter(store), current = await adapter.read();
        const sent = await adapter.replace(current, { retriesUsed: current.retriesUsed, network: { actionKey: `shell-authorize:${current.revision}`, requestSha256: "1".repeat(64), status: "dispatching" } });
        const acknowledged = await adapter.replace(sent, { retriesUsed: sent.retriesUsed, network: { ...sent.network!, status: "succeeded", evidence: { kind: "shell-switch-authorization", sha256: "2".repeat(64) } } });
        revision = acknowledged.revision;
        await fs.writeFile(path.join(installationDir, "shell-launch.ini"), shellLaunch.serializeShellLaunchState((await store.read())!.candidateState));
      }
      channel.emit("message", { ...message, revision, kind, body: kind === "armed" ? { helper } : {} });
    })().catch(error => channel.emit("error", error)); }); return true; },
    disconnect() { control.closed = true; channel.connected = false; queueMicrotask(() => channel.emit("close", 1, null)); }, unref() { f.actions.push("helper-unref"); } });
  const boundary: Partial<ShellUpdateOperationBoundary> = { createNetwork: networkInput => ({
    async prepare() { f.actions.push("shell-discover"); if (control.fail === "discover") throw new Error("shell discover failed");
      let current = await store.read() as ShellUpdateAttemptV2;
      if (networkInput.discovery) {
        const cached = await networkInput.discovery(current.requestId);
        assert.equal(cached.requestId, current.requestId);
        assert.equal(cached.available, control.available);
        if (cached.available) assert.deepEqual(cached.manifest, shellManifest);
      }
      if (current.target) return { status: "target", attempt: current, manifest: shellManifest };
      const sent = await store.replace(current, { ...current, revision: current.revision + 1, network: { actionKey: "shell-discover", requestSha256: "d".repeat(64), status: "dispatching" } }) as ShellUpdateAttemptV2;
      current = await store.replace(sent, { ...sent, revision: sent.revision + 1, network: { ...sent.network!, status: "succeeded", evidence: { kind: "shell-manifest", sha256: "e".repeat(64) } } }) as ShellUpdateAttemptV2;
      if (!control.available) return { status: "no-update", reason: "none", attempt: await store.replace(current, { ...current, revision: current.revision + 1, phase: "no-update" }) as ShellUpdateAttemptV2 };
      return { status: "target", manifest: shellManifest, attempt: await store.replace(current, { ...current, revision: current.revision + 1,
        target: { shellId: "new", manifestSha256: "c".repeat(64), installerSha256: "b".repeat(64), installerSize: 1 }, candidateState: { activeShellId: "new", previousShellId: "old", baselineShellId: "baseline" } }) as ShellUpdateAttemptV2 }; },
    async downloadInstaller() {
      const adapter = createShellUpdateAttemptNetworkAdapter(store), current = await adapter.read();
      if (current.network?.actionKey === "shell-installer" && current.network.status === "succeeded") {
        return { installerPath: path.join(f.dataDir, "installer.exe"), sha256: "b".repeat(64), size: 1 };
      }
      const sent = await adapter.replace(current, { retriesUsed: current.retriesUsed,
        network: { actionKey: "shell-installer", requestSha256: "f".repeat(64), status: "dispatching" } });
      await adapter.replace(sent, { retriesUsed: sent.retriesUsed,
        network: { actionKey: "shell-installer", requestSha256: "f".repeat(64), status: "succeeded", evidence: { kind: "shell-installer", sha256: "b".repeat(64) } } });
      return { installerPath: path.join(f.dataDir, "installer.exe"), sha256: "b".repeat(64), size: 1 };
    }
  }), async install() { return { manifest: shellManifest, candidateDirectory: path.join(installationDir, "shells", "new") }; },
    /** 健康报告只列实际活动资源，准备候选不进入壳绑定。 */
    async health() { await control.holdHealth?.(); const activeReleaseId = await readActivePointer(f.dataDir);
      const check = { role: "baseline" as const, releaseId: "installation", releaseDir: initialReleaseDir, health, native: { loaded: [], credentialsAccessed: false as const }, web: { files: [] }, database: { integrity: "ok" as const, schemaVersion: 88 }, childClosed: true as const }; return { schemaVersion: 1, requestId: crypto.randomUUID(), candidateShellId: "new", temporaryRoot: f.dataDir, status: "passed", phase: "completed",
      checks: [check, ...(activeReleaseId ? [{ ...check, role: "active" as const, releaseId: activeReleaseId, releaseDir: path.join(f.dataDir, "releases", activeReleaseId) }] : [])] }; },
    async snapshot() { return [main, ...(!control.drained ? [client] : []), ...(control.spawned && !control.closed ? [helper] : [])]; },
    spawnHelper() { control.spawned = true; return channel as unknown as ChildProcess; }, async stop() { channel.disconnect(); } };
  f.runtime.request = async request => { f.actions.push(request.method); if (request.method === "runtime.update.interrupt" && control.fail === "interrupt") throw new Error("interrupt failed"); return { status: 200, body: { ok: true, ...(request.method === "runtime.update.prepare" ? { hasRunningSessions: control.busy } : {}) } }; };
  f.runtime.drain = async () => { f.actions.push("drain"); await control.holdDrain?.(); if (control.fail === "drain") { control.fail = ""; throw new Error("drain failed"); } control.drained = true; };
  f.runtime.start = async () => { control.drained = false; f.actions.push("start"); };
  f.host.onUpdateError = error => { errors.push(error); }; f.host.onUpdateRetry = () => {};
  f.host.quit = () => { f.actions.push("quit"); if (control.quitFail) throw new Error("quit failed"); };
  f.host.relaunch = () => { f.actions.push("relaunch"); };
  const options: Parameters<typeof createDesktopApplication>[0] = { requireBaseline: true, shellVersion: "1.0", dataDir: f.dataDir, initialReleaseDir, trustedReleaseKeys, host: f.host, createRuntime: (_entry, expectation, startup) => { runtimeReleaseId = expectation?.releaseId ?? null; heldId = startup?.mode === "held" ? startup.continuationId : undefined; return f.runtime; },
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    ...(combined ? { openCombinedInstaller: async (file: string) => {
      assert.deepEqual(await fs.readFile(file), installerBytes);
      f.actions.push("open-combined");
      if (control.installerOpenFails) throw new Error("INSTALLER_OPEN_FAILED");
    } } : {}),
    shellUpdate: { facts: { installationDir, userDataDir, sessionDataDir, main }, boundary, timeoutMs: 10_000 } };
  let app = createDesktopApplication(options);
  await app.start(); f.actions.length = 0;
  return { ...f, get app() { return app; }, control, errors, store, manifest, boundary, requestPaths,
    /** 替换启动后的Client实例，模拟资源切换后的真实PID生命周期。 */
    setClient(value: typeof client) { client = value; },
    /** 重启时可指定运行版本，模拟正式 Windows 壳延迟查询进程身份。 */
    async restart(native = false, runningShellVersion?: string) {
      await app.exit();
      control.drained = false;
      const facts = { installationDir, userDataDir, sessionDataDir, main };
      const shellUpdate = runningShellVersion === undefined ? (native ? { facts } : options.shellUpdate)
        : process.platform === "win32" ? {
          async readFacts() { f.actions.push("shell-read-facts"); throw new Error("PROCESS_SNAPSHOT_FAILED"); },
        } : undefined;
      app = createDesktopApplication({ ...options, shellVersion: runningShellVersion ?? options.shellVersion, shellUpdate });
      await app.start();
    } };
}

test("shell upgrade regression: a verified current shell leaves a resource update prepared without querying Windows processes", { skip: process.platform !== "win32" }, async t => {
  const f = await shellApplicationFixture(t, true);
  await f.restart(true, "1.1.0");
  await f.app.checkForUpdates();
  const details = await f.app.getUpdateDetails();
  assert.equal(details.shell.result, "same");
  assert.equal(details.bundle.result, "prepared");
  assert.equal(f.actions.includes("shell-read-facts"), false);
  assert.equal(f.errors.length, 0);
  await f.app.exit();
});

test("shell upgrade regression: a numerically equivalent shell version leaves a newer resource on the resource-only path", async t => {
  const f = await shellApplicationFixture(t, true, "2.0.0", undefined, true);
  await f.restart(true, "1.01");
  f.control.available = process.platform === "win32";
  f.control.installerAvailable = true;
  await f.app.checkForUpdates();
  assert.equal((await f.app.getUpdateDetails()).bundle.result, "prepared");
  assert.equal(f.requestPaths.some(route => route.endsWith("/update-installer")), false);
  assert.equal(f.actions.includes("shell-read-facts"), false);
  await f.app.exit();
});

test("shell upgrade regression: a newer shell still requires Windows process identity before preparation", { skip: process.platform !== "win32" }, async t => {
  const f = await shellApplicationFixture(t);
  await f.restart(true, "1.0");
  await assert.rejects(f.app.checkForUpdates(), error => error instanceof Error && error.cause instanceof Error
    && error.cause.message === "PROCESS_SNAPSHOT_FAILED");
  assert.equal(f.actions.includes("shell-read-facts"), true);
  await f.app.exit();
});

test("shell upgrade regression: a current shell version with an invalid signature still fails discovery", { skip: process.platform !== "win32" }, async t => {
  const f = await shellApplicationFixture(t);
  await f.restart(true, "1.1");
  f.control.shellSignatureInvalid = true;
  await assert.rejects(f.app.checkForUpdates(), error => error instanceof Error && error.cause instanceof Error
    && "code" in error.cause && error.cause.code === "DESKTOP_SHELL_RELEASE_SIGNATURE_INVALID");
  assert.equal(f.actions.includes("shell-read-facts"), false);
  await f.app.exit();
});

test('revoking prepared resources does not skip an independently available shell', async t => {
  const f = await shellApplicationFixture(t, true); f.control.available = false;
  await f.app.checkForUpdates();
  f.control.resourceAuthorized = false; f.control.hotAvailable = false; f.control.available = true;
  await f.app.checkForUpdates();
  assert.equal((await f.app.getUpdateDetails()).shell.result, 'prepared');
  assert.equal(f.control.drained, false);
  await f.app.exit();
});

test('a failed shell channel remains explicit while verified resources are prepared', async t => {
  const f = await shellApplicationFixture(t, true);
  f.control.shellChannelFailed = true;
  await assert.rejects(f.app.checkForUpdates(), /DESKTOP_SHELL_OPERATION_FAILED/u);
  const details = await f.app.getUpdateDetails();
  assert.equal(details.bundle.result, 'prepared');
  assert.equal(details.bundle.target?.releaseId, 'hot-release');
  assert.equal(details.shell.result, 'failure');
  assert.ok(f.app.shellUpdateFailure);
  assert.ok(await readPendingRelease(f.dataDir));
  assert.equal(f.control.drained, false);
  await f.app.exit();
});

test('a failed resource channel remains explicit while a healthy shell is prepared', async t => {
  const f = await shellApplicationFixture(t, true);
  f.control.resourceChannelFailed = true;
  await assert.rejects(f.app.checkForUpdates(), /DESKTOP_UPDATE_UNAVAILABLE/u);
  const details = await f.app.getUpdateDetails();
  assert.equal(details.bundle.result, 'failure');
  assert.equal(details.shell.result, 'prepared');
  assert.ok(f.app.updateCheckFailure);
  assert.equal(f.control.drained, false);
  await f.app.exit();
});

test('one update check consumes a combined response for both channels without duplicate discovery', async t => {
  const f = await shellApplicationFixture(t); f.control.available = false;
  await f.app.checkForUpdates();
  assert.equal(f.requestPaths.filter(value => value.endsWith('/update-availability')).length, 1);
  assert.equal(f.requestPaths.some(value => value.endsWith('/release-availability') || value.endsWith('/shell-release-availability')), false);
  assert.equal((await f.app.getUpdateDetails()).shell.result, 'none');
  await f.app.exit();
});

test('one combined check prepares resource and signed shell installer before asking for one restart', async t => {
  const f = await shellApplicationFixture(t, true);
  const result = await f.app.checkForUpdates();
  const details = await f.app.getUpdateDetails(), attempt = await f.store.read();
  assert.equal(result, null);
  assert.equal(f.requestPaths.filter(value => value.endsWith('/update-availability')).length, 1);
  assert.equal(details.bundle.result, 'prepared');
  assert.equal(details.shell.result, 'prepared');
  assert.equal(attempt?.schemaVersion, 5);
  assert.equal(attempt?.network?.actionKey, 'shell-installer');
  assert.equal(attempt?.network?.status, 'succeeded');
  assert.equal(f.control.spawned, false, 'preparing both channels does not restart the application');
  await f.app.exit();
});

test("joint update waits for the exact installer and downloads one package before confirmation", async t => {
  const f = await shellApplicationFixture(t, true, "2.0.0", undefined, true);
  f.control.available = false;
  await f.app.checkForUpdates();
  assert.equal((await f.app.getUpdateDetails()).combined?.result, "waiting");
  assert.equal(f.requestPaths.some(value => value.endsWith("/archive") || value.endsWith("/update-installer")), false);
  await assert.rejects(f.app.restartForUpdate(), /DESKTOP_UPDATE_NOT_PREPARED/u);
  f.control.available = true;
  f.control.installerAvailable = true;
  await f.app.checkForUpdates();
  await f.app.checkForUpdates();
  assert.equal((await f.app.getUpdateDetails()).combined?.result, "prepared");
  assert.equal(f.requestPaths.filter(value => value.endsWith("/update-installer")).length, 1);
  assert.equal(f.requestPaths.some(value => value.endsWith("/archive")), false);
  assert.equal(f.actions.includes("shell-discover"), false);
  assert.equal(f.actions.includes("open-combined"), false);
  f.control.installerAvailable = false;
  await assert.rejects(f.app.restartForUpdate(), /DESKTOP_COMBINED_INSTALLER_CHANGED/u);
  assert.equal(f.actions.includes("open-combined"), false);
  f.control.installerAvailable = true;
  await f.app.checkForUpdates();
  await f.app.restartForUpdate();
  assert.equal(f.actions.filter(value => value === "open-combined").length, 1);
  assert.ok(f.actions.indexOf("drain") < f.actions.indexOf("open-combined"));
  assert.equal(f.control.drained, true);
  assert.equal(f.actions.at(-1), "quit");
  assert.equal(f.actions.includes("relaunch"), false);
  await assert.rejects(f.app.restartForUpdate(), /DESKTOP_RESTART_UNAVAILABLE/u);
  assert.equal(f.requestPaths.filter(value => value.endsWith("/update-installer")).length, 1);
});

/** 联合下载用例只有一个候选，通过实际缓存目录取得已下载文件。 */
async function preparedInstallerFile(dataDir: string): Promise<{ file: string; digest: string }> {
  const cache = path.join(dataDir, "update-installers");
  const [digest] = await fs.readdir(cache);
  assert.ok(digest);
  return { file: path.join(cache, digest, process.platform === "darwin" ? "CodeFlowAI-Update.dmg" : "CodeFlowAI-Update.exe"), digest };
}

test("联合安装包缓存损坏时一次检查即可重新下载", async t => {
  const f = await shellApplicationFixture(t, true, "2.0.0", undefined, true);
  f.control.installerAvailable = true;
  const retries: Parameters<NonNullable<DesktopHost["onUpdateRetry"]>>[0][] = [];
  f.host.onUpdateRetry = retry => { retries.push(retry); };
  await f.app.checkForUpdates();
  const { file, digest } = await preparedInstallerFile(f.dataDir);
  await fs.truncate(file, 0);

  await f.app.checkForUpdates();
  assert.equal((await f.app.getUpdateDetails()).combined?.result, "prepared");
  assert.equal(f.requestPaths.filter(route => route.endsWith("/update-installer")).length, 2);
  assert.equal(crypto.createHash("sha256").update(await fs.readFile(file)).digest("hex"), digest);
  assert.equal(retries.length, 1);
  assert.equal((retries[0]?.error as { code?: string }).code, "DESKTOP_INSTALLER_VERIFY_FAILED");
  assert.ok(retries[0]?.requestId && retries[0]?.deviceId);
  assert.equal(f.actions.includes("drain"), false);
  await f.app.exit();
});

for (const missing of [false, true]) test(`联合安装包复核失败会撤销待安装状态（文件缺失=${missing}）`, async t => {
  const f = await shellApplicationFixture(t, true, "2.0.0", undefined, true);
  f.control.installerAvailable = true;
  const notified = new Promise<void>(resolve => { f.host.onUpdateNotice = () => resolve(); });
  f.app.startAutomaticUpdates();
  await notified;
  assert.equal((await f.app.getUpdateNotice())?.combinedInstaller, true);
  const { file } = await preparedInstallerFile(f.dataDir);
  if (missing) await fs.unlink(file);
  else await fs.truncate(file, 0);

  await assert.rejects(f.app.restartForUpdate(), { code: "DESKTOP_INSTALLER_VERIFY_FAILED" });
  assert.equal((await f.app.getUpdateDetails()).combined?.result, "waiting");
  assert.equal(await f.app.getUpdateNotice(), null);
  assert.equal(f.actions.includes("runtime.update.prepare"), false);
  assert.equal(f.actions.includes("open-combined"), false);
  await assert.rejects(f.app.restartForUpdate(), /DESKTOP_UPDATE_NOT_PREPARED/u);

  await f.app.checkForUpdates();
  assert.equal((await f.app.getUpdateDetails()).combined?.result, "prepared");
  assert.equal(f.requestPaths.filter(route => route.endsWith("/update-installer")).length, 2);
  await f.app.exit();
});

test("联合安装包复核失败时同时保留发布查询错误", async t => {
  const f = await shellApplicationFixture(t, true, "2.0.0", undefined, true);
  f.control.installerAvailable = true;
  await f.app.checkForUpdates();
  await fs.truncate((await preparedInstallerFile(f.dataDir)).file, 0);
  f.control.failHot = true;

  await assert.rejects(f.app.restartForUpdate(), error => {
    assert.ok(error instanceof Error && error.cause instanceof Error && error.cause.cause instanceof AggregateError);
    assert.deepEqual(error.cause.cause.errors.map(cause => cause.code), ["DESKTOP_INSTALLER_VERIFY_FAILED", "DESKTOP_UPDATE_HTTP_FAILED"]);
    return true;
  });
  assert.equal(f.actions.includes("open-combined"), false);
  await f.app.exit();
});

test("联合升级排空失败时不打开安装器、不退出、不重新启动 Client", async t => {
  const f = await shellApplicationFixture(t, true, "2.0.0", undefined, true);
  f.control.installerAvailable = true;
  await f.app.checkForUpdates();
  f.runtime.drain = async (_timeout, options) => {
    assert.notEqual(options?.force, true);
    f.actions.push("drain-failed");
    throw new Error("CLIENT_DRAIN_TIMEOUT");
  };
  await assert.rejects(f.app.restartForUpdate(), error => {
    assert.match(String((error as Error).cause), /CLIENT_DRAIN_TIMEOUT/u);
    return true;
  });
  assert.equal(f.actions.includes("open-combined"), false);
  assert.equal(f.actions.includes("quit"), false);
  assert.equal(f.actions.includes("start"), false);
  assert.equal(await readActivePointer(f.dataDir), null);
  f.runtime.drain = async () => {};
  await f.app.exit();
});

test("联合升级打开安装器失败后恢复已正常关闭的 Client 并保留失败", async t => {
  const f = await shellApplicationFixture(t, true, "2.0.0", undefined, true);
  f.control.installerAvailable = true;
  f.control.installerOpenFails = true;
  await f.app.checkForUpdates();
  await assert.rejects(f.app.restartForUpdate(), error => {
    assert.match(String((error as Error).cause), /INSTALLER_OPEN_FAILED/u);
    return true;
  });
  assert.ok(f.actions.indexOf("drain") < f.actions.indexOf("open-combined"));
  assert.ok(f.actions.indexOf("open-combined") < f.actions.indexOf("start"));
  assert.equal(f.control.drained, false);
  assert.equal(f.actions.includes("quit"), false);
  await f.app.exit();
});

for (const fails of [false, true]) test(`资源切换等待有序排空，失败保留活动指针与 Web（失败=${fails}）`, async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys,
    host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const packageDir = await createUpdatePackage(f.dataDir);
  f.actions.length = 0;
  f.runtime.drain = async (_timeout, options) => {
    assert.notEqual(options?.force, true, "资源升级不得强杀 Client");
    f.actions.push("drain");
    if (fails) throw new Error("CLIENT_DRAIN_TIMEOUT");
  };
  if (fails) {
    await assert.rejects(app.applyRelease(packageDir), /CLIENT_DRAIN_TIMEOUT/u);
    assert.equal(await readActivePointer(f.dataDir), null);
    assert.deepEqual(f.actions, ["drain"]);
  } else {
    await app.applyRelease(packageDir);
    assert.equal(await readActivePointer(f.dataDir), "new-release");
    assert.ok(f.actions.indexOf("drain") < f.actions.indexOf("start"));
  }
  f.runtime.drain = async () => {};
  await app.exit();
});

for (const timeout of [false, true]) test(`升级实际停止协议超过10秒仍等待数据库关闭（超时=${timeout}）`, async t => {
  const f = await fixture(t);
  let stopping!: () => void;
  const requested = new Promise<void>(resolve => { stopping = resolve; });
  let forced = false;
  const child = Object.assign(new EventEmitter(), {
    send(_message: unknown, callback: (error: Error | null) => void) {
      callback(null);
      stopping();
      if (!timeout) setTimeout(() => { child.emit("exit", 0, null); child.emit("close", 0, null); }, 20_000);
      return true;
    },
  });
  const client = createClientRuntime({ entry: "client/index.cjs", dataDir: f.dataDir,
    spawn: () => { queueMicrotask(() => child.emit("spawn")); return child; },
    forceKill: async () => { forced = true; child.emit("exit", null, "SIGKILL"); child.emit("close", null, "SIGKILL"); } });
  await client.start();
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys,
    host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const packageDir = await createUpdatePackage(f.dataDir);
  f.actions.length = 0;
  f.runtime.drain = client.drain.bind(client);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const switching = app.applyRelease(packageDir);
  const result = timeout ? assert.rejects(switching, /CLIENT_DRAIN_TIMEOUT/u) : switching;
  try {
    await requested;
    t.mock.timers.tick(11_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(forced, false);
    assert.equal(f.actions.includes("start"), false);
    t.mock.timers.tick(timeout ? 19_000 : 9_000);
    await result;
    assert.equal(forced, false);
    assert.equal(await readActivePointer(f.dataDir), timeout ? null : "new-release");
    assert.equal(f.actions.includes("load-web"), !timeout);
  } finally {
    child.emit("exit", 0, null); child.emit("close", 0, null);
    f.runtime.drain = async () => {};
    await app.exit();
  }
});

test("joint waiting clears an earlier untouched resource-only candidate", async t => {
  const f = await shellApplicationFixture(t, true, "2.0.0", undefined, true);
  f.control.available = false;
  f.control.jointTarget = false;
  await f.app.checkForUpdates();
  const pendingFile = path.join(f.dataDir, "pending-release.json");
  assert.equal(JSON.parse(await fs.readFile(pendingFile, "utf8")).releaseId, "hot-release");
  f.control.jointTarget = true;
  await f.app.checkForUpdates();
  assert.equal((await f.app.getUpdateDetails()).combined?.result, "waiting");
  await assert.rejects(fs.access(pendingFile), { code: "ENOENT" });
  assert.equal(f.requestPaths.filter(value => value.endsWith("/archive")).length, 1);
  await f.app.exit();
});

test('one resource restart resumes the prepared shell attempt against the healthy new resources', async t => {
  const f = await shellApplicationFixture(t, true);
  await f.app.checkForUpdates();
  const prepared = await f.store.read();
  assert.equal(prepared?.schemaVersion === 5 && prepared.network?.actionKey, 'shell-installer');
  assert.equal(prepared?.schemaVersion === 5 && prepared.network?.status, 'succeeded');
  f.setClient({ pid: 125, parentPid: 101, created: 1125,
    executable: path.join(f.dataDir, "installation", "shells", "old", "CodeFlowAI.exe"), commandLine: "updated client" });
  await f.restart();
  const deadline = Date.now() + 5_000;
  while (!f.control.spawned && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await readActivePointer(f.dataDir), 'hot-release');
  assert.equal(f.control.spawned, true, "the resumed shell helper starts after the resource is active and healthy");
  const resumed = await f.store.read();
  assert.equal(resumed?.requestId, prepared?.requestId);
  assert.equal(resumed?.schemaVersion === 5 && resumed.binding.kind === 'active' && resumed.binding.releaseId, 'hot-release');
  await f.app.exit();
});

for (const version of ['0.9.0', '1.0.0', '2.0.0']) test(`resource discovery compares only its numeric version: ${version}`, async t => {
  const f = await shellApplicationFixture(t, true, version); f.control.available = false;
  await f.app.checkForUpdates();
  assert.equal(f.requestPaths.filter(value => value.endsWith('/archive')).length, version === '2.0.0' ? 1 : 0);
  assert.equal((await f.app.getUpdateDetails()).bundle.result, version === '2.0.0' ? 'prepared' : 'same');
  assert.equal(await readActivePointer(f.dataDir), null);
  await f.app.exit();
});

test('resource activation uses the bundle version even when its compatible Web version is lower', async t => {
  const f = await shellApplicationFixture(t, true, '2.0.0', '0.9.0'); f.control.available = false;
  await f.app.checkForUpdates(); await f.restart();
  assert.equal(await readActivePointer(f.dataDir), 'hot-release');
  assert.equal((await f.app.getUpdateDetails()).current.bundle?.version, '2.0.0');
  await f.app.exit();
});

for (const malformed of ['request', 'shell-extra', 'resource-type']) test(`combined discovery rejects an invalid ${malformed} envelope before downloading`, async t => {
  const f = await shellApplicationFixture(t, true), fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const response = await fetch(url, options);
    if (!String(url).endsWith('/update-availability')) return response;
    const body = await response.json();
    if (malformed === 'request') body.requestId = 'another-attempt';
    else if (malformed === 'shell-extra') body.shell.extra = true;
    else body.resource.available = 'true';
    return Response.json(body);
  });
  await assert.rejects(f.app.checkForUpdates(), { code: 'DESKTOP_UPDATE_RESPONSE_INVALID' });
  assert.equal(f.requestPaths.some(value => value.endsWith('/archive')), false);
  assert.equal(f.control.spawned, false);
  await f.app.exit();
});

test('pending remote receipt delivery cannot block a new update check', async t => {
  const f = await shellApplicationFixture(t), identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const receipt = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: identity.deviceId, requestId: crypto.randomUUID(),
    releaseId: 'old-pending', archiveSha256: 'a'.repeat(64), stage: 'received', at: '2026-11-18T00:00:00.000Z', errorCode: null, errorId: null });
  await createUpdateReceiptJournal(f.dataDir).record(receipt);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    if (String(url).endsWith('/update-receipts')) throw new Error('REMOTE_RECEIPT_OFFLINE');
    return await fetch(url, options);
  });
  assert.equal(await f.app.checkForUpdates(), null);
  assert.equal((await f.app.getUpdateDetails()).shell.result, 'prepared');
  assert.deepEqual(await createUpdateReceiptJournal(f.dataDir).pending(identity.deviceId), [receipt]);
  await f.app.exit();
});

test("用户明确重启更新后直接停止运行环境，不再二次确认", async t => {
  const f = await shellApplicationFixture(t);
  await f.app.checkForUpdates();
  f.control.busy = true;
  await f.app.restartForUpdate();
  assert.equal(f.actions.includes("confirm"), false);
  assert.equal(f.actions.includes("quit"), true);
  assert.equal(f.actions.includes("drain"), true);
});

test("shell preparation shares the checking flight and explicit restart exits once without self waiting", async t => {
  const f = await shellApplicationFixture(t); const first = f.app.checkForUpdates(); assert.equal(f.app.checkForUpdates(), first);
  assert.equal(await first, null);
  assert.equal(f.actions.indexOf("hot-discover") < f.actions.indexOf("shell-discover"), true);
  assert.equal((await f.app.getUpdateDetails()).shell.result, "prepared");
  assert.equal(f.actions.includes("runtime.update.prepare"), false); assert.equal(f.control.spawned, false);
  assert.equal(f.actions.includes("drain"), false); assert.equal(f.actions.includes("quit"), false);
  await f.app.restartForUpdate();
  assert.equal(f.actions.filter(action => action === "drain").length, 1); assert.equal(f.actions.filter(action => action === "quit").length, 1);
  assert.equal(f.actions.at(-1), "helper-unref"); assert.equal(f.app.updateCheckFailure, null);
});

test("prepared resource defers shell discovery until its next activation", async t => {
  const f = await shellApplicationFixture(t, true); f.control.available = false;
  assert.equal(await f.app.checkForUpdates(), null);
  assert.equal(await f.store.read(), null);
  assert.equal(f.actions.includes("shell-discover"), false);
  assert.equal(await readActivePointer(f.dataDir), null);
  const details = await f.app.getUpdateDetails(); assert.equal(details.bundle.result, "prepared");
  assert.equal(details.bundle.target?.releaseId, "hot-release"); assert.notEqual(details.current.bundle?.releaseId, "hot-release");
  assert.equal(f.actions.includes("drain"), false); assert.equal(f.errors.length, 0); await f.app.exit();
});

test("resource activation releases business startup then resumes the prepared shell attempt", async t => {
  const f = await shellApplicationFixture(t, true);
  await f.app.checkForUpdates();
  const prepared = await f.store.read();
  f.setClient({ pid: 125, parentPid: 101, created: 1125,
    executable: path.join(f.dataDir, "installation", "shells", "old", "CodeFlowAI.exe"), commandLine: "updated client" });
  await f.restart();
  assert.equal((await f.app.getUpdateDetails()).bundle.result, "healthy");
  assert.equal(f.actions.filter(action => action === "runtime.startup.continue").length, 1);
  assert.equal(await readPendingRelease(f.dataDir), null);
  assert.equal(await f.app.resumeStartupUpdate(), false);
  assert.equal(f.actions.filter(action => action === "quit").length, 1);
  const deadline = Date.now() + 5_000;
  while (!f.control.spawned && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  const attempt = await f.store.read();
  assert.equal(f.control.spawned, true);
  assert.equal(attempt?.requestId, prepared?.requestId);
  assert.equal(attempt?.schemaVersion === 5 && attempt.binding.kind === "active" && attempt.binding.releaseId, "hot-release");
  await f.app.exit();
});

test("prepared resources cold-start only the new Client and load its Web once", async t => {
  const f = await shellApplicationFixture(t, true);
  await f.app.checkForUpdates();
  const loaded: string[] = [], load = f.host.loadWeb;
  f.host.loadWeb = async (window, directory, options) => { loaded.push(directory); await load(window, directory, options); };
  f.actions.length = 0;
  await f.restart();
  assert.equal(f.actions.filter(action => action === "start").length, 1);
  assert.deepEqual(loaded, [path.join(f.dataDir, "releases", "hot-release")]);
  assert.equal(await readActivePointer(f.dataDir), "hot-release");
  assert.equal(await readPendingRelease(f.dataDir), null);
  await f.app.exit();
});

test("resource update releases tasks without waiting for an absent shell update", async t => {
  const f = await shellApplicationFixture(t, true); f.control.available = false;
  await f.app.checkForUpdates();
  await f.restart();
  assert.equal(f.actions.includes("runtime.startup.continue"), true);
  assert.equal(await f.app.resumeStartupUpdate(), false);
  assert.equal((await f.app.getUpdateDetails()).bundle.result, "healthy");
  assert.equal(f.actions.filter(action => action === "runtime.startup.continue").length, 1);
  assert.equal(await readPendingRelease(f.dataDir), null);
  assert.equal(f.control.spawned, false);
  await f.app.exit();
});

test("another cold restart preserves activated resources without reopening their pending transaction", async t => {
  const f = await shellApplicationFixture(t, true); f.control.available = false;
  await f.app.checkForUpdates(); await f.restart();
  assert.equal(await readPendingRelease(f.dataDir), null);
  await f.restart();
  assert.equal(f.actions.filter(action => action === 'runtime.startup.continue').length, 1);
  assert.equal(await f.app.resumeStartupUpdate(), false);
  assert.equal((await f.app.getUpdateDetails()).current.bundle?.releaseId, 'hot-release');
  assert.equal(await readPendingRelease(f.dataDir), null);
  await f.app.exit();
});

test("完整安装接管后较新pending失败只恢复当前基线", async t => {
  const f = await shellApplicationFixture(t, true); f.control.available = false;
  await f.app.checkForUpdates();
  const baseline = path.join(f.dataDir, "installation", "shells", "baseline", "resources");
  await createHeldRelease(baseline, { baseline: true, version: "1.5.0" });
  await createHeldRelease(path.join(f.dataDir, "releases", "old-active"), { releaseId: "old-active" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "old-active" }), "utf8");
  const loaded: string[] = [];
  f.host.loadWeb = async (_window, directory) => {
    loaded.push(directory);
    if (directory === path.join(f.dataDir, "releases", "hot-release")) throw new Error("PENDING_WEB_FAILED");
  };
  await f.restart();
  assert.deepEqual(loaded, [path.join(f.dataDir, "releases", "hot-release"), baseline]);
  assert.equal(f.actions.filter(action => action === "start").length, 2, "候选冷启动失败后仅恢复一次完整安装基线");
  assert.equal(await readActivePointer(f.dataDir), null);
  assert.equal(await readPendingRelease(f.dataDir), null);
  assert.equal((await f.app.getUpdateDetails()).bundle.result, "restored");
  assert.equal((await f.app.getUpdateDetails()).current.bundle?.releaseId, "baseline");
  assert.equal(f.runtime.snapshot().releaseId, "baseline", "回退启动继续按签名基线校验Client版本");
  assert.ok(f.app.updateCheckFailure);
  await f.app.exit();
});

test("候选高于较新安装基线时冷启动候选并只启动一次Client", async t => {
  const f = await shellApplicationFixture(t, true);
  await f.app.checkForUpdates();
  const baseline = path.join(f.dataDir, "installation", "shells", "baseline", "resources");
  await createHeldRelease(baseline, { baseline: true, version: "1.5.0" });
  await createHeldRelease(path.join(f.dataDir, "releases", "old-active"), { releaseId: "old-active", version: "1.0.0" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "old-active" }), "utf8");
  const loaded: string[] = [];
  f.host.loadWeb = async (_window, directory) => { loaded.push(directory); };
  f.actions.length = 0;
  await f.restart();
  assert.equal(f.actions.filter(action => action === "start").length, 1);
  assert.deepEqual(loaded, [path.join(f.dataDir, "releases", "hot-release")]);
  assert.equal(await readActivePointer(f.dataDir), "hot-release");
  assert.equal(await readPendingRelease(f.dataDir), null);
  await f.app.exit();
});

test("低于较新安装基线的pending不启动候选Client", async t => {
  const f = await shellApplicationFixture(t, true);
  await f.app.checkForUpdates();
  const baseline = path.join(f.dataDir, "installation", "shells", "baseline", "resources");
  await createHeldRelease(baseline, { baseline: true, version: "3.0.0" });
  await createHeldRelease(path.join(f.dataDir, "releases", "old-active"), { releaseId: "old-active", version: "1.0.0" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "old-active" }), "utf8");
  const loaded: string[] = [];
  f.host.loadWeb = async (_window, directory) => { loaded.push(directory); };
  f.actions.length = 0;
  await f.restart();
  assert.equal(f.actions.filter(action => action === "start").length, 1);
  assert.deepEqual(loaded, [baseline]);
  assert.equal(await readPendingRelease(f.dataDir), null);
  assert.equal(await readActivePointer(f.dataDir), null);
  assert.equal((await f.app.getUpdateDetails()).current.bundle?.version, "3.0.0");
  await f.app.exit();
});

test("实际数据库版本高于恢复基线时不启动不兼容pending或基线Client", async t => {
  const f = await shellApplicationFixture(t, true);
  await f.app.checkForUpdates();
  const baseline = path.join(f.dataDir, "installation", "shells", "baseline", "resources");
  await createHeldRelease(baseline, { baseline: true, version: "3.0.0", dbSchemaVersion: 88 });
  await createHeldRelease(path.join(f.dataDir, "releases", "old-active"), { releaseId: "old-active", version: "1.0.0", dbSchemaVersion: 88 });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "old-active" }), "utf8");
  const database = new DatabaseSync(path.join(f.dataDir, "codeflowai.db"));
  try { database.exec("PRAGMA user_version = 90"); } finally { database.close(); }
  const snapshot = f.runtime.snapshot;
  f.runtime.snapshot = () => ({ ...snapshot(), status: "stopped", health: null, pid: null });
  f.actions.length = 0;
  await assert.rejects(f.restart(), /DESKTOP_DB_SCHEMA_FORWARD_ONLY/u);
  assert.equal(f.actions.includes("start"), false);
  assert.equal(await readActivePointer(f.dataDir), "old-active");
  await fs.access(path.join(f.dataDir, "pending-release.json"));
  await f.app.exit();
});

test("冷启动无法读取SQLite结构时不启动候选或恢复基线", async t => {
  const f = await shellApplicationFixture(t, true);
  await f.app.checkForUpdates();
  const baseline = path.join(f.dataDir, "installation", "shells", "baseline", "resources");
  await createHeldRelease(baseline, { baseline: true, version: "1.5.0" });
  await createHeldRelease(path.join(f.dataDir, "releases", "old-active"), { releaseId: "old-active", version: "1.0.0" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "old-active" }), "utf8");
  await fs.writeFile(path.join(f.dataDir, "codeflowai.db"), "invalid sqlite bytes", "utf8");
  const snapshot = f.runtime.snapshot;
  f.runtime.snapshot = () => ({ ...snapshot(), status: "stopped", health: null, pid: null });
  f.actions.length = 0;
  await assert.rejects(f.restart());
  assert.equal(f.actions.includes("start"), false);
  assert.equal(await readActivePointer(f.dataDir), "old-active");
  await fs.access(path.join(f.dataDir, "pending-release.json"));
  await f.app.exit();
});

test("a historical shell no-update binding is archived before activating new resources", async t => {
  const f = await shellApplicationFixture(t, true); f.control.hotAvailable = false; f.control.available = false;
  await f.app.checkForUpdates();
  assert.equal((await f.store.read())?.binding.kind, "installation");
  f.control.hotAvailable = true;
  await f.app.checkForUpdates(); await f.restart();
  assert.equal((await f.app.getUpdateDetails()).bundle.result, "healthy");
  assert.equal(await f.store.read(), null);
  assert.ok((await fs.readdir(f.dataDir)).some(name => name.startsWith("shell-update-retired-")));
  await f.app.resumeStartupUpdate();
  await f.app.checkForUpdates();
  const attempt = await f.store.read();
  assert.equal(attempt?.binding.kind === "active" && attempt.binding.releaseId, "hot-release");
  await f.app.exit();
});

test("shell discovery failure after resource activation remains a partial update failure", async t => {
  const f = await shellApplicationFixture(t, true);
  await f.app.checkForUpdates(); await f.restart(); f.control.fail = "discover";
  await assert.rejects(f.app.checkForUpdates());
  const details = await f.app.getUpdateDetails();
  assert.equal(details.current.bundle?.releaseId, 'hot-release');
  assert.equal(details.bundle.result, "same");
  assert.equal(details.shell.result, "failure");
  assert.ok(f.app.shellUpdateFailure);
  assert.equal(await readPendingRelease(f.dataDir), null);
  assert.equal(f.control.spawned, false);
  await f.app.exit();
});

test("resource pending cleanup failure is explicit and cannot transfer lifecycle ownership to a shell helper", async t => {
  const f = await shellApplicationFixture(t, true);
  await f.app.checkForUpdates();
  const remove = fs.rm;
  const mocked = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
    if (String(args[0]) === path.join(f.dataDir, "pending-release.json")) throw new Error("pending cleanup failed");
    return await remove(...args);
  });
  const outcome = await Promise.allSettled([f.restart()]);
  assert.equal(outcome.length, 1);
  assert.equal(f.control.spawned, false, "fallible resource cleanup cannot strand an accepted shell helper");
  assert.ok(f.app.updateCheckFailure);
  assert.ok(await readPendingRelease(f.dataDir));
  mocked.mock.restore();
  await f.app.exit();
});

test("a prepared shell failure leaves activated resources usable across a cold restart", async t => {
  const f = await shellApplicationFixture(t, true);
  await f.app.checkForUpdates();
  f.setClient({ pid: 125, parentPid: 101, created: 1125,
    executable: path.join(f.dataDir, "installation", "shells", "old", "CodeFlowAI.exe"), commandLine: "updated client" });
  await f.restart();
  f.control.holdHealth = async () => { throw new Error("candidate health interrupted"); };
  await assert.rejects(f.app.checkForUpdates());
  assert.ok((await f.store.read())?.target);
  assert.equal(await readPendingRelease(f.dataDir), null);
  f.control.holdHealth = undefined;
  await f.restart();
  assert.equal((await f.app.getUpdateDetails()).current.bundle?.releaseId, 'hot-release');
  assert.equal(await f.app.resumeStartupUpdate(), false);
  assert.equal(f.control.spawned, false);
  await f.app.checkForUpdates(); await f.app.restartForUpdate();
  assert.equal(f.control.spawned, true);
});

test("resources discovered after a prepared shell activate before that shell is rebound", async t => {
  const f = await shellApplicationFixture(t, true); f.control.hotAvailable = false;
  await f.app.checkForUpdates();
  const previous = await f.store.read(); assert.equal(previous?.target?.shellId, "new");
  f.control.hotAvailable = true; await f.app.checkForUpdates();
  f.setClient({ pid: 125, parentPid: 101, created: 1125,
    executable: path.join(f.dataDir, "installation", "shells", "old", "CodeFlowAI.exe"), commandLine: "updated client" });
  await f.restart();
  assert.equal(await readActivePointer(f.dataDir), "hot-release");
  assert.equal(f.actions.includes("runtime.startup.continue"), true);
  const deadline = Date.now() + 5_000;
  while (!f.control.spawned && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  const current = await f.store.read();
  assert.equal(f.control.spawned, true, "the previously prepared shell resumes after new resources are healthy");
  assert.equal(current?.requestId, previous?.requestId, "the prepared shell attempt preserves its original request identity");
  assert.equal(current?.schemaVersion === 5 && current.binding.kind === "active" && current.binding.releaseId, "hot-release");
  assert.equal(await f.app.resumeStartupUpdate(), false);
  await f.app.exit();
});

test("explicit shell restart also restarts for resources first discovered by that click", async t => {
  const f = await shellApplicationFixture(t, true); f.control.hotAvailable = false;
  await f.app.checkForUpdates(); f.control.hotAvailable = true; f.actions.length = 0;
  await f.app.restartForUpdate();
  assert.equal(f.actions.filter(action => action === "quit").length, 1);
  assert.equal(f.actions.filter(action => action === "relaunch").length, 1);
  assert.equal(f.control.spawned, false, "new resources must be activated before shell handoff");
  assert.ok(await readPendingRelease(f.dataDir));
});

test("newly discovered resources restart directly after an explicit update click", async t => {
  const f = await shellApplicationFixture(t, true); f.control.hotAvailable = false;
  await f.app.checkForUpdates(); f.control.hotAvailable = true; f.control.busy = true;
  await f.app.restartForUpdate();
  assert.equal(f.actions.filter(action => action === "confirm").length, 0);
  assert.equal(f.actions.includes("quit"), true); assert.equal(f.control.drained, true);
  assert.equal((await f.app.getUpdateDetails()).bundle.result, "prepared");
  await f.app.exit();
});

test("resource rollback does not continue an older prepared shell update", async t => {
  const f = await shellApplicationFixture(t, true); f.control.hotAvailable = false;
  await f.app.checkForUpdates(); f.control.hotAvailable = true; await f.app.checkForUpdates();
  f.setClient({ pid: 125, parentPid: 101, created: 1125,
    executable: path.join(f.dataDir, "installation", "shells", "old", "CodeFlowAI.exe"), commandLine: "updated client" });
  const loadWeb = f.host.loadWeb;
  f.host.loadWeb = async (window, releaseDir, options) => {
    if (releaseDir.endsWith("hot-release")) throw new Error("candidate web rejected");
    await loadWeb(window, releaseDir, options);
  };
  await f.restart();
  assert.equal((await f.app.getUpdateDetails()).bundle.result, "restored");
  assert.equal(await f.app.resumeStartupUpdate(), false);
  assert.equal(f.control.spawned, false);
  assert.equal(f.actions.filter(action => action === "runtime.startup.continue").length, 1);
  await f.app.exit();
});

/** 真实耐久网络失败用于验证后续资源更新，不伪造恢复或交接成功。 */
async function failShellDiscovery(f: Awaited<ReturnType<typeof shellApplicationFixture>>): Promise<void> {
  const network = f.boundary.createNetwork!;
  f.boundary.createNetwork = () => ({
    async prepare() {
      const adapter = createShellUpdateAttemptNetworkAdapter(f.store), before = await adapter.read();
      const sent = await adapter.replace(before, { retriesUsed: 0, network: { actionKey: "shell-discover", requestSha256: "d".repeat(64), status: "dispatching" } });
      await adapter.replace(sent, { retriesUsed: 0, network: { ...sent.network!, status: "failed", errorCode: "NETWORK_REFUSED" } });
      throw new Error("controlled terminal network failure");
    },
    async downloadInstaller() { assert.fail("failed discovery cannot download"); },
  });
  await assert.rejects(f.app.checkForUpdates());
  f.boundary.createNetwork = network;
}

test("a historical shell network failure cannot prevent valid resources from starting", async t => {
  const f = await shellApplicationFixture(t, true); f.control.hotAvailable = false;
  await failShellDiscovery(f); assert.equal((await f.store.read())?.phase, "failed");
  f.control.hotAvailable = true; f.control.available = false; await f.app.checkForUpdates();
  const snapshot = f.runtime.snapshot;
  f.runtime.snapshot = () => ({ ...snapshot(), ...(f.control.drained ? { status: "stopped" as const } : {}) });
  await f.restart();
  assert.equal(await readActivePointer(f.dataDir), "hot-release");
  assert.equal(await f.app.resumeStartupUpdate(), false);
  assert.equal(f.app.getRuntimeState().status, "ready");
  assert.equal((await f.app.getUpdateDetails()).shell.result, "unknown");
  await f.app.exit();
});

test("retirement I/O failure restores the stopped original Client and retains the pending update", async t => {
  const f = await shellApplicationFixture(t, true); f.control.hotAvailable = false; f.control.available = false;
  await f.app.checkForUpdates(); f.control.hotAvailable = true; await f.app.checkForUpdates();
  const snapshot = f.runtime.snapshot;
  f.runtime.snapshot = () => ({ ...snapshot(), ...(f.control.drained ? { status: "stopped" as const } : {}) });
  const rename = fs.rename;
  const failure = Object.assign(new Error("retirement archive denied"), { code: "EACCES" });
  const mocked = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    if (String(args[1]).includes("shell-update-retired-")) throw failure;
    return await rename(...args);
  });
  await f.restart();
  assert.equal(f.app.getRuntimeState().status, "ready");
  assert.ok(f.app.updateCheckFailure, "recovery must preserve the explicit resource update failure");
  assert.equal(await readActivePointer(f.dataDir), null);
  assert.ok(await readPendingRelease(f.dataDir));
  assert.ok(await f.store.read());
  mocked.mock.restore(); await f.app.exit();
});

test("normal restart starts business immediately and leaves the prepared shell for explicit update restart", async t => {
  const f = await shellApplicationFixture(t);
  let bridge!: DesktopBridgeApi;
  f.host.registerBridge = value => { bridge = value; return () => {}; };
  await f.app.checkForUpdates();
  await f.restart();
  assert.equal((await bridge.getState()).status, "ready");
  assert.equal(f.app.getRuntimeState().status, "ready");
  assert.equal(f.actions.includes("runtime.startup.continue"), false);
  assert.equal(await f.app.resumeStartupUpdate(), false);
  assert.equal(f.actions.includes("runtime.update.interrupt"), false);
  assert.equal(f.control.spawned, false);
  assert.equal(f.errors.length, 0);
});

test("shell failure leaves the next automatic resource check available", async t => {
  const f = await shellApplicationFixture(t, true); f.control.fail = "discover"; f.control.hotAvailable = false;
  t.mock.timers.enable({ apis: ["setTimeout"] }); f.app.startAutomaticUpdates(); await assert.rejects(f.app.checkForUpdates());
  assert.equal(f.app.updateCheckFailure, null); assert.ok(f.app.shellUpdateFailure); assert.equal(f.errors.length, 1);
  f.control.hotAvailable = true;
  const before = f.actions.filter(action => action === "hot-discover").length;
  t.mock.timers.tick(30 * 60 * 1000);
  assert.equal(f.app.shellUpdateFailure, null, "the timer has started the next check");
  const notices: Array<{ releaseId: string }> = [];
  f.host.onUpdateNotice = notice => notices.push(notice);
  const deadline = Date.now() + 10_000;
  while (!notices.length && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
  assert.equal(notices.at(0)?.releaseId, "hot-release", "background resource preparation still notifies after shell failure");
  assert.equal(f.actions.filter(action => action === "hot-discover").length, before + 1);
  assert.equal((await f.app.getUpdateDetails()).bundle.result, "prepared");
  await f.app.exit();
});

test("native resource activation never reads a damaged legacy shell attempt", async t => {
  const f = await shellApplicationFixture(t, true); f.control.available = false;
  await f.app.checkForUpdates();
  assert.ok(await readPendingRelease(f.dataDir));
  const attempt = path.join(f.dataDir, "shell-update-attempt.json");
  await fs.writeFile(attempt, "{");
  await f.restart(true);
  assert.equal(await readActivePointer(f.dataDir), "hot-release");
  assert.equal(await readPendingRelease(f.dataDir), null);
  assert.equal(await fs.readFile(attempt, "utf8"), "{");
  assert.equal(f.app.updateCheckFailure, null);
  await f.app.exit();
});

test("a shell manifest with an unsupported schema leaves the signed resource update prepared", async t => {
  const f = await shellApplicationFixture(t, true);
  f.control.shellManifestInvalid = true;
  await assert.rejects(f.app.checkForUpdates(), /DESKTOP_SHELL_OPERATION_FAILED/u);
  assert.equal((await readPendingRelease(f.dataDir))?.releaseId, "hot-release");
  const details = await f.app.getUpdateDetails();
  assert.equal(details.bundle.result, "prepared");
  assert.equal(details.shell.result, "failure");
  await f.app.exit();
});

test("invalid resource signature does not prevent preparing the signed shell", async t => {
  const f = await shellApplicationFixture(t, true);
  f.control.resourceSignatureInvalid = true;
  await assert.rejects(f.app.checkForUpdates(), /DESKTOP_RELEASE_SIGNATURE_INVALID/u);
  const details = await f.app.getUpdateDetails();
  assert.equal(details.bundle.result, "failure");
  assert.equal(details.shell.result, "prepared");
  assert.equal(await readPendingRelease(f.dataDir), null);
  await f.app.exit();
});

test("D13 application persists one final shell failure in the existing journal with its actual stage", async t => {
  const f = await shellApplicationFixture(t); f.control.fail = "discover";
  await assert.rejects(f.app.checkForUpdates());
  const identity = await loadOrCreateDeviceIdentity(f.dataDir), rows = createUpdateFailureJournal(f.dataDir).pending(identity.deviceId);
  assert.equal(rows.length, 1); const record = rows[0]!;
  assert.equal(record.errorCode, "DESKTOP_SHELL_UPDATE_FAILED");
  if (record.errorCode !== "DESKTOP_SHELL_UPDATE_FAILED") assert.fail("shell discriminator required");
  assert.equal(record.requestId, (await f.store.read())!.requestId);
  assert.equal(record.shellId, null); assert.equal(record.phase, "prepare"); assert.equal(record.recovery, "not_needed");
  assert.equal(record.rootCause.code, "DESKTOP_SHELL_OPERATION_FAILED");
  assert.equal(Object.hasOwn(record, "releaseId"), false); await f.app.exit();
});

test("D13 tray retry opens a new manual request independently of pending error delivery", async t => {
  const f = await shellApplicationFixture(t), network = f.boundary.createNetwork!;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0], options?: RequestInit) => String(url).endsWith("/update-failures")
    ? Response.json({ ok: false, code: "DESKTOP_UPDATE_UNAVAILABLE" }, { status: 503 }) : await originalFetch(url, options));
  f.boundary.createNetwork = () => ({
    async prepare() {
      const adapter = createShellUpdateAttemptNetworkAdapter(f.store), before = await adapter.read();
      const sent = await adapter.replace(before, { retriesUsed: 0, network: { actionKey: "shell-discover", requestSha256: "d".repeat(64), status: "dispatching" } });
      await adapter.replace(sent, { retriesUsed: 0, network: { ...sent.network!, status: "failed", errorCode: "NETWORK_REFUSED" } });
      throw new Error("controlled terminal network failure");
    },
    async downloadInstaller() { assert.fail("failed discovery cannot download"); }
  });
  await assert.rejects(f.app.checkForUpdates()); const failed = await f.store.read(); assert.ok(failed);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir), journal = createUpdateFailureJournal(f.dataDir), failure = journal.pending(identity.deviceId)[0]!;
  assert.equal(failure.requestId, failed.requestId); f.boundary.createNetwork = network; f.control.available = false;
  assert.equal(await f.app.checkForUpdates(), null); const next = await f.store.read();
  assert.notEqual(next!.requestId, failed.requestId); assert.equal(next!.phase, "no-update"); assert.equal(next!.retriesUsed, 0);
  assert.deepEqual(journal.pending(identity.deviceId), [failure]); assert.deepEqual(journal.shellFailures(identity.deviceId, failed.requestId), [failure]);
  assert.equal(f.app.shellUpdateFailure, null); assert.equal(f.control.spawned, false); await f.app.exit();
});

test("D13 shell journal I/O failure retains the operation and logging causes and stays failed", async t => {
  const f = await shellApplicationFixture(t), primary = new Error("controlled shell failure"), io = new Error("controlled journal sync failure");
  const sync = fsSync.fsyncSync; let injected = false;
  f.boundary.createNetwork = () => ({
    async prepare() {
      t.mock.method(fsSync, "fsyncSync", (fd: number) => { if (!injected) { injected = true; throw io; } sync(fd); });
      throw primary;
    },
    async downloadInstaller() { assert.fail("failed discovery cannot download"); }
  });
  await assert.rejects(f.app.checkForUpdates(), (error: any) => {
    assert.equal(error.message, "DESKTOP_SHELL_FAILURE_RECORD_FAILED"); assert.equal(error.errors[0].cause, primary);
    assert.equal(error.errors[1], io); assert.equal(injected, true); assert.equal(f.app.shellUpdateFailure?.error, error); return true;
  });
  assert.equal(f.actions.includes("quit"), false); assert.equal(f.control.spawned, false); await f.app.exit();
});

test("hot failure prevents shell work and preserves its original failure boundary", async t => {
  const f = await shellApplicationFixture(t); f.control.failHot = true;
  await assert.rejects(f.app.checkForUpdates()); assert.ok(f.app.updateCheckFailure); assert.equal(f.app.shellUpdateFailure, null);
  assert.equal(f.actions.includes("shell-discover"), false); await f.app.exit();
});

test("shell explicit restart pauses admission and stops sessions without another confirmation", async t => {
  const f = await shellApplicationFixture(t); f.control.busy = true;
  assert.equal(await f.app.checkForUpdates(), null);
  await f.app.restartForUpdate();
  assert.equal(f.actions.includes("runtime.update.prepare"), true);
  assert.equal(f.actions.includes("confirm"), false);
  assert.equal(f.actions.includes("quit"), true); assert.equal(f.app.shellUpdateFailure, null);
  assert.equal(f.control.spawned, true);
});

test("shell restart stops on session interruption failure and leaves Client available", async t => {
  const f = await shellApplicationFixture(t); await f.app.checkForUpdates(); f.control.fail = "interrupt";
  await assert.rejects(f.app.restartForUpdate());
  assert.equal(f.actions.includes("runtime.update.interrupt"), true);
  assert.equal(f.actions.includes("runtime.update.cancel"), true);
  assert.equal(f.actions.includes("drain"), false);
  assert.equal(f.actions.includes("quit"), false);
  await f.app.exit();
});

test("shell prearm failure retains its cause without pausing or restarting the untouched Client", async t => {
  const f = await shellApplicationFixture(t), primary = new Error("prearm snapshot failed");
  await f.app.checkForUpdates();
  const snapshot = f.boundary.snapshot!, reports: { error: any; context: any }[] = [];
  let injected = false;
  f.boundary.snapshot = async () => { if (f.control.spawned && !injected) { injected = true; throw primary; } return await snapshot(); };
  f.host.onUpdateError = (error, context) => { reports.push({ error, context }); };
  await assert.rejects(f.app.restartForUpdate(), (error: any) => {
    assert.equal(error.cause, primary); assert.equal(f.app.shellUpdateFailure?.error, error); return true;
  });
  assert.equal(injected, true); assert.equal(f.control.closed, true);
  assert.equal(reports.length, 2); assert.equal(reports[0].context.logOnly, true); assert.equal(reports[1].context.logOnly, undefined);
  assert.equal(f.actions.includes("runtime.update.prepare"), false);
  assert.equal(f.actions.includes("runtime.update.cancel"), false);
  assert.equal(f.actions.includes("start"), false); assert.equal(f.actions.includes("quit"), false);
  await f.app.exit();
});

test("shell prearm log failure retains its cause and stops Client cancel", async t => {
  const f = await shellApplicationFixture(t), primary = new Error("prearm snapshot failed"), logFailure = new Error("log write failed");
  await f.app.checkForUpdates();
  const snapshot = f.boundary.snapshot!, reports: { error: any; context: any }[] = [];
  let injected = false;
  f.boundary.snapshot = async () => { if (f.control.spawned && !injected) { injected = true; throw primary; } return await snapshot(); };
  f.host.onUpdateError = (error, context) => { reports.push({ error, context }); if ((context as any).logOnly) throw logFailure; };
  await assert.rejects(f.app.restartForUpdate(), (error: any) => {
    assert.deepEqual(error.cause.errors, [primary, logFailure]); assert.equal(f.app.shellUpdateFailure?.error, error); return true;
  });
  assert.equal(reports.length, 2); assert.equal(reports[0].context.logOnly, true);
  assert.equal(reports[1].context.logOnly, undefined); assert.equal(f.control.closed, true);
  assert.equal(f.actions.includes("runtime.update.cancel"), false); assert.equal(f.actions.includes("start"), false);
  await f.app.exit();
});

test("shell quit failure retains its failure and never pretends a destroyed UI recovered", async t => {
  const f = await shellApplicationFixture(t); await f.app.checkForUpdates(); f.control.quitFail = true;
  await assert.rejects(f.app.restartForUpdate()); assert.equal(f.control.closed, true); assert.equal(f.actions.includes("start"), false);
  assert.equal(f.app.updateCheckFailure, null); assert.ok(f.app.shellUpdateFailure); assert.equal(f.actions.includes("helper-unref"), false);
});

test("shell drain failure closes helper without retrying shutdown or restarting Client", async t => {
  const f = await shellApplicationFixture(t); await f.app.checkForUpdates(); f.control.fail = "drain";
  await assert.rejects(f.app.restartForUpdate()); assert.equal(f.control.closed, true);
  assert.equal(f.actions.filter(action => action === "start").length, 0);
  assert.equal(f.actions.filter(action => action === "drain").length, 1); assert.equal(f.actions.includes("quit"), false);
  assert.equal(f.app.updateCheckFailure, null); assert.ok(f.app.shellUpdateFailure); await f.app.exit();
});

test("external exit during shell preflight aborts the original signal without a false failure", async t => {
  const f = await shellApplicationFixture(t); let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  f.control.holdHealth = async () => { entered(); await held; };
  const checking = f.app.checkForUpdates(); await started; const exiting = f.app.exit(); release();
  await assert.rejects(checking); await exiting;
  assert.equal(f.control.spawned, false); assert.equal(f.errors.length, 0); assert.equal(f.app.shellUpdateFailure, null); assert.equal(f.app.updateCheckFailure, null);
});

test("external exit after accepted handoff waits once and never cancels the committed transfer", { timeout: 10_000 }, async t => {
  const f = await shellApplicationFixture(t); let entered!: () => void, release!: () => void;
  await f.app.checkForUpdates();
  const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  f.control.holdDrain = async () => { entered(); await held; };
  const restarting = f.app.restartForUpdate(); await started; const exiting = f.app.exit(); release();
  await Promise.all([restarting, exiting]);
  assert.equal(f.actions.filter(action => action === "drain").length, 1); assert.equal(f.actions.filter(action => action === "quit").length, 1);
  assert.equal(f.actions.includes("runtime.update.cancel"), false); assert.equal(f.errors.length, 0);
});

test("a Web startup failure drains Client and destroys the hidden window", async (t) => {
  const f = await fixture(t);
  f.host.loadWeb = async () => { throw new Error("web failed"); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await assert.rejects(() => app.start(), /web failed/);
  assert.deepEqual(f.actions, ["start", "ready", "drain", "unregister", "tray-destroy", "window-destroy"]);
});

test("closing the window keeps Client alive, explicit exit drains before destruction", async (t) => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  let prevented = false;
  f.window.emit("close", { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(f.actions.includes("drain"), false);
  await app.exit();
  assert.deepEqual(f.actions.slice(-5), ["drain", "unregister", "tray-destroy", "window-destroy", "quit"]);
});

for (const missing of ["directory", "manifest"] as const) test(`a trusted active resource starts without a permanently required installation baseline: ${missing}`, async t => {
  const f = await fixture(t), activeDirectory = path.join(f.dataDir, "releases", "active-independent");
  await loadOrCreateDeviceIdentity(f.dataDir);
  await createHeldRelease(activeDirectory, { releaseId: "active-independent" });
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "active-independent" }));
  if (missing === "manifest") await fs.mkdir(path.join(f.dataDir, "missing-old-baseline"));
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: path.join(f.dataDir, "missing-old-baseline"),
    requireBaseline: true, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  assert.equal(f.actions.includes("start"), true); assert.equal(f.actions.includes("load-web"), true);
  await app.exit();
});

test("start wires the local identity receipt journal and delivery for pending receipts", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const journal = createUpdateReceiptJournal(f.dataDir);
  const receipt = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: identity.deviceId, requestId: crypto.randomUUID(), releaseId: "release-1",
    archiveSha256: "a".repeat(64), stage: "received", at: "2026-10-24T00:00:00.000Z", errorCode: null, errorId: null });
  await journal.record(receipt);
  const requests: string[] = [];
  const server = http.createServer(async (request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/api/software/desktop/devices/register") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, deviceId: body.deviceId, requestId: body.requestId, releaseId: body.releaseId,
      archiveSha256: body.archiveSha256, stage: body.stage, at: body.at, payloadSha256: body.payloadSha256 }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, configuredServerOrigin: origin, createRuntime: () => f.runtime });
  await app.start();
  assert.deepEqual(await journal.pending(identity.deviceId), [receipt]);
  assert.deepEqual(requests.filter(url => url !== "/api/software/desktop/devices/register"), []);
  await app.reportReceipt(receipt);
  assert.deepEqual(await journal.pending(identity.deviceId), []);
  assert.deepEqual(requests.filter(url => url !== "/api/software/desktop/devices/register"), ["/api/software/desktop/update-receipts"]);
  assert.ok(requests.some(url => url === "/api/software/desktop/devices/register"));
  await app.exit();
});

test("a stalled remote error delivery does not hold local startup or normal exit", { timeout: 3000 }, async t => {
  const f = await fixture(t), identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const journal = createUpdateFailureJournal(f.dataDir);
  journal.record({ deviceId: identity.deviceId, shellVersion: "1", currentReleaseId: "installation", webVersion: "1",
    clientVersion: "1", requestId: "held-report", releaseId: "release-2", phase: "health", recovery: "restored", error: new Error("EIO") });
  let release!: () => void, entered!: () => void, reported!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sending = new Promise<void>(resolve => { entered = resolve; }), reporting = new Promise<void>(resolve => { reported = resolve; });
  t.mock.method(globalThis, "fetch", async () => { entered(); await gate; throw new Error("TEST_REPORT_OFFLINE"); });
  f.host.onUpdateError = (_error, context) => { assert.equal(context.logOnly, true); if (context.requestId !== "device-presence") reported(); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    configuredServerOrigin: "https://report.invalid", createRuntime: () => f.runtime });
  let completed = false;
  const starting = app.start().then(() => { completed = true; });
  try {
    await starting;
    assert.equal(completed, true, "local startup cannot wait for remote telemetry");
    t.mock.timers.tick(1000); await sending;
    await app.exit(); assert.equal(f.actions.includes("quit"), true);
  } finally { release(); await starting; }
  await reporting;
  assert.equal(journal.pending(identity.deviceId).length, 1);
  assert.equal(app.updateFailureFailure?.requestId, 'held-report');
});

test("start flushes existing update failures once after local Web health", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const journal = createUpdateFailureJournal(f.dataDir);
  const record = journal.record({ deviceId: identity.deviceId, shellVersion: "1", currentReleaseId: "installation", webVersion: "1",
    clientVersion: "1", requestId: "failure-request", releaseId: "release-2", phase: "prepare", recovery: "not_needed", error: new Error("EIO") });
  const requests: string[] = [];
  const server = http.createServer(async (request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/api/software/desktop/devices/register") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, deviceId: body.deviceId, errorId: body.errorId, payloadSha256: body.payloadSha256 }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
  await app.start();
  assert.deepEqual(requests.filter(url => url !== "/api/software/desktop/devices/register"), []);
  await app.flushFailures();
  assert.deepEqual(requests.filter(url => url !== "/api/software/desktop/devices/register"), ["/api/software/desktop/update-failures"]);
  assert.ok(requests.some(url => url === "/api/software/desktop/devices/register"));
  assert.deepEqual(journal.pending(identity.deviceId), []);
  await app.flushFailures();
  assert.deepEqual(requests.filter(url => url !== "/api/software/desktop/devices/register"), ["/api/software/desktop/update-failures"]);
  assert.equal(record.requestId, "failure-request");
  await app.exit();
});

test("startup failure delivery keeps pending evidence and exposes fixed error context", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const journal = createUpdateFailureJournal(f.dataDir);
  const record = journal.record({ deviceId: identity.deviceId, shellVersion: "1", currentReleaseId: "installation", webVersion: "1",
    clientVersion: "1", requestId: "failure-request", releaseId: "release-2", phase: "health", recovery: "restored", error: new Error("EIO") });
  const server = http.createServer(async (request, response) => {
    if (request.url === "/api/software/desktop/devices/register") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
      return;
    }
    for await (const _chunk of request) { /* consume body */ }
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false, code: "DESKTOP_UPDATE_UNAVAILABLE" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
  await app.start();
  await assert.rejects(app.flushFailures());
  assert.deepEqual(await journal.pending(identity.deviceId), [record]);
  assert.deepEqual(app.updateFailureFailure, { errorCode: "DESKTOP_UPDATE_UNAVAILABLE", requestId: record.requestId, deviceId: identity.deviceId });
  await app.exit();
});

test("missing Server origin leaves local startup available but failure flush explicit", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const journal = createUpdateFailureJournal(f.dataDir);
  const record = journal.record({ deviceId: identity.deviceId, shellVersion: "1", currentReleaseId: "installation", webVersion: "1",
    clientVersion: "1", requestId: "failure-request", releaseId: "release-2", phase: "prepare", recovery: "not_needed", error: new Error("EIO") });
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  await assert.rejects(() => app.flushFailures(), /DESKTOP_UPDATE_UNAVAILABLE/);
  assert.deepEqual(app.updateFailureFailure, { errorCode: "DESKTOP_UPDATE_UNAVAILABLE", requestId: record.requestId, deviceId: identity.deviceId });
  await assert.rejects(() => app.flushFailures(), /DESKTOP_UPDATE_UNAVAILABLE/);
  assert.deepEqual(journal.pending(identity.deviceId), [record]);
  await app.exit();
});

test("failure flush owns the lifecycle until delivery finishes", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const journal = createUpdateFailureJournal(f.dataDir);
  let releaseRegister!: () => void;
  const registerHeld = new Promise<void>(resolve => { releaseRegister = resolve; });
  const server = http.createServer(async (request, response) => {
    if (request.url === "/api/software/desktop/devices/register") {
      await registerHeld;
      response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
      return;
    }
    for await (const _chunk of request) { /* consume body */ }
    response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, errorId: "", payloadSha256: "" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
  await app.start();
  journal.record({ deviceId: identity.deviceId, shellVersion: "1", currentReleaseId: "installation", webVersion: "1",
    clientVersion: "1", requestId: "failure-request", releaseId: "release-2", phase: "prepare", recovery: "not_needed", error: new Error("EIO") });
  const flushing = app.flushFailures();
  await new Promise(resolve => setImmediate(resolve));
  const exiting = app.exit();
  assert.ok(!f.actions.includes("quit"));
  releaseRegister();
  await assert.rejects(() => flushing);
  await exiting;
});

test("public receipt reporting rejects while failure delivery owns the lifecycle", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const failureJournal = createUpdateFailureJournal(f.dataDir);
  let registerCount = 0;
  let releaseRegister!: () => void;
  const registerHeld = new Promise<void>(resolve => { releaseRegister = resolve; });
  const server = http.createServer(async (request, response) => {
    if (request.url === "/api/software/desktop/devices/register") {
      registerCount += 1;
      if (registerCount === 1) await registerHeld;
      response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    response.end(request.url?.endsWith("update-failures")
      ? JSON.stringify({ ok: true, errorId: body.errorId, deviceId: body.deviceId, payloadSha256: body.payloadSha256 })
      : JSON.stringify({ ok: true, deviceId: body.deviceId, requestId: body.requestId, releaseId: body.releaseId,
        archiveSha256: body.archiveSha256, stage: body.stage, at: body.at, payloadSha256: body.payloadSha256 }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
  await app.start();
  failureJournal.record({ deviceId: identity.deviceId, shellVersion: "1", currentReleaseId: "installation", webVersion: "1",
    clientVersion: "1", requestId: "failure-request", releaseId: "release-2", phase: "prepare", recovery: "not_needed", error: new Error("EIO") });
  const flushing = app.flushFailures();
  await new Promise(resolve => setImmediate(resolve));
  const receipt = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: identity.deviceId, requestId: crypto.randomUUID(), releaseId: "release-2",
    archiveSha256: "a".repeat(64), stage: "received", at: "2026-10-24T00:00:00.000Z", errorCode: null, errorId: null });
  await assert.rejects(() => app.reportReceipt(receipt), /DESKTOP_OPERATION_IN_PROGRESS/);
  releaseRegister();
  await flushing;
  await app.exit();
});

test("public receipt reporting owns the lifecycle before journal I/O yields", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const receipt = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: (await loadOrCreateDeviceIdentity(f.dataDir)).deviceId,
    requestId: crypto.randomUUID(), releaseId: "release-1", archiveSha256: "a".repeat(64), stage: "received",
    at: "2026-10-24T00:00:00.000Z", errorCode: null, errorId: null });
  let releaseOpen!: () => void;
  const openHeld = new Promise<void>(resolve => { releaseOpen = resolve; });
  const originalOpen = fs.open;
  t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    await openHeld;
    return await originalOpen(...args);
  });
  const reporting = app.reportReceipt(receipt);
  await new Promise(resolve => setImmediate(resolve));
  const exiting = app.exit();
  assert.ok(!f.actions.includes("quit"));
  await assert.rejects(() => app.flushFailures(), /DESKTOP_OPERATION_IN_PROGRESS/);
  await assert.rejects(() => app.downloadReleaseBundle({ manifestBytes: new Uint8Array(), archivePath: "/api/software/desktop/releases/archive" }), /DESKTOP_OPERATION_IN_PROGRESS/);
  releaseOpen();
  await assert.rejects(() => reporting, /DESKTOP_UPDATE_UNAVAILABLE/);
  await exiting;
});

test("explicit receipt flush owns the lifecycle until delivery finishes", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const journal = createUpdateReceiptJournal(f.dataDir);
  const receipt = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: identity.deviceId, requestId: crypto.randomUUID(), releaseId: "release-1",
    archiveSha256: "a".repeat(64), stage: "received", at: "2026-10-24T00:00:00.000Z", errorCode: null, errorId: null });
  await journal.record(receipt);
  let releaseRegister!: () => void;
  const registerHeld = new Promise<void>(resolve => { releaseRegister = resolve; });
  const server = http.createServer(async (request, response) => {
    if (request.url === "/api/software/desktop/devices/register") {
      await registerHeld;
      response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    response.end(JSON.stringify({ ok: true, deviceId: value.deviceId, requestId: value.requestId, releaseId: value.releaseId,
      archiveSha256: value.archiveSha256, stage: value.stage, at: value.at, payloadSha256: value.payloadSha256 }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
  await app.start();
  const flushing = app.flushReceipts();
  await new Promise(resolve => setImmediate(resolve));
  const exiting = app.exit();
  assert.ok(!f.actions.includes("quit"));
  releaseRegister();
  await flushing;
  await exiting;
});

test("receipt flush reports the requestId of the first failed pending receipt", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const journal = createUpdateReceiptJournal(f.dataDir);
  const first = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: identity.deviceId, requestId: crypto.randomUUID(), releaseId: "release-1",
    archiveSha256: "a".repeat(64), stage: "received", at: "2026-10-24T00:00:00.000Z", errorCode: null, errorId: null });
  const second = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: identity.deviceId, requestId: crypto.randomUUID(), releaseId: "release-1",
    archiveSha256: "a".repeat(64), stage: "verified", at: "2026-10-24T00:00:01.000Z", errorCode: null, errorId: null });
  await journal.record(first); await journal.record(second);
  let receiptCount = 0;
  const server = http.createServer(async (request, response) => {
    if (request.url === "/api/software/desktop/devices/register") {
      response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
      return;
    }
    for await (const _chunk of request) { /* consume body */ }
    receiptCount += 1;
    if (receiptCount === 2) { response.writeHead(503); response.end(JSON.stringify({ ok: false, code: "DESKTOP_UPDATE_UNAVAILABLE" })); return; }
    response.end(JSON.stringify({ ok: true, deviceId: first.deviceId, requestId: first.requestId, releaseId: first.releaseId,
      archiveSha256: first.archiveSha256, stage: first.stage, at: first.at, payloadSha256: first.payloadSha256 }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
  await app.start();
  await assert.rejects(() => app.flushReceipts(), /DESKTOP_UPDATE_HTTP_FAILED/);
  assert.deepEqual(app.updateReceiptFailure, { errorCode: "DESKTOP_UPDATE_UNAVAILABLE", requestId: second.requestId });
  await app.exit();
});

test("missing Server origin keeps local startup available and explicitly disables updates", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  assert.equal(app.updateAvailable, false);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const receipt = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: identity.deviceId, requestId: crypto.randomUUID(), releaseId: "release-1",
    archiveSha256: "a".repeat(64), stage: "received", at: "2026-10-24T00:00:00.000Z", errorCode: null, errorId: null });
  await assert.rejects(() => app.reportReceipt(receipt), /DESKTOP_UPDATE_UNAVAILABLE/);
  assert.deepEqual(await createUpdateReceiptJournal(f.dataDir).pending(identity.deviceId), [receipt]);
  assert.deepEqual(f.actions.slice(0, 3), ["start", "ready", "load-web"]);
  await app.exit();
});

test("receipt from another device is rejected before journal persistence", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const receipt = createDesktopUpdateReceipt({ schemaVersion: 1, deviceId: crypto.randomUUID(), requestId: crypto.randomUUID(), releaseId: "release-1",
    archiveSha256: "a".repeat(64), stage: "received", at: "2026-10-24T00:00:00.000Z", errorCode: null, errorId: null });
  await assert.rejects(() => app.reportReceipt(receipt), /DESKTOP_UPDATE_RECEIPT_DEVICE_MISMATCH/);
  assert.deepEqual(await createUpdateReceiptJournal(f.dataDir).pending(identity.deviceId), []);
  await app.exit();
});

test("online updates require one requestId for the entire lifecycle", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host,
    configuredServerOrigin: "http://127.0.0.1:1", trustedReleaseKeys, createRuntime: () => f.runtime });
  await app.start();
  const packageDir = await createUpdatePackage(f.dataDir);
  await assert.rejects(() => app.applyRelease(packageDir), /DESKTOP_UPDATE_REQUEST_ID_REQUIRED/);
  assert.equal(f.actions.includes("drain"), false);
  await app.exit();
});

test("download is rejected while exit owns the lifecycle", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  let releaseDrain!: () => void;
  const releaseHeld = new Promise<void>(resolve => { releaseDrain = resolve; });
  f.runtime.drain = async () => { f.actions.push("drain"); await releaseHeld; };
  const exiting = app.exit();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(() => app.downloadReleaseBundle({ manifestBytes: new Uint8Array(), archivePath: "/api/software/desktop/releases/archive" }), /DESKTOP_OPERATION_IN_PROGRESS/);
  releaseDrain();
  await exiting;
});

test("initial Web load can request the already healthy local runtime", async (t) => {
  const f = await fixture(t);
  let bridge: DesktopBridgeApi;
  f.runtime.request = async (request) => ({ status: 200, body: { method: request.method } });
  f.host.registerBridge = (value) => { bridge = value; return () => {}; };
  f.host.loadWeb = async () => {
    assert.deepEqual(await bridge.request({ method: "workspaces.list" }), { status: 200, body: { method: "workspaces.list" } });
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  await app.exit();
});

test("startup reports measured phase durations under one diagnostic request id", async t => {
  const f = await fixture(t), stages: Array<{ requestId: string; stage: string; durationMs: number }> = [];
  f.host.onStartupStage = facts => stages.push(facts);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  assert.ok(stages.length > 1);
  assert.equal(new Set(stages.map(stage => stage.requestId)).size, 1);
  assert.ok(stages.every(stage => stage.stage.length > 0 && Number.isInteger(stage.durationMs) && stage.durationMs >= 0));
  assert.equal(stages.at(-1)?.stage, "正在加载工作台…");
  await app.exit();
});

test("资源更新的阶段诊断关联原requestId和releaseId且不携带异常正文", async t => {
  const f = await fixture(t), events: Array<Record<string, unknown>> = [];
  f.host.onUpgradeDiagnostic = event => events.push(event);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir,
    trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  await app.applyRelease(await createUpdatePackage(f.dataDir));
  assert.ok(events.some(event => event.phase === "prepare" && event.outcome === "start" && event.requestId));
  assert.ok(events.some(event => event.phase === "restart-client" && event.outcome === "success" && event.releaseId === "new-release"));
  assert.ok(events.some(event => event.phase === "reload-web" && event.outcome === "success" && event.releaseId === "new-release"));
  assert.ok(events.every(event => event.durationMs === undefined || Number.isSafeInteger(event.durationMs) && Number(event.durationMs) >= 0));
  assert.equal(JSON.stringify(events).includes("console.log('client')"), false);
  await app.exit();
});

test("更新失败轨迹同时记录候选失败与回退完成", async t => {
  const f = await fixture(t), events: Array<Record<string, unknown>> = [];
  f.host.onUpgradeDiagnostic = event => events.push(event);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir,
    trustedReleaseKeys, host: f.host, createRuntime: (_entry, expected) => expected?.releaseId === "new-release"
      ? { ...f.runtime, waitReady: async () => { throw Object.assign(new Error("private failure text"), { code: "FIXTURE_CANDIDATE_HEALTH_FAILED" }); } }
      : f.runtime });
  await app.start();
  await assert.rejects(app.applyRelease(await createUpdatePackage(f.dataDir)), error =>
    (error as { code?: string }).code === "FIXTURE_CANDIDATE_HEALTH_FAILED");
  assert.ok(events.some(event => event.phase === "restart-client" && event.outcome === "failure"
    && event.errorCode === "FIXTURE_CANDIDATE_HEALTH_FAILED"));
  assert.ok(events.some(event => event.phase === "rollback" && event.outcome === "success"));
  assert.equal(JSON.stringify(events).includes("private failure text"), false);
  await app.exit();
});

for (const fails of [false, true]) {
  test(`concurrent exits share one drain and its ${fails ? "failure" : "success"}`, async t => {
    const f = await fixture(t);
    const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
    await app.start();
    let settle!: () => void;
    const held = new Promise<void>(resolve => { settle = resolve; });
    const failure = new Error("cleanup failed");
    f.runtime.drain = async () => { f.actions.push("drain"); await held; if (fails) throw failure; };
    const results = Promise.allSettled([app.exit(), app.exit(), app.exit()]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.actions.filter(action => action === "drain").length, 1);
    settle();
    for (const result of await results) {
      assert.equal(result.status, fails ? "rejected" : "fulfilled");
      if (result.status === "rejected") assert.equal(result.reason, failure);
    }
    assert.equal(f.actions.filter(action => action === "quit").length, fails ? 0 : 1);
    if (fails) {
      f.runtime.drain = async () => {};
      await app.exit();
      assert.equal(f.actions.at(-1), "quit");
    }
  });
}

test("已派发普通退出时拒绝安装接管并保留窗口", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  let settle!: () => void;
  let entered!: (ordinaryQuit: true | undefined) => void;
  const held = new Promise<void>(resolve => { settle = resolve; });
  const draining = new Promise<true | undefined>(resolve => { entered = resolve; });
  f.runtime.drain = async (_timeout, options) => {
    f.actions.push("drain");
    assert.equal(options?.force, false);
    entered(options?.ordinaryQuit);
    await held;
  };
  const conflict = { code: "DESKTOP_UPGRADE_REQUESTED_DURING_EXIT" };
  const normalExit = assert.rejects(app.exit(), conflict);
  assert.equal(await draining, true);
  const installerExit = assert.rejects(app.exit({ forUpdate: true }), conflict);
  await new Promise(setImmediate);
  assert.equal(f.actions.filter(action => action === "drain").length, 1);
  settle();
  await Promise.all([normalExit, installerExit]);
  assert.equal(f.actions.includes("quit"), false);
  assert.equal(f.actions.includes("window-destroy"), false);
});

test("a failed exit keeps the window and tray available for a retry", async (t) => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  f.runtime.drain = async () => { throw new Error("cleanup failed"); };
  await assert.rejects(() => app.exit(), /cleanup failed/);
  assert.equal(f.actions.includes("window-destroy"), false);
  assert.equal(f.actions.includes("quit"), false);
  f.runtime.drain = async () => { f.actions.push("drain"); };
  await app.exit();
  assert.equal(f.actions.at(-1), "quit");
});

test("仅已知 Client 收尾失败允许强制退出，且必须使用进程树关闭", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const calls: boolean[] = [];
  const snapshot = f.runtime.snapshot();
  f.runtime.snapshot = () => ({ ...snapshot, status: "failed", pid: 123, errorCode: "CLIENT_SHUTDOWN_CLEANUP_FAILED" });
  f.runtime.drain = async (_timeout, options) => {
    calls.push(options?.force === true);
    if (!options?.force) throw new Error("CLIENT_SHUTDOWN_CLEANUP_FAILED");
  };
  await assert.rejects(app.exit(), /CLIENT_SHUTDOWN_CLEANUP_FAILED/u);
  await app.exit({ forceAfterCleanupFailure: true });
  assert.deepEqual(calls, [false, true]);
  assert.equal(f.actions.includes("quit"), true);
});

test("Client 进程树未确认时强制退出会重试进程树关闭", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const calls: boolean[] = [];
  const snapshot = f.runtime.snapshot();
  f.runtime.snapshot = () => ({ ...snapshot, status: "failed", pid: 123, errorCode: "CLIENT_EXIT_TREE_UNCONFIRMED" });
  f.runtime.drain = async (_timeout, options) => {
    calls.push(options?.force === true);
    if (!options?.force) throw Object.assign(new Error("CLIENT_EXIT_TREE_UNCONFIRMED"), { code: "CLIENT_EXIT_TREE_UNCONFIRMED" });
  };
  await assert.rejects(app.exit(), /CLIENT_EXIT_TREE_UNCONFIRMED/u);
  await app.exit({ forceAfterCleanupFailure: true });
  assert.deepEqual(calls, [false, true]);
  assert.equal(f.actions.includes("quit"), true);
});

test("没有已知 Client 收尾故障时强制退出不可用", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  await assert.rejects(app.exit({ forceAfterCleanupFailure: true }), /DESKTOP_FORCE_EXIT_UNAVAILABLE/u);
  assert.equal(f.actions.includes("quit"), false);
  await app.exit();
});

test("升级请求在强制退出期间到达时仍阻止桌面和安装交接", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const snapshot = f.runtime.snapshot();
  f.runtime.snapshot = () => ({ ...snapshot, status: "failed", pid: 123, errorCode: "CLIENT_SHUTDOWN_CLEANUP_FAILED" });
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const stopFailure = new Error("CLIENT_FORCE_STOP_FAILED");
  f.runtime.drain = async () => {
    entered();
    await pending;
    throw stopFailure;
  };
  const conflict = { code: "DESKTOP_UPGRADE_REQUESTED_DURING_EXIT", cause: stopFailure };
  const forceExit = assert.rejects(app.exit({ forceAfterCleanupFailure: true }), conflict);
  await started;
  const installerExit = assert.rejects(app.exit({ forUpdate: true }), conflict);
  release();
  await Promise.all([forceExit, installerExit]);
  assert.equal(f.actions.includes("quit"), false);
});

test("普通退出核验异常关闭期间收到安装请求时保留窗口", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  let checked!: () => void, release!: () => void;
  const checking = new Promise<void>(resolve => { checked = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const original = new Error("CLIENT_EXIT_1");
  f.runtime.drain = async (_timeout, options) => {
    assert.equal(options?.force, false);
    assert.equal(options?.allowClosedFailure?.(original), true);
    checked();
    await pending;
  };
  const conflict = { code: "DESKTOP_UPGRADE_REQUESTED_DURING_EXIT", cause: original };
  const exit = assert.rejects(app.exit(), conflict);
  await checking;
  const installer = assert.rejects(app.exit({ forUpdate: true }), conflict);
  release();
  await Promise.all([exit, installer]);
  assert.equal(f.actions.includes("quit"), false);
});

/** 创建真实目录及临时测试签名，更新测试仍走生产整组校验入口。 */
async function createUpdatePackage(root: string, dbSchemaVersion = 88, releaseId = "new-release", clientSource = "client"): Promise<string> {
  const directory = path.join(root, "incoming");
  await fs.mkdir(path.join(directory, "web"), { recursive: true });
  await fs.mkdir(path.join(directory, "client", "dist"), { recursive: true });
  await fs.writeFile(path.join(directory, "web", "index.html"), "web", "utf8");
  await fs.writeFile(path.join(directory, "client", "dist", "index.cjs"), clientSource, "utf8");
  const hash = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");
  const webSha256 = hash(`index.html\0${hash("web")}\n`);
  const clientSha256 = hash(`dist/index.cjs\0${hash(clientSource)}\n`);
  await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify(signReleaseBundleManifest({
    schemaVersion: 2, releaseId, version: "2.0.0", webVersion: "2.1.0", clientVersion: "2.2.0", protocolVersion: 1, capabilityVersion: 1, dbSchemaVersion,
    platform: process.platform, arch: process.arch, keyId: "fixture", archiveSha256: "f".repeat(64), archiveSize: 100,
    webSha256, clientSha256, packageSha256: hash(`client\0${clientSha256}\nweb\0${webSha256}\n`),
    files: [{ path: "client/dist/index.cjs", size: Buffer.byteLength(clientSource), sha256: hash(clientSource) }, { path: "web/index.html", size: 3, sha256: hash("web") }],
    createdAt: "2026-10-24T00:00:00.000Z", expiresAt: "2099-10-24T00:00:00.000Z",
  }, privateKey)), "utf8");
  return directory;
}

/** 构造三份不同资源路径，验证新壳不会替代安装基线或业务活动包。 */
async function versionedInstallation(dataDir: string) {
  const root = await fs.realpath(dataDir);
  for (const id of ["shell-new", "installation"]) {
    const directory = path.join(root, "shells", id);
    await fs.mkdir(path.join(directory, "resources", "web"), { recursive: true });
    await fs.mkdir(path.join(directory, "resources", "client", "dist"), { recursive: true });
    await fs.writeFile(path.join(directory, "CodeFlowAI.exe"), "fixture", "utf8");
    await fs.writeFile(path.join(directory, "resources", "web", "index.html"), id, "utf8");
    await fs.writeFile(path.join(directory, "resources", "client", "dist", "index.cjs"), id, "utf8");
    await fs.writeFile(path.join(directory, "resources", "release-trust.json"), "{}", "utf8");
  }
  const statePath = path.join(root, "shell-launch.ini");
  await fs.writeFile(statePath, "[shell]\r\nschema=1\r\nactive=shell-new\r\nprevious=\r\nbaseline=installation\r\n", "ascii");
  return { statePath, executable: path.join(root, "shells", "shell-new", "CodeFlowAI.exe"),
    baseline: path.join(root, "shells", "installation", "resources") };
}

for (const hasActive of [false, true]) test(`versioned shell keeps ${hasActive ? "the signed active binding" : "the original installation baseline"} on cold startup`, async t => {
  const f = await fixture(t);
  const installation = await versionedInstallation(f.dataDir);
  const pointerNames = ["active-release.json", "previous-release.json"];
  if (hasActive) {
    await loadOrCreateDeviceIdentity(f.dataDir);
    const incoming = await createUpdatePackage(f.dataDir);
    await fs.mkdir(path.join(f.dataDir, "releases"));
    await fs.rename(incoming, path.join(f.dataDir, "releases", "new-release"));
    await fs.writeFile(path.join(f.dataDir, pointerNames[0]), '{ "releaseId": "new-release" }\n', "utf8");
    await fs.writeFile(path.join(f.dataDir, pointerNames[1]), '{ "releaseId": "old-binding" }\n', "utf8");
  }
  const retainedFiles = [installation.statePath, ...(hasActive ? pointerNames.map(name => path.join(f.dataDir, name)) : [])];
  const before = await Promise.all(retainedFiles.map(file => fs.readFile(file)));
  assert.equal(typeof shellLaunch.resolveVersionedShellStartup, "function", "versioned startup must resolve its fixed baseline");
  const startup = await shellLaunch.resolveVersionedShellStartup(installation.executable);
  assert.ok(startup);
  const clientEntries: string[] = [], webDirectories: string[] = [];
  f.host.loadWeb = async (_window, releaseDir) => { webDirectories.push(releaseDir); };
  const application = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: startup.initialReleaseDir,
    trustedReleaseKeys, host: f.host, createRuntime: entry => { clientEntries.push(entry); return f.runtime; } });
  await application.start();
  const expected = hasActive ? path.join(f.dataDir, "releases", "new-release") : installation.baseline;
  assert.equal(clientEntries.at(-1), path.join(expected, "client", "dist", "index.cjs"));
  assert.deepEqual(webDirectories, [expected]);
  await application.exit();
  assert.deepEqual(await Promise.all(retainedFiles.map(file => fs.readFile(file))), before);
  if (!hasActive) for (const name of pointerNames) await assert.rejects(fs.access(path.join(f.dataDir, name)), { code: "ENOENT" });
});

test("versioned shell restores the fixed original baseline after a binding health failure", async t => {
  const f = await fixture(t);
  const installation = await versionedInstallation(f.dataDir);
  assert.equal(typeof shellLaunch.resolveVersionedShellStartup, "function", "versioned startup must resolve its fixed baseline");
  const startup = await shellLaunch.resolveVersionedShellStartup(installation.executable);
  assert.ok(startup);
  const entries: string[] = [], web: string[] = [];
  f.host.loadWeb = async (_window, releaseDir) => { web.push(releaseDir); };
  const application = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: startup.initialReleaseDir,
    trustedReleaseKeys, host: f.host, createRuntime: (entry, expected) => {
      entries.push(entry);
      return expected?.releaseId === "new-release" ? { ...f.runtime, waitReady: async () => { throw new Error("D13_BINDING_HEALTH_FAILED"); } } : f.runtime;
    } });
  await application.start();
  const before = await fs.readFile(installation.statePath);
  await assert.rejects(application.applyRelease(await createUpdatePackage(f.dataDir)), /D13_BINDING_HEALTH_FAILED/);
  assert.equal(entries.length, 3);
  assert.equal(entries[0], path.join(installation.baseline, "client", "dist", "index.cjs"));
  assert.equal(entries.at(-1), entries[0]);
  assert.deepEqual(web, [installation.baseline, installation.baseline]);
  assert.equal(await readActivePointer(f.dataDir), null);
  assert.deepEqual(await fs.readFile(installation.statePath), before);
  await application.exit();
});

test("简化启动后的首次更新失败，按轻量入口校验恢复基线", async t => {
  const f = await fixture(t), baseline = path.join(f.dataDir, "installation");
  await createHeldRelease(baseline, { baseline: true });
  await fs.mkdir(path.join(baseline, "client/node_modules"));
  await fs.writeFile(path.join(baseline, "client/node_modules/extra.js"), "extra", "utf8");
  let baselineStarts = 0;
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: baseline, requireBaseline: true,
    host: f.host, trustedReleaseKeys, createRuntime: (_entry, expected) => {
      if (expected?.releaseId === "baseline") baselineStarts++;
      return expected?.releaseId === "new-release" ? { ...f.runtime, waitReady: async () => { throw new Error("CANDIDATE_FAILED"); } } : f.runtime;
    } });
  await app.start();
  await assert.rejects(app.applyRelease(await createUpdatePackage(f.dataDir)), /CANDIDATE_FAILED/u);
  assert.equal(baselineStarts, 2, "初始基线和同结构失败后的恢复各启动一次");
  await app.exit();
});

for (const busy of [false, true]) test(`update closes the ${busy ? "busy" : "idle"} Client through one bounded shutdown without prompting`, async t => {
  const f = await fixture(t);
  f.runtime.request = async request => {
    f.actions.push(request.method);
    return { status: 200, body: { ok: true, ...(request.method === "runtime.update.prepare" ? { hasRunningSessions: busy } : {}) } };
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const directory = await createUpdatePackage(f.dataDir);
  f.actions.length = 0;
  const result = await app.applyRelease(directory);
  assert.equal(result?.releaseId, "new-release");
  assert.deepEqual(f.actions.slice(0, 3), ["runtime.update.prepare", "runtime.update.interrupt", "drain"]);
  await app.exit();
});

test("update-control failure cancels admission and prevents database shutdown", async t => {
  const f = await fixture(t);
  f.runtime.request = async request => {
    throw new Error(`obsolete activity query: ${request.method}`);
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const directory = await createUpdatePackage(f.dataDir);
  f.actions.length = 0;
  await assert.rejects(app.applyRelease(directory), /DESKTOP_UPDATE_SESSION_STOP_FAILED/u);
  assert.equal(await readActivePointer(f.dataDir), null);
  assert.equal(f.actions.includes("drain"), false);
  await app.exit();
});

test("direct application keeps its original request in the prepared receipts", async t => {
  const f = await fixture(t);
  const requestId = crypto.randomUUID();
  f.runtime.request = async () => ({ status: 200, body: { ok: true, hasRunningSessions: true } });
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host,
    createRuntime: () => f.runtime, reportReceipt: async () => {} });
  await app.start();
  const directory = await createUpdatePackage(f.dataDir);
  assert.equal((await app.applyRelease(directory, { requestId }))?.releaseId, "new-release");
  const identity = await loadOrCreateDeviceIdentity(f.dataDir), journal = createUpdateReceiptJournal(f.dataDir);
  assert.equal((await journal.find(identity.deviceId, requestId, "verified"))?.requestId, requestId);
  assert.equal((await journal.find(identity.deviceId, requestId, "prepared"))?.requestId, requestId);
  await app.exit();
});

test("shutdown owns the update lifecycle until the old Client is confirmed closed", async t => {
  const f = await fixture(t);
  let bridge!: DesktopBridgeApi;
  f.host.registerBridge = value => { bridge = value; return () => {}; };
  let release!: () => void;
  let prompting!: () => void;
  const prompted = new Promise<void>(resolve => { prompting = resolve; });
  f.runtime.drain = async (_timeout, options) => {
    assert.notEqual(options?.force, true);
    prompting(); await new Promise<void>(resolve => { release = resolve; });
  };
  f.runtime.request = async request => ({ status: 200, body: { ok: true, hasRunningSessions: true, method: request.method } });
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const directory = await createUpdatePackage(f.dataDir);
  const pending = app.applyRelease(directory);
  await prompted;
  await assert.rejects(() => app.applyRelease(directory), /DESKTOP_OPERATION_IN_PROGRESS/);
  await assert.rejects(() => app.exit(), /DESKTOP_OPERATION_IN_PROGRESS/);
  assert.equal((await bridge.request({ method: "approvals.respond" })).status, 200);
  await assert.rejects(() => bridge.request({ method: "runtime.update.cancel" } as any), /DESKTOP_UPDATE_CONTROL_FORBIDDEN/);
  f.runtime.drain = async () => {};
  release();
  assert.equal((await pending)?.releaseId, "new-release");
  await app.exit();
});

test("unconfirmed Client shutdown prevents switching and retains the original failure", async t => {
  const f = await fixture(t);
  f.runtime.drain = async () => { throw new Error("CLIENT_FORCE_STOP_FAILED"); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const directory = await createUpdatePackage(f.dataDir);
  f.actions.length = 0;
  await assert.rejects(() => app.applyRelease(directory), /CLIENT_FORCE_STOP_FAILED/);
  assert.deepEqual(f.actions, []);
  assert.equal(await readActivePointer(f.dataDir), null);
  f.runtime.drain = async () => {};
  await app.exit();
});

test("cancelling before shutdown preserves the active release without pausing task admission", async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  f.runtime.request = async request => {
    f.actions.push(request.method);
    return { status: 200, body: { ok: true, hasRunningSessions: true } };
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const directory = await createUpdatePackage(f.dataDir);
  controller.abort(new Error("cancel-update"));
  f.actions.length = 0;
  await assert.rejects(() => app.applyRelease(directory, { signal: controller.signal }), /cancel-update/);
  assert.deepEqual(f.actions, []);
  assert.equal(await readActivePointer(f.dataDir), null);
  await app.exit();
});

test("once shutdown has committed, late cancellation completes the version handoff", async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  f.runtime.drain = async () => { controller.abort(new Error("cancel-after-interrupt")); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const directory = await createUpdatePackage(f.dataDir);
  f.actions.length = 0;
  assert.equal((await app.applyRelease(directory, { signal: controller.signal }))?.releaseId, "new-release");
  assert.equal(f.actions.some(action => action.startsWith("runtime.update.")), false);
  assert.equal(await readActivePointer(f.dataDir), "new-release");
  await app.exit();
});

test("update shutdown failure is journaled at its original drain boundary", async t => {
  const f = await fixture(t);
  f.runtime.drain = async () => { throw new Error("CLIENT_FORCE_STOP_FAILED"); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const directory = await createUpdatePackage(f.dataDir);
  f.actions.length = 0;
  await assert.rejects(() => app.applyRelease(directory));
  assert.equal(f.actions.includes("drain"), false);
  assert.equal(await readActivePointer(f.dataDir), null);
  const records = (await fs.readFile(path.join(f.dataDir, "errors.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(records.at(-1).phase, "drain");
  f.runtime.drain = async () => {};
  await app.exit();
});

/** 使用真实归档与本地 HTTP，覆盖下载事实到协调器阶段的单次请求链。 */
test("download retries replay the original received fact and apply keeps the same requestId", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const packageDir = await createUpdatePackage(f.dataDir);
  const archivePath = path.join(f.dataDir, "archive.tar.gz");
  await tar.c({ cwd: packageDir, file: archivePath, gzip: true, portable: true }, ["web", "client"]);
  const archive = await fs.readFile(archivePath);
  const parsed = JSON.parse(await fs.readFile(path.join(packageDir, "manifest.json"), "utf8"));
  const { signature: _signature, ...payload } = parsed;
  const manifest = signReleaseBundleManifest({ ...payload, archiveSize: archive.length, archiveSha256: crypto.createHash("sha256").update(archive).digest("hex") }, privateKey);
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const receipts: unknown[] = [];
  let downloads = 0;
  let fail = true;
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/api/software/desktop/releases/new-release/switch-authorization") {
      assert.equal(request.headers["x-codeflow-request-id"], requestId);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, authorized: true, deviceId: identity.deviceId, requestId,
        releaseId: manifest.releaseId, archiveSha256: manifest.archiveSha256 }));
      return;
    }
    if (request.method === "GET" && request.url === "/api/software/desktop/release") {
      assert.equal(request.headers["x-codeflow-request-id"], requestId);
      response.setHeader("content-type", "application/json");
      response.end(manifestBytes);
      return;
    }
    if (request.method === "GET") {
      assert.equal(request.url, "/api/software/desktop/releases/new-release/archive");
      downloads += 1;
      response.writeHead(200, { etag: `"${manifest.archiveSha256}"`, "content-length": archive.length });
      response.end(archive);
      return;
    }
    if (request.url === "/api/software/desktop/devices/register") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const receipt = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal((await createUpdateReceiptJournal(f.dataDir).pending(identity.deviceId)).some(value => value.payloadSha256 === receipt.payloadSha256), true);
    receipts.push(receipt);
    response.setHeader("content-type", "application/json");
    if (fail) { response.writeHead(503); response.end(JSON.stringify({ ok: false, code: "DESKTOP_UPDATE_UNAVAILABLE" })); return; }
    response.end(JSON.stringify({ ok: true, deviceId: receipt.deviceId, requestId: receipt.requestId, releaseId: receipt.releaseId,
      archiveSha256: receipt.archiveSha256, stage: receipt.stage, at: receipt.at, payloadSha256: receipt.payloadSha256 }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host,
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
  await app.start();
  const requestId = crypto.randomUUID();
  const options = { requestId };
  await app.downloadAvailableReleaseBundle(options);
  await assert.rejects(() => app.flushReceipts());
  const pending = await createUpdateReceiptJournal(f.dataDir).pending(identity.deviceId);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.stage, "received");
  assert.deepEqual(app.updateReceiptFailure, { errorCode: "DESKTOP_UPDATE_UNAVAILABLE", requestId });
  assert.equal(await readActivePointer(f.dataDir), null);
  assert.equal(f.actions.includes("drain"), false);
  fail = false;
  const result = await app.downloadAvailableReleaseBundle(options);
  await app.flushReceipts();
  assert.equal(downloads, 1);
  assert.deepEqual(receipts, [pending[0], pending[0]]);
  await app.downloadAvailableReleaseBundle(options);
  assert.equal(downloads, 1);
  assert.equal(receipts.length, 2);
  assert.equal(app.updateReceiptFailure, null);
  await app.applyRelease(result.directory, { requestId: result.requestId });
  await app.flushReceipts();
  assert.deepEqual(receipts.slice(1).map((value: any) => value.stage), ["received", "verified", "prepared", "switched", "healthy"]);
  assert.equal(receipts.every((value: any) => value.requestId === requestId), true);
  assert.deepEqual(await createUpdateReceiptJournal(f.dataDir).pending(identity.deviceId), []);
  await app.exit();
});

test("a schema-changing update preserves the current Client and Web", async (t) => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const packageDir = await createUpdatePackage(f.dataDir, 89);
  f.actions.length = 0;
  await assert.rejects(() => app.applyRelease(packageDir), /DESKTOP_DB_SCHEMA_UPDATE_UNSUPPORTED/);
  assert.deepEqual(f.actions, []);
  assert.equal(await readActivePointer(f.dataDir), null);
  await app.exit();
});

test("Server discovery owns the lifecycle and invalid manifest failure leaves Client and disk untouched", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  let discoveryStarted!: () => void;
  const started = new Promise<void>(resolve => { discoveryStarted = resolve; });
  let finishDiscovery!: () => void;
  const finish = new Promise<void>(resolve => { finishDiscovery = resolve; });
  let archiveRequests = 0;
  const server = http.createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url?.endsWith("/devices/register")) {
      response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
    } else if (request.url === "/api/software/desktop/release") {
      discoveryStarted();
      await finish;
      response.end("PRIVATE_INVALID_MANIFEST");
    } else { archiveRequests += 1; response.writeHead(500); response.end("{}"); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host,
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
  await app.start();
  const requestId = crypto.randomUUID();
  const pending = app.downloadAvailableReleaseBundle({ requestId });
  await started;
  await assert.rejects(() => app.flushReceipts(), /DESKTOP_OPERATION_IN_PROGRESS/);
  finishDiscovery();
  await assert.rejects(() => pending, error => {
    assert.equal((error as any).code, "DESKTOP_RELEASE_MANIFEST_INVALID");
    assert.equal((error as any).requestId, requestId);
    assert.equal((error as Error).message.includes("PRIVATE_"), false);
    return true;
  });
  assert.equal(archiveRequests, 0);
  assert.equal((await fs.readdir(f.dataDir)).includes(".staging"), false);
  assert.equal(f.actions.includes("drain"), false);
  const failures = createUpdateFailureJournal(f.dataDir).pending(identity.deviceId);
  assert.equal(failures.length, 1);
  assert.equal(failures[0]!.requestId, requestId);
  assert.equal(failures[0]!.phase, "discovery");
  assert.equal(failures[0]!.releaseId, "unknown");
  assert.equal(failures[0]!.rootCause.code, "DESKTOP_RELEASE_MANIFEST_INVALID");
  assert.equal(JSON.stringify(failures).includes("PRIVATE_"), false);
  const originalSync = fsSync.fsyncSync;
  let syncCalls = 0;
  const failedSync = t.mock.method(fsSync, "fsyncSync", (...args: Parameters<typeof fsSync.fsyncSync>) => {
    if (++syncCalls === 1) throw Object.assign(new Error("PRIVATE_IO_WRITE_FAILURE"), { code: "EIO" });
    return originalSync(...args);
  });
  await assert.rejects(() => app.downloadAvailableReleaseBundle({ requestId }), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal((error as any).requestId, requestId);
    assert.equal((error.errors[0] as any).code, "DESKTOP_RELEASE_MANIFEST_INVALID");
    assert.equal((error.errors[1] as any).code, "EIO");
    return true;
  });
  failedSync.mock.restore();
  assert.deepEqual(createUpdateFailureJournal(f.dataDir).pending(identity.deviceId), failures);
  await app.exit();
});

test("Server discovery cannot download an untrusted or expired manifest", async t => {
  for (const kind of ["untrusted", "expired"]) await t.test(kind, async subtest => {
    const f = await fixture(subtest);
    const identity = await loadOrCreateDeviceIdentity(f.dataDir);
    const directory = await createUpdatePackage(f.dataDir);
    let manifest = JSON.parse(await fs.readFile(path.join(directory, "manifest.json"), "utf8"));
    const { signature: _signature, ...payload } = manifest;
    if (kind === "untrusted") manifest = signReleaseBundleManifest({ ...payload, keyId: "unknown-key" }, privateKey);
    else manifest = signReleaseBundleManifest({ ...payload, expiresAt: "2026-10-24T12:00:00.000Z" }, privateKey);
    let archiveRequests = 0;
    const server = http.createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.endsWith("/devices/register")) response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
      else if (request.url === "/api/software/desktop/release") response.end(JSON.stringify(manifest));
      else { archiveRequests += 1; response.writeHead(500); response.end("{}"); }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    subtest.after(() => server.close());
    const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host,
      configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
    await app.start();
    await assert.rejects(() => app.downloadAvailableReleaseBundle(), { code: kind === "untrusted" ? "DESKTOP_RELEASE_UNTRUSTED_KEY" : "DESKTOP_RELEASE_EXPIRED" });
    assert.equal(archiveRequests, 0);
    assert.equal((await fs.readdir(f.dataDir)).includes(".staging"), false);
    assert.equal(f.actions.includes("drain"), false);
    const failures = createUpdateFailureJournal(f.dataDir).pending(identity.deviceId);
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.phase, "download");
    assert.equal(failures[0]!.errorCode, "DESKTOP_RELEASE_FAILED");
    assert.equal(failures[0]!.releaseId, manifest.releaseId);
    assert.equal(failures[0]!.recovery, "not_needed");
    assert.equal(failures[0]!.rootCause.code, kind === "untrusted" ? "DESKTOP_RELEASE_UNTRUSTED_KEY" : "DESKTOP_RELEASE_EXPIRED");
    await app.exit();
  });
});

test("Server discovery body interruption retains its requestId and releases the lifecycle", async t => {
  const f = await fixture(t);
  const identity = await loadOrCreateDeviceIdentity(f.dataDir);
  const server = http.createServer((request, response) => {
    if (request.url?.endsWith("/devices/register")) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, deviceId: identity.deviceId, publicKeySha256: desktopDevicePublicKeySha256(identity.publicKeyBase64) }));
    } else {
      response.writeHead(200, { "content-type": "application/json", "content-length": 1000 });
      response.write("{\"PRIVATE_PARTIAL_MANIFEST\":");
      setTimeout(() => response.destroy(), 100);
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host,
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
  await app.start();
  const requestId = crypto.randomUUID();
  await assert.rejects(() => app.downloadAvailableReleaseBundle({ requestId }), error => {
    assert.equal((error as any).requestId, requestId);
    assert.equal((error as Error).message.includes("PRIVATE_"), false);
    return true;
  });
  assert.equal(f.actions.includes("drain"), false);
  await app.exit();
});

test("Server discovery rejects an invalid receipt requestId before any HTTP or disk side effect", async t => {
  const f = await fixture(t);
  let requests = 0;
  const server = http.createServer((_request, response) => {
    requests += 1;
    response.setHeader("content-type", "application/json");
    response.end("{}");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host,
    configuredServerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, createRuntime: () => f.runtime });
  await app.start();
  await assert.rejects(() => app.downloadAvailableReleaseBundle({ requestId: "not-a-receipt-uuid" }), { code: "DESKTOP_UPDATE_RECEIPT_INVALID" });
  assert.equal(requests, 0);
  assert.equal((await fs.readdir(f.dataDir)).includes(".staging"), false);
  await app.exit();
});

test("new Client health failure restores the installation without loading the new Web", async (t) => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host,
    createRuntime: (entry, expectedRelease) => {
      if (!expectedRelease || expectedRelease.clientVersion === "1.0.0") return f.runtime;
      assert.equal(expectedRelease.clientVersion, "2.2.0");
      const child = Object.assign(new EventEmitter(), {
        send: (_message: unknown, callback: (error: Error | null) => void) => {
          callback(null);
          queueMicrotask(() => { child.emit("exit", 0, null); child.emit("close", 0, null); });
          return true;
        },
      });
      return createClientRuntime({ entry, dataDir: f.dataDir, expectedRelease, spawn: (_file, _args, options) => {
        queueMicrotask(() => {
          child.emit("spawn");
          child.emit("message", { t: "desktop.ready", requestId: options.env.CODEFLOWAI_DESKTOP_REQUEST_ID,
            health: { protocolVersion: 1, clientVersion: "1.9.0", dbSchemaVersion: 88, database: "ready" } });
        });
        return child;
      } });
    },
  });
  await app.start();
  const packageDir = await createUpdatePackage(f.dataDir);
  f.actions.length = 0;
  await assert.rejects(() => app.applyRelease(packageDir), /CLIENT_HEALTH_VERSION_MISMATCH/);
  assert.equal(f.actions.filter((action) => action === "load-web").length, 1, "only the restored installation is loaded");
  assert.equal(await readActivePointer(f.dataDir), null);
  await app.exit();
});

test("healthy receipt failure updates failure context to the activated release", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host,
    reportReceipt: async receipt => { if (receipt.stage === "healthy") throw new Error("receipt offline"); }, createRuntime: () => f.runtime });
  await app.start();
  const firstPackage = await createUpdatePackage(f.dataDir);
  await app.applyRelease(firstPackage);
  const secondPackage = await createUpdatePackage(f.dataDir, 89, "next-release");
  await assert.rejects(() => app.applyRelease(secondPackage), /DESKTOP_DB_SCHEMA_UPDATE_UNSUPPORTED/);
  const records = (await fs.readFile(path.join(f.dataDir, "errors.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  const latest = records.at(-1)!;
  assert.equal(latest.currentReleaseId, "new-release");
  assert.equal(latest.webVersion, "2.1.0");
  assert.equal(latest.clientVersion, "2.2.0");
  await app.exit();
});

test("cold startup passes the verified active manifest to Client health validation", async (t) => {
  const f = await fixture(t);
  await loadOrCreateDeviceIdentity(f.dataDir);
  const packageDir = await createUpdatePackage(f.dataDir);
  await fs.mkdir(path.join(f.dataDir, "releases"));
  await fs.rename(packageDir, path.join(f.dataDir, "releases", "new-release"));
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "new-release" }), "utf8");
  let checked = false;
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host,
    createRuntime: (_entry, expectedRelease) => {
      if (expectedRelease) {
        assert.equal(expectedRelease.releaseId, "new-release");
        assert.equal(expectedRelease.clientVersion, "2.2.0");
        assert.equal(expectedRelease.dbSchemaVersion, 88);
        checked = true;
      }
      return f.runtime;
    },
  });
  await app.start();
  assert.equal(checked, true);
  await app.exit();
});

test("missing trust leaves installation usable but refuses updates and an existing active release", async t => {
  const f = await fixture(t);
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await app.start();
  const packageDir = await createUpdatePackage(f.dataDir);
  f.actions.length = 0;
  await assert.rejects(() => app.applyRelease(packageDir), /UNTRUSTED_KEY/);
  assert.equal(f.actions.length, 0);
  await app.exit();
  await fs.mkdir(path.join(f.dataDir, "releases"));
  await fs.rename(packageDir, path.join(f.dataDir, "releases", "new-release"));
  await fs.writeFile(path.join(f.dataDir, "active-release.json"), JSON.stringify({ releaseId: "new-release" }), "utf8");
  f.actions.length = 0;
  const restart = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await assert.rejects(() => restart.start(), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, "DESKTOP_RELEASE_RECOVERY_UNAVAILABLE");
    assert.match(error.errors[0].message, /DESKTOP_RELEASE_UNTRUSTED_KEY/u);
    assert.equal(error.errors[1].code, "DESKTOP_RELEASE_BASELINE_MISSING");
    return true;
  });
  assert.equal(f.actions.includes("start"), false);
  assert.equal(f.actions.includes("load-web"), false);
  assert.equal(await readActivePointer(f.dataDir), "new-release");
});

test("a startup cleanup failure keeps an explicit owner and remains retryable", async (t) => {
  const f = await fixture(t);
  f.host.loadWeb = async () => { throw new Error("web failed"); };
  f.runtime.drain = async () => { throw new Error("cleanup failed"); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await assert.rejects(() => app.start(), DesktopStartupCleanupError);
  assert.equal(f.actions.includes("window-destroy"), false);
  f.runtime.drain = async () => { f.actions.push("drain"); };
  await app.exit();
  assert.equal(f.actions.at(-1), "quit");
});

test("a failure before Client readiness retains a tray exit action", async (t) => {
  const f = await fixture(t);
  let trayExit: (() => Promise<void>) | undefined;
  f.host.createTray = (_open, exit) => { trayExit = exit; return { destroy: () => {} }; };
  f.runtime.waitReady = async () => { throw new Error("initialization failed"); };
  f.runtime.drain = async () => { throw new Error("cleanup timed out"); };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, host: f.host, createRuntime: () => f.runtime });
  await assert.rejects(() => app.start(), DesktopStartupCleanupError);
  assert.ok(trayExit, "the user must retain a way to exit after the error dialog closes");
  f.runtime.drain = async () => {};
  await trayExit();
  assert.equal(f.actions.at(-1), "quit");
});

test("application reconnects events to the replacement runtime and clears subscriptions on exit", async (t) => {
  const f = await fixture(t);
  let bridge!: DesktopBridgeApi;
  f.host.registerBridge = (value) => { bridge = value; return () => {}; };
  const nextListeners = new Set<(event: DesktopEvent) => void>();
  const nextRuntime: ClientRuntime = { ...f.runtime,
    onEvent: (listener) => { nextListeners.add(listener); return () => { nextListeners.delete(listener); }; },
  };
  const app = createDesktopApplication({ dataDir: f.dataDir, initialReleaseDir: f.dataDir, trustedReleaseKeys, host: f.host,
    createRuntime: (_entry, expected) => expected?.clientVersion === "2.2.0" ? nextRuntime : f.runtime });
  await app.start();
  const received: DesktopEvent[] = [];
  const remove = bridge.onEvent!((event) => received.push(event));
  const event: DesktopEvent = { t: "conversation.event", event: { schema: 1, seq: 9, ts: 1000, workspaceId: "client:workspace" as any,
    threadId: "thread-1" as any, engine: "codex", type: "thread.started", payload: {} } };
  assert.equal(f.eventListeners.size, 1);
  for (const listener of f.eventListeners) listener(event);
  assert.deepEqual(received, [event]);
  await app.applyRelease(await createUpdatePackage(f.dataDir));
  assert.equal(f.eventListeners.size, 0);
  assert.equal(nextListeners.size, 1);
  for (const listener of nextListeners) listener(event);
  assert.equal(received.length, 2);
  remove();
  for (const listener of nextListeners) listener(event);
  assert.equal(received.length, 2);
  await app.exit();
  assert.equal(nextListeners.size, 0);
});
