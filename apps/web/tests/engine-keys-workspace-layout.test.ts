import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const panelSource = fs.readFileSync("apps/web/src/features/settings/components/engine-keys-panel.vue", "utf8");
const downloadSource = fs.readFileSync("apps/web/src/features/desktop/components/desktop-download-page.vue", "utf8");

/** 截取指定选择器的声明块，便于锁定关键布局约束。 */
function ruleBody(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  if (start < 0) return "";
  const end = source.indexOf("}", start);
  return end < 0 ? "" : source.slice(start, end);
}

test("模型配置单栏空态不保留隐藏模型面板的空白网格列", () => {
  assert.match(panelSource, /const showCustomModelsPanel = computed/u);
  assert.match(panelSource, /:class="\{ 'is-models-hidden': !showCustomModelsPanel \}"/u);
  assert.match(panelSource, /v-show="showCustomModelsPanel"/u);
  const bodyRule = ruleBody(panelSource, ".ek-panel--fill .ek-panel__body.is-models-hidden");
  assert.match(bodyRule, /grid-template-columns: minmax\(0, 1fr\)/u);
  assert.match(bodyRule, /grid-template-rows: auto/u);
  const emptyRule = ruleBody(panelSource, ".ek-panel--fill .ek-panel__body.is-models-hidden .ek-panel__empty");
  assert.match(emptyRule, /max-width: 560px/u);
});

test("模型配置统一标题栏添加密钥并区分远程 Gemini 能力边界", () => {
  assert.match(panelSource, /<div v-if="canUseEngineKeyRoute" class="ek-panel__detail-actions">/u);
  assert.match(panelSource, /当前为远程登录工作区，Google 账号登录和内置 Gemini 模型仅支持桌面端本地工作区/u);
  assert.doesNotMatch(panelSource, /emptyStateDescription|<h3>连接你的模型服务<\/h3>/u);
});

test("下载步骤无截图时正文占满两列", () => {
  assert.match(ruleBody(downloadSource, ".download-step__body:only-child"), /grid-column: 1 \/ -1/u);
});
