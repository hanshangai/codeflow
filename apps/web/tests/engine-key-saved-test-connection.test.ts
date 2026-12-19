import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(
  "apps/web/src/features/settings/components/engine-keys-panel.vue",
  "utf8",
);

function extractFunction(name: string): string {
  const start = source.indexOf(`async function ${name}(`);
  const end = source.indexOf("\n/** ", start);
  assert.ok(start >= 0 && end > start, `缺少函数 ${name}`);
  return source.slice(start, end);
}

type SavedKeyFixture = {
  run: (key: any) => Promise<void>;
  requests: Array<{ body: any; workspaceId: string }>;
  messages: { success: string[]; error: string[]; warning: string[]; info: string[] };
  keys: { value: any[] };
};

/** 用真实 SFC 函数体执行已保存 Key 的测试连接流程。 */
function fixture(
  response: { ok: boolean; model?: string; latencyMs?: number; message?: string } = { ok: true },
  options: { onRequest?: (keys: { value: any[] }, setScopeValid: (valid: boolean) => void) => void } = {},
): SavedKeyFixture {
  const requests: SavedKeyFixture["requests"] = [];
  const messages = { success: [] as string[], error: [] as string[], warning: [] as string[], info: [] as string[] };
  const keys = { value: [] as any[] };
  let scopeValid = true;
  const compiled = ts.transpileModule(
    `${extractFunction("doTestSavedKey")}\nreturn doTestSavedKey;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
  ).outputText;
  const deps = {
    testingKeyId: { value: null as string | null },
    testingKey: { value: false },
    submitting: { value: false },
    canUseEngineKeyRoute: { value: true },
    disabledReason: { value: "" },
    effectiveWorkspaceId: { value: "local:ws" },
    keys,
    requiresClaudeCompatibleBaseUrl: () => false,
    getProviderDisplayLabel: () => "DeepSeek",
    message: {
      info: (text: string) => messages.info.push(text),
      warning: (text: string) => messages.warning.push(text),
      error: (text: string) => messages.error.push(text),
      success: (text: string) => messages.success.push(text),
    },
    captureRelayScope: () => () => scopeValid,
    captureKeyRequestContext: () => ({ sessionToken: "session-test" }),
    createCancelledRequestError: (reason: string) => Object.assign(new Error(reason), { name: "CancelledRequestError" }),
    isCancelledRequestError: (error: unknown) => (error as { name?: string } | null)?.name === "CancelledRequestError",
    testEngineKey: async (_ctx: unknown, body: any, workspaceId: string) => {
      requests.push({ body, workspaceId });
      options.onRequest?.(keys, valid => { scopeValid = valid; });
      return response;
    },
  };
  const run = new Function(...Object.keys(deps), compiled)(...Object.values(deps)) as (key: any) => Promise<void>;
  return { run, requests, messages, keys };
}

function savedKey(overrides: Record<string, unknown> = {}) {
  return {
    id: "key-1",
    source: "user_configured",
    label: "cf",
    engine: "claude",
    providerId: "deepseek",
    apiKey: "sk-test-key",
    baseUrl: "https://api.deepseek.com/anthropic",
    isActive: true,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

test("已保存 Key 的测试连接发送当前 Key 配置并提示结果", async () => {
  const key = savedKey();
  const f = fixture({ ok: true, model: "deepseek-v4-pro", latencyMs: 123 });
  f.keys.value = [key];
  await f.run(key);
  assert.deepEqual(f.requests, [{
    workspaceId: "local:ws",
    body: { engine: "claude", providerId: "deepseek", apiKey: "sk-test-key", baseUrl: "https://api.deepseek.com/anthropic" },
  }]);
  assert.deepEqual(f.messages.success, ["连接成功 · deepseek-v4-pro · 123ms"]);
  assert.deepEqual(f.messages.error, []);
});

test("已保存 Key 的测试连接展示失败原因并拒绝空 Key", async () => {
  const failing = fixture({ ok: false, message: "无效的 API Key" });
  const key = savedKey();
  failing.keys.value = [key];
  await failing.run(key);
  assert.deepEqual(failing.messages.error, ["无效的 API Key"]);

  const empty = fixture();
  const emptyKey = savedKey({ apiKey: " " });
  empty.keys.value = [emptyKey];
  await empty.run(emptyKey);
  assert.deepEqual(empty.requests, []);
  assert.match(empty.messages.warning[0] ?? "", /重新录入 API Key/u);
});

test("测试期间 Key 被修改或作用域切换时不提示过期结果", async () => {
  const key = savedKey();
  const changed = fixture({ ok: true, model: "deepseek-v4-pro" }, {
    onRequest: keys => { keys.value = [{ ...key, baseUrl: "https://changed.example/anthropic" }]; },
  });
  changed.keys.value = [key];
  await changed.run(key);
  assert.deepEqual(changed.messages.success, []);
  assert.match(changed.messages.warning[0] ?? "", /测试期间配置已变更/u);

  const switched = fixture({ ok: true }, { onRequest: (_keys, setScopeValid) => setScopeValid(false) });
  switched.keys.value = [key];
  await switched.run(key);
  assert.deepEqual(switched.messages.success, []);
  assert.deepEqual(switched.messages.error, []);
  assert.deepEqual(switched.messages.warning, []);
});

test("Key 卡片显示 KEY 标签并为每个非内置 Key 提供测试连接按钮", () => {
  const keyLabel = source.indexOf('<span class="ek-panel__item-key-label">KEY</span>');
  const keyValue = source.indexOf('<span class="ek-panel__item-key mono">{{ k.apiKey.trim() ? k.apiKey :');
  assert.ok(keyLabel > 0 && keyValue > keyLabel, "KEY 标签必须位于密钥文本之前");
  assert.match(source, /class="ek-panel__test-key-btn"[\s\S]*?@click="doTestSavedKey\(k\)"[\s\S]*?测试连接/u);
  assert.match(source, /:disabled="actionsDisabled \|\| !k\.apiKey\.trim\(\)"/u);
  assert.match(source, /\.ek-panel__item-actions \{[\s\S]*?flex-direction: column;[\s\S]*?align-items: flex-end;/u);
  assert.match(source, /\.ek-panel--h5 \.ek-panel__item-actions-row \{\s*display: contents;/u);
});
