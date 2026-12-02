import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import * as vue from "vue";
import * as failureState from "../src/utils/workspacePersistenceFailure.ts";

const { parse, compileScript } = createRequire(import.meta.url)("vue/compiler-sfc") as typeof import("vue/compiler-sfc");

/** 执行真实组件setup和恢复动作；只替换最后一层preload请求返回。 */
function fixture(t: test.TestContext) {
  failureState.activateWorkspacePersistenceScope(`component-${Math.random()}`);
  failureState.rememberWorkspacePersistenceFailure({ ok: false, code: "CLIENT_DB_LOCK_TIMEOUT", message: "等待工作区数据库锁超时",
    details: { workspaceId: "local:ws", faultId: "original", requestId: "read" } }, "local:ws", "threads.load");
  const file = new URL("../src/components/app-shell/workspace-persistence-notice.vue", import.meta.url);
  const script = compileScript(parse(readFileSync(file, "utf8")).descriptor, { id: "workspace-failure" }).content;
  const compiled = ts.transpileModule(script, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} as { default: { setup: (props: object, context: object) => Record<string, any> } } };
  let respond = async () => ({ ok: false, code: "CLIENT_DB_LOCK_TIMEOUT", message: "等待工作区数据库锁超时" });
  new Function("require", "module", "exports", compiled)((name: string) => {
    if (name === "vue") return vue;
    if (name === "../../services/desktop") return { requestDesktopApi: () => respond() };
    if (name === "../../utils/workspacePersistenceFailure") return failureState;
    throw new Error(`Unexpected import ${name}`);
  }, module, module.exports);
  const scope = vue.effectScope();
  const props = vue.reactive({ workspaceId: "local:ws" });
  const bindings = scope.run(() => module.exports.default.setup(props, { expose() {} }))!;
  t.after(() => { scope.stop(); failureState.activateWorkspacePersistenceScope(`after-${Math.random()}`); });
  return { bindings, props, respond(value: typeof respond) { respond = value; } };
}

test("统一提示失败检查保留原故障并就地说明，成功后才隐藏", async t => {
  const f = fixture(t);
  await f.bindings.checkRecovery();
  assert.equal(f.bindings.failure.value.faultId, "original");
  assert.match(f.bindings.checkError.value, /尚未恢复/);
  f.respond(async () => ({ ok: true, workspaceId: "local:ws", status: "ready" }) as never);
  await f.bindings.checkRecovery();
  assert.equal(f.bindings.failure.value, null);
});

test("工作区切换不显示其他工作区故障，恢复检查异常仍保持可见", async t => {
  const f = fixture(t);
  f.props.workspaceId = "local:other";
  assert.equal(f.bindings.failure.value, null);
  f.props.workspaceId = "local:ws";
  f.respond(async () => { throw new Error("bridge unavailable"); });
  await f.bindings.checkRecovery();
  assert.ok(f.bindings.failure.value);
  assert.match(f.bindings.checkError.value, /检查失败/);
});

test("壳接收同一Client的新快照不清故障，只有真实账号变化才退休", async t => {
  const source = readFileSync(new URL("../src/standard-app.vue", import.meta.url), "utf8");
  const script = parse(source).descriptor.scriptSetup!.content;
  const ast = ts.createSourceFile("standard-app.ts", script, ts.ScriptTarget.Latest, true);
  const registration = ast.statements.find(node => ts.isExpressionStatement(node) && node.getText(ast).includes("activateWorkspacePersistenceScope"));
  assert.ok(registration);
  const config = vue.reactive({ userSummary: { userId: "owner" }, sessionToken: "session", serverWsOrigin: "ws://test", desktopClient: { clientId: "local" } });
  const scope = vue.effectScope();
  scope.run(() => new Function("watch", "shell", "activateWorkspacePersistenceScope", "Symbol",
    ts.transpileModule(registration.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(vue.watch, { config }, failureState.activateWorkspacePersistenceScope, Symbol));
  t.after(() => { scope.stop(); failureState.activateWorkspacePersistenceScope("after-shell-scope"); });
  failureState.rememberWorkspacePersistenceFailure({ ok: false, code: "CLIENT_DB_LOCK_TIMEOUT", message: "等待工作区数据库锁超时",
    details: { workspaceId: "local:ws", faultId: "original" } }, "local:ws", "threads.load");
  config.desktopClient = { clientId: "local" };
  await vue.nextTick();
  assert.ok(failureState.getWorkspacePersistenceFailure("local:ws"));
  config.userSummary = { userId: "next-owner" };
  await vue.nextTick();
  assert.equal(failureState.getWorkspacePersistenceFailure("local:ws"), null);
});
