import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");

test("新建会话说明每个引擎支持的模型服务", () => {
  const source = fs.readFileSync(path.join(root, "src/features/threads/components/create-thread-modal.vue"), "utf8");
  assert.match(source, /支持模型：/);
  assert.match(source, /Anthropic Claude/);
  assert.doesNotMatch(source, /Kimi|Moonshot/);
  assert.match(source, /zai: "GLM"/);
  assert.match(source, /qwen: "Qwen"/);
  assert.match(source, /OpenAI GPT/);
  assert.match(source, /Google Gemini/);
  assert.match(source, /getActiveEngineModelProviders/);
  assert.doesNotMatch(source, /engineProviderHint|创建后可在输入框下方切换具体模型|如需 DeepSeek/);
});

test("新建会话在引擎未安装时提示安装并保持后台自动更新", () => {
  const source = fs.readFileSync(path.join(root, "src/features/threads/components/create-thread-modal.vue"), "utf8");
  assert.match(source, /isEngineCliConfirmedMissing/);
  assert.match(source, /selectedEngineCliMissing/);
  assert.match(source, /selectedEngineLabel/);
  assert.match(source, /async function installSelectedEngineCli/);
  assert.match(source, /getSoftwareUpdateStatus\(/);
  assert.match(source, /npmInstall\(/);
  assert.match(source, /engines\.refresh\(/);
  assert.match(source, /setCliAutoUpdateEnabled\(true\)/);
  assert.match(source, /create_thread_modal_install_engine_cli/);
  assert.match(source, /CLI 未安装/);
  assert.match(source, /installingEngineCli \? "安装中" : "安装"/);
  assert.match(source, /create-thread-modal__engine-install-alert/);
  assert.match(source, /v-if="selectedEngineCliMissing"[\s\S]*?v-if="selectedEngineWarningMessage"/);
});

test("新建会话在引擎已安装但无可用 Key 时提示去模型配置", () => {
  const source = fs.readFileSync(path.join(root, "src/features/threads/components/create-thread-modal.vue"), "utf8");
  assert.match(source, /selectedEngineKeyMissing/);
  assert.match(source, /selectedEngineWarningMessage/);
  assert.match(source, /selectedEngineHint/);
  assert.match(source, /selectedEngineWarning/);
  assert.match(source, /engineHints\?: Partial<Record<EngineType, string>>/);
  assert.match(source, /Boolean\(selectedEngineWarning\) \|\| installingEngineCli/);
  assert.match(source, /尚未登录 Google 账号，也未启用 Gemini Key/);
  assert.match(source, /尚未登录 Claude 账号，也未启用 Anthropic Key/);
  assert.match(source, /function openModelSettings/);
  assert.match(source, /appModals\.openSettings\("engine-keys"\)/);
  assert.match(source, /create_thread_modal_open_model_settings/);
  assert.match(source, /去模型配置/);
  assert.doesNotMatch(source, /未检测到可用的内置中转 Key/);
});

test("基础设置不再重复展示模型引擎，也无残留软件更新面板", () => {
  const source = fs.readFileSync(path.join(root, "src/features/admin/components/admin-settings-panel.vue"), "utf8");
  assert.doesNotMatch(source, /SoftwareUpdatePanel/);
  assert.doesNotMatch(source, /模型引擎/);
  assert.match(source, /CodeflowaiConfigPanel/);
});
