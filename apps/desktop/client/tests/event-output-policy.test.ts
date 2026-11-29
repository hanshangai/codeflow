import assert from "node:assert/strict";
import test from "node:test";

import { sanitizeConversationEvent } from "../src/diagnostics/eventOutputPolicy.js";

/** 构造最小完成事件，仅覆盖 output 清洗分支。 */
function completedEvent(toolName: string, output: unknown) {
  return {
    ts: 1,
    workspaceId: "ws",
    threadId: "thread",
    engine: "codex",
    type: "item.tool.completed",
    payload: { itemId: "item-1", toolName, status: "completed", output },
  } as any;
}

test("知识记录工具保留业务输出，其他工具输出仍被省略", () => {
  const provided = sanitizeConversationEvent(completedEvent("项目规格已提供", { turnId: "turn", paths: [], rules: [{ nodeId: "n" }] }));
  assert.deepEqual(provided.payload.output, { turnId: "turn", paths: [], rules: [{ nodeId: "n" }] });

  const evidence = sanitizeConversationEvent(completedEvent("规格验证依据", { checks: [] }));
  assert.deepEqual(evidence.payload.output, { checks: [] });

  const command = sanitizeConversationEvent(completedEvent("commandExecution", { stdout: "full output" }));
  assert.equal((command.payload.output as any).omitted, true);
});
