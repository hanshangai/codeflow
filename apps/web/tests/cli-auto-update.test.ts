import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

import { CLI_AUTO_UPDATE_KEY, isCliAutoUpdateEnabled, setCliAutoUpdateEnabled, subscribeCliAutoUpdate } from "../src/features/settings/cliAutoUpdate.ts";
import { invalidateSoftwareUpdateSnapshot, softwareUpdateSnapshots, subscribeSoftwareUpdateInvalidated } from "../src/features/settings/components/softwareUpdateCache.ts";

const hookSource = fs.readFileSync(
  new URL("../src/features/settings/composables/useAutoUpdateCli.ts", import.meta.url),
  "utf8",
);
const panelSource = fs.readFileSync(
  new URL("../src/features/settings/components/software-update-panel.vue", import.meta.url),
  "utf8",
);

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("自动更新开关变更通知订阅者并支持注销", (t) => {
  const storage = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, String(value)); },
      removeItem: (key: string) => { storage.delete(key); },
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  assert.equal(isCliAutoUpdateEnabled(), true);
  const changes: boolean[] = [];
  const unsubscribe = subscribeCliAutoUpdate(value => changes.push(value));
  setCliAutoUpdateEnabled(false);
  assert.equal(storage.get(CLI_AUTO_UPDATE_KEY), "0");
  setCliAutoUpdateEnabled(true);
  assert.equal(storage.has(CLI_AUTO_UPDATE_KEY), false);
  unsubscribe();
  setCliAutoUpdateEnabled(false);
  assert.deepEqual(changes, [false, true]);
});

test("后台更新快照失效会通知已打开面板刷新", () => {
  const workspaceId = "local:ws";
  softwareUpdateSnapshots.set(workspaceId, { items: [], environment: null });
  const invalidated: string[] = [];
  const unsubscribe = subscribeSoftwareUpdateInvalidated(id => invalidated.push(id));
  invalidateSoftwareUpdateSnapshot(workspaceId);
  assert.equal(softwareUpdateSnapshots.has(workspaceId), false);
  assert.deepEqual(invalidated, [workspaceId]);
  unsubscribe();
});

test("CLI 自动更新支持启动、定时重试、开关立即触发与清理", async (t) => {
  const compiled = ts.transpileModule(hookSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const timeouts: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
  const intervals: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
  const originalSetTimeout = globalThis.setTimeout;
  const originalSetInterval = globalThis.setInterval;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalClearInterval = globalThis.clearInterval;
  globalThis.setTimeout = ((fn: () => void, delay: number) => {
    const timer = { fn, delay, cleared: false };
    timeouts.push(timer);
    return timer as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.setInterval = ((fn: () => void, delay: number) => {
    const timer = { fn, delay, cleared: false };
    intervals.push(timer);
    return timer as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearTimeout = ((timer: { cleared?: boolean } | null) => { if (timer) timer.cleared = true; }) as typeof clearTimeout;
  globalThis.clearInterval = ((timer: { cleared?: boolean } | null) => { if (timer) timer.cleared = true; }) as typeof clearInterval;
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearTimeout = originalClearTimeout;
    globalThis.clearInterval = originalClearInterval;
  });

  let enabled = true;
  let toggleListener: ((enabled: boolean) => void) | null = null;
  let disposeScope: (() => void) | null = null;
  const config = { isDesktop: true, localRuntimeReady: true, connected: false, workspaceId: "" };
  const statusCalls: Array<{ forceRefresh?: boolean; workspaceId: string }> = [];
  const installCalls: Array<{ npmPackage: string; workspaceId: string }> = [];
  let installImpl = async () => ({ ok: true, success: true });
  const invalidated: string[] = [];
  let statusImpl = async () => ({
    ok: true as const,
    items: [{ engineType: "claude", npmPackage: "@anthropic-ai/claude-code", installed: true, updateAvailable: true }],
    environment: { npmGlobalInstallWritable: true },
  });
  const module = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", compiled)((id: string) => {
    if (id === "vue") return {
      watch: (_source: unknown, callback: () => void, options?: { immediate?: boolean }) => { if (options?.immediate) callback(); },
      getCurrentScope: () => ({ dispose: () => {} }),
      onScopeDispose: (callback: () => void) => { disposeScope = callback; },
    };
    if (id === "../../../api/software") return {
      getSoftwareUpdateStatus: async (_ctx: unknown, options: { forceRefresh?: boolean }, workspaceId: string) => {
        statusCalls.push({ forceRefresh: options.forceRefresh, workspaceId });
        return statusImpl();
      },
      npmInstall: async (_ctx: unknown, input: { npmPackage: string }, workspaceId: string) => {
        installCalls.push({ npmPackage: input.npmPackage, workspaceId });
        return installImpl();
      },
    };
    if (id === "../../../composables/useApiContext") return { useApiContext: () => ({ ctx: { value: {} } }) };
    if (id === "../../../store/config") return { useConfigStore: () => config };
    if (id === "../../../utils/workspaceId") return { isSharedWorkspaceSelectionId: () => false };
    if (id === "../cliAutoUpdate") return {
      isCliAutoUpdateEnabled: () => enabled,
      subscribeCliAutoUpdate: (listener: (enabled: boolean) => void) => { toggleListener = listener; return () => { toggleListener = null; }; },
    };
    if (id === "../softwareInstallPresentation") return { isPrivateInstallMode: () => true };
    if (id === "../softwareUpdateScope") return { resolveSoftwareUpdateWorkspaceId: (scope: { workspaceId: string }) => scope.workspaceId };
    if (id === "../../../services/desktop") return { isDesktopWorkspace: () => false };
    if (id === "../components/softwareUpdateCache") return { invalidateSoftwareUpdateSnapshot: (workspaceId: string) => invalidated.push(workspaceId) };
    throw new Error(`unexpected import: ${id}`);
  }, module, module.exports);

  module.exports.useAutoUpdateCli();
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0]!.delay, module.exports.CLI_AUTO_UPDATE_STARTUP_DELAY_MS);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0]!.delay, module.exports.CLI_AUTO_UPDATE_INTERVAL_MS);

  timeouts[0]!.fn();
  await flush();
  assert.deepEqual(statusCalls, [{ forceRefresh: true, workspaceId: "" }]);
  assert.deepEqual(installCalls, [{ npmPackage: "@anthropic-ai/claude-code", workspaceId: "" }]);
  assert.deepEqual(invalidated, [""]);

  statusImpl = async () => ({ ok: false as const, message: "network down", items: [], environment: null }) as any;
  intervals[0]!.fn();
  await flush();
  assert.equal(statusCalls.length, 2, "定时间隔应再次检查并在失败后允许后续重试");

  toggleListener!(false);
  assert.equal(intervals[0]!.cleared, true);
  enabled = true;
  toggleListener!(true);
  await flush();
  assert.equal(statusCalls.length, 3, "重新开启自动更新后应立即触发一次");
  assert.equal(intervals.length, 2);

  statusImpl = async () => ({
    ok: true as const,
    items: ["@anthropic-ai/claude-code", "@openai/codex"].map(npmPackage =>
      ({ engineType: "", npmPackage, installed: true, updateAvailable: true })),
    environment: { npmGlobalInstallWritable: true },
  });
  installImpl = async () => {
    enabled = false;
    toggleListener!(false);
    return { ok: true, success: true };
  };
  intervals[1]!.fn();
  await flush();
  assert.deepEqual(installCalls.map(item => item.npmPackage), ["@anthropic-ai/claude-code", "@anthropic-ai/claude-code"]);

  disposeScope!();
  assert.equal(intervals[1]!.cleared, true);
});

test("软件更新面板订阅后台更新失效并强制刷新状态", () => {
  assert.match(panelSource, /subscribeSoftwareUpdateInvalidated\(\(workspaceId\) => \{/u);
  assert.match(panelSource, /void load\(\{ forceRefresh: true \}\);/u);
  assert.match(panelSource, /onBeforeUnmount\(\(\) => \{\s*unsubscribeSoftwareUpdateRefresh\?\.\(\);/u);
});
