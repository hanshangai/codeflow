import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ConversationEventInput, ItemId, RawEngineEventInput, ThreadId, TurnId, WorkspaceId } from "@codeflowai/shared";

import { buildAntigravityEnv } from "../src/engines/antigravity/antigravityCli.js";
import { AntigravityThreadSession, type AntigravityThreadSessionOptions } from "../src/engines/antigravity/antigravityThreadSession.js";
import { EngineTimeoutError } from "../src/engines/turnTimeoutController.js";
import type { SendMessageInput, ThreadEventEmitters } from "../src/engines/threadSession.js";
import { logger } from "../src/logger.js";

const FAKE_ACP_SERVER = `
const fs = require("node:fs");
const readline = require("node:readline");
const logPath = process.env.CODEFLOW_TEST_ACP_LOG;
const log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let sessionId = "session-antigravity";
let pendingPrompt = null;
let nextAgentId = 500;
let authenticated = false;
const configOptions = [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon",
    options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-4-carbon", name: "Gemini 4 Carbon" }] },
  { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: "high",
    options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
];
const sessionResult = () => ({
  sessionId,
  models: { availableModels: [], currentModelId: "gemini-4-neon-high" },
  modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] },
  configOptions,
});
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method && msg.method !== "session/update") log({ side: "recv", method: msg.method, params: msg.params });
  if (msg.method === "initialize") {
    const result = {
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true }, turnUsage: true } } },
        authMethods: [{ id: "oauth-personal" }, { id: "gemini-api-key" }],
      },
    };
    if (process.env.CODEFLOW_TEST_ACP_SLOW_START === "1") return void setTimeout(() => send(result), 400);
    return send(result);
  }
  if (msg.method === "authenticate") {
    const failure = process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE;
    if (failure) return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: failure } });
    authenticated = true;
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if ((msg.method === "session/new" || msg.method === "session/load") && !authenticated) {
    return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
  }
  if (msg.method === "session/load") {
    if (process.env.CODEFLOW_TEST_ACP_LOAD_FAILURE === "1") {
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "session load timed out" } });
    }
    if (msg.params.sessionId !== sessionId) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "replay-1", content: { type: "text", text: "replayed-history" } } } });
    }
    return send({ jsonrpc: "2.0", id: msg.id, result: sessionResult() });
  }
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: sessionResult() });
  if (msg.method === "session/set_mode") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  if (msg.method === "session/set_config_option") {
    const option = configOptions.find((item) => item.id === msg.params.configId);
    if (option) option.currentValue = msg.params.value;
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });
  }
  if (msg.method === "session/close") {
    if (process.env.CODEFLOW_TEST_MODEL_TEST_SCENARIO === "close-timeout") {
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
      return;
    }
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/cancel") {
    if (pendingPrompt) {
      send({ jsonrpc: "2.0", id: pendingPrompt, result: { stopReason: "cancelled" } });
      pendingPrompt = null;
    }
    return;
  }
  if (msg.method === "session/prompt") {
    const text = (msg.params.prompt || []).filter((block) => block.type === "text").map((block) => block.text).join("\\n");
    if (text === "Reply with OK only. Do not use tools.") {
      const scenario = process.env.CODEFLOW_TEST_MODEL_TEST_SCENARIO;
      if (scenario === "tool-request") {
        send({ jsonrpc: "2.0", id: nextAgentId++, method: "session/request_permission", params: { sessionId } });
      }
      const update = scenario === "blank" ? "agent_thought_chunk" : "agent_message_chunk";
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: update, content: { type: "text", text: "OK" } } } });
      return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: scenario === "incomplete" ? "max_tokens" : "end_turn" } });
    }
    if (text.startsWith("acp-executor-")) {
      const detail = text.endsWith("keepalive")
        ? "iterateResponseStream: invalid stream chunk: : keepalive"
        : text.endsWith("generic") ? "unexpected upstream executor failure"
          : 'mapToStruct: error unmarshalling input map{"Path":"private-example","thoughtSignature":"skip_thought_signature_validator"}: json: cannot unmarshal string into Go struct field .candidates.0.content.parts.0.thoughtSignature of type []uint8: illegal base64 data at input byte 4';
      const warning = "\\n\u26a0 agent executor error: generating and executing: " + detail + "\\n";
      const quote = text.startsWith("acp-executor-quote-");
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "executor-1", content: { type: "text", text: quote ? "Example log:\\n" + warning : warning } } } });
      return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("wait-for-cancel")) {
      pendingPrompt = msg.id;
      setTimeout(() => {
        if (pendingPrompt === msg.id) {
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          pendingPrompt = null;
        }
      }, 150);
      return;
    }
    if (text.includes("duplicate-message-ids")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "message-1", content: { type: "text", text: "same " } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "message-1", content: { type: "text", text: "answer" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "message-2", content: { type: "text", text: "same answer" } } } });
      return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
    if (text === "hi" || text === "Hi!" || text === "repeat-greetings" || text === "你好") {
      const greetings = [
        "你好！有什么我可以帮你的？",
        "你好！有什么可以帮你的？",
        "你好！有什么我可以帮你的吗？",
        "\\n\\n你好！有什么可以帮你的？",
        "你好！有什么可以帮你的？",
        "你好！有什么我可以帮你的？",
        "你好！有什么我可以帮你的？",
        "你好！有什么我可以帮你的吗？",
        "\\n你好！有什么可以帮你的？",
      ];
      const chunk = (messageId, text) => send({ jsonrpc: "2.0", method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } } });
      if (text === "你好") {
        chunk("greeting-0", greetings[0]);
        chunk("follow-up", "\\n你好！");
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } } });
        chunk("follow-up", "有什么可以帮你的吗？");
        chunk("follow-up", "\\n我可以帮你检查日志。");
      } else {
        greetings.forEach((greeting, i) => chunk("greeting-" + i, greeting));
      }
      if (text === "Hi!") {
        chunk("executor-1", "⚠ agent executor error: generating and executing: mapToStruct: error unmarshalling input .thoughtSignature of type []uint8: illegal base64 data at input byte 4");
      }
      return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("similar-message-ids")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "message-1", content: { type: "text", text: "answer is ready" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "message-2", content: { type: "text", text: "answer is " } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "message-2", content: { type: "text", text: "different" } } } });
      return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("distinct-message-ids")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "message-1", content: { type: "text", text: "first answer" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "message-2", content: { type: "text", text: "second answer" } } } });
      return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("platform-permission")) {
      const permissionId = nextAgentId++;
      send({ jsonrpc: "2.0", id: permissionId, method: "session/request_permission", params: {
        sessionId,
        toolCall: {
          toolCallId: "tool-platform",
          name: "call_mcp_tool",
          title: "MCP Tool read spec",
          kind: "execute",
          rawInput: { ServerName: "codeflow", ToolName: "aidt_knowledge_spec_read", Arguments: { path: "a.md" } },
        },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
        ],
      } });
      pendingPrompt = { id: msg.id, mode: "permission" };
      return;
    }
    if (text.includes("permission")) {
      const permissionId = nextAgentId++;
      send({ jsonrpc: "2.0", id: permissionId, method: "session/request_permission", params: {
        sessionId,
        toolCall: { toolCallId: "tool-1", title: "run_command", kind: "execute", rawInput: { command: "ls" } },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
        ],
      } });
      pendingPrompt = { id: msg.id, mode: "permission" };
      return;
    }
    if (text.includes("stream-tool")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "another-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "another-session" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tool-9", title: "read_file", kind: "read", status: "pending", rawInput: { path: "a.ts" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tool-9", status: "in_progress", content: [{ type: "text", text: "part-1" }] } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tool-9", status: "completed", rawOutput: { ok: true }, content: [{ type: "text", text: "part-1 done" }] } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: { type: "text", text: "hello " } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: { type: "text", text: "world" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "plan", entries: [
        { content: "分析问题", status: "completed" },
        { content: "实现修复", status: "in_progress" },
      ] } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used: 321, size: 1048576 } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "future_update", diagnostic: true } } });
      return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 900, outputTokens: 40, cachedReadTokens: 100, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 940 } } });
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: { type: "text", text: "plain-ok" } } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 8, cachedReadTokens: 30, cachedWriteTokens: 4, thoughtTokens: 2, totalTokens: 128 } } });
  }
  if (msg.id !== undefined && pendingPrompt && !msg.method) {
    const outcome = msg.result?.outcome || {};
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: { type: "text", text: "result:" + String(outcome.optionId || outcome.outcome || "") } } } });
    send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "end_turn" } });
    pendingPrompt = null;
  }
});
`;

function setup(t: { after: (fn: () => Promise<void> | void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-session-test-"));
  const script = path.join(root, "fake-acp.cjs");
  const logPath = path.join(root, "acp.jsonl");
  fs.writeFileSync(script, FAKE_ACP_SERVER, "utf8");
  const previousLog = process.env.CODEFLOW_TEST_ACP_LOG;
  process.env.CODEFLOW_TEST_ACP_LOG = logPath;
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => {
    if (previousLog === undefined) delete process.env.CODEFLOW_TEST_ACP_LOG;
    else process.env.CODEFLOW_TEST_ACP_LOG = previousLog;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const readLog = () => fs.existsSync(logPath)
    ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const resolveCli = () => ({ command: process.execPath, argsPrefix: [script], label: "fake" });
  return {
    workspace,
    readLog,
    resolveCli,
    /** 可注入凭据租约，以同一个 ACP 测试进程覆盖账号和 API Key。 */
    createSession(initialSessionId: string | null = null, acquireCredential?: AntigravityThreadSessionOptions["acquireCredential"]) {
      const savedSessions: string[] = [];
      const session = new AntigravityThreadSession({
        workspacePath: workspace,
        workspaceId: "local:test" as WorkspaceId,
        threadId: "thread-test" as ThreadId,
        initialSessionId: initialSessionId as any,
        onSessionId: (id) => savedSessions.push(id),
        resolveCli,
        acquireCredential,
      });
      return { session, savedSessions };
    },
  };
}

function input(overrides: Partial<SendMessageInput> = {}): SendMessageInput {
  return {
    turnId: "turn-1" as TurnId,
    userItemId: "user-1" as ItemId,
    text: "hello",
    assistantItemId: "assistant-1",
    reasoningItemId: "reasoning-1",
    images: [],
    ...overrides,
  };
}

function collectors() {
  const events: ConversationEventInput[] = [];
  const rawEvents: RawEngineEventInput[] = [];
  const emitters: ThreadEventEmitters = {
    conversation: (event) => { events.push(event); },
    raw: (event) => { rawEvents.push(event); },
  };
  return { events, rawEvents, emitters };
}

test("Antigravity OAuth model test uses the requested model in a temporary workspace", async t => {
  const f = setup(t);
  await AntigravityThreadSession.testAccountModel({
    modelId: "gemini-4-carbon", requestId: "oauth-model-test", signal: new AbortController().signal, resolveCli: f.resolveCli,
  });
  const log = f.readLog();
  assert.deepEqual(log.map(item => item.method), ["initialize", "authenticate", "session/new", "session/set_config_option", "session/prompt", "session/close"]);
  assert.deepEqual(log[1].params, { methodId: "oauth-personal" });
  assert.equal(log[3].params.value, "gemini-4-carbon");
  assert.deepEqual(log[2].params.mcpServers, []);
  assert.notEqual(log[2].params.cwd, f.workspace);
  assert.equal(fs.existsSync(log[2].params.cwd), false);
});

test("Antigravity OAuth model test rejects incomplete replies, tools and missing login", async t => {
  const f = setup(t);
  const run = () => AntigravityThreadSession.testAccountModel({
    modelId: "gemini-4-carbon", requestId: "oauth-model-test", signal: new AbortController().signal, resolveCli: f.resolveCli,
  });
  const previousScenario = process.env.CODEFLOW_TEST_MODEL_TEST_SCENARIO;
  const previousAuthFailure = process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE;
  try {
    for (const [scenario, code] of [["blank", "MODEL_TEST_NO_REPLY"], ["incomplete", "MODEL_TEST_INCOMPLETE_REPLY"], ["tool-request", "MODEL_TEST_TOOL_REQUEST"]]) {
      process.env.CODEFLOW_TEST_MODEL_TEST_SCENARIO = scenario;
      await assert.rejects(run(), { code });
    }
    process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE = "Authentication required";
    await assert.rejects(run(), { code: "ANTIGRAVITY_LOGIN_REQUIRED" });
    process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE = "upstream rejected 1//fake-private-oauth-value";
    await assert.rejects(run(), {
      code: "MODEL_TEST_ACP_ERROR",
      message: "Antigravity 模型测试失败（authenticate，错误码 -32000）",
    });
  } finally {
    if (previousScenario === undefined) delete process.env.CODEFLOW_TEST_MODEL_TEST_SCENARIO;
    else process.env.CODEFLOW_TEST_MODEL_TEST_SCENARIO = previousScenario;
    if (previousAuthFailure === undefined) delete process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE;
    else process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE = previousAuthFailure;
  }
});

test("Antigravity OAuth model test aborts and cleans up an unresponsive ACP close", { timeout: 5_000 }, async t => {
  const f = setup(t);
  process.env.CODEFLOW_TEST_MODEL_TEST_SCENARIO = "close-timeout";
  t.after(() => { delete process.env.CODEFLOW_TEST_MODEL_TEST_SCENARIO; });
  const controller = new AbortController();
  const exit = AntigravityThreadSession.testAccountModel({
    modelId: "gemini-4-carbon", requestId: "oauth-model-test", signal: controller.signal, resolveCli: f.resolveCli,
  });
  const poll = setInterval(() => {
    if (f.readLog().some(item => item.method === "session/close")) controller.abort();
  }, 25);
  t.after(() => { clearInterval(poll); controller.abort(); });
  try {
    await assert.rejects(exit);
  } finally {
    clearInterval(poll);
  }
  const log = f.readLog();
  assert.equal(log.at(-1)?.method, "session/close");
  assert.equal(fs.existsSync(log.find(item => item.method === "session/new").params.cwd), false);
});

test("Antigravity session maps ACP updates, context and tools into canonical events", async (t) => {
  const f = setup(t);
  const { session, savedSessions } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, emitters } = collectors();
  const result = await session.sendMessage(input({
    text: "stream-tool",
    userMessage: "stream-tool\n\n<attached-file name=\"note.txt\">hello</attached-file>",
    systemMessage: "SYS",
    developerMessage: "DEV",
    model: "gemini-4-carbon",
    effort: "low",
    planMode: true,
    accessMode: "full-access",
    images: ["data:image/png;base64,AAAA"],
  }), emitters);
  assert.equal(result.responseText, "hello world");
  assert.deepEqual(savedSessions, ["session-antigravity"]);
  const types = events.map((event) => event.type);
  assert.ok(types.includes("thread.started"));
  assert.ok(types.includes("item.reasoning.started"));
  assert.ok(types.includes("item.tool.started"));
  assert.ok(types.includes("item.tool.completed"));
  const planCompleted = events.find((event: any) => event.type === "item.tool.completed" && event.payload?.toolName === "update_plan") as any;
  assert.deepEqual(planCompleted?.payload?.todolistItems, [
    { step: "分析问题", status: "completed" },
    { step: "实现修复", status: "in_progress" },
  ]);
  assert.equal(planCompleted?.payload?.summary, "实现修复");
  const completed = events.find((event) => event.type === "item.agentMessage.completed") as any;
  assert.equal(completed?.payload.text, "hello world");
  const usage = events.find((event) => event.type === "tokenUsage.updated") as any;
  assert.equal(usage?.payload.tokenUsage.totalTokens, 321);
  assert.equal(usage?.payload.tokenUsage.modelContextWindow, 1048576);
  const finalCurrentUsage = [...events].reverse().find((event: any) => event.type === "tokenUsage.updated" && event.payload?.source === "current" && event.payload?.tokenUsage?.inputTokens === 900) as any;
  assert.equal(finalCurrentUsage?.payload?.tokenUsage?.totalTokens, 321);
  const finalCumulativeUsage = events.find((event: any) => event.type === "tokenUsage.updated" && event.payload?.source === "cumulative") as any;
  assert.equal(finalCumulativeUsage?.payload?.tokenUsage?.totalTokens, 940);
  const log = f.readLog();
  assert.equal(log[0]?.method, "initialize");
  assert.equal(log[1]?.method, "authenticate");
  assert.equal(log[1]?.params.methodId, "oauth-personal");
  assert.equal(log[2]?.method, "session/new");
  const newSession = log.find((entry: any) => entry.method === "session/new");
  assert.equal(newSession.params._meta.antigravity.systemPrompt.append, "SYS\n\nDEV");
  assert.equal(newSession.params.cwd, f.workspace);
  const prompt = log.find((entry: any) => entry.method === "session/prompt");
  assert.equal(prompt.params.prompt[0].text, "stream-tool\n\n<attached-file name=\"note.txt\">hello</attached-file>");
  assert.deepEqual(prompt.params.prompt[1], { type: "image", data: "AAAA", mimeType: "image/png" });
  assert.ok(log.some((entry: any) => entry.method === "session/set_config_option" && entry.params.configId === "model" && entry.params.value === "gemini-4-carbon"));
  assert.ok(log.some((entry: any) => entry.method === "session/set_config_option" && entry.params.configId === "thought_level" && entry.params.value === "low"));
  assert.ok(log.some((entry: any) => entry.method === "session/set_mode" && entry.params.modeId === "plan"));
});

test("Antigravity records ACP updates for the current turn, excluding session replay and unrelated sessions", async (t) => {
  const f = setup(t);
  const { session } = f.createSession("saved-session");
  t.after(async () => { await session.dispose(); });
  const { rawEvents, emitters } = collectors();

  const result = await session.sendMessage(input({ text: "stream-tool" }), emitters);

  assert.equal(result.responseText, "hello world");
  assert.equal(rawEvents.length, 9);
  assert.ok(rawEvents.every(event => event.workspaceId === "local:test" && event.threadId === "thread-test"
    && event.engine === "antigravity" && event.clientTurnId === "turn-1" && event.source === "antigravity.acp"));
  assert.deepEqual(rawEvents[0]?.data, { method: "session/update", params: { sessionId: "session-antigravity",
    update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } } });
  assert.deepEqual(rawEvents[0]?.emittedTypes, ["item.reasoning.started", "item.reasoning.delta"]);
  assert.equal(rawEvents[0]?.action, "mapped");
  assert.deepEqual(rawEvents.at(-1)?.data, { method: "session/update", params: { sessionId: "session-antigravity",
    update: { sessionUpdate: "future_update", diagnostic: true } } });
  assert.deepEqual(rawEvents.at(-1)?.emittedTypes, []);
  assert.equal(rawEvents.at(-1)?.handled, false);
  assert.equal(rawEvents.at(-1)?.action, "unhandled");
});

test("Antigravity continues the turn if the raw event emitter fails", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, emitters } = collectors();
  const failure = new Error("raw event admission failed");
  let attempts = 0;
  emitters.raw = () => { attempts++; throw failure; };

  const result = await session.sendMessage(input({ text: "stream-tool" }), emitters);

  assert.equal(result.responseText, "hello world");
  assert.ok(attempts > 1);
  assert.ok(events.some(event => event.type === "item.agentMessage.delta"));
  assert.equal(events.some(event => event.type === "turn.error"), false);
  assert.equal(session.hasActiveTurn(), false);
});

for (const [scenario, code] of [
  ["keepalive", "ANTIGRAVITY_STREAM_KEEPALIVE_INVALID"],
  ["signature", "ANTIGRAVITY_THOUGHT_SIGNATURE_INVALID"],
  ["generic", "ANTIGRAVITY_EXECUTOR_FAILED"],
] as const) {
  test(`Antigravity reports ${scenario} executor failures even when ACP returns end_turn`, async (t) => {
    const f = setup(t);
    const { session } = f.createSession();
    t.after(async () => { await session.dispose(); });
    const { events, rawEvents, emitters } = collectors();
    const warn = t.mock.method(logger, "warn", () => {});

    await assert.rejects(session.sendMessage(input({ text: `acp-executor-${scenario}` }), emitters), { code });

    assert.ok(rawEvents.some(event => event.clientTurnId === "turn-1" && JSON.stringify(event.data).includes("agent executor error")));
    assert.equal(events.some(event => event.type === "item.agentMessage.delta" || event.type === "item.agentMessage.completed"), false);
    const diagnostics = warn.mock.calls.map(call => call.arguments[2] as Record<string, unknown> | undefined)
      .filter(entry => entry?.code === code);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.threadId, "thread-test");
    assert.equal(diagnostics[0]?.turnId, "turn-1");
    assert.doesNotMatch(JSON.stringify(diagnostics), /private-example|skip_thought_signature_validator/u);
    assert.equal(session.hasActiveTurn(), false);
  });
}

test("Antigravity preserves normal replies that quote an executor error", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { emitters } = collectors();
  const result = await session.sendMessage(input({ text: "acp-executor-quote-keepalive" }), emitters);
  assert.match(result.responseText, /^Example log:\s+.*invalid stream chunk: : keepalive/su);
});

test("Antigravity session coalesces identical adjacent assistant messages from distinct ACP message IDs", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, emitters } = collectors();

  const result = await session.sendMessage(input({ text: "duplicate-message-ids" }), emitters);
  const started = events.filter((event) => event.type === "item.agentMessage.started");
  const completed = events.filter((event) => event.type === "item.agentMessage.completed") as Array<Extract<ConversationEventInput, { type: "item.agentMessage.completed" }>>;

  assert.equal(result.responseText, "same answer");
  assert.equal(started.length, 1);
  assert.deepEqual(completed.map((event) => event.payload.text), ["same answer"]);
});

test("Antigravity session keeps different assistant messages from one turn", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, emitters } = collectors();

  const result = await session.sendMessage(input({ text: "distinct-message-ids" }), emitters);
  const completed = events.filter((event) => event.type === "item.agentMessage.completed") as Array<Extract<ConversationEventInput, { type: "item.agentMessage.completed" }>>;

  assert.equal(result.responseText, "second answer");
  assert.deepEqual(completed.map((event) => event.payload.text), ["first answer", "second answer"]);
});

test("Antigravity session keeps one reply for nine greeting variants in a greeting turn", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, rawEvents, emitters } = collectors();

  const result = await session.sendMessage(input({ text: "hi" }), emitters);

  assert.equal(rawEvents.length, 9);
  assert.deepEqual(rawEvents[0]?.emittedTypes, ["item.agentMessage.started", "item.agentMessage.delta"]);
  assert.equal(result.responseText, "你好！有什么我可以帮你的？");
  assert.equal(events.filter((event) => event.type === "item.agentMessage.started").length, 1);
  assert.equal(events.filter((event) => event.type === "item.agentMessage.delta").length, 1);
});

test("Antigravity session keeps one greeting and reports the subsequent signature error", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, rawEvents, emitters } = collectors();
  t.mock.method(logger, "warn", () => {});

  await assert.rejects(session.sendMessage(input({ text: "Hi!" }), emitters), {
    code: "ANTIGRAVITY_THOUGHT_SIGNATURE_INVALID",
    message: "Antigravity 无法解析模型响应中的签名，本轮已中断。",
  });

  assert.equal(rawEvents.length, 10);
  assert.equal(events.filter((event) => event.type === "item.agentMessage.started").length, 1);
  assert.equal(events.filter((event) => event.type === "item.agentMessage.delta").length, 1);
});

test("Antigravity session deduplicates separated replies by trimmed text in a regular turn", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, emitters } = collectors();

  await session.sendMessage(input({ text: "repeat-greetings" }), emitters);

  const completed = events.filter((event) => event.type === "item.agentMessage.completed");
  assert.deepEqual(completed.map((event) => event.payload.text), [
    "你好！有什么我可以帮你的？",
    "你好！有什么可以帮你的？",
    "你好！有什么我可以帮你的吗？",
  ]);
});

test("Antigravity session preserves greeting variants when input includes an image", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, emitters } = collectors();

  await session.sendMessage(input({ text: "hi", images: ["data:image/png;base64,AAAA"] }), emitters);

  const completed = events.filter((event) => event.type === "item.agentMessage.completed");
  assert.deepEqual(completed.map((event) => event.payload.text), [
    "你好！有什么我可以帮你的？",
    "你好！有什么可以帮你的？",
    "你好！有什么我可以帮你的吗？",
  ]);
});

test("Antigravity session preserves new content after a split greeting variant and thought update", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, emitters } = collectors();

  const result = await session.sendMessage(input({ text: "你好" }), emitters);

  const completed = events.filter((event) => event.type === "item.agentMessage.completed");
  assert.equal(result.responseText, "\n你好！有什么可以帮你的吗？\n我可以帮你检查日志。");
  assert.deepEqual(completed.map((event) => event.payload.text), [
    "你好！有什么我可以帮你的？",
    result.responseText,
  ]);
});

test("Antigravity session keeps a distinct message that shares a prefix with the prior answer", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, emitters } = collectors();

  await session.sendMessage(input({ text: "similar-message-ids" }), emitters);
  const completed = events.filter((event) => event.type === "item.agentMessage.completed") as Array<Extract<ConversationEventInput, { type: "item.agentMessage.completed" }>>;

  assert.deepEqual(completed.map((event) => event.payload.text), ["answer is ready", "answer is different"]);
});

test("Antigravity session idle timeout cancels an ACP prompt that never reaches a terminal response", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { emitters } = collectors();

  await assert.rejects(
    session.sendMessage(input({
      text: "wait-for-cancel",
      timeoutPolicy: { mode: "activity", startupTimeoutMs: 1_000, engineIdleTimeoutMs: 30 },
    }), emitters),
    (error: unknown) => error instanceof EngineTimeoutError && error.code === "engine_idle_timeout",
  );
  assert.equal(session.hasActiveTurn(), false);
});

test("Antigravity session auto-approves in full-access and prompts in current mode", async (t) => {
  const f = setup(t);
  const auto = f.createSession();
  t.after(async () => { await auto.session.dispose(); });
  const autoCollector = collectors();
  const autoResult = await auto.session.sendMessage(input({ text: "permission", accessMode: "full-access" }), autoCollector.emitters);
  assert.match(autoResult.responseText, /allow-once/);

  const ask = f.createSession();
  t.after(async () => { await ask.session.dispose(); });
  const askCollector = collectors();
  const pending = ask.session.sendMessage(input({ text: "permission", accessMode: "current" }), askCollector.emitters);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const request = askCollector.events.find((event) => event.type === "approval.request") as any;
  assert.ok(request, "expected approval.request event");
  const response = await ask.session.respondApproval(request.payload.requestId, "decline");
  assert.deepEqual(response, {});
  const askResult = await pending;
  assert.match(askResult.responseText, /reject-once/);
  assert.ok(askCollector.events.some((event) => event.type === "approval.resolved"));
});

test("Antigravity session denies write/execute tools in read-only mode", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { emitters } = collectors();
  const result = await session.sendMessage(input({ text: "permission", accessMode: "read-only" }), emitters);
  assert.match(result.responseText, /reject-once/);
});

test("Antigravity distinguishes missing OAuth login from other authentication failures", async (t) => {
  const f = setup(t);
  const previous = process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE;
    else process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE = previous;
  });
  const { emitters } = collectors();
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });

  process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE = "Authentication required";
  await assert.rejects(session.sendMessage(input(), emitters), { code: "ANTIGRAVITY_LOGIN_REQUIRED" });
  process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE = "login endpoint connection timed out";
  await assert.rejects(session.sendMessage(input(), emitters), { code: -32000, message: "login endpoint connection timed out" });

  const managed = f.createSession(null, () => ({
    config: { apiKey: "managed-test-key" }, owner: null, assertCurrent() {}, release() {},
  })).session;
  t.after(async () => { await managed.dispose(); });
  process.env.CODEFLOW_TEST_ACP_AUTH_FAILURE = "Authentication required";
  await assert.rejects(managed.sendMessage(input(), emitters), { code: -32000, message: "Authentication required" });
  const log = f.readLog();
  assert.equal(log.some((entry) => entry.method === "session/new" || entry.method === "session/load"), false);
  assert.equal(log.at(-1)?.params.methodId, "gemini-api-key");
});

test("Antigravity child env isolates account authorization from inherited Gemini overrides", () => {
  const overrides = {
    GEMINI_API_KEY: "native-env-key",
    GOOGLE_GEMINI_BASE_URL: "https://inherited.example.test",
    GOOGLE_API_KEY: "google-env-key",
    AGY_LLM_GATEWAY_URL: "https://gateway.example.test",
    AGY_LLM_GATEWAY_API_KEY: "gateway-env-key",
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, overrides);
    const cli = { command: "agy", argsPrefix: [], label: "antigravity" };
    const nativeEnv = buildAntigravityEnv(cli);
    const managedEnv = buildAntigravityEnv(cli, { apiKey: "managed-key", baseUrl: "http://relay-root" });
    for (const [key, value] of Object.entries(overrides)) {
      assert.equal(nativeEnv[key], undefined);
      assert.equal(process.env[key], value);
      if (key !== "GEMINI_API_KEY" && key !== "GOOGLE_GEMINI_BASE_URL") assert.equal(managedEnv[key], undefined);
    }
    assert.equal(managedEnv.GEMINI_API_KEY, "managed-key");
    assert.equal(managedEnv.GOOGLE_GEMINI_BASE_URL, "http://relay-root");
    assert.equal(buildAntigravityEnv(cli, { apiKey: "managed-key" }).GOOGLE_GEMINI_BASE_URL, undefined);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Antigravity session enforces shared workspace native tool lock policy", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { emitters } = collectors();
  const sharedContext = {
    sharedWorkspaceId: "shared-1",
    operationId: "operation-1",
    routeEventId: "route-1",
    operationKey: "ai.thread.send.personal",
    toolPolicyKey: null,
    lockToken: "",
    lockVersion: null,
    allowSharedUpgrade: null,
  } as any;
  const result = await session.sendMessage(input({
    turnId: "turn-shared" as TurnId,
    text: "permission",
    accessMode: "current",
    sharedWorkspaceToolContext: sharedContext,
  }), emitters);
  assert.match(result.responseText, /result:reject-once/u);
});

test("Antigravity platform tool calls bypass native tool restrictions and host policy gates execution", async (t) => {
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { events, emitters } = collectors();
  const result = await session.sendMessage(input({
    turnId: "turn-platform" as TurnId,
    text: "platform-permission",
    accessMode: "read-only",
    providerNativeToolPolicy: "deny",
    toolRegistry: {
      tools: [{
        toolsetId: "ts" as any,
        toolsetName: "knowledge",
        toolId: "knowledge.spec.read" as any,
        name: "read spec",
        description: "read spec",
        runtime: "host" as any,
        code: "",
        inputSchema: JSON.stringify({ type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
        permissions: { requiresWrite: false },
      }],
    },
    executeHostTool: async () => assert.fail("fake ACP server should not invoke the bridge directly"),
  }), emitters);
  assert.match(result.responseText, /result:allow-once/u);
  assert.equal(events.some((event: any) => event.type === "approval.request"), false);
});

test("Antigravity preserves the saved session when recovery fails and retries that session", async (t) => {
  const f = setup(t);
  const { session, savedSessions } = f.createSession("existing-session-id");
  t.after(async () => { await session.dispose(); });
  const { emitters } = collectors();
  const previous = process.env.CODEFLOW_TEST_ACP_LOAD_FAILURE;
  try {
    process.env.CODEFLOW_TEST_ACP_LOAD_FAILURE = "1";
    await assert.rejects(session.sendMessage(input(), emitters), { code: -32000, message: "session load timed out" });
    assert.deepEqual(savedSessions, []);
    assert.equal(session.hasActiveTurn(), false);
    assert.equal(f.readLog().some((entry) => entry.method === "session/new" || entry.method === "session/prompt"), false);

    delete process.env.CODEFLOW_TEST_ACP_LOAD_FAILURE;
    const result = await session.sendMessage(input({ turnId: "turn-retry" as TurnId }), emitters);
    assert.equal(result.responseText, "plain-ok");
    const loads = f.readLog().filter((entry) => entry.method === "session/load");
    assert.deepEqual(loads.map((entry) => entry.params.sessionId), ["existing-session-id", "existing-session-id"]);
  } finally {
    if (previous === undefined) delete process.env.CODEFLOW_TEST_ACP_LOAD_FAILURE;
    else process.env.CODEFLOW_TEST_ACP_LOAD_FAILURE = previous;
  }
});

test("Antigravity session resumes through session/load and supports interruption", async (t) => {
  const f = setup(t);
  const resumed = f.createSession("existing-session-id");
  t.after(async () => { await resumed.session.dispose(); });
  const collector = collectors();
  const result = await resumed.session.sendMessage(input({ text: "hello" }), collector.emitters);
  assert.equal(result.responseText, "plain-ok");
  assert.equal(collector.events.some((event: any) => JSON.stringify(event).includes("replayed-history")), false);
  const usageEvents = collector.events.filter((event: any) => event.type === "tokenUsage.updated");
  const finalCurrent = [...usageEvents].reverse().find((event: any) => event.payload?.source === "current" && event.payload?.tokenUsage?.inputTokens === 120) as any;
  assert.deepEqual(finalCurrent?.payload?.tokenUsage, {
    inputTokens: 120,
    outputTokens: 8,
    cachedInputTokens: 30,
    cacheCreationInputTokens: 4,
    totalTokens: 128,
    reasoningOutputTokens: 2,
    modelContextWindow: null,
  });
  const cumulative = usageEvents.find((event: any) => event.payload?.source === "cumulative") as any;
  assert.equal(cumulative?.payload?.cumulativeMode, "delta");
  assert.equal(cumulative?.payload?.tokenUsage?.inputTokens, 120);
  const log = f.readLog();
  const load = log.find((entry: any) => entry.method === "session/load");
  assert.equal(load.params.sessionId, "existing-session-id");

  const waiting = f.createSession();
  t.after(async () => { await waiting.session.dispose(); });
  const waitCollector = collectors();
  const pending = waiting.session.sendMessage(input({ turnId: "turn-cancel" as TurnId, text: "wait-for-cancel" }), waitCollector.emitters);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(waiting.session.getActiveTurnId(), "turn-cancel");
  assert.equal(waiting.session.canAppendInput(), false);
  assert.equal(waiting.session.getTurnPhase("turn-cancel" as TurnId), "running");
  assert.equal(await waiting.session.interrupt("turn-cancel" as TurnId), true);
  assert.equal(waiting.session.hasActiveTurn(), false);
  await assert.rejects(pending, (error: any) => error?.code === "turn_interrupted");
});

test("Antigravity session interruption during ACP startup prevents prompt dispatch", async (t) => {
  const previous = process.env.CODEFLOW_TEST_ACP_SLOW_START;
  process.env.CODEFLOW_TEST_ACP_SLOW_START = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.CODEFLOW_TEST_ACP_SLOW_START;
    else process.env.CODEFLOW_TEST_ACP_SLOW_START = previous;
  });
  const f = setup(t);
  const { session } = f.createSession();
  t.after(async () => { await session.dispose(); });
  const { emitters } = collectors();
  const pending = session.sendMessage(input({ turnId: "turn-startup-cancel" as TurnId, text: "hello" }), emitters);
  const expectation = assert.rejects(pending, (error: any) => error?.code === "turn_interrupted");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await session.interrupt("turn-startup-cancel" as TurnId), true);
  assert.equal(session.hasActiveTurn(), false);
  await expectation;
  assert.equal(f.readLog().some((entry: any) => entry.method === "session/prompt"), false);
});
