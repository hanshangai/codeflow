import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ConversationEventInput, ItemId, RawEngineEventInput, SessionId, ThreadId, TurnId, WorkspaceId } from "@codeflowai/shared";

import { DshThreadSession, collectSelectableOptionValues, findDshModelOptionValue } from "../src/engines/dsh/dshThreadSession.js";
import type { SendMessageInput, ThreadEventEmitters } from "../src/engines/threadSession.js";

const FAKE_DSH_ACP_SERVER = `
const fs = require("node:fs");
const readline = require("node:readline");
const logPath = process.env.CODEFLOW_TEST_ACP_LOG;
const log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");
log({ side: "argv", argv: process.argv.slice(2) });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
let configOptions = [];
const buildConfigOptions = (currentModel, currentEffort) => ([
  { id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel,
    options: [{
      group: "deepseek-official",
      name: "DeepSeek API",
      options: [
        { value: JSON.stringify(["deepseek-official", "deepseek-v4-flash"]), name: "deepseek-v4-flash" },
        { value: JSON.stringify(["deepseek-official", "deepseek-flash"]), name: "DeepSeek-V4.1-Flash" },
        { value: JSON.stringify(["deepseek-official", "deepseek-v4-pro"]), name: "DeepSeek-V4-Pro" },
      ],
    }] },
  { id: "reasoning_effort", name: "Reasoning effort", category: "thought_level", type: "select", currentValue: currentEffort,
    options: [
      { value: "off", name: "Off" },
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ] },
]);
configOptions = buildConfigOptions(JSON.stringify(["deepseek-official", "deepseek-v4-flash"]), "high");
let pendingPromptId = null;
let pendingPermissionId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method && msg.method !== "session/update") log({ side: "recv", method: msg.method, params: msg.params });
  if (!msg.method && msg.id !== undefined) log({ side: "reply", id: msg.id, result: msg.result, error: msg.error });
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: {
      protocolVersion: 1,
      agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
      agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: process.env.CODEFLOW_TEST_DSH_IMAGE === "1", audio: false, embeddedContext: false }, sessionCapabilities: { close: {}, list: {}, resume: {} } },
      authMethods: [],
    } });
  }
  if (msg.method === "session/new") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "session-dsh-new", configOptions } });
  }
  if (msg.method === "session/resume") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });
  }
  if (msg.method === "session/set_config_option") {
    const option = configOptions.find((item) => item.id === msg.params.configId);
    if (option) option.currentValue = msg.params.value;
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });
  }
  if (msg.method === "session/close") {
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/cancel") {
    if (pendingPromptId !== null) {
      send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "cancelled" } });
      pendingPromptId = null;
    }
    return;
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const text = (msg.params.prompt || []).filter((block) => block.type === "text").map((block) => block.text).join("\\n");
    if (text.includes("needs-approval")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: "call-2", title: "bash", kind: "other", status: "in_progress", rawInput: { command: "ls" },
      } } });
      pendingPromptId = msg.id;
      pendingPermissionId = 900;
      return send({ jsonrpc: "2.0", id: pendingPermissionId, method: "session/request_permission", params: {
        sessionId,
        toolCall: { toolCallId: "call-2" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      } });
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
      sessionUpdate: "tool_call", toolCallId: "call-1", title: "fs_search", kind: "other", status: "in_progress", rawInput: { query: "x" },
    } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
      sessionUpdate: "agent_thought_chunk", messageId: "m1", content: { type: "text", text: "thinking" },
    } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
      sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "hello " },
    } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
      sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "world" },
    } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
      sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "result-text" } }],
    } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used: 123, size: 1000 } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
  if (pendingPermissionId !== null && msg.id === pendingPermissionId) {
    pendingPermissionId = null;
    if (pendingPromptId !== null) {
      send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
      pendingPromptId = null;
    }
  }
});
`;

type FakeHarness = {
  workspace: string;
  logPath: string;
  resolveCli: () => { command: string; argsPrefix: string[]; label: string };
  cleanup: () => void;
};

function createFakeDsh(t: { after: (fn: () => void) => void }): FakeHarness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-thread-session-"));
  const script = path.join(root, "fake-dsh-acp.cjs");
  fs.writeFileSync(script, FAKE_DSH_ACP_SERVER, "utf8");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const logPath = path.join(root, "acp.log");
  fs.writeFileSync(logPath, "", "utf8");
  process.env.CODEFLOW_TEST_ACP_LOG = logPath;
  process.env.CODEFLOWAI_DSH_HOME = path.join(root, "dsh-home");
  t.after(() => {
    delete process.env.CODEFLOW_TEST_ACP_LOG;
    delete process.env.CODEFLOWAI_DSH_HOME;
    delete process.env.CODEFLOW_TEST_DSH_IMAGE;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    workspace,
    logPath,
    resolveCli: () => ({ command: process.execPath, argsPrefix: [script], label: "fake-dsh" }),
    cleanup: () => {},
  };
}

function readLog(logPath: string): Array<{ side: string; method?: string; params?: Record<string, unknown>; id?: number; result?: unknown }> {
  return fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function createSession(
  fake: FakeHarness,
  options: { accessMode?: SendMessageInput["accessMode"]; initialSessionId?: SessionId | null; credential?: { apiKey: string; baseUrl?: string } | null } = {},
) {
  const events: ConversationEventInput[] = [];
  const rawEvents: RawEngineEventInput[] = [];
  const sessionIds: string[] = [];
  const session = new DshThreadSession({
    workspacePath: fake.workspace,
    workspaceId: "ws-dsh-test" as WorkspaceId,
    threadId: "thread-dsh-test" as ThreadId,
    initialSessionId: options.initialSessionId ?? null,
    onSessionId: (id) => sessionIds.push(String(id)),
    resolveCli: fake.resolveCli,
    acquireCredential: () => ({
      config: options.credential === null ? null : {
        apiKey: options.credential?.apiKey ?? "sk-test",
        baseUrl: options.credential?.baseUrl ?? "https://example.test",
      },
      owner: null,
      assertCurrent() {},
      release() {},
    }),
  });
  const emitters: ThreadEventEmitters = {
    conversation: (event) => events.push(event),
    raw: (event) => rawEvents.push(event),
  };
  return { session, events, rawEvents, sessionIds, emitters, accessMode: options.accessMode };
}

function baseInput(overrides: Partial<SendMessageInput> = {}): SendMessageInput {
  return {
    turnId: "turn-1" as TurnId,
    userItemId: "item-user-1" as ItemId,
    assistantItemId: "item-assistant-1" as ItemId,
    reasoningItemId: "item-reasoning-1" as ItemId,
    text: "hello",
    images: [],
    ...overrides,
  };
}

test("DSH ACP 模型选项按分组扁平化并按 deepseek-official 路由选择", () => {
  const option = {
    id: "model",
    currentValue: JSON.stringify(["deepseek-official", "deepseek-v4-flash"]),
    options: [{
      group: "deepseek-official",
      name: "DeepSeek API",
      options: [
        { value: JSON.stringify(["deepseek-official", "deepseek-v4-flash"]), name: "deepseek-v4-flash" },
        { value: JSON.stringify(["deepseek-official", "deepseek-v4-pro"]), name: "DeepSeek-V4-Pro" },
      ],
    }],
  };
  assert.equal(collectSelectableOptionValues(option).length, 2);
  assert.equal(findDshModelOptionValue(option, "deepseek-v4-pro"), JSON.stringify(["deepseek-official", "deepseek-v4-pro"]));
  assert.equal(findDshModelOptionValue(option, "missing-model"), null);
});

test("DSH 首轮会话完成配置、流式事件、工具与用量映射", async (t) => {
  const fake = createFakeDsh(t);
  const { session, events, rawEvents, sessionIds, emitters } = createSession(fake);
  t.after(async () => { await session.dispose(); });

  const result = await session.sendMessage(baseInput({
    model: "deepseek-v4-pro",
    effort: "none",
    systemMessage: "平台系统提示",
    accessMode: "current",
  }), emitters);

  assert.equal(result.responseText, "hello world");
  assert.deepEqual(sessionIds, ["session-dsh-new"]);
  const log = readLog(fake.logPath);
  const methods = log.filter((entry) => entry.side === "recv").map((entry) => entry.method);
  assert.equal(methods[0], "initialize");
  assert.ok(!methods.includes("authenticate"));
  const newSession = log.find((entry) => entry.method === "session/new");
  assert.equal(newSession?.params?.cwd, fake.workspace);
  assert.deepEqual(newSession?.params?.mcpServers, []);
  const configCalls = log.filter((entry) => entry.method === "session/set_config_option");
  assert.deepEqual(configCalls.map((entry) => [entry.params?.configId, entry.params?.value]), [
    ["model", JSON.stringify(["deepseek-official", "deepseek-v4-pro"])],
    ["reasoning_effort", "off"],
  ]);
  const prompt = log.find((entry) => entry.method === "session/prompt");
  const promptText = (prompt?.params?.prompt as Array<{ text?: string }>).map((block) => block.text).join("");
  assert.match(promptText, /^<codeflow_context>\n平台系统提示\n<\/codeflow_context>\n\nhello$/u);
  assert.ok(methods.includes("session/close"));

  const types = events.map((event) => event.type);
  assert.ok(types.includes("thread.started"));
  assert.ok(types.includes("item.reasoning.started"));
  assert.ok(types.includes("item.reasoning.delta"));
  assert.ok(types.includes("item.agentMessage.started"));
  assert.ok(types.includes("item.agentMessage.delta"));
  assert.ok(types.includes("item.agentMessage.completed"));
  assert.ok(types.includes("item.tool.started"));
  assert.ok(types.includes("item.tool.completed"));
  assert.ok(types.includes("tokenUsage.updated"));
  assert.ok(events.every((event) => event.engine === "dsh"));
  const toolCompleted = events.find((event) => event.type === "item.tool.completed") as { payload?: Record<string, unknown> } | undefined;
  assert.equal(toolCompleted?.payload?.status, "completed");
  assert.equal(toolCompleted?.payload?.toolName, "fs_search");
  const usage = events.find((event) => event.type === "tokenUsage.updated") as { payload?: { tokenUsage?: Record<string, unknown> } } | undefined;
  assert.equal(usage?.payload?.tokenUsage?.totalTokens, 123);
  assert.equal(usage?.payload?.tokenUsage?.modelContextWindow, 1000);
  assert.ok(rawEvents.every((event) => event.engine === "dsh" && event.source === "dsh.acp"));
});

test("DSH 已有会话通过 session/resume 续接而不调用 session/new", async (t) => {
  const fake = createFakeDsh(t);
  const { session, emitters, sessionIds } = createSession(fake, { initialSessionId: "session-dsh-resume" as SessionId });
  t.after(async () => { await session.dispose(); });

  const result = await session.sendMessage(baseInput({ text: "second turn" }), emitters);
  assert.equal(result.responseText, "hello world");
  assert.deepEqual(sessionIds, []);
  const log = readLog(fake.logPath);
  const methods = log.filter((entry) => entry.side === "recv").map((entry) => entry.method);
  assert.ok(!methods.includes("session/new"));
  const resume = log.find((entry) => entry.method === "session/resume");
  assert.equal(resume?.params?.sessionId, "session-dsh-resume");
  assert.equal(resume?.params?.cwd, fake.workspace);
  assert.deepEqual(resume?.params?.mcpServers, []);
});

test("DSH 需确认访问模式通过审批事件询问并回传 allow-once", async (t) => {
  const fake = createFakeDsh(t);
  const { session, events, emitters } = createSession(fake, { accessMode: "current" });
  t.after(async () => { await session.dispose(); });

  let approvalRequestId: string | null = null;
  const approvalSeen = new Promise<void>((resolve) => {
    emitters.conversation = (event) => {
      events.push(event);
      if (event.type === "approval.request") {
        approvalRequestId = String((event.payload as { requestId?: unknown }).requestId ?? "");
        resolve();
      }
    };
  });
  const pending = session.sendMessage(baseInput({ text: "needs-approval", accessMode: "current" }), emitters);
  await approvalSeen;
  assert.ok(approvalRequestId);
  const request = events.find((event) => event.type === "approval.request") as { payload?: Record<string, unknown> } | undefined;
  assert.equal(request?.payload?.toolName, "bash");
  assert.deepEqual(request?.payload?.input, { command: "ls" });
  await session.respondApproval(approvalRequestId!, "accept");
  const result = await pending;
  assert.equal(result.responseText, "");
  assert.ok(events.some((event) => event.type === "approval.resolved"));
  const log = readLog(fake.logPath);
  const reply = log.find((entry) => entry.side === "reply" && entry.id === 900);
  assert.deepEqual(reply?.result, { outcome: { outcome: "selected", optionId: "allow-once" } });
});

test("DSH 只读模式自动拒绝非只读工具且不发起审批", async (t) => {
  const fake = createFakeDsh(t);
  const { session, events, emitters } = createSession(fake, { accessMode: "read-only" });
  t.after(async () => { await session.dispose(); });

  const result = await session.sendMessage(baseInput({ text: "needs-approval", accessMode: "read-only" }), emitters);
  assert.equal(result.responseText, "");
  assert.ok(!events.some((event) => event.type === "approval.request"));
  const log = readLog(fake.logPath);
  const reply = log.find((entry) => entry.side === "reply" && entry.id === 900);
  assert.deepEqual(reply?.result, { outcome: { outcome: "selected", optionId: "reject-once" } });
});

test("DSH 缺少 DeepSeek 凭据时显式失败且不启动进程", async (t) => {
  const fake = createFakeDsh(t);
  const { session, emitters } = createSession(fake, { credential: null });
  t.after(async () => { await session.dispose(); });

  await assert.rejects(
    session.sendMessage(baseInput(), emitters),
    (error: unknown) => (error as { code?: string }).code === "DSH_CREDENTIAL_REQUIRED",
  );
  assert.equal(readLog(fake.logPath).length, 0);
});

test("DSH 路由未公布图片能力时显式拒绝图片输入", async (t) => {
  const fake = createFakeDsh(t);
  const { session, emitters } = createSession(fake);
  t.after(async () => { await session.dispose(); });

  await assert.rejects(
    session.sendMessage(baseInput({ images: ["data:image/png;base64,AAAA"] }), emitters),
    (error: unknown) => (error as { code?: string }).code === "DSH_IMAGE_UNSUPPORTED",
  );
});

test("DSH 公布图片能力时携带 ACP 默认多模态模型 patch 并提交图片提示", async (t) => {
  const fake = createFakeDsh(t);
  process.env.CODEFLOW_TEST_DSH_IMAGE = "1";
  const { session, emitters } = createSession(fake);
  t.after(async () => { await session.dispose(); });

  const result = await session.sendMessage(baseInput({
    model: "deepseek-flash",
    images: ["data:image/png;base64,AAAA"],
  }), emitters);
  assert.equal(result.responseText, "hello world");
  const log = readLog(fake.logPath);
  const argvEntry = log.find((entry) => entry.side === "argv") as unknown as { argv?: string[] } | undefined;
  const argv = argvEntry?.argv ?? [];
  const patchIndex = argv.indexOf("--patch");
  assert.ok(patchIndex >= 0, argv.join(" "));
  assert.match(argv[patchIndex + 1] ?? "", /codeflow-acp-image\.patch\.yml$/u);
  const prompt = log.find((entry) => entry.method === "session/prompt");
  const blocks = prompt?.params?.prompt as Array<Record<string, unknown>>;
  assert.ok(blocks.some((block) => block.type === "image" && block.data === "AAAA" && block.mimeType === "image/png"));
  const patchFile = argv[patchIndex + 1] ?? "";
  const patchContent = fs.readFileSync(patchFile, "utf8");
  assert.match(patchContent, /model: deepseek-flash/u);
});

test("DSH 计划模式显式拒绝，访问模式更新只影响运行中会话", async () => {
  const fake = createFakeDsh({ after: () => {} });
  const { session } = createSession(fake);
  await assert.rejects(
    session.applyPermissionPrefs({ planMode: true }),
    (error: unknown) => (error as { code?: string }).code === "DSH_PLAN_MODE_UNSUPPORTED",
  );
  await session.applyPermissionPrefs({ planMode: false, accessMode: "full-access" });
  await session.dispose();
});
