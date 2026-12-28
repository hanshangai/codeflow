import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");

test("新建会话说明每个引擎支持的供应商", () => {
  const source = fs.readFileSync(path.join(root, "src/features/threads/components/create-thread-modal.vue"), "utf8");
  assert.match(source, /支持供应商/);
  assert.match(source, /OpenAI GPT/);
  assert.match(source, /如需 DeepSeek、Kimi、GLM、Qwen，请选择 Claude 引擎/);
  assert.match(source, /创建后可在输入框下方切换具体模型/);
  assert.match(source, /ENGINE_MODEL_PROVIDERS/);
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
});

test("基础设置不再重复展示模型引擎，也无残留软件更新面板", () => {
  const source = fs.readFileSync(path.join(root, "src/features/admin/components/admin-settings-panel.vue"), "utf8");
  assert.doesNotMatch(source, /SoftwareUpdatePanel/);
  assert.doesNotMatch(source, /模型引擎/);
  assert.match(source, /CodeflowaiConfigPanel/);
});
