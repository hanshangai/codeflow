import assert from "node:assert/strict";
import test from "node:test";
import { createPinia, setActivePinia } from "pinia";
import { listEngineKeys } from "../src/api/engineKeys.ts";
import { useEngineStore } from "../src/store/engine.ts";

const ctx = { serverWsOrigin: "ws://127.0.0.1:39280", sessionToken: "test", webSessionId: "web" };

/** 构造 engines.status 成功响应，仅保留 Web 实际消费的 engines 与 customModelsByEngine。 */
function engineStatus(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

/** 内置 Codex 状态；模型与自定义模型均由响应携带，不再依赖目录字段。 */
function codexStatus() {
  return {
    engineType: "codex",
    installed: true,
    version: "1.0.0",
    binPath: null,
    features: {},
    error: null,
    models: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", isDefault: true }],
  };
}

test("refresh 使用 status engines 与 customModelsByEngine 并刷新工作区缓存", async t => {
  setActivePinia(createPinia());
  const engines = useEngineStore();
  const original = globalThis.fetch;
  globalThis.fetch = async () => engineStatus({
    ok: true,
    engines: [codexStatus()],
    customModelsByEngine: { codex: [{ id: "custom-1", displayName: "Custom", isDefault: false }] },
  });
  t.after(() => { globalThis.fetch = original; });

  await engines.refresh(ctx, "ws");

  assert.deepEqual(engines.engines.map(engine => engine.engineType), ["codex"]);
  assert.deepEqual(engines.customModelsByEngine.codex?.map(model => model.id), ["custom-1"]);
  assert.deepEqual(engines.byWorkspaceId.ws?.engines.map(engine => engine.engineType), ["codex"]);
  assert.deepEqual(engines.byWorkspaceId.ws?.customModelsByEngine.codex?.map(model => model.id), ["custom-1"]);
  assert.equal(engines.lastError, null);
});

test("refresh 保留更新中而被服务端跳过的引擎上次状态", async t => {
  setActivePinia(createPinia());
  const engines = useEngineStore();
  let response = engineStatus({ ok: true, engines: [codexStatus(), { ...codexStatus(), engineType: "dsh" }] });
  t.mock.method(globalThis, "fetch", async () => response);
  await engines.refresh(ctx, "ws");
  const dshBeforeUpdate = engines.byTypeForWorkspace("ws").get("dsh");

  response = engineStatus({ ok: true, engines: [codexStatus()], updatingEngineTypes: ["dsh"] });
  await engines.refresh(ctx, "ws");

  assert.equal(engines.byTypeForWorkspace("ws").get("dsh"), dshBeforeUpdate);
  assert.ok(engines.byTypeForWorkspace("ws").get("codex"));
});

test("refresh 排除旧 Host 返回的 Moonshot 模型及凭据状态", async t => {
  setActivePinia(createPinia());
  const engines = useEngineStore();
  const moonshot = { id: "kimi-k3", displayName: "Kimi K3", providerId: "moonshot", isDefault: false };
  const anthropic = { id: "claude-sonnet-5", displayName: "Claude Sonnet 5", providerId: "anthropic", isDefault: true };
  const custom = { id: "custom-model", displayName: "Custom model", providerId: "anthropic", isDefault: false };
  t.mock.method(globalThis, "fetch", async () => engineStatus({
    ok: true,
    engines: [{
      ...codexStatus(), engineType: "claude", models: [moonshot, anthropic],
      providerCredentialStatus: [{ providerId: "moonshot", available: true }, { providerId: "anthropic", available: true }],
    }],
    customModelsByEngine: { claude: [moonshot, custom] },
  }));
  await engines.refresh(ctx, "old-host");

  const claude = engines.byTypeForWorkspace("old-host").get("claude");
  assert.deepEqual(claude?.models.map(model => model.id), [anthropic.id]);
  assert.deepEqual(claude?.providerCredentialStatus?.map(status => status.providerId), ["anthropic"]);
  assert.deepEqual(engines.customModelsByEngine.claude?.map(model => model.id), [custom.id]);
});

test("旧 Host 的 Moonshot Key 不参与 Web 可用凭据列表", async t => {
  t.mock.method(globalThis, "fetch", async () => engineStatus({
    ok: true, keys: [{ id: "legacy", providerId: "moonshot" }, { id: "current", providerId: "anthropic" }],
  }));
  const result = await listEngineKeys(ctx, "old-host");
  assert.ok(result.ok);
  assert.deepEqual(result.keys.map(key => key.id), ["current"]);
});

test("refresh 失败保留旧模型并记录错误", async t => {
  setActivePinia(createPinia());
  const engines = useEngineStore();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });

  globalThis.fetch = async () => engineStatus({
    ok: true,
    engines: [codexStatus()],
    customModelsByEngine: { codex: [{ id: "custom-1", displayName: "Custom", isDefault: false }] },
  });
  await engines.refresh(ctx, "ws");
  const previousEngines = engines.byWorkspaceId.ws?.engines;
  const previousCustom = engines.byWorkspaceId.ws?.customModelsByEngine;
  assert.ok(previousEngines);

  globalThis.fetch = async () => { throw new Error("engine status offline"); };
  await assert.rejects(engines.refresh(ctx, "ws"), /engine status offline/);

  assert.deepEqual(engines.byWorkspaceId.ws?.engines, previousEngines);
  assert.deepEqual(engines.byWorkspaceId.ws?.customModelsByEngine, previousCustom);
  assert.equal(engines.lastError, "engine status offline");
});

test("引擎状态与工作区缓存不再包含目录字段", async t => {
  setActivePinia(createPinia());
  const engines = useEngineStore();
  const original = globalThis.fetch;
  globalThis.fetch = async () => engineStatus({ ok: true, engines: [codexStatus()] });
  t.after(() => { globalThis.fetch = original; });

  await engines.refresh(ctx, "ws");

  for (const state of [engines, engines.byWorkspaceId.ws!]) {
    assert.equal("catalogVersion" in state, false);
    assert.equal("hostAppliedCatalogVersion" in state, false);
    assert.equal("hostCatalogSyncState" in state, false);
  }
});
