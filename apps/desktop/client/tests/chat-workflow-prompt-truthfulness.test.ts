import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const handleApiRequestSource = fs.readFileSync(path.join(repoRoot, "apps/desktop/client/src/app/handleApiRequest.ts"), "utf8");

/** 截取 Super Agent 澄清提示词单行片段，把断言限制在这段提示内，避免误伤同文件其它文案。 */
function superAgentClarifyPrompt(): string {
  const marker = "当前处于 Super Agent 澄清阶段：";
  const start = handleApiRequestSource.indexOf(marker);
  assert.ok(start >= 0, "handleApiRequest.ts 应保留 Super Agent 澄清阶段提示词");
  const end = handleApiRequestSource.indexOf("\n", start);
  assert.ok(end > start, "Super Agent 澄清阶段提示词应位于单行字符串内");
  return handleApiRequestSource.slice(start, end);
}

/** 澄清阶段只收集需求，不得执行团队协作、修改代码或切换引擎计划模式。 */
test("Super Agent 澄清提示词只做需求澄清，不执行团队协作", () => {
  const prompt = superAgentClarifyPrompt();
  assert.ok(prompt.includes("只做需求澄清"), "应明确只做需求澄清");
  assert.ok(prompt.includes("不执行团队协作"), "应禁止在澄清阶段执行团队协作");
  assert.ok(prompt.includes("不修改代码"), "应禁止在澄清阶段修改代码");
  assert.ok(prompt.includes("不切换引擎的原生计划模式"), "应禁止切换引擎原生计划模式");
});

/** 澄清完成后必须由用户确认启动，不得自行启动。 */
test("Super Agent 澄清提示词保留确认启动约束", () => {
  const prompt = superAgentClarifyPrompt();
  assert.ok(prompt.includes("澄清完成后"), "应明确澄清完成后才总结并询问");
  assert.ok(prompt.includes("确认启动 Super Agent"), "应要求用户确认启动 Super Agent");
  assert.ok(prompt.includes("由系统启动该团队协作"), "应说明由系统在确认后启动团队协作");
});
