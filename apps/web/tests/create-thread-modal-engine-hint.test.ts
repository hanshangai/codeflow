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
