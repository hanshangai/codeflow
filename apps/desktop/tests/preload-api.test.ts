import test from "node:test";
import assert from "node:assert/strict";
import type { DesktopUpdateDiagnostics } from "@codeflowai/shared";

import { EventEmitter } from "node:events";
import { createDesktopBridge, subscribeDesktopEvents, subscribeFixedChannel } from "../src/preload.js";

test("bridge exposes only explicit desktop operations", async () => {
  const bridge = createDesktopBridge({
    getState: () => ({ status: "ready", requestId: null, releaseId: "local", errorCode: null }),
    openWindow: () => {},
    exit: async () => {},
    request: async (request) => ({ status: 200, body: { method: request.method } }),
    onEvent: () => () => {},
  });
  assert.deepEqual(Object.keys(bridge).sort(), ["exit", "getState", "onEvent", "openWindow", "request"]);
  assert.deepEqual(await bridge.getState(), { status: "ready", requestId: null, releaseId: "local", errorCode: null });
  assert.deepEqual(await bridge.request({ method: "workspaces.list" }), { status: 200, body: { method: "workspaces.list" } });
});

test("update capabilities remain optional and discard arguments, mutable references and action results", async () => {
  const snapshot = { deviceId: "current", operation: "idle", updateCheckFailure: { requestId: "update-1", rootCause: { code: "EIO" } } };
  const deps = { getState: () => ({ status: "ready" as const, requestId: null, releaseId: "local", errorCode: null }),
    openWindow() {}, exit() {}, request: async () => ({ status: 200, body: {} }), onEvent: () => () => {},
    async getUpdateState(...args: unknown[]) { assert.equal(args.length, 0); return snapshot; },
    async getUpdateDetails(...args: unknown[]) { assert.equal(args.length, 0); return snapshot; },
    async checkForUpdates(...args: unknown[]) { assert.equal(args.length, 0); return { releaseDir: "PRIVATE_PATH" }; } };
  const bridge = createDesktopBridge(deps as never) as unknown as Record<string, (...args: unknown[]) => Promise<any>>;
  assert.equal(typeof bridge.getUpdateState, "function"); assert.equal(typeof bridge.checkForUpdates, "function");
  assert.equal(typeof bridge.getUpdateDetails, "function");
  const state = await bridge.getUpdateState!({ deviceId: "other" });
  state.updateCheckFailure.rootCause.code = "MUTATED";
  assert.equal(snapshot.updateCheckFailure.rootCause.code, "EIO");
  const details = await bridge.getUpdateDetails!({ deviceId: "other", force: true });
  details.updateCheckFailure.rootCause.code = "MUTATED_DETAILS";
  assert.equal(snapshot.updateCheckFailure.rootCause.code, "EIO");
  assert.equal(await bridge.checkForUpdates!({ force: true, path: "PRIVATE_PATH" }), undefined);
});

test("old Web receives legacy update fields and new Web can opt into joint details", async () => {
  const resource = { releaseId: "next", version: "2026.12.03.02", webVersion: "2026.12.03.02", clientVersion: "2026.12.03.02" };
  const details = { combined: { result: "prepared", shellVersion: "1.40", resource },
    bundle: { result: "unknown", target: null }, shell: { result: "unknown", target: null } };
  const notice = { releaseId: "next", version: "1.40.1203.2", currentVersion: "1.39.1203", shellOnly: false, combinedInstaller: true };
  const bridge = createDesktopBridge({ combinedUpdateProtocol: true, getUpdateDetails: async () => details, getUpdateNotice: async () => notice } as never);
  const legacy = await bridge.getUpdateDetails!();
  assert.equal("combined" in legacy, false);
  assert.equal(legacy.bundle.result, "prepared");
  assert.deepEqual(legacy.bundle.target, resource);
  assert.deepEqual(await bridge.getUpdateDetails!("combined-v1"), details);
  assert.equal((await bridge.getUpdateNotice!())?.combinedInstaller, undefined);
  assert.deepEqual(await bridge.getUpdateNotice!("combined-v1"), notice);
});

test("directory capability preserves selection, cancellation and rejection without exposing arbitrary IPC", async () => {
  let result: string | null = "C:\\chosen";
  let failure: Error | undefined;
  const bridge = createDesktopBridge({
    getState: () => ({ status: "ready", requestId: null, releaseId: "local", errorCode: null }),
    openWindow() {}, exit() {}, request: async () => ({ status: 200, body: {} }), onEvent: () => () => {},
    selectDirectory: async (initialPath?: string) => {
      assert.equal(initialPath, "C:\\project");
      if (failure) throw failure;
      return result;
    },
  });
  const pick = bridge.selectDirectory;
  assert.equal(typeof pick, "function");
  assert.equal(await pick!("C:\\project"), "C:\\chosen");
  result = null;
  assert.equal(await pick!("C:\\project"), null);
  failure = new Error("NATIVE_DIALOG_FAILED");
  await assert.rejects(pick!("C:\\project"), error => error === failure);
  assert.equal("ipcRenderer" in bridge, false);
});

test("local directory capability forwards workspace input and preserves rejection", async () => {
  const received: unknown[] = [];
  let failure: Error | undefined;
  const base = { getState: () => ({ status: "ready" as const, requestId: null, releaseId: "local", errorCode: null }),
    openWindow() {}, exit() {}, request: async () => ({ status: 200, body: {} }), onEvent: () => () => {} };
  assert.equal("openLocalDirectory" in createDesktopBridge(base), false);
  const bridge = createDesktopBridge({
    ...base,
    openLocalDirectory: async (input) => {
      received.push(input);
      if (failure) throw failure;
    },
  });
  const open = bridge.openLocalDirectory;
  assert.equal(typeof open, "function");
  await open!({ workspaceId: "local-data:ws", path: "docs/file.txt" });
  assert.deepEqual(received, [{ workspaceId: "local-data:ws", path: "docs/file.txt" }]);
  failure = new Error("DESKTOP_LOCAL_DIRECTORY_UNAVAILABLE");
  await assert.rejects(open!({ workspaceId: "local-data:ws", path: "missing" }), error => error === failure);
  assert.equal("ipcRenderer" in bridge, false);
});

for (const cause of [false, null, undefined, 0, "", new Error("original")]) test(`update capabilities retain rejection ${String(cause)}`, async () => {
  const bridge = createDesktopBridge({ getState: () => ({ status: "ready", requestId: null, releaseId: "local", errorCode: null }),
    openWindow() {}, exit() {}, request: async () => ({ status: 200, body: {} }), onEvent: () => () => {},
    getUpdateState: async () => { throw cause; }, getUpdateDetails: async () => { throw cause; }, checkForUpdates: async () => { throw cause; } } as never) as unknown as Record<string, () => Promise<unknown>>;
  assert.equal(typeof bridge.getUpdateState, "function"); assert.equal(typeof bridge.checkForUpdates, "function");
  await assert.rejects(bridge.getUpdateState!(), error => error === cause);
  await assert.rejects(bridge.getUpdateDetails!(), error => error === cause);
  await assert.rejects(bridge.checkForUpdates!(), error => error === cause);
});

test("diagnostics capability provides a deep snapshot and preserves falsy rejection", async () => {
  const snapshot: DesktopUpdateDiagnostics = { deviceId: "868683b1-e79b-4509-9ca1-97b7786e5344", failures: [{ reported: false, record: {
    schemaVersion: 1, kind: "failure", deviceId: "868683b1-e79b-4509-9ca1-97b7786e5344", errorId: "232634a4-66f8-4b07-9c5f-956c706a7a29",
    at: "2026-11-02T00:00:00.000Z", requestId: "update-1", errorCode: "DESKTOP_RELEASE_FAILED", releaseId: "next",
    shellVersion: "1.0.0", currentReleaseId: "installation", webVersion: "1.0.0", clientVersion: "1.0.0", phase: "verify", recovery: "not_needed",
    rootCause: { name: "Error", code: "EIO", causes: [{ name: "Error", code: "EACCES" }] }, rollbackError: null, payloadSha256: "a".repeat(64),
  } }] };
  let failure: { cause: unknown } | undefined;
  const deps = {
    getState: () => ({ status: "ready" as const, requestId: null, releaseId: "local", errorCode: null }),
    openWindow() {}, exit() {}, request: async () => ({ status: 200, body: {} }), onEvent: () => () => {},
    getUpdateDiagnostics: async () => { if (failure) throw failure.cause; return snapshot; },
  };
  const bridge = createDesktopBridge(deps);
  const get = (bridge as { getUpdateDiagnostics?: () => Promise<DesktopUpdateDiagnostics> }).getUpdateDiagnostics;
  assert.equal(typeof get, "function", "preload must expose diagnostics only when provided");
  const result = await get!();
  result.failures[0]!.record.rootCause.causes![0]!.code = "MUTATED";
  assert.equal(snapshot.failures[0]!.record.rootCause.causes![0]!.code, "EACCES");
  failure = { cause: false };
  await assert.rejects(get!(), error => error === false);
});

test("bridge exposes window controls only when the shell provides them", async () => {
  const calls: string[] = [];
  const bridge = createDesktopBridge({
    getState: () => ({ status: "ready", requestId: null, releaseId: "local", errorCode: null }),
    openWindow: () => {}, exit: async () => {},
    request: async () => ({ status: 200, body: {} }), onEvent: () => () => {},
    windowControls: {
      minimize: async () => { calls.push("minimize"); },
      toggleMaximize: async () => { calls.push("toggle"); return { maximized: true }; },
      close: async () => { calls.push("close"); },
      getState: async () => { calls.push("get"); return { maximized: false }; },
      onStateChange: (listener) => { listener({ maximized: true }); return () => { calls.push("dispose"); }; },
    },
  });
  assert.deepEqual(Object.keys(bridge).sort(), ["exit", "getState", "onEvent", "openWindow", "request", "windowControls"]);
  assert.deepEqual(await bridge.windowControls!.getState(), { maximized: false });
  await bridge.windowControls!.minimize();
  assert.deepEqual(await bridge.windowControls!.toggleMaximize(), { maximized: true });
  await bridge.windowControls!.close();
  const dispose = bridge.windowControls!.onStateChange(() => { calls.push("state"); });
  dispose();
  assert.deepEqual(calls, ["get", "minimize", "toggle", "close", "state", "dispose"]);
});

test("preload event subscription exposes only payload on the fixed channel and removes its own listener", () => {
  const ipc = new EventEmitter();
  const received: unknown[][] = [];
  const event = { t: "conversation.event", event: { seq: 9 } };
  const bridge = createDesktopBridge({
    getState: () => ({ status: "ready", requestId: null, releaseId: "local", errorCode: null }),
    request: async () => ({ status: 200, body: {} }), openWindow: () => {}, exit: () => {},
    onEvent: (listener) => subscribeDesktopEvents(ipc, listener),
  });
  const remove = bridge.onEvent!((...args) => { received.push(args); });
  assert.equal(ipc.listenerCount("desktop:event"), 1);
  ipc.emit("arbitrary:channel", { sender: "raw" }, event);
  ipc.emit("desktop:event", { sender: "raw", reply: () => assert.fail("raw IPC exposed") }, event);
  assert.deepEqual(received, [[event]]);
  remove();
  remove();
  assert.equal(ipc.listenerCount("desktop:event"), 0);
  ipc.emit("desktop:event", {}, event);
  assert.deepEqual(received, [[event]]);
});

test("fixed channel subscription strips the event argument and removes the same listener", () => {
  const ipc = new EventEmitter();
  const received: { maximized: boolean }[] = [];
  const remove = subscribeFixedChannel(ipc, "desktop:window-state", state => { received.push(state); });
  ipc.emit("other:channel", {}, { maximized: false });
  ipc.emit("desktop:window-state", { sender: "raw" }, { maximized: true });
  assert.deepEqual(received, [{ maximized: true }]);
  remove();
  remove();
  assert.equal(ipc.listenerCount("desktop:window-state"), 0);
  ipc.emit("desktop:window-state", {}, { maximized: false });
  assert.deepEqual(received, [{ maximized: true }]);
});

test("macOS 安装包下载能力仅在宿主提供时暴露", async () => {
  let downloads = 0;
  const base = { getState: () => ({ status: "ready" as const, requestId: null, releaseId: "local", errorCode: null }),
    openWindow() {}, exit() {}, request: async () => ({ status: 200, body: {} }), onEvent: () => () => {} };
  const without = createDesktopBridge(base);
  assert.equal("downloadMacInstaller" in without, false);
  const bridge = createDesktopBridge({ ...base, downloadMacInstaller: async () => { downloads += 1; } });
  assert.equal(typeof bridge.downloadMacInstaller, "function");
  await bridge.downloadMacInstaller!();
  assert.equal(downloads, 1);
});

test("待办系统通知能力按宿主提供的方法暴露，并可取走点击", async () => {
  const shownInputs: unknown[] = [];
  const clicks: unknown[] = [];
  const acknowledged: string[] = [];
  let taken: unknown = null;
  const base = { getState: () => ({ status: "ready" as const, requestId: null, releaseId: "local", errorCode: null }),
    openWindow() {}, exit() {}, request: async () => ({ status: 200, body: {} }), onEvent: () => () => {} };
  const without = createDesktopBridge(base);
  assert.equal("showReminderNotification" in without, false);
  const bridge = createDesktopBridge({
    ...base,
    showReminderNotification: async (input) => { shownInputs.push(input); return { shown: true, notificationId: "n-1" }; },
    onReminderNotificationClick: (listener) => { clicks.push(listener); return () => {}; },
    takeReminderNotificationClick: async () => taken as never,
    acknowledgeReminderNotificationClick: async (notificationId) => { acknowledged.push(notificationId); },
  });
  const input = { kind: "item" as const, reminderId: "thread:demo:receipt:turn-1", title: "T", body: "B" };
  assert.deepEqual(await bridge.showReminderNotification!(input), { shown: true, notificationId: "n-1" });
  assert.deepEqual(shownInputs, [input]);
  const listener = () => {};
  bridge.onReminderNotificationClick!(listener);
  assert.deepEqual(clicks, [listener]);
  taken = { notificationId: "n-1", kind: "item", reminderId: input.reminderId };
  assert.deepEqual(await bridge.takeReminderNotificationClick!(), taken);
  await bridge.acknowledgeReminderNotificationClick!("n-1");
  assert.deepEqual(acknowledged, ["n-1"]);
});
