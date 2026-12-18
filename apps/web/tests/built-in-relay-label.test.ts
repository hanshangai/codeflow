import assert from "node:assert/strict";
import test from "node:test";
import type { EngineKeyEntry } from "@codeflowai/shared";
import {
  ANTHROPIC_RELAY_TARGET,
  CODEX_RELAY_TARGET,
  DEEPSEEK_RELAY_TARGET,
  MOONSHOT_RELAY_TARGET,
  QWEN_RELAY_TARGET,
  ZAI_RELAY_TARGET,
  displayBuiltInRelayKeyLabel,
} from "../src/features/settings/composables/useBuiltInRelayKey.ts";

const legacyKey: EngineKeyEntry = {
  id: "legacy-relay",
  source: "builtin",
  label: "CodeFlow 内置中转（Claude）",
  engine: "claude",
  providerId: "moonshot",
  apiKey: "",
  baseUrl: null,
  isActive: true,
  createdAt: 1,
  updatedAt: 1,
};

test("内置中转按所属供应商展示已有 Key", () => {
  for (const [target, label] of [
    [CODEX_RELAY_TARGET, "CodeFlow 内置中转（Codex）"],
    [ANTHROPIC_RELAY_TARGET, "CodeFlow 内置中转（Claude）"],
    [DEEPSEEK_RELAY_TARGET, "CodeFlow 内置中转（DeepSeek）"],
    [MOONSHOT_RELAY_TARGET, "CodeFlow 内置中转（Moonshot / Kimi）"],
    [QWEN_RELAY_TARGET, "CodeFlow 内置中转（Qwen）"],
    [ZAI_RELAY_TARGET, "CodeFlow 内置中转（Z.AI）"],
  ] as const) {
    const key = { ...legacyKey, engine: target.engine, providerId: target.providerId };
    assert.equal(displayBuiltInRelayKeyLabel(key, target), label);
  }
});

test("自配 Key 和无中转目标的 Key 显示原标签", () => {
  const customKey = { ...legacyKey, source: "user_configured" as const, label: "我的 Kimi 密钥" };
  assert.equal(displayBuiltInRelayKeyLabel(customKey, null), "我的 Kimi 密钥");
  assert.equal(displayBuiltInRelayKeyLabel({ ...customKey, label: "CodeFlow 内置中转备份" }, MOONSHOT_RELAY_TARGET), "CodeFlow 内置中转备份");
  assert.equal(displayBuiltInRelayKeyLabel(legacyKey, null), "CodeFlow 内置中转（Claude）");
});

test("来源未确认的 Key 显示历史 Key", () => {
  const unknownKey = { ...legacyKey, source: "unknown" as const };
  assert.equal(displayBuiltInRelayKeyLabel(unknownKey, MOONSHOT_RELAY_TARGET), "历史 Key");
});
