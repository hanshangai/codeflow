import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse, compileScript } from "vue/compiler-sfc";
import ts from "typescript";
import { createRenderer, defineComponent, h, nextTick, type VNode } from "vue";

type HostNode = { tag: string; text: string; props: Record<string, unknown>; children: HostNode[]; parent: HostNode | null };

/** 创建无 DOM 节点，保留真实模板生成的文本、属性和事件。 */
function node(tag: string, text = ""): HostNode { return { tag, text, props: {}, children: [], parent: null }; }

/** 提取可见渲染文本，不读取 SFC 源码来断言业务行为。 */
function visibleText(root: HostNode): string { return root.text + root.children.map(visibleText).join(" "); }

/** 查找真实渲染节点，例如刷新按钮和错误提示。 */
function findNode(root: HostNode, predicate: (item: HostNode) => boolean): HostNode | undefined {
  if (predicate(root)) return root;
  for (const child of root.children) { const found = findNode(child, predicate); if (found) return found; }
  return undefined;
}

/** 等待实际 HTTP 与 Vue 更新，超时明确失败。 */
async function until(predicate: () => boolean, diagnostics?: () => unknown): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`HTTP/render did not settle: ${JSON.stringify(diagnostics?.())}`);
    await new Promise((done) => setTimeout(done, 10)); await nextTick();
  }
}

/** 测试只替换账号上下文和 Antd 展示外壳，SFC、公共 API、requestJson 和 HTTP 均使用真实实现。 */
async function fixture(t: TestContext, initialStatus = 200, withDesktopBridge = false, rowsOverride?: Array<Record<string, unknown>>) {
  let status = initialStatus, model = "model-before";
  let desktopEvent: ((event: unknown) => void) | null = null;
  let desktopUnsubscribed = 0;
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  if (withDesktopBridge) {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { codeflowDesktop: {
      request: async () => { throw new Error("unexpected desktop request"); },
      getState: async () => ({}),
      onEvent: (listener: (event: unknown) => void) => { desktopEvent = listener; return () => { desktopUnsubscribed++; }; },
    } } });
    t.after(() => {
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
      else Reflect.deleteProperty(globalThis, "window");
    });
  }
  const requests: Array<{ path: string; authorization: string | undefined }> = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url!, authorization: req.headers.authorization });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { ok: true, rows: rowsOverride ?? [{ id: "row1", providerId: "openai", supplier: "relay-channel",
      modelVendor: "OpenAI", modelVersion: model, currency: "CNY", multimodal: true,
      inputCachedPriceMilliYuanPerMillionTokens: 1250, inputUncachedPriceMilliYuanPerMillionTokens: 7500,
      outputPriceMilliYuanPerMillionTokens: 12000, remark: "price-note", sortOrder: 1 }], serverNow: 1 }
      : { ok: false, code: "INTERNAL_ERROR", message: "price unavailable", details: { requestId: "pricing-request-503" } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done, reject) => { server.close((error) => error ? reject(error) : done()); server.closeAllConnections(); }));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const context = { serverWsOrigin: `ws://127.0.0.1:${address.port}`, sessionToken: null, webSessionId: null };
  const filename = fileURLToPath(new URL("../src/features/admin/components/relay-pricing-readonly-panel.vue", import.meta.url));
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  let source = compileScript(descriptor, { id: "pricing-test", inlineTemplate: true }).content;
  source = source.replace(/from\s*["']([^"']+)["']/g, (_match, specifier: string) => {
    if (specifier.endsWith("/useApiContext")) {
      const contextModule = `export function useApiContext(){return {ctx:{value:${JSON.stringify(context)}}}}`;
      return `from "data:text/javascript,${encodeURIComponent(contextModule)}"`;
    }
    if (specifier.startsWith(".")) {
      const base = resolve(dirname(filename), specifier);
      return `from ${JSON.stringify(pathToFileURL(existsSync(base + ".ts") ? base + ".ts" : resolve(base, "index.ts")).href)}`;
    }
    return `from ${JSON.stringify(import.meta.resolve(specifier))}`;
  });
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const component = (await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}#${address.port}`)).default;
  const renderer = createRenderer<HostNode, HostNode>({
    createElement: (tag) => node(tag), createText: (text) => node("text", text), createComment: () => node("comment"),
    setText: (item, text) => { item.text = text; }, setElementText: (item, text) => { item.text = text; item.children = []; },
    patchProp: (item, key, _old, value) => { item.props[key] = value; },
    parentNode: (item) => item.parent, nextSibling: () => null,
    insert(item, parent, anchor) {
      if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1);
      item.parent = parent; const index = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(index < 0 ? parent.children.length : index, 0, item);
    },
    remove(item) { if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1); },
  });
  const errors: unknown[] = [], logs: unknown[][] = [], root = node("root");
  t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args); });
  /** 每次重试创建新 app，让真实 onMounted 重新执行并仍走 Vue 错误边界。 */
  const createApp = () => {
    const instance = renderer.createApp(component);
    instance.config.errorHandler = (error) => { errors.push(error); };
    instance.component("a-button", defineComponent({ emits: ["click"], setup(_props, { slots, emit }) {
      return () => h("button", { onClick: () => emit("click") }, slots.default?.());
    } }));
    instance.component("a-alert", defineComponent({ props: ["message"], setup(props) { return () => h("div", { role: "alert" }, props.message); } }));
    instance.component("a-table-column", defineComponent({ setup() { return () => null; } }));
    instance.component("a-table", defineComponent({ props: ["dataSource"], setup(props, { slots }) {
      return () => {
        const columns = (slots.default?.() ?? []).filter((vnode) => typeof vnode.type !== "symbol");
        return h("table", [h("thead", columns.map((column) => h("th", column.props?.title))),
          ...(props.dataSource ?? []).map((record: Record<string, unknown>) => h("tr", columns.map((column: VNode) => {
            const cell = column.children as { default?: (args: { record: Record<string, unknown> }) => unknown } | null;
            const dataIndex = column.props?.dataIndex ?? column.props?.["data-index"];
            return h("td", cell?.default ? cell.default({ record }) as never : String(record[dataIndex] ?? ""));
          }))) ]);
      };
    } }));
    return instance;
  };
  let app = createApp();
  app.mount(root); t.after(() => app.unmount());
  /** 组件没有重试按钮；重新创建 app 复用 onMounted 重试。 */
  const refresh = () => { app.unmount(); root.children.splice(0); app = createApp(); app.mount(root); };
  return { root, errors, logs, requests, refresh, setStatus: (next: number) => { status = next; }, setModel: (next: string) => { model = next; },
    emitDesktopEvent: (event: unknown) => desktopEvent?.(event), desktopUnsubscribed: () => desktopUnsubscribed };
}

test("匿名价格页通过公共HTTP接口读取，无Bearer并展示精简价格表", async (t) => {
  const f = await fixture(t);
  await until(() => visibleText(f.root).includes("model-before") || f.errors.length > 0, () => ({ requests: f.requests, text: visibleText(f.root), logs: f.logs }));
  assert.deepEqual(f.requests, [{ path: "/api/public/relay/pricing/current", authorization: undefined }]);
  const text = visibleText(f.root);
  for (const field of ["模型 Token 价格", "模型厂商", "模型ID", "价格", "OpenAI", "CodeFlow 补贴价", "model-before", "¥1.25", "¥7.50", "¥12.00"]) assert.ok(text.includes(field), field);
  assert.equal(f.errors.length, 0);
});

test("官方参考价、折扣标签与展示说明按模型分组展示", async (t) => {
  const f = await fixture(t, 200, false, [{
    id: "deepseek-row", providerId: "deepseek", supplier: "codeflow", modelVendor: "DeepSeek",
    modelVersion: "deepseek-v4.1-flash", currency: "CNY", multimodal: true,
    inputCachedPriceMilliYuanPerMillionTokens: 16, inputUncachedPriceMilliYuanPerMillionTokens: 800,
    outputPriceMilliYuanPerMillionTokens: 3200, remark: "", sortOrder: 1, updatedAt: Date.UTC(2026, 11, 28),
    officialPriceReference: {
      discountLabel: "官方 4 折",
      billingNote: "不区分高峰和空闲时段",
      periods: [
        { label: "高峰时段", inputCachedPriceMilliYuanPerMillionTokens: 40, inputUncachedPriceMilliYuanPerMillionTokens: 2000, outputPriceMilliYuanPerMillionTokens: 8000 },
        { label: "空闲时段", inputCachedPriceMilliYuanPerMillionTokens: 20, inputUncachedPriceMilliYuanPerMillionTokens: 1000, outputPriceMilliYuanPerMillionTokens: 4000 },
      ],
    },
  }]);
  await until(() => visibleText(f.root).includes("官方 4 折") || f.errors.length > 0, () => ({ requests: f.requests, text: visibleText(f.root), errors: f.errors.map(String), logs: f.logs }));
  const text = visibleText(f.root);
  for (const field of [
    "DeepSeek 补贴价", "官方 4 折", "元 / 百万 Token", "模型厂商", "DeepSeek", "模型ID", "价格", "deepseek-v4.1-flash",
    "DeepSeek 官方原价", "高峰时段", "工作日 9:00–12:00、14:00–18:00", "空闲时段",
    "¥0.04", "¥2.00", "¥8.00", "¥0.02", "¥1.00", "¥4.00",
    "CodeFlow 补贴价", "较官方价省 60%", "不区分高峰和空闲时段", "¥0.016", "¥0.80", "¥3.20",
  ]) assert.ok(text.includes(field), field);
  assert.equal((text.match(/工作日 9:00–12:00/g) ?? []).length, 1, "仅高峰时段展示时段说明");
  assert.ok(!text.includes("官方价与 CodeFlow 补贴价对比"), "已移除分组副标题");
  assert.equal(f.errors.length, 0);
});

test("价格配置的模型版本大小写与目录不一致时仍展示目录名称", async (t) => {
  const f = await fixture(t, 200, false, [{
    id: "case-row", providerId: "openai", supplier: "codeflow", modelVendor: "OpenAI", currency: "CNY", multimodal: true,
    modelVersion: "gpt-6.1-Sol", remark: "", sortOrder: 1,
    inputCachedPriceMilliYuanPerMillionTokens: 30, inputUncachedPriceMilliYuanPerMillionTokens: 600, outputPriceMilliYuanPerMillionTokens: 3000,
  }]);
  await until(() => visibleText(f.root).includes("GPT-6.1 Sol") || f.errors.length > 0, () => ({ text: visibleText(f.root), errors: f.errors.map(String) }));
  const text = visibleText(f.root);
  assert.ok(text.includes("GPT-6.1 Sol"));
  assert.ok(!text.includes("gpt-6.1-Sol"));
  assert.equal(f.errors.length, 0);
});

test("同厂商同价模型合并展示，不同价格保持独立行", async (t) => {
  const base = { providerId: "openai", supplier: "codeflow", modelVendor: "OpenAI", currency: "CNY", multimodal: true, remark: "", sortOrder: 1 };
  const f = await fixture(t, 200, false, [
    { ...base, id: "a", modelVersion: "gpt-6.3-astra", inputCachedPriceMilliYuanPerMillionTokens: 120, inputUncachedPriceMilliYuanPerMillionTokens: 2400, outputPriceMilliYuanPerMillionTokens: 12000 },
    { ...base, id: "b", modelVersion: "gpt-6.2-astra", inputCachedPriceMilliYuanPerMillionTokens: 120, inputUncachedPriceMilliYuanPerMillionTokens: 2400, outputPriceMilliYuanPerMillionTokens: 12000 },
    { ...base, id: "c", modelVersion: "gpt-6.2-sol", inputCachedPriceMilliYuanPerMillionTokens: 30, inputUncachedPriceMilliYuanPerMillionTokens: 600, outputPriceMilliYuanPerMillionTokens: 3000 },
  ]);
  await until(() => visibleText(f.root).includes("GPT-6.3 Astra") || f.errors.length > 0, () => ({ requests: f.requests, text: visibleText(f.root), errors: f.errors.map(String), logs: f.logs }));
  const text = visibleText(f.root);
  assert.ok(text.includes("OpenAI"));
  assert.ok(text.includes("CodeFlow 补贴价"));
  assert.ok(text.includes("GPT-6.3 Astra / GPT-6.2 Astra"));
  assert.equal((text.match(/¥0\.12/g) ?? []).length, 1);
  assert.equal((text.match(/¥12\.00/g) ?? []).length, 1);
  assert.equal((text.match(/¥0\.03/g) ?? []).length, 1);
  assert.equal(f.errors.length, 0);
});

test("503刷新保留可见失败、清除旧价并允许恢复重试", async (t) => {
  const f = await fixture(t);
  await until(() => visibleText(f.root).includes("model-before"), () => ({ requests: f.requests, text: visibleText(f.root), errors: f.errors.map(String), logs: f.logs }));
  f.setStatus(503); f.refresh();
  await until(() => visibleText(f.root).includes("price unavailable"), () => ({ requests: f.requests, text: visibleText(f.root), logs: f.logs }));
  assert.ok(findNode(f.root, (item) => item.props.role === "alert"));
  assert.doesNotMatch(visibleText(f.root), /model-before|relay-channel/u);
  assert.ok(f.logs.some((args) => JSON.stringify(args).includes("pricing-request-503")), "失败日志应保留 requestId");
  f.setStatus(200); f.setModel("model-recovered"); f.refresh();
  await until(() => visibleText(f.root).includes("model-recovered"));
  assert.equal(findNode(f.root, (item) => item.props.role === "alert"), undefined);
  // 失败由面板 alert 展示，不再向全局错误边界重复抛出。
  assert.equal(f.errors.length, 0); assert.equal(f.requests.length, 3);
});

test("首次加载503显示失败提示并允许恢复重试", async (t) => {
  const f = await fixture(t, 503);
  await until(() => visibleText(f.root).includes("price unavailable"), () => ({ requests: f.requests, text: visibleText(f.root), logs: f.logs }));
  assert.equal(findNode(f.root, (item) => item.tag === "table"), undefined);
  f.setStatus(200); f.refresh();
  await until(() => visibleText(f.root).includes("model-before"));
  assert.equal(f.errors.length, 0); assert.equal(f.requests.length, 2);
});

test("桌面价格目录更新事件触发重读最新价目表", async (t) => {
  const f = await fixture(t, 200, true);
  await until(() => visibleText(f.root).includes("model-before"), () => ({ requests: f.requests, text: visibleText(f.root), logs: f.logs }));
  assert.equal(f.requests.length, 1);
  f.setModel("model-after");
  f.emitDesktopEvent({ t: "relayPricing.changed" });
  await until(() => visibleText(f.root).includes("model-after"), () => ({ requests: f.requests, text: visibleText(f.root), logs: f.logs }));
  assert.equal(f.requests.length, 2);
  assert.equal(f.errors.length, 0);
  f.emitDesktopEvent({ t: "conversation.changed" });
  await new Promise(done => setTimeout(done, 20));
  assert.equal(f.requests.length, 2);
  f.refresh();
  await until(() => visibleText(f.root).includes("model-after"));
  assert.ok(f.desktopUnsubscribed() >= 1, "卸载时应取消桌面事件订阅");
});

test("模型价格页在内容视口内滚动并保留横向滚动", () => {
  const source = readFileSync(new URL("../src/features/admin/components/relay-pricing-readonly-panel.vue", import.meta.url), "utf8");
  const layout = readFileSync(new URL("../src/features/admin/components/admin-layout.vue", import.meta.url), "utf8");
  assert.match(source, /class="relay-pricing-readonly-panel__scroll"/u);
  assert.match(source, /\.relay-pricing-readonly-panel__scroll \{\s*flex: 1 1 auto;\s*min-height: 0;\s*overflow: auto;/u);
  assert.match(layout, /const internalScrollPanels = new Set<AdminPanel>\(\[[\s\S]*?"relay-price-config"/u);
});
