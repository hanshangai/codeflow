import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { installErrorFeedback } from "../src/utils/errorFeedback.ts";

/** 模拟原生关闭及离场两个边界，业务API和关闭生命周期由真实适配器管理。 */
function fixture(failFirstOpen = false) {
  const visible: Array<{ kind: string; props: any }> = [];
  const closed: string[] = [];
  let releaseRemoval: (() => void) | null = null;
  const dismiss = () => {
    const current = visible.shift();
    if (current?.kind === "modal") current.props.afterClose?.();
    else current?.props.onClose?.();
  };
  const message = {
    open(props: any) { if (failFirstOpen) { failFirstOpen = false; throw new Error("native-open-failed"); } visible.push({ kind: "message", props }); return dismiss; },
    error() {}, warning() {}, warn() {}, destroy: dismiss,
  };
  const notification = {
    open(props: any) { visible.push({ kind: "notification", props }); }, error() {}, warning() {}, warn() {}, close: dismiss, destroy: dismiss,
  };
  const showModal = (props: any) => {
    visible.push({ kind: "modal", props });
    return { destroy: dismiss, update(next: any) { visible[0]!.props = { ...visible[0]!.props, ...next }; } };
  };
  const modal = { error: showModal, warning: showModal, warn() {}, confirm: (props: any) => { closed.push("confirm"); return props; } };
  installErrorFeedback({ message, notification, modal } as any, () => new Promise<void>(resolve => { releaseRemoval = resolve; }));
  return { message: message as any, notification: notification as any, modal: modal as any, visible, closed, dismiss,
    async removed() { releaseRemoval?.(); await Promise.resolve(); } };
}

test("message重复错误只显示一条，关闭句柄和每个调用者的回调都收口", async () => {
  const f = fixture();
  const first = f.message.error("same", 3, () => f.closed.push("first"));
  const second = f.message.error("same", 3, () => f.closed.push("second"));
  assert.equal(f.visible.length, 1);
  second();
  await Promise.all([first, second]);
  assert.deepEqual(f.closed, ["first", "second"]);
  await f.removed();
});

test("跨message通知和Modal只保留最新待显示错误，等待旧组件实际离场", async () => {
  const f = fixture();
  const first = f.message.error("first", 0);
  f.notification.error({ message: "notification", onClose: () => f.closed.push("notification") });
  const latest = f.modal.warning({ title: "latest", content: "details", afterClose: () => f.closed.push("modal") });
  assert.equal(f.visible.length, 0);
  await first;
  assert.deepEqual(f.closed, ["notification"]);
  await f.removed();
  assert.equal(f.visible.length, 1);
  assert.equal(f.visible[0]!.kind, "modal");
  latest.update({ content: "updated" });
  assert.equal(f.visible[0]!.props.content, "updated");
  latest.destroy();
  assert.deepEqual(f.closed, ["notification", "modal"]);
  await f.removed();
});

test("普通成功提示和业务确认不占用错误槽，旧句柄不能关闭新错误", async () => {
  const f = fixture();
  const first = f.message.open({ type: "error", key: "original", content: "old" });
  f.message.open({ type: "success", content: "success" });
  assert.equal(f.visible.length, 2);
  f.visible.splice(1, 1);
  f.message.error("new");
  await f.removed();
  first();
  assert.equal(f.visible[0]!.props.content, "new");
  assert.equal(f.modal.confirm({ title: "confirm" }).title, "confirm");
});

test("通知close与destroy也完成统一错误生命周期，保留描述按钮及点击回调", async () => {
  const f = fixture(), onClick = () => f.closed.push("clicked"), btn = { action: true };
  f.notification.error({ key: "key-a", message: "notice", description: "detail", btn, onClick, onClose: () => f.closed.push("closed") });
  assert.equal(f.visible[0]!.props.description, "detail");
  assert.equal(f.visible[0]!.props.btn, btn);
  f.visible[0]!.props.onClick();
  f.notification.close("key-a");
  assert.deepEqual(f.closed, ["clicked", "closed"]);
  f.message.error("next");
  await f.removed();
  assert.equal(f.visible[0]!.kind, "message");
  f.dismiss(); await f.removed();
  f.notification.warning({ message: "warn", onClose: () => f.closed.push("destroyed") });
  f.notification.destroy();
  assert.equal(f.closed.at(-1), "destroyed");
  await f.removed();
});

test("关闭回调抛错仍完成其他调用者句柄并让后续错误收口", async () => {
  const f = fixture(), cause = new Error("callback-failed");
  const first = f.message.error("same", 0, () => { throw cause; });
  const second = f.message.error("same", 0, () => f.closed.push("second"));
  assert.throws(() => first(), error => error instanceof AggregateError && error.errors[0] === cause);
  await Promise.all([first, second]);
  f.message.error("next");
  await f.removed();
  assert.equal(f.visible[0]!.props.content, "next");
  assert.deepEqual(f.closed, ["second"]);
});

test("真实main导入顺序在App与router模块副作用之前安装统一入口", async () => {
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  // 只执行 import 段：首个入口调用之前必须已完成统一错误入口安装。
  const imports = main.slice(0, main.indexOf("installDesktopShutdownNoticeGuard();"));
  const feedbackOrder: string[] = [];
  const cache = new Map<string, object>();
  const environment = vm.createContext({ window: {}, feedbackOrder, WeakSet, Symbol, Object, Promise });
  const load = (name: string): object => {
    if (cache.has(name)) return cache.get(name)!;
    let source = "";
    if (name === "./utils/errorFeedback") source = readFileSync(new URL("../src/utils/errorFeedback.ts", import.meta.url), "utf8");
    else if (name === "ant-design-vue") source = `export const message={open(p){globalThis.feedbackOrder.push(p.content);return()=>{}},error(){throw Error('unintercepted')},warning(){throw Error('unintercepted')},warn(){},destroy(){}};export const notification={open(){},error(){},warning(){},warn(){},close(){},destroy(){}};export const Modal={error(){},warning(){},warn(){}};`;
    else if (name === "./App.vue" || name === "./router") source = `import{message}from'ant-design-vue';message.error('${name}');export default {};`;
    else if (name === "vue") source = "export const nextTick=()=>Promise.resolve();export const createApp=()=>({});";
    const module = { exports: {} }; cache.set(name, module.exports);
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    vm.runInContext(`(function(module,exports,require){${code}\n})`, environment)(module, module.exports, load);
    return module.exports;
  };
  const mainCode = ts.transpileModule(`${imports}\nvoid App; void router;`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  vm.runInContext(`(function(module,exports,require){${mainCode}\n})`, environment)(module, module.exports, load);
  assert.deepEqual(feedbackOrder, ["./App.vue"]);
});

test("同文警告升级为错误不会沿用警告严重级别", async () => {
  const f = fixture();
  f.message.warning("same", 0);
  f.message.error("same", 0);
  await f.removed();
  assert.equal(f.visible.length, 1);
  assert.equal(f.visible[0]!.props.type, "error");
});

test("原生提示创建失败显式抛错并释放槽位，后续错误仍可显示", () => {
  const f = fixture(true);
  assert.throws(() => f.message.error("failed"), /native-open-failed/);
  f.message.error("next");
  assert.equal(f.visible.length, 1);
  assert.equal(f.visible[0]!.props.content, "next");
});
