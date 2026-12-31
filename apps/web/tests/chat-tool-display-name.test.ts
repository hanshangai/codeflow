import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { formatManagedServiceToolName, formatToolDisplayName } from "../src/features/chat/toolDisplayName.ts";

const chatPanelCss = readFileSync(new URL("../src/styles/chat-panel.css", import.meta.url), "utf8");

test("知识工具名称转为可读文案，不再暴露 MCP 全名", () => {
  assert.equal(formatToolDisplayName("mcp__aidt_runtime__aidt_knowledge_source_read"), "读取项目来源");
  assert.equal(formatToolDisplayName("codeflow_knowledge_source_read"), "读取项目来源");
  assert.equal(formatToolDisplayName("knowledge.source.read"), "读取项目来源");
  assert.equal(formatToolDisplayName("knowledge.source.list"), "浏览项目目录");
  assert.equal(formatToolDisplayName("knowledge.rules.read"), "codeflow.knowledge.rules.read");
  assert.equal(formatToolDisplayName("aidt_knowledge_rules_read"), "codeflow.knowledge.rules.read");
});

test("历史 aidt 平台工具名在展示层统一为 codeflow", () => {
  assert.equal(formatManagedServiceToolName("aidt_knowledge_rules_read"), "codeflow_knowledge_rules_read");
  assert.equal(formatManagedServiceToolName("mcp__aidt_runtime__aidt_knowledge_rules_read"), "mcp__codeflow_runtime__codeflow_knowledge_rules_read");
  assert.equal(formatManagedServiceToolName("mcp__codeflow__aidt_knowledge_spec_read"), "mcp__codeflow__codeflow_knowledge_spec_read");
  assert.equal(formatManagedServiceToolName("aidt_tool"), "codeflow_tool");
  assert.equal(formatManagedServiceToolName("knowledge.node.read"), "codeflow.knowledge.node.read");
  assert.equal(formatManagedServiceToolName("knowledge.rules.read"), "codeflow.knowledge.rules.read");
  assert.equal(formatManagedServiceToolName("knowledge.search"), "codeflow.knowledge.search");
  assert.equal(formatManagedServiceToolName("echo knowledge.rules.read"), "echo knowledge.rules.read");
  assert.equal(formatManagedServiceToolName("aidt_script --run"), "aidt_script --run");
  assert.equal(formatManagedServiceToolName("aidt_"), "aidt_");
});

test("未知工具去掉 MCP 前缀后保留原名，空名回退为调用工具", () => {
  assert.equal(formatToolDisplayName("mcp__github__create_issue"), "create_issue");
  assert.equal(formatToolDisplayName(""), "调用工具");
});

test("进程工具的新旧调用名统一为指定显示名", () => {
  for (const name of [
    "mcp__aidt_runtime__aidt_runtime_manageBackgroundService",
    "mcp__codeflow__manageBackgroundService",
    "aidt_runtime_manageBackgroundService",
    "runtime.manageBackgroundService",
    "manageBackgroundService",
  ]) {
    assert.equal(formatToolDisplayName(name), "mcp__codeflow_manageBackgroundService");
  }
});

test("处理中提示单行省略，长工具名不换行", () => {
  assert.match(chatPanelCss, /\.typing__text \{[^}]*white-space: nowrap/u);
  assert.match(chatPanelCss, /\.typing__text \{[^}]*text-overflow: ellipsis/u);
});
