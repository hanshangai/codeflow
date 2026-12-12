import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import * as vue from "vue";
import { renderToString } from "vue/server-renderer";
import type { DesktopMigrationState } from "@codeflowai/shared";

const requireTest = createRequire(import.meta.url);
const { compileScript, compileTemplate, parse } = requireTest("vue/compiler-sfc") as typeof import("vue/compiler-sfc");

function loadModule(source: string, load: (id: string) => unknown) {
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} as any };
  new Function("require", "module", "exports", code)(load, module, module.exports);
  return module.exports;
}

for (const scenario of ["allowed", "denied", "old-shell", "old-defer-shell", "old-worker", "bound", "running", "unsafe", "target-conflict", "journal-unpublished", "available-allowed", "available-denied"] as const) {
  test(`迁移失败页暂缓入口 ${scenario}：真实组件渲染与点击`, async t => {
    const source = fs.readFileSync(new URL("../src/features/desktop/components/desktop-migration-startup.vue", import.meta.url), "utf8");
    const { descriptor } = parse(source);
    const script = compileScript(descriptor, { id: "migration-defer" });
    const template = compileTemplate({ source: descriptor.template!.content, filename: "desktop-migration-startup.vue", id: "migration-defer",
      compilerOptions: { bindingMetadata: script.bindings } });
    assert.deepEqual(template.errors, []);
    const allowed = scenario === "allowed" || scenario === "old-defer-shell" || scenario === "old-worker"
      || scenario === "target-conflict" || scenario === "journal-unpublished" || scenario === "available-allowed";
    const supportsSuppression = allowed && scenario !== "old-defer-shell" && scenario !== "old-worker";
    const available = scenario.startsWith("available-");
    const snapshot: DesktopMigrationState = { status: scenario === "running" ? "running" : available ? "available" : "failed", stage: "discover",
      migrationId: scenario === "bound" || scenario === "target-conflict" || scenario === "journal-unpublished" ? "migration-1" : null,
      candidateId: available || scenario === "target-conflict" ? "candidate" : null, workspaceCount: 1, completed: 0, total: null,
      errorCode: scenario === "unsafe" ? "SOURCE_PATH_UNSAFE" : scenario === "target-conflict" ? "TARGET_CONFLICT" : "SOURCE_ACCOUNT_UNRESOLVED",
      message: scenario === "target-conflict" ? "目标桌面已有数据，迁移未完成" : "旧账号无法确认",
      account: { status: "not_requested", errorCode: null, message: null },
      ...(scenario === "old-shell" ? {} : { canDefer: allowed }),
      ...(scenario === "old-worker" || supportsSuppression
        ? { remindersSuppressed: false, canSuppressReminder: supportsSuppression } : {}) };
    let mounted!: () => Promise<void>;
    const deferrals: Array<boolean | undefined> = [];
    let ready = 0;
    const config = vue.reactive({ serverWsOrigin: "ws://test-server.test:39280", isAccountSession: false, hasActiveSession: false });
    const bridge = { getMigrationState: async () => snapshot, deferMigration: async (value?: boolean) => { deferrals.push(value); }, onMigrationState: () => () => {} };
    const scope = vue.effectScope();
    t.after(() => scope.stop());
    const page = loadModule(script.content, id => {
      if (id === "vue") return { ...vue, inject: () => vue.ref(false), onMounted: (callback: typeof mounted) => { mounted = callback; }, onBeforeUnmount: () => {} };
      if (id === "ant-design-vue") return Object.fromEntries(["Alert", "Button", "Checkbox", "ConfigProvider", "Progress", "Space"].map(name => [name,
        vue.defineComponent({ inheritAttrs: false, setup: (_props: unknown, { slots, attrs }: any) => () => name === "Alert"
          ? vue.h("div", String(attrs.message ?? "")) : vue.h(name === "Button" ? "button" : "div", attrs, slots.default?.()) })]));
      if (id.endsWith("services/desktop")) return { getDesktopBridge: () => bridge };
      if (id.endsWith("store/config")) return { useConfigStore: () => config };
      if (id.endsWith("desktopAuthPromptState")) return { desktopAuthModalOpen: vue.ref(false) };
      throw new Error(`unexpected migration page import: ${id}`);
    }).default;
    const state = scope.run(() => page.setup({}, { expose: () => {}, emit: (event: string) => { if (event === "ready") ready++; } }))!;
    await mounted();
    const render = loadModule(template.code, id => { assert.equal(id, "vue"); return vue; }).render;
    const app = vue.createSSRApp({ setup: () => () => render({}, [], {}, vue.proxyRefs(state), {}, {}) });
    const html = await renderToString(app);
    assert.equal(html.includes("暂不迁移，进入新桌面"), allowed && !available, html);
    assert.equal(html.includes("不再提醒迁移"), supportsSuppression, html);
    if (available) assert.equal(html.includes("稍后再说"), allowed, html);
    if (scenario === "target-conflict") {
      // 目标已有业务数据时迁移直接跳过；失败页只保留重试/暂缓入口，不再展示内部错误详情。
      assert.equal(html.includes(snapshot.message!), false, html);
      assert.ok(html.includes("旧数据保持原样，可稍后再迁移。"), html);
    }
    assert.equal(ready, 0, "未完成正常 Client 启动前不得开放主应用");
    assert.deepEqual(deferrals, [], "渲染页面不自动跳过");
    if (allowed) {
      if (!available) assert.ok(html.includes("旧数据保持原样"), html);
      assert.equal(state.suppressReminder.value, false);
      state.suppressReminder.value = supportsSuppression;
      assert.deepEqual(deferrals, [], "勾选本身不写入");
      await state.perform("defer");
      assert.deepEqual(deferrals, [supportsSuppression ? true : undefined]);
      assert.equal(config.serverWsOrigin, "ws://test-server.test:39280");
      assert.equal(config.hasActiveSession, false);
      assert.equal(ready, 0, "点击仅请求宿主，等待真实 runtimeReady");
    }
  });
}

test("保活的本地数据设置读取失败后可以原地重试，再恢复迁移检查", async t => {
  const source = fs.readFileSync(new URL("../src/features/admin/components/admin-settings-panel.vue", import.meta.url), "utf8");
  const { descriptor } = parse(source);
  const script = compileScript(descriptor, { id: "migration-settings" });
  const template = compileTemplate({ source: descriptor.template!.content, filename: "admin-settings-panel.vue", id: "migration-settings",
    compilerOptions: { bindingMetadata: script.bindings } });
  assert.deepEqual(template.errors, []);
  let reads = 0, writes = 0;
  const bridge = {
    async getMigrationState() {
      if (++reads === 1) throw new Error("transient host failure");
      return { status: "ready", remindersSuppressed: true };
    },
    async enableMigrationReminder() { writes++; },
  };
  const page = loadModule(script.content, id => {
    if (id === "vue") return vue;
    if (id.endsWith("services/desktop")) return { getDesktopBridge: () => bridge };
    if (id.endsWith("store/config")) return { useConfigStore: () => ({ isDesktop: true }) };
    if (id.endsWith("store/ui")) return { useUiStore: () => ({ themeMode: "auto" }) };
    if (id.endsWith(".vue")) return { default: vue.defineComponent({ render: () => null }) };
    throw new Error(`unexpected settings import: ${id}`);
  }).default;
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const state = scope.run(() => page.setup({ view: "settings" }, { expose() {} }))!;
  await Promise.resolve();
  assert.equal(state.migrationStatusFailed.value, true);
  const render = loadModule(template.code, id => { assert.equal(id, "vue"); return vue; }).render;
  /** 重用同一个保活状态，每次输出用独立 SSR 上下文。 */
  function renderSettings() {
    const app = vue.createSSRApp({ setup: () => () => render({}, [], { view: "settings" }, vue.proxyRefs(state), {}, {}) });
    for (const name of ["a-button", "a-alert", "a-form", "a-form-item", "a-radio-group", "a-radio-button"]) {
      app.component(name, vue.defineComponent({ setup: (_, { slots }) => () => vue.h("div", slots.default?.()) }));
    }
    return renderToString(app);
  }
  assert.match(await renderSettings(), /读取检查状态/);
  await state.loadMigrationStatus();
  assert.equal(state.migrationStatusFailed.value, false);
  assert.equal(reads, 2);
  assert.match(await renderSettings(), /重新检查旧版数据/);
  await state.enableMigrationReminder();
  assert.equal(writes, 1);
  assert.equal(state.migrationCheckFeedback.value.type, "success");
});

test("目标已使用时不再展示右下角提示，也不提供登录入口", async t => {
  const source = fs.readFileSync(new URL("../src/features/desktop/components/desktop-migration-startup.vue", import.meta.url), "utf8");
  const { descriptor } = parse(source);
  const script = compileScript(descriptor, { id: "migration-target-in-use" });
  const template = compileTemplate({ source: descriptor.template!.content, filename: "desktop-migration-startup.vue",
    id: "migration-target-in-use", compilerOptions: { bindingMetadata: script.bindings } });
  assert.deepEqual(template.errors, []);
  const snapshot: DesktopMigrationState = { status: "ready", stage: "completed", migrationId: null, candidateId: null,
    workspaceCount: 0, completed: 0, total: null, errorCode: "TARGET_IN_USE",
    message: "检测到新桌面已有使用数据，旧 Client 数据迁移不适用；新桌面将继续启动。",
    account: { status: "not_requested", errorCode: null, message: null } };
  let mounted!: () => Promise<void>;
  let ready = 0;
  const config = vue.reactive({ serverWsOrigin: "", isAccountSession: false, hasActiveSession: false });
  const bridge = { getMigrationState: async () => snapshot, onMigrationState: () => () => {} };
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const page = loadModule(script.content, id => {
    if (id === "vue") return { ...vue, inject: () => vue.ref(false), onMounted: (callback: typeof mounted) => { mounted = callback; }, onBeforeUnmount: () => {} };
    if (id === "ant-design-vue") return Object.fromEntries(["Alert", "Button", "ConfigProvider", "Progress", "Space"].map(name => [name,
      vue.defineComponent({ inheritAttrs: false, setup: (_props: unknown, { slots, attrs }: any) => () => name === "Alert"
        ? vue.h("div", null, [String(attrs.message ?? ""), slots.default?.(), slots.action?.()])
        : vue.h(name === "Button" ? "button" : "div", attrs, slots.default?.()) })]));
    if (id.endsWith("services/desktop")) return { getDesktopBridge: () => bridge };
    if (id.endsWith("store/config")) return { useConfigStore: () => config };
    if (id.endsWith("desktopAuthPromptState")) return { desktopAuthModalOpen: vue.ref(false) };
    throw new Error(`unexpected migration page import: ${id}`);
  }).default;
  const state = scope.run(() => page.setup({}, { expose: () => {}, emit: (event: string) => { if (event === "ready") ready++; } }))!;
  await mounted();
  const render = loadModule(template.code, id => { assert.equal(id, "vue"); return vue; }).render;
  const app = vue.createSSRApp({ setup: () => () => render({}, [], {}, vue.proxyRefs(state), {}, {}) });
  const html = await renderToString(app);
  assert.equal(html.includes(snapshot.message!), false, "不适用提示不再打扰");
  assert.equal(html.includes("去登录"), false, "无提示时不展示登录入口");
  assert.equal(ready, 1, "正常启动仍需发布工作台就绪");
  // 正向对照：旧账号恢复失败仍保留提示与登录入口，证明上一条断言有效。
  await state.accept({ ...snapshot, errorCode: "SOURCE_ACCOUNT_UNRESOLVED", message: "旧数据已保留" });
  const restored = await renderToString(vue.createSSRApp({ setup: () => () => render({}, [], {}, vue.proxyRefs(state), {}, {}) }));
  assert.ok(restored.includes("旧数据已保留"), restored);
  assert.ok(restored.includes("去登录"), restored);
});

test("启动页不显示已用时提示", () => {
  const source = fs.readFileSync(new URL("../src/features/desktop/components/desktop-migration-startup.vue", import.meta.url), "utf8");
  assert.doesNotMatch(source, /已用时/);
  assert.doesNotMatch(source, /elapsedSeconds/);
});
