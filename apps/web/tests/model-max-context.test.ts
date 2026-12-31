import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createPinia, setActivePinia } from "pinia";
import { type EngineType, type ThreadId, type ThreadPrefs, type WorkspaceId } from "@codeflowai/shared";
import { useChatStore } from "../src/store/chat.ts";
import { useEngineStore } from "../src/store/engine.ts";
import { useEngineKeysStore } from "../src/store/engineKeys.ts";
import { useConfigStore } from "../src/store/config.ts";
import { formatContextWindow } from "../src/utils/formatContextWindow.ts";

for (const engine of ["codex", "claude"] as EngineType[]) {
  test(`${engine} 新会话按目录标准档或最大窗口创建且不请求账号偏好`, async t => {
    setActivePinia(createPinia());
    const chat = useChatStore();
    const engines = useEngineStore();
    const workspaceId = "client:maximum-window" as WorkspaceId;
    useConfigStore().$patch({ authMode: "account", sessionToken: "test-session" });
    engines.activeWorkspaceId = workspaceId;
    engines.engines = [{ engineType: engine, installed: true, version: "test", binPath: engine, error: null,
      models: [{ id: "test-model", displayName: "测试", isDefault: true, contextWindow: 200_000, maxContextWindow: 800_000 }],
      features: { streaming: true, reasoning: true, toolUse: true, imageInput: true, sessionContinuation: true } }];
    t.mock.method(engines, "refresh", async () => {});
    t.mock.method(useEngineKeysStore(), "refresh", async () => {});
    t.mock.method(chat, "refreshThreads", async () => {});
    const requests: string[] = [];
    let submittedPrefs: ThreadPrefs | null = null;
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      requests.push(path);
      if (path === "/api/threads/latest-prefs") return Response.json({ ok: true,
        prefs: { model: "test-model", contextWindow: 32_000, autoCompactPct: 80 } });
      assert.equal(path, "/api/threads/create");
      submittedPrefs = JSON.parse(String(init?.body)).initialPrefs;
      return Response.json({ ok: true, threadId: "maximum-thread" });
    };
    const context = { serverWsOrigin: "ws://localhost:39280", sessionToken: "test-session", webSessionId: "test",
      ensureSession: async () => "test-session", clearSession() {} };
    await chat.createThread(context, { workspaceId, engine, title: "最大窗口" });
    // Codex 默认标准档，Claude 保持目录最大窗口。
    const expectedWindow = engine === "codex" ? 200_000 : 800_000;
    assert.equal((submittedPrefs as ThreadPrefs | null)?.contextWindow, expectedWindow);
    assert.equal((submittedPrefs as ThreadPrefs | null)?.contextWindowTier, engine === "codex" ? "standard" : null);
    assert.equal((submittedPrefs as ThreadPrefs | null)?.autoCompactPct, 80);
    assert.equal(chat.threadPrefsByThreadId["maximum-thread" as ThreadId]?.contextWindow, expectedWindow);
    assert.deepEqual(requests, ["/api/threads/latest-prefs", "/api/threads/create"]);
  });
}

test("聊天输入框提供标准/扩展两档窗口并在首条消息后锁定", () => {
  const source = readFileSync(new URL("../src/features/composer/components/chat-composer.vue", import.meta.url), "utf8");
  assert.match(source, /getModelContextWindowTiers/u);
  assert.match(source, /标准 \{\{ formatContextWindow\(contextWindowTiers\.standard\) \}\}/u);
  assert.match(source, /扩展 \{\{ formatContextWindow\(contextWindowTiers\.extended\) \}\}/u);
  assert.match(source, /:disabled="threadConfigLocked"/u);
});

test("上下文窗口缩写统一保留两位小数", () => {
  assert.equal(formatContextWindow(1_048_576), "1.05M");
  assert.equal(formatContextWindow(1_000_000), "1.00M");
  assert.equal(formatContextWindow(500_000), "500.00K");
  assert.equal(formatContextWindow(258_456), "258.46K");
  assert.equal(formatContextWindow(512), "512");
});
