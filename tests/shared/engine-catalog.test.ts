import test from "node:test";
import assert from "node:assert/strict";

import {
  ANTIGRAVITY_MODELS,
  assertReasoningEffortSupportedForModel,
  CODEX_MODELS,
  CLAUDE_MODELS,
  DSH_MODELS,
  filterEngineModelsByProviderIds,
  getDefaultEngineModel,
  getActiveEngineModelProviders,
  getDefaultEngineProviderId,
  getEngineModelInfo,
  getEngineModelProviderId,
  getSupportedReasoningEffortsForProvider,
  isEngineProviderAllowed,
  mergeEngineModelsWithCustomModels,
  normalizeEngineKeyProviderId,
  resolveCatalogDefaultThreadPrefs,
  resolveThreadPrefsWithCatalogDefaults,
  toEngineModelInfoFromCustomModel,
} from "../../packages/shared/src/engineCatalog.ts";
import { calculateRelayCostMicros } from "../../packages/shared/src/types/relayPricing.ts";

test("Moonshot is absent from the selectable catalog and saved Kimi thread IDs are preserved", () => {
  assert.ok(CLAUDE_MODELS.every(model => model.providerId !== "moonshot"));
  assert.ok(getActiveEngineModelProviders("claude").every(provider => provider.providerId !== "moonshot"));
  for (const model of ["kimi-k3", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k2.7-code", "kimi-k3[1m]"]) {
    assert.equal(getEngineModelInfo("claude", model), null);
    assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model }).model, model);
  }
  assert.equal(getEngineModelProviderId("claude", "kimi-k3"), "moonshot");
  const legacyModels = [
    { id: "legacy-custom", displayName: "Legacy custom", providerId: "moonshot" as const, isDefault: false },
    { id: "kimi-k3", displayName: "Kimi", providerId: "anthropic" as const, isDefault: false },
  ];
  assert.deepEqual(mergeEngineModelsWithCustomModels("claude", CLAUDE_MODELS, legacyModels), CLAUDE_MODELS);
});

test("Claude Fable 5.2 is the default 1M model", () => {
  const defaultModel = getDefaultEngineModel("claude");
  assert.equal(defaultModel?.id, "claude-fable-5-2");
  assert.equal(defaultModel?.displayName, "Claude Fable 5.2");
  assert.equal(defaultModel?.contextWindow, 1_000_000);
  assert.equal(defaultModel?.defaultReasoningEffort, "high");
});

test("Claude Fable 5.1 is exposed as an opt-in native 1M model", () => {
  const fable51 = getEngineModelInfo("claude", "claude-fable-5-1");
  assert.equal(fable51?.displayName, "Claude Fable 5.1");
  assert.equal(fable51?.providerId, "anthropic");
  assert.equal(fable51?.isDefault, false);
  assert.deepEqual(
    fable51?.supportedReasoningEfforts?.map((item) => item.reasoningEffort),
    ["low", "medium", "high", "xhigh", "max"],
  );
  assert.equal(fable51?.defaultReasoningEffort, "high");
  assert.deepEqual(fable51?.inputModalities, ["text", "image"]);
  assert.equal(fable51?.contextWindow, 1_000_000);
  assert.equal(fable51?.supports1MContext ?? false, false);
  assert.equal(fable51?.maxContextWindow ?? null, null);
  assert.equal(
    resolveThreadPrefsWithCatalogDefaults("claude", { model: "claude-fable-5-1", contextWindow: 1_000_000 }).contextWindow,
    1_000_000,
  );
});

test("Claude Opus 5.5 is exposed as an opt-in native 1M model", () => {
  const opus55 = getEngineModelInfo("claude", "claude-opus-5-5");
  assert.equal(opus55?.displayName, "Claude Opus 5.5");
  assert.equal(opus55?.providerId, "anthropic");
  assert.equal(opus55?.isDefault, false);
  assert.deepEqual(
    opus55?.supportedReasoningEfforts?.map((item) => item.reasoningEffort),
    ["low", "medium", "high", "xhigh", "max"],
  );
  assert.equal(opus55?.defaultReasoningEffort, "medium");
  assert.deepEqual(opus55?.inputModalities, ["text", "image"]);
  assert.equal(opus55?.contextWindow, 1_000_000);
  assert.equal(opus55?.supports1MContext ?? false, false);
  assert.equal(opus55?.maxContextWindow ?? null, null);
  assert.equal(
    resolveThreadPrefsWithCatalogDefaults("claude", { model: "claude-opus-5-5", contextWindow: 200_000 }).contextWindow,
    1_000_000,
  );
  assert.throws(() => assertReasoningEffortSupportedForModel("claude", "claude-opus-5-5", "ultra"), /不支持/);
});

test("Claude Opus 5 is exposed as fixed 200K and 1M entries", () => {
  const baseModel = getEngineModelInfo("claude", "claude-opus-5");
  const oneMillionModel = getEngineModelInfo("claude", "claude-opus-5[1m]");
  assert.equal(baseModel?.displayName, "Claude Opus 5");
  assert.equal(baseModel?.contextWindow, 200_000);
  assert.deepEqual(baseModel?.supportedReasoningEfforts?.map((item) => item.reasoningEffort), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(baseModel?.defaultReasoningEffort, "high");
  assert.equal(oneMillionModel?.displayName, "Claude Opus 5 1M");
  assert.equal(oneMillionModel?.contextWindow, 1_000_000);
  assert.equal(oneMillionModel?.defaultReasoningEffort, "high");
  assert.equal(oneMillionModel?.supports1MContext ?? false, false);
  assert.equal(oneMillionModel?.maxContextWindow ?? null, null);
});

test("Claude catalog retains the two latest releases in each Anthropic model family", () => {
  assert.deepEqual(CLAUDE_MODELS.filter((model) => model.providerId === "anthropic").map((model) => model.id), [
    "claude-fable-5-2", "claude-fable-5-1",
    "claude-opus-5-5", "claude-opus-5", "claude-opus-5[1m]",
    "claude-sonnet-5-5", "claude-sonnet-5",
    "claude-haiku-5-5", "claude-haiku-4-5-20251001",
  ]);
});

test("Claude catalog defaults resolve to Fable 5.2 with a 1M window", () => {
  const defaults = resolveCatalogDefaultThreadPrefs("claude");
  assert.equal(defaults.model, "claude-fable-5-2");
  assert.equal(defaults.contextWindow, 1_000_000);
  assert.equal(defaults.effort, "high");
});

test("Claude catalog exposes supported DeepSeek models without retired Flash entries", () => {
  const deepseekModels = CLAUDE_MODELS.filter((item) => item.id.startsWith("deepseek-"));
  assert.deepEqual(
    deepseekModels.map((item) => item.id),
    ["deepseek-flash", "deepseek-v4-pro"],
  );

  for (const model of deepseekModels) {
    assert.equal(model.providerId, "deepseek");
    assert.equal(model.providerLabel, "DeepSeek");
    assert.equal(model.defaultReasoningEffort, "high");
    assert.deepEqual(
      model.supportedReasoningEfforts?.map((item) => item.reasoningEffort),
      ["low", "high", "max"],
    );
    assert.deepEqual(model.inputModalities, model.id === "deepseek-v4-pro" ? ["text"] : ["text", "image"]);
  }
  assert.equal(getEngineModelInfo("claude", "deepseek-flash")?.displayName, "DeepSeek V4.1 Flash 1M");
  // 合并前的显式 [1m] 变体按静默别名归一为合并后的条目，不提示下线。
  const silentAliasedFlash = getEngineModelInfo("claude", "deepseek-flash[1m]");
  assert.equal(silentAliasedFlash?.id, "deepseek-flash");
  assert.equal(silentAliasedFlash?.displayName, "DeepSeek V4.1 Flash 1M");
  assert.doesNotMatch(silentAliasedFlash?.displayName ?? "", /已下线/);
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "deepseek-flash" }).contextWindow, 1_000_000);
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "deepseek-flash[1m]" }).contextWindow, 1_000_000);
  // 读取时归一：历史会话的显式 [1m] 变体直接换成合并后的 ID，不保留旧变体。
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "deepseek-flash[1m]" }).model, "deepseek-flash");
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "deepseek-v4-pro", effort: "low" }).effort, "low");
  assert.equal(getEngineModelInfo("claude", "deepseek-v4-pro")?.contextWindow, 1_000_000);
});

test("retired DeepSeek aliases retain historical capabilities without reappearing in selectors", () => {
  for (const modelId of ["deepseek-v4-flash", "deepseek-v4-flash[1m]", "deepseek-v4-flash-vision-exp", "deepseek-v4-flash-vision-exp[1m]"]) {
    assert.equal(CLAUDE_MODELS.some((model) => model.id === modelId), false);
    const legacy = getEngineModelInfo("claude", modelId);
    assert.equal(legacy?.id, modelId);
    assert.match(legacy?.displayName ?? "", /已下线/);
    assert.deepEqual(legacy?.inputModalities, ["text", "image"]);
    assert.deepEqual(legacy?.supportedReasoningEfforts?.map((item) => item.reasoningEffort), ["low", "high", "max"]);
    assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: modelId }).model, modelId);
  }
  assert.equal(getEngineModelInfo("claude", "deepseek-v4-flash")?.contextWindow, 1_000_000);
  assert.equal(getEngineModelInfo("claude", "deepseek-v4-flash[1m]")?.contextWindow, 1_000_000);
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "deepseek-v4-flash-vision-exp" }).contextWindow, 1_000_000);
  assert.equal(getEngineModelInfo("claude", "deepseek-v4-flash", filterEngineModelsByProviderIds(CLAUDE_MODELS, ["anthropic"])), null);
});

test("Sonnet 5 exposes native 1M, images and the advanced effort ladder", () => {
  const model = getEngineModelInfo("claude", "claude-sonnet-5");
  assert.equal(model?.providerId, "anthropic");
  assert.equal(model?.contextWindow, 1_000_000);
  assert.equal(model?.isDefault, false);
  assert.deepEqual(model?.inputModalities, ["text", "image"]);
  assert.deepEqual(model?.supportedReasoningEfforts?.map((item) => item.reasoningEffort), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(model?.defaultReasoningEffort, "high");
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "claude-sonnet-5", contextWindow: 200_000 }).contextWindow, 1_000_000);
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "claude-sonnet-5[1m]", "max"));
  assert.throws(() => assertReasoningEffortSupportedForModel("claude", "claude-sonnet-5", "ultra"), /不支持/);
});

test("GLM 5.3 models expose 1M and documented efforts with vision limited to Flash", () => {
  for (const modelId of ["glm-5.3", "glm-5.3-flash"]) {
    const model = getEngineModelInfo("claude", modelId);
    assert.equal(model?.providerId, "zai");
    assert.equal(model?.contextWindow, 1_000_000);
    assert.deepEqual(model?.inputModalities, modelId === "glm-5.3" ? ["text"] : ["text", "image"]);
    assert.deepEqual(model?.supportedReasoningEfforts?.map((item) => item.reasoningEffort), ["low", "high", "max"]);
    assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: modelId }).effort, "max");
    assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", `${modelId}[1m]`, "low"));
    assert.throws(() => assertReasoningEffortSupportedForModel("claude", `${modelId}[1m]`, "medium"), /不支持/);
  }
});

test("Haiku 4.5 remains available without adjustable reasoning effort", () => {
  const model = getEngineModelInfo("claude", "claude-haiku-4-5-20251001");
  assert.deepEqual(model?.supportedReasoningEfforts, []);
  assert.equal(model?.defaultReasoningEffort, null);
});

test("GLM and Qwen expose the two latest compatible versions", () => {
  assert.deepEqual(CLAUDE_MODELS.filter((model) => model.providerId === "zai").map((model) => model.id), [
    "glm-5.4", "glm-5.3", "glm-5.3-flash",
  ]);
  assert.deepEqual(CLAUDE_MODELS.filter((model) => model.providerId === "qwen").map((model) => model.id), [
    "qwen4-max", "qwen3.8-max", "qwen3.8-flash",
  ]);
  assert.equal(getEngineModelInfo("claude", "glm-5.4")?.contextWindow, 1_000_000);
  assert.equal(getEngineModelInfo("claude", "qwen4-max")?.contextWindow, 983_616);
});

test("model catalogs declare provider metadata for grouped selectors", () => {
  assert.deepEqual(
    [...new Set(CLAUDE_MODELS.map((item) => item.providerLabel))],
    ["Anthropic Claude", "DeepSeek", "Z.AI / 智谱", "Qwen Cloud"],
  );
  assert.deepEqual(
    [...new Set(CODEX_MODELS.map((item) => item.providerLabel))],
    ["OpenAI"],
  );
});

test("provider helpers map model ids and key providers by engine", () => {
  assert.equal(getDefaultEngineProviderId("claude"), "anthropic");
  assert.equal(getDefaultEngineProviderId("codex"), "openai");
  assert.equal(getEngineModelProviderId("claude", "claude-fable-5-1"), "anthropic");
  assert.equal(getEngineModelProviderId("claude", "claude-fable-5"), "anthropic");
  assert.equal(getEngineModelProviderId("claude", "claude-opus-5"), "anthropic");
  assert.equal(getEngineModelProviderId("claude", "claude-opus-4-8"), "anthropic");
  assert.equal(getEngineModelProviderId("claude", "deepseek-flash"), "deepseek");
  assert.equal(getEngineModelProviderId("claude", "deepseek-flash[1m]"), "deepseek");
  assert.equal(getEngineModelProviderId("claude", "deepseek-v4-pro"), "deepseek");
  assert.equal(getEngineModelProviderId("claude", "deepseek-v4-pro[1m]"), "deepseek");
  assert.equal(getEngineModelProviderId("claude", "deepseek-v4-flash[1m]"), "deepseek");
  assert.equal(getEngineModelProviderId("claude", "kimi-k3"), "moonshot");
  assert.equal(getEngineModelProviderId("claude", "kimi-k2.6"), "moonshot");
  assert.equal(getEngineModelProviderId("claude", "glm-5.1"), "zai");
  assert.equal(getEngineModelProviderId("claude", "qwen3.7-max"), "qwen");
  assert.equal(getEngineModelProviderId("codex", "gpt-5.5"), "openai");
  assert.equal(getEngineModelProviderId("codex", "gpt-6.1-sol"), "openai");
  assert.equal(getEngineModelProviderId("codex", "gpt-6-sol"), "openai");
  assert.equal(getEngineModelProviderId("codex", "gpt-6.3-astra"), "openai");
  assert.equal(normalizeEngineKeyProviderId("claude", null), "anthropic");
  assert.equal(normalizeEngineKeyProviderId("claude", "deepseek"), "deepseek");
  assert.equal(normalizeEngineKeyProviderId("claude", "moonshot"), "moonshot");
  assert.equal(normalizeEngineKeyProviderId("claude", "zai"), "zai");
  assert.equal(normalizeEngineKeyProviderId("claude", "qwen"), "qwen");
  assert.equal(normalizeEngineKeyProviderId("codex", "deepseek"), null);
  assert.equal(normalizeEngineKeyProviderId("codex", "qwen"), null);
  assert.equal(isEngineProviderAllowed("codex", "openai"), true);
  assert.deepEqual(
    filterEngineModelsByProviderIds(CLAUDE_MODELS, ["deepseek"]).map((item) => item.id),
    ["deepseek-flash", "deepseek-v4-pro"],
  );
  assert.deepEqual(
    filterEngineModelsByProviderIds(CLAUDE_MODELS, ["qwen"]).map((item) => item.id),
    ["qwen4-max", "qwen3.8-max", "qwen3.8-flash"],
  );
});

test("Claude catalog does not expose deprecated DeepSeek compatibility aliases", () => {
  // 注意：`deepseek-flash[1m]` 是静默归一条目（见上文 Flash 合并用例），不属于此处断言为 null 的弃用别名。
  assert.equal(getEngineModelInfo("claude", "deepseek-v4-pro[1m]"), null);
  assert.equal(getEngineModelInfo("claude", "deepseek-chat"), null);
  assert.equal(getEngineModelInfo("claude", "deepseek-reasoner"), null);
});

test("Codex defaults to GPT-6.2 Sol with a 500K standard tier, high effort and standard service", () => {
  const defaultModel = getDefaultEngineModel("codex");
  assert.equal(defaultModel?.id, "gpt-6.2-sol");
  assert.equal(defaultModel?.contextWindow, 500_000);
  const defaults = resolveCatalogDefaultThreadPrefs("codex");
  assert.equal(defaults.model, "gpt-6.2-sol");
  assert.equal(defaults.effort, "high");
  assert.equal(defaults.autoCompactPct, 95);
  assert.equal(defaults.contextWindow, 500_000);
  assert.equal(defaults.contextWindowTier, "standard");
  assert.equal(defaults.serviceTier, null);
});

test("Codex catalog puts 6.3 first while GPT-6.2 Sol stays the default", () => {
  assert.deepEqual(CODEX_MODELS.map((item) => item.id), [
    "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol",
  ]);
  assert.equal(CODEX_MODELS[0]?.id, "gpt-6.3-astra");
  assert.equal(getDefaultEngineModel("codex")?.id, "gpt-6.2-sol");
  for (const modelId of ["gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.4", "gpt-5.4-mini"]) {
    assert.equal(getEngineModelInfo("codex", modelId), null);
  }
});

test("GPT-6.3 Astra 支持 low 到 ultra、Fast 与 1.05M 窗口", () => {
  const model = getEngineModelInfo("codex", "gpt-6.3-astra");
  assert.equal(model?.displayName, "GPT-6.3 Astra");
  assert.equal(model?.isDefault, false);
  assert.deepEqual(model?.inputModalities, ["text", "image"]);
  assert.deepEqual(
    model?.supportedReasoningEfforts?.map((item) => item.reasoningEffort),
    ["low", "medium", "high", "xhigh", "max", "ultra"],
  );
  assert.equal(model?.defaultReasoningEffort, "high");
  assert.equal(model?.baseContextWindow, 272_000);
  assert.equal(model?.maxContextWindow, 1_050_000);
  assert.equal(model?.supportsFastMode, true);
  assert.equal(model?.supports1MContext, true);
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("codex", "gpt-6.3-astra", "ultra"));
  assert.equal(
    resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-6.3-astra" }).contextWindow,
    272_000,
  );
  assert.equal(
    resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-6.3-astra", contextWindowTier: "extended" }).contextWindow,
    1_050_000,
  );
});

test("已下线的 GPT-6 Astra/Luna 迁移到当前内置模型", () => {
  assert.equal(getEngineModelInfo("codex", "gpt-6-astra"), null);
  assert.equal(getEngineModelInfo("codex", "gpt-6-luna"), null);
  assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-6-astra" }).model, "gpt-6.3-astra");
  assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-6-luna" }).model, "gpt-6.2-sol");
});

test("会话读取时迁移已知退役型号，并按目标模型解析偏好", () => {
  const codex = resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-5.6-sol", effort: "none", serviceTier: "fast" });
  assert.equal(codex.model, "gpt-6.2-sol");
  assert.equal(codex.effort, "high");
  assert.equal(codex.contextWindow, 500_000);
  assert.equal(codex.contextWindowTier, "standard");
  assert.equal(codex.serviceTier, "fast");
  const gpt6Sol = resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-6-sol", contextWindow: 1_050_000 });
  assert.equal(gpt6Sol.model, "gpt-6.1-sol");
  assert.equal(gpt6Sol.contextWindow, 500_000);
  assert.equal(gpt6Sol.contextWindowTier, "standard");
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "claude-fable-5[1m]" }).model, "claude-fable-5-2");
  assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: "unknown-model" }).model, "unknown-model");
  const custom = [{ id: "gpt-5.6-sol", displayName: "Custom model", isDefault: false, contextWindow: 200_000 }];
  const matchingCustom = resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-5.6-sol" }, [...CODEX_MODELS, ...custom]);
  assert.equal(matchingCustom.model, "gpt-5.6-sol");
  assert.equal(matchingCustom.contextWindow, 200_000);
});

test("GPT-6.1 Sol exposes its documented effort ladder and Fast mode", () => {
  const model = getEngineModelInfo("codex", "gpt-6.1-sol");
  assert.equal(model?.displayName, "GPT-6.1 Sol");
  assert.equal(model?.providerId, "openai");
  assert.equal(model?.isDefault, false);
  assert.deepEqual(model?.inputModalities, ["text", "image"]);
  assert.deepEqual(
    model?.supportedReasoningEfforts?.map((item) => item.reasoningEffort),
    ["low", "medium", "high", "xhigh", "max", "ultra"],
  );
  assert.equal(model?.defaultReasoningEffort, "high");
  assert.equal(model?.contextWindow, 1_000_000);
  assert.equal(model?.baseContextWindow, 500_000);
  assert.equal(model?.maxContextWindow, 1_000_000);
  assert.equal(model?.supports1MContext, true);
  assert.equal(model?.supportsFastMode, true);
  assert.throws(() => assertReasoningEffortSupportedForModel("codex", "gpt-6.1-sol", "none"), /不支持/);
  assert.throws(() => assertReasoningEffortSupportedForModel("codex", "gpt-6.1-sol", "minimal"), /不支持/);
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("codex", "gpt-6.1-sol", "ultra"));
  assert.equal(
    resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-6.1-sol", serviceTier: "fast" }).serviceTier,
    "fast",
  );
  assert.equal(
    resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-6.1-sol", contextWindow: 200_000 }).contextWindow,
    500_000,
  );
  assert.equal(
    resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-6.1-sol", contextWindowTier: "extended" }).contextWindow,
    1_000_000,
  );
});

test("Codex Fast mode is exposed as a model capability for eligible GPT models", () => {
  assert.equal(getEngineModelInfo("codex", "gpt-6.3-astra")?.supportsFastMode, true);
  assert.equal(getEngineModelInfo("codex", "gpt-6.1-sol")?.supportsFastMode, true);
  assert.equal(getEngineModelInfo("codex", "gpt-6.2-sol")?.supportsFastMode, true);
  assert.equal(getEngineModelInfo("codex", "gpt-6.2-astra")?.supportsFastMode, true);
});

test("Codex service tier is kept only for Fast-capable Codex models", () => {
  assert.equal(
    resolveThreadPrefsWithCatalogDefaults("codex", { model: "gpt-6.2-sol", serviceTier: "fast" }).serviceTier,
    "fast",
  );
  assert.equal(
    resolveThreadPrefsWithCatalogDefaults("codex", { model: "custom-codex-model", serviceTier: "fast" }).serviceTier,
    null,
  );
  assert.equal(
    resolveThreadPrefsWithCatalogDefaults("claude", { model: "claude-fable-5", serviceTier: "fast" }).serviceTier,
    null,
  );
});

test("GPT 默认使用标准档，仅在显式开启且模型支持时保留 Fast", () => {
  assert.equal(resolveThreadPrefsWithCatalogDefaults("codex").serviceTier, null);
  for (const model of CODEX_MODELS) {
    assert.equal(
      resolveThreadPrefsWithCatalogDefaults("codex", { model: model.id }).serviceTier,
      null,
      model.id,
    );
    assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: model.id, serviceTier: null }).serviceTier, null);
    assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: model.id, serviceTier: "fast" }).serviceTier, model.supportsFastMode ? "fast" : null);
  }
  assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: "unknown-model" }).serviceTier, null);
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude").serviceTier, null);
  const models = [{ ...CODEX_MODELS[0]!, supportsFastMode: false, isDefault: true }];
  assert.equal(resolveCatalogDefaultThreadPrefs("codex", models).serviceTier, null);
  assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: models[0]!.id }, models).serviceTier, null);
});

test("GPT-6.2 Sol and Astra expose the supported reasoning ladder and two window tiers", () => {
  for (const modelId of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
    const model = getEngineModelInfo("codex", modelId);
    assert.deepEqual(model?.supportedReasoningEfforts?.map((item) => item.reasoningEffort), ["low", "medium", "high", "xhigh", "max", "ultra"]);
    assert.deepEqual(model?.inputModalities, ["text", "image"]);
    const standard = resolveThreadPrefsWithCatalogDefaults("codex", { model: modelId });
    assert.equal(standard.contextWindow, model?.baseContextWindow);
    assert.equal(standard.contextWindowTier, "standard");
    const extended = resolveThreadPrefsWithCatalogDefaults("codex", { model: modelId, contextWindowTier: "extended" });
    assert.equal(extended.contextWindow, 872_000);
    assert.equal(extended.contextWindowTier, "extended");
  }
});

test("GPT 默认标准档且忽略历史窗口值，扩展档使用最大窗口", () => {
  const models = [{ id: "context-model", displayName: "Context", isDefault: true,
    contextWindow: 200_000, maxContextWindow: 800_000, supports1MContext: false }];
  for (const legacy of [undefined, 150_000, 800_000, 1_000_000]) {
    assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: "context-model", contextWindow: legacy }, models).contextWindow, 200_000);
  }
  assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: "context-model", contextWindowTier: "extended" }, models).contextWindow, 800_000);
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "context-model" }, models).contextWindow, 800_000);
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "context-model", contextWindow: 50_000 }, models).contextWindow, 800_000);
});

test("仅声明最大容量的旧自定义模型不被缺省容量抬高", () => {
  const models = [{ id: "max-only-model", displayName: "Max only", isDefault: true, maxContextWindow: 128_000 }];
  for (const engine of ["codex", "claude"] as const) {
    assert.equal(resolveCatalogDefaultThreadPrefs(engine, models).contextWindow, 128_000);
    assert.equal(resolveThreadPrefsWithCatalogDefaults(engine, { model: "max-only-model", contextWindow: 32_000 }, models).contextWindow, 128_000);
  }
});

test("provider effort options follow engine/provider capabilities", () => {
  assert.deepEqual(
    getSupportedReasoningEffortsForProvider("codex", "openai").map((item) => item.reasoningEffort),
    ["low", "medium", "high", "xhigh", "max", "ultra"],
  );
  assert.deepEqual(
    getSupportedReasoningEffortsForProvider("claude", "deepseek").map((item) => item.reasoningEffort),
    ["low", "high", "max"],
  );
  assert.deepEqual(
    getSupportedReasoningEffortsForProvider("claude", "anthropic").map((item) => item.reasoningEffort),
    ["low", "medium", "high", "xhigh", "max"],
  );
  assert.deepEqual(getSupportedReasoningEffortsForProvider("claude", "moonshot"), []);
  assert.deepEqual(getSupportedReasoningEffortsForProvider("claude", "zai").map((item) => item.reasoningEffort), ["low", "high", "max"]);
  assert.deepEqual(getSupportedReasoningEffortsForProvider("claude", "qwen"), []);
});

test("thread prefs resolver repairs stale or unsupported historical effort values", () => {
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "qwen4-max", effort: "max" }).effort, null);
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "deepseek-v4-pro", effort: "medium" }).effort, "high");
});

test("explicit effort validation rejects unsupported model tiers without changing missing-effort defaults", () => {
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "deepseek-flash", "low"));
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "deepseek-flash[1m]", "max"));
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "deepseek-v4-pro", "low"));
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "deepseek-v4-pro[1m]", "low"));
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "deepseek-v4-flash", "low"));
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "deepseek-v4-flash", "max"));
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "deepseek-v4-pro", "max"));
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "deepseek-v4-pro[1m]", "max"));
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "claude-sonnet-5-5", "max"));
  assert.throws(
    () => assertReasoningEffortSupportedForModel("claude", "deepseek-v4-pro", "medium"),
    /模型「deepseek-v4-pro」不支持思考强度「medium」/,
  );
  assert.throws(
    () => assertReasoningEffortSupportedForModel("claude", "deepseek-v4-pro[1m]", "medium"),
    /模型「deepseek-v4-pro」不支持思考强度「medium」/,
  );
  assert.throws(
    () => assertReasoningEffortSupportedForModel("claude", "claude-haiku-4-5-20251001", "high"),
    /不支持思考强度「high」/,
  );
  assert.throws(
    () => assertReasoningEffortSupportedForModel("claude", "deepseek-v4-pro", "extreme"),
    /不支持的思考强度「extreme」/,
  );
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "vendor/unknown-model", "high"));
  assert.doesNotThrow(() => assertReasoningEffortSupportedForModel("claude", "deepseek-v4-pro", null));
  assert.equal(resolveThreadPrefsWithCatalogDefaults("claude", { model: "deepseek-v4-pro" }).effort, "high");
});

test("custom models merge into catalog with provider metadata", () => {
  const custom = toEngineModelInfoFromCustomModel({
    id: "custom-1",
    engine: "claude",
    providerId: "anthropic",
    modelId: "custom-claude",
    displayName: "Custom Claude",
    inputModalities: ["text"],
    supportedReasoningEfforts: [],
    defaultReasoningEffort: null,
    contextWindow: 200_000,
    maxContextWindow: null,
    supportsFastMode: false,
    supports1MContext: false,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  });
  const merged = mergeEngineModelsWithCustomModels("claude", CLAUDE_MODELS, [custom]);

  assert.equal(getEngineModelInfo("claude", "custom-claude", merged)?.displayName, "Custom Claude");
  assert.equal(getEngineModelProviderId("claude", "custom-claude", merged), "anthropic");
});

test("custom model without effort catalog does not fall back to engine default effort", () => {
  const custom = toEngineModelInfoFromCustomModel({
    id: "custom-2",
    engine: "codex",
    providerId: "openai",
    modelId: "vendor/custom-codex",
    displayName: "Vendor Custom Codex",
    inputModalities: ["text"],
    supportedReasoningEfforts: [],
    defaultReasoningEffort: null,
    contextWindow: 128_000,
    maxContextWindow: null,
    supportsFastMode: false,
    supports1MContext: false,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  });
  const merged = mergeEngineModelsWithCustomModels("codex", CODEX_MODELS, [custom]);

  assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: "vendor/custom-codex" }, merged).effort, null);
});

test("custom model with configured default effort uses that effort", () => {
  const custom = toEngineModelInfoFromCustomModel({
    id: "custom-3",
    engine: "codex",
    providerId: "openai",
    modelId: "vendor/reasoning-codex",
    displayName: "Vendor Reasoning Codex",
    inputModalities: ["text"],
    supportedReasoningEfforts: [{ reasoningEffort: "low", description: "low" }, { reasoningEffort: "high", description: "high" }],
    defaultReasoningEffort: "high",
    contextWindow: 128_000,
    maxContextWindow: null,
    supportsFastMode: true,
    supports1MContext: false,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  });
  const merged = mergeEngineModelsWithCustomModels("codex", CODEX_MODELS, [custom]);

  assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: "vendor/reasoning-codex" }, merged).effort, "high");
  assert.equal(resolveThreadPrefsWithCatalogDefaults("codex", { model: "vendor/reasoning-codex", serviceTier: "fast" }, merged).serviceTier, "fast");
});

test("Antigravity catalog exposes Gemini models and provider mapping", () => {
  const defaultModel = getDefaultEngineModel("antigravity");
  assert.equal(defaultModel?.id, "gemini-4-neon");
  assert.equal(defaultModel?.providerId, "gemini");
  assert.equal(defaultModel?.providerLabel, "Google Gemini");
  assert.equal(defaultModel?.contextWindow, 1_048_576);
  assert.equal(defaultModel?.defaultReasoningEffort, "high");
  assert.deepEqual(defaultModel?.inputModalities, ["text", "image"]);
  assert.deepEqual(
    ANTIGRAVITY_MODELS.map((model) => model.id),
    [
      "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-argon",
      "gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.1-pro",
    ],
  );
  assert.deepEqual(
    getEngineModelInfo("antigravity", "gemini-4-neon")?.supportedReasoningEfforts?.map((item) => item.reasoningEffort),
    ["low", "medium", "high", "xhigh"],
  );
  assert.deepEqual(
    getEngineModelInfo("antigravity", "gemini-4-carbon")?.supportedReasoningEfforts?.map((item) => item.reasoningEffort),
    ["low", "medium", "high"],
  );
  assert.deepEqual(
    getEngineModelInfo("antigravity", "gemini-3.1-pro")?.supportedReasoningEfforts?.map((item) => item.reasoningEffort),
    ["low", "high"],
  );
  assert.equal(getDefaultEngineProviderId("antigravity"), "gemini");
  assert.equal(getEngineModelProviderId("antigravity", "gemini-4-carbon"), "gemini");
  assert.equal(normalizeEngineKeyProviderId("antigravity", null), "gemini");
  assert.equal(normalizeEngineKeyProviderId("antigravity", "gemini"), "gemini");
  assert.equal(normalizeEngineKeyProviderId("antigravity", "openai"), null);
  assert.equal(isEngineProviderAllowed("antigravity", "gemini"), true);
  assert.equal(isEngineProviderAllowed("antigravity", "openai"), false);
  assert.equal(resolveCatalogDefaultThreadPrefs("antigravity").model, "gemini-4-neon");
  assert.equal(resolveCatalogDefaultThreadPrefs("antigravity").contextWindow, 1_048_576);
  assert.equal(resolveThreadPrefsWithCatalogDefaults("antigravity", { model: "gemini-4-neon", effort: "xhigh" }).effort, "xhigh");
  assert.throws(() => assertReasoningEffortSupportedForModel("antigravity", "gemini-4-carbon", "xhigh"), /不支持/);
});

test("Antigravity relay cost treats cached input as part of prompt tokens", () => {
  const snapshot = {
    schemaVersion: "relay-invocation-price/v1" as const,
    configVersion: 1,
    capturedAt: 1,
    costUnit: "micro_yuan" as const,
    priceConfigId: "price-1",
    providerId: "gemini" as const,
    modelVersion: "gemini-4-neon",
    currency: "CNY" as const,
    inputCachedPriceMilliYuanPerMillionTokens: 100,
    inputUncachedPriceMilliYuanPerMillionTokens: 1_000,
    outputPriceMilliYuanPerMillionTokens: 2_000,
  };
  const usage = { inputTokens: 1_000, outputTokens: 500, cachedInputTokens: 400, cacheCreationInputTokens: 0 };
  assert.equal(
    calculateRelayCostMicros("antigravity", usage, snapshot),
    calculateRelayCostMicros("codex", usage, snapshot),
  );
  assert.throws(
    () => calculateRelayCostMicros("antigravity", { ...usage, cachedInputTokens: 1_001 }, snapshot),
    /cachedInputTokens 不能大于 inputTokens/,
  );
});

test("DSH catalog exposes DeepSeek models and provider mapping", () => {
  const defaultModel = getDefaultEngineModel("dsh");
  assert.equal(defaultModel?.id, "deepseek-flash");
  assert.equal(defaultModel?.providerId, "deepseek");
  assert.equal(defaultModel?.providerLabel, "DeepSeek");
  assert.equal(defaultModel?.contextWindow, 1_000_000);
  assert.equal(defaultModel?.defaultReasoningEffort, "high");
  assert.deepEqual(defaultModel?.inputModalities, ["text", "image"]);
  assert.deepEqual(DSH_MODELS.map((model) => model.id), ["deepseek-flash", "deepseek-v4-pro"]);
  assert.deepEqual(
    getEngineModelInfo("dsh", "deepseek-flash")?.supportedReasoningEfforts?.map((item) => item.reasoningEffort),
    ["none", "low", "high", "max"],
  );
  assert.equal(getDefaultEngineProviderId("dsh"), "deepseek");
  assert.equal(getEngineModelProviderId("dsh", "deepseek-v4-pro"), "deepseek");
  assert.equal(normalizeEngineKeyProviderId("dsh", null), "deepseek");
  assert.equal(normalizeEngineKeyProviderId("dsh", "deepseek"), "deepseek");
  assert.equal(normalizeEngineKeyProviderId("dsh", "anthropic"), null);
  assert.equal(isEngineProviderAllowed("dsh", "deepseek"), true);
  assert.equal(isEngineProviderAllowed("dsh", "anthropic"), false);
  assert.equal(isEngineProviderAllowed("claude", "deepseek"), true);
  assert.equal(resolveCatalogDefaultThreadPrefs("dsh").model, "deepseek-flash");
  // 旧默认 deepseek-v4-flash 已下线，历史 DSH 会话偏好归一到多模态 deepseek-flash。
  assert.equal(resolveThreadPrefsWithCatalogDefaults("dsh", { model: "deepseek-v4-flash" }).model, "deepseek-flash");
  assert.equal(resolveThreadPrefsWithCatalogDefaults("dsh", { model: "deepseek-v4-flash[1m]" }).model, "deepseek-flash");
  assert.equal(resolveThreadPrefsWithCatalogDefaults("dsh", { model: "deepseek-v4-pro", effort: "none" }).effort, "none");
  assert.throws(() => assertReasoningEffortSupportedForModel("dsh", "deepseek-flash", "medium"), /不支持/);
});
