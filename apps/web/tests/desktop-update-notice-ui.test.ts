import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import * as vue from "vue";
import * as shared from "@codeflowai/shared";

const { parse, compileScript } = createRequire(import.meta.url)("vue/compiler-sfc") as typeof import("vue/compiler-sfc");

/** 执行真实 SFC setup，替换宿主与生命周期，验证提醒动作传参。 */
function setupComponent(t: test.TestContext, imports: Record<string, unknown>) {
  const file = new URL("../src/features/settings/components/desktop-update-notice-modal.vue", import.meta.url);
  const script = compileScript(parse(readFileSync(file, "utf8")).descriptor, { id: "update-notice-ui" }).content;
  const compiled = ts.transpileModule(script, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const unmount: Array<() => void> = [];
  const module = { exports: {} as { default: { setup: (props: object, context: object) => Record<string, any> } } };
  new Function("require", "module", "exports", compiled)((id: string) => {
    if (id === "vue") return { ...vue, onMounted() {}, onBeforeUnmount: (callback: () => void) => unmount.push(callback) };
    if (id === "@codeflowai/shared") return shared;
    if (id in imports) return imports[id];
    throw new Error(`unexpected component import: ${id}`);
  }, module, module.exports);
  const scope = vue.effectScope();
  const bindings = scope.run(() => module.exports.default.setup({}, { expose() {} }))!;
  t.after(() => { unmount.forEach(callback => callback()); scope.stop(); });
  return bindings;
}

/** 只替换宿主动作，组件继续通过共享错误映射显示真实失败。 */
function fixture(t: test.TestContext, restartFailure?: Error) {
  const active = vue.ref<shared.DesktopUpdateNotice | null>(null);
  const dismissals: string[] = [];
  const toastErrors: unknown[] = [];
  const tracked: Array<{ event: string; data?: Record<string, unknown> }> = [];
  let downloadPages = 0;
  let restart = async () => { if (restartFailure) throw restartFailure; };
  const bindings = setupComponent(t, {
    "ant-design-vue": { message: { error: (value: unknown) => toastErrors.push(value), loading: () => {}, success: () => {} } },
    "../../../services/desktop": {
      DesktopUpdateServiceError: class DesktopUpdateServiceError extends Error {
        constructor(readonly code: string) { super(code); }
      },
      getDesktopUpdateCapabilities: () => ({ state: true, check: true, diagnostics: true, details: true, restart: true, notice: true }),
      getDesktopUpdateNotice: async () => null,
      dismissDesktopUpdateNotice: async (action: string) => { dismissals.push(action); },
      subscribeDesktopUpdateNotice: () => () => {},
      reportDesktopUpdateError: async () => {},
      restartDesktopForUpdate: async () => restart(),
    },
    "../../desktop/desktopDownloadEntry": { openDesktopDownloadPage: () => { downloadPages += 1; } },
    "../../../analytics/analytics": { trackProductEvent: (event: string, data?: Record<string, unknown>) => { tracked.push({ event, data }); } },
    "../desktopUpdateNoticeState": {
      activeDesktopUpdateNotice: active,
      showDesktopUpdateNotice: (notice: shared.DesktopUpdateNotice) => { active.value = notice; },
      hideDesktopUpdateNotice: () => { active.value = null; },
    },
  });
  return { bindings, active, dismissals, toastErrors, tracked, downloadPages: () => downloadPages,
    setRestart: (handler: () => Promise<void>) => { restart = handler; } };
}

const notice: shared.DesktopUpdateNotice = { releaseId: "release-1", version: "2026.11.13.05", currentVersion: "2026.11.13.04", shellOnly: false };

test("升级提醒停止超时保留弹窗并提示手工关闭会话", async t => {
  const f = fixture(t, new Error("Error invoking remote method 'desktop:restartForUpdate': Error: DESKTOP_UPDATE_SESSION_STOP_FAILED"));
  f.bindings.applyNotice(notice);
  await f.bindings.updateNow();
  assert.equal(f.bindings.open.value, true);
  assert.deepEqual(f.toastErrors, ["升级准备未完成或等待超时，请手工关闭仍在运行的会话后重试。"]);
});

test("联合安装器请求开始时保留提醒弹框并显示退出中，失败后恢复操作", async t => {
  const f = fixture(t);
  let reject!: (cause: Error) => void;
  f.setRestart(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
  f.bindings.applyNotice({ ...notice, combinedInstaller: true });
  const pending = f.bindings.updateNow();
  assert.equal(f.bindings.open.value, true);
  assert.equal(f.bindings.restarting.value, true);
  reject(new Error("DESKTOP_UPDATE_SESSION_STOP_FAILED"));
  await pending;
  assert.equal(f.bindings.open.value, true);
  assert.equal(f.bindings.restarting.value, false);
  assert.equal(f.toastErrors.length, 1);
});

test("退出等待过久允许关闭提醒弹框，迟到失败仍重新提示", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  let reject!: (cause: Error) => void;
  f.setRestart(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
  f.bindings.applyNotice({ ...notice, combinedInstaller: true });
  const pending = f.bindings.updateNow();
  await f.bindings.close("later");
  assert.equal(f.bindings.open.value, true);
  t.mock.timers.tick(60_000);
  assert.equal(f.bindings.restartDelayed.value, true);
  await f.bindings.close("later");
  assert.equal(f.bindings.open.value, false);
  reject(new Error("INSTALLER_OPEN_FAILED"));
  await pending;
  assert.equal(f.bindings.open.value, true);
  assert.equal(f.bindings.restartDelayed.value, false);
});

test("安装器等待期间到达的新版本提醒不会被旧请求失败覆盖", async t => {
  const f = fixture(t);
  let reject!: (cause: Error) => void;
  f.setRestart(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
  f.bindings.applyNotice({ ...notice, combinedInstaller: true });
  const pending = f.bindings.updateNow();
  f.bindings.applyNotice({ ...notice, releaseId: "release-2", version: "2026.11.13.06", combinedInstaller: true });
  reject(new Error("INSTALLER_OPEN_FAILED"));
  await pending;
  assert.equal(f.active.value?.releaseId, "release-2");
});

for (const code of ["DESKTOP_INSTALLER_VERIFY_FAILED", "DESKTOP_COMBINED_INSTALLER_CHANGED"]) test(`联合安装包失效后收起旧提醒：${code}`, async t => {
  const error = new Error(`Error invoking remote method 'desktop:restartForUpdate': Error: ${code}`);
  const f = fixture(t, error);
  t.mock.method(console, "error", () => {});
  f.bindings.applyNotice({ ...notice, combinedInstaller: true });
  await f.bindings.updateNow();
  assert.equal(f.bindings.open.value, false);
  assert.deepEqual(f.toastErrors, [shared.describeUserFacingError({ code })]);
});

test("提醒展示后稍后关闭按 24 小时节流提交", async t => {
  const f = fixture(t);
  f.bindings.applyNotice(notice);
  assert.equal(f.bindings.open.value, true);
  await f.bindings.close("later");
  assert.deepEqual(f.dismissals, ["later"]);
  assert.equal(f.bindings.open.value, false);
  assert.deepEqual(f.tracked, [
    { event: "update_notice_shown", data: { kind: "resource" } },
    { event: "update_notice_action", data: { action: "later" } },
  ]);
});

test("外部隐藏提醒后新版本到来仍重置本次不再提醒", async t => {
  const f = fixture(t);
  f.bindings.applyNotice(notice);
  f.bindings.suppressSession.value = true;
  f.active.value = null;
  f.bindings.applyNotice({ ...notice, releaseId: "release-2", version: "2026.11.13.06" });
  assert.equal(f.bindings.suppressSession.value, false);
});

test("勾选本次不再提醒后关闭提交 session 动作", async t => {
  const f = fixture(t);
  f.bindings.applyNotice(notice);
  f.bindings.suppressSession.value = true;
  await f.bindings.close("later");
  assert.deepEqual(f.dismissals, ["session"]);
});

test("壳更新直接打开安装包下载页并记录已提醒", async t => {
  const f = fixture(t);
  f.bindings.applyNotice({ ...notice, shellOnly: true });
  f.bindings.downloadInstaller();
  await Promise.resolve();
  assert.equal(f.downloadPages(), 1);
  assert.deepEqual(f.dismissals, ["later"]);
});

test("壳更新勾选本次不再提醒后下载安装包仍提交 session", async t => {
  const f = fixture(t);
  f.bindings.applyNotice({ ...notice, shellOnly: true });
  f.bindings.suppressSession.value = true;
  f.bindings.downloadInstaller();
  await Promise.resolve();
  assert.equal(f.downloadPages(), 1);
  assert.deepEqual(f.dismissals, ["session"]);
});

test("关闭动作失败显式提示且不重新打开提醒", async t => {
  const active = vue.ref<shared.DesktopUpdateNotice | null>(null);
  const toastErrors: unknown[] = [];
  const bindings = setupComponent(t, {
    "ant-design-vue": { message: { error: (value: unknown) => toastErrors.push(value) } },
    "../../../services/desktop": {
      DesktopUpdateServiceError: class DesktopUpdateServiceError extends Error {
        constructor(readonly code: string) { super(code); }
      },
      getDesktopUpdateCapabilities: () => ({ state: true, check: true, diagnostics: true, details: true, restart: true, notice: true }),
      getDesktopUpdateNotice: async () => null,
      dismissDesktopUpdateNotice: async () => { throw new Error("dismiss failed"); },
      subscribeDesktopUpdateNotice: () => () => {},
      reportDesktopUpdateError: async () => {},
      restartDesktopForUpdate: async () => {},
    },
    "../../desktop/desktopDownloadEntry": { openDesktopDownloadPage: () => {} },
    "../../../analytics/analytics": { trackProductEvent: () => {} },
    "../desktopUpdateNoticeState": {
      activeDesktopUpdateNotice: active,
      showDesktopUpdateNotice: (value: shared.DesktopUpdateNotice) => { active.value = value; },
      hideDesktopUpdateNotice: () => { active.value = null; },
    },
  });
  bindings.applyNotice(notice);
  const logs: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args); });
  await bindings.close("later");
  assert.equal(bindings.open.value, false);
  assert.equal(toastErrors.length, 1);
  assert.equal((logs[0]?.[1] as { releaseId?: string } | undefined)?.releaseId, "release-1");
});

test("壳提供下载能力时直接下载并打开安装包，不再跳转下载页", async t => {
  const f = fixture(t);
  const downloads: number[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true,
    value: { codeflowDesktop: { downloadMacInstaller: async () => { downloads.push(1); } } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  f.bindings.applyNotice({ ...notice, shellOnly: true });
  await f.bindings.downloadInstaller();
  assert.equal(downloads.length, 1);
  assert.equal(f.downloadPages(), 0);
  assert.deepEqual(f.dismissals, ["later"]);
});

test("直接下载失败时提示原因且不跳转下载页", async t => {
  const f = fixture(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true,
    value: { codeflowDesktop: { downloadMacInstaller: async () => { throw new Error("DESKTOP_INSTALLER_TARGET_MISSING"); } } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  t.mock.method(console, "error", () => {});
  f.bindings.applyNotice({ ...notice, shellOnly: true });
  await f.bindings.downloadInstaller();
  assert.equal(f.downloadPages(), 0);
  const failure = f.toastErrors.at(-1) as { content?: string } | undefined;
  assert.match(String(failure?.content ?? ""), /暂未找到适配当前芯片/u);
});
