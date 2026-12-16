import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { createApiResultError, isApiResultError } from "../src/api/request.ts";
import { handleWorkspacePersistenceFailure } from "../src/utils/workspacePersistenceFailure.ts";

const composerSource = fs.readFileSync("apps/web/src/features/composer/components/chat-composer.vue", "utf8");
const chatPanelSource = fs.readFileSync("apps/web/src/features/chat/components/chat-panel.vue", "utf8");
const workflowPanelSource = fs.readFileSync("apps/web/src/features/chat/components/chat-workflow-panel.vue", "utf8");

const DESKTOP_TOOLBAR_OPEN = `<template v-if="props.surface !== 'h5'">`;

/** 按标签配对截取桌面端工具栏模板块，内层 <template> 不截断外块。 */
function desktopToolbarSource(): string {
  const start = composerSource.indexOf(DESKTOP_TOOLBAR_OPEN);
  assert.ok(start >= 0, "composer 应保留桌面端工具栏模板块");
  const tags = /<template\b|<\/template>/gu;
  tags.lastIndex = start;
  let depth = 0;
  for (let match = tags.exec(composerSource); match; match = tags.exec(composerSource)) {
    depth += match[0] === "</template>" ? -1 : 1;
    if (depth === 0) return composerSource.slice(start, match.index);
  }
  throw new Error("桌面端工具栏模板块未闭合");
}

test("桌面工具栏按 Fast、Super Agent 排列，单 Agent 选择已移除，H5 不渲染", () => {
  const toolbar = desktopToolbarSource();
  const fastIndex = toolbar.indexOf('data-analytics-event="chat_composer_fast_mode"');
  const recommendIndex = toolbar.indexOf('data-analytics-event="chat_composer_toggle_super_agent"');
  assert.ok(fastIndex >= 0 && recommendIndex > fastIndex, "Super Agent 按钮应排在 Fast 之后");
  assert.match(toolbar, /data-analytics-event="chat_composer_toggle_super_agent">\s*Super Agent\s*<\/a-button>/u, "Super Agent 按钮文案应为 Super Agent");
  assert.doesNotMatch(composerSource, /placeholder="Agent"/u, "单 Agent 选择已移除");
  assert.doesNotMatch(composerSource, /selectedRoleId|roleSelectorVisible|resolveRoleIdForSend/u, "单 Agent 选择状态与发送字段已移除");

  const separators = (start: number, end: number) => toolbar.slice(start, end).split("composer__toolbar-sep").length - 1;
  assert.equal(separators(fastIndex, recommendIndex), 1, "Fast 与 Super Agent 之间应恰好一个分隔符");

  assert.match(composerSource, /workflowToggleVisible\?: boolean;/u);
  assert.doesNotMatch(composerSource, /knowledgeToggleVisible/u);
  assert.doesNotMatch(composerSource, /toggleKnowledgeEnabled/u);
  assert.doesNotMatch(chatPanelSource, /chatKnowledgeToggleVisible/u);
  assert.match(composerSource, /workflowToggleVisible: false,/u);
  assert.match(composerSource, /<span v-if="workflowToggleVisible" class="composer__toolbar-sep" \/>/u);
});

test("主动推荐开关复用现有激活态样式与可访问属性", () => {
  assert.match(composerSource, /:class="recommendationEnabled \? 'composer__toggle--on' : ''"/u);
  assert.match(composerSource, /:aria-pressed="recommendationEnabled"/u);
  assert.match(composerSource, /:disabled="composerWriteBlocked \|\| workflowToggleBusy"/u);
  assert.match(composerSource, /recommendation: 'Super Agent 模式/u);
});

test("主动推荐开关读走 getChatWorkflow、写走 setChatWorkflowEnabled，并丢弃迟到结果", () => {
  assert.match(composerSource, /import \{ actOnChatWorkflow, getChatWorkflow, setChatWorkflowEnabled \} from "\.\.\/\.\.\/\.\.\/api\/chatWorkflow";/u);
  assert.match(composerSource, /getChatWorkflow\(ctx\.value, workspaceId, threadId\)/u);
  assert.match(composerSource, /setChatWorkflowEnabled\(ctx\.value, workspaceId, threadId, !recommendationEnabled\.value\)/u);
  assert.match(composerSource, /let workflowPrefVersion = 0;/u);
  const lateGuards = composerSource.match(/if \(version !== workflowPrefVersion \|\| workspaceId !== props\.workspaceId \|\| threadId !== props\.threadId\) return;/gu) ?? [];
  assert.ok(lateGuards.length >= 2, "读取与切换路径都要丢弃迟到结果");
});

test("会话面板按团队协作面板同源条件下发开关可见性，H5 不下发", () => {
  assert.match(chatPanelSource, /const chatWorkflowVisible = computed\(\(\) => \{[\s\S]*?threadType === "chat" && !current\.threadSubtype && !props\.assistantMode[\s\S]*?\}\);/u);
  assert.match(chatPanelSource, /const chatWorkflowToggleVisible = computed\(\(\) => chatWorkflowVisible\.value && props\.surface !== "h5"\);/u);
  assert.match(chatPanelSource, /<ChatWorkflowPanel[\s\S]*?compact/u);
  assert.match(workflowPanelSource, /props\.replyRunning && !props\.detailOnly/u);
  assert.match(chatPanelSource, /:workflow-toggle-visible="chatWorkflowToggleVisible"/u);
});

test("团队协作面板不再持有主动推荐开关与手动刷新入口", () => {
  assert.doesNotMatch(workflowPanelSource, /chat-workflow__toggle/u);
  assert.doesNotMatch(workflowPanelSource, /setChatWorkflowEnabled/u);
  assert.doesNotMatch(workflowPanelSource, /chat-workflow__toolbar|chat-workflow__icon|刷新团队协作状态/u);
});

test("主动推荐开关失败路径保留 code 与 requestId 供排障", async () => {
  assert.match(composerSource, /import \{ createApiResultError, isApiResultError, isCancelledRequestError, type ApiRequestContext \} from "\.\.\/\.\.\/\.\.\/api\/request";/u);
  const script = composerSource.match(/<script setup[^>]*>([\s\S]*?)<\/script>/u)![1]!;
  const ast = ts.createSourceFile("composer.ts", script, ts.ScriptTarget.Latest, true);
  const names = new Set(["describeWorkflowFailure", "refreshWorkflowPreference", "toggleWorkflowRecommendation"]);
  const functions = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.has(node.name?.text ?? ""));
  assert.equal(functions.length, names.size, "执行真实团队协作读写函数与错误描述函数");
  const code = ts.transpileModule(functions.map(node => node.getText(ast)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const action of ["read", "toggle"] as const) {
    const result = { ok: false as const, code: "INTERNAL_ERROR" as const, message: "团队协作请求失败", details: { requestId: "request-workflow" } };
    const logs: Array<{ marker: string; details: Record<string, unknown> }> = [];
    const notices: string[] = [];
    const recommendationEnabled = { value: true };
    const workflowToggleBusy = { value: false };
    const context = vm.createContext({
      createApiResultError, isApiResultError, workflowPrefVersion: 0, recommendationEnabled, workflowToggleBusy,
      props: { workspaceId: "workspace", threadId: "thread", workflowToggleVisible: true },
      composerConnected: { value: true }, composerWriteBlocked: { value: false }, ctx: { value: {} },
      getChatWorkflow: async () => result, setChatWorkflowEnabled: async () => result,
      handleWorkspaceClientOffline: () => false, handleWorkspacePersistenceFailure,
      console: {
        /** 捕获业务边界日志，核对 API 错误上下文。 */
        warn(marker: string, details: Record<string, unknown>) { logs.push({ marker, details }); },
        /** 捕获切换失败日志，不影响真实异常转换逻辑。 */
        error(marker: string, details: Record<string, unknown>) { logs.push({ marker, details }); },
      },
      message: { error: (notice: string) => { notices.push(notice); }, warning: (notice: string) => { notices.push(notice); } },
    });
    vm.runInContext(code, context);
    if (action === "read") await context.refreshWorkflowPreference();
    else await context.toggleWorkflowRecommendation();
    assert.equal(recommendationEnabled.value, true, "失败不改动原开关状态");
    assert.equal(workflowToggleBusy.value, false, "失败后释放忙碌状态");
    assert.equal(notices.length, 1, "失败必须向用户显式提示");
    assert.equal(logs.length, 1);
    assert.equal(logs[0]!.marker, `[chat-recommendation.${action}.failed]`);
    assert.equal(logs[0]!.details.code, result.code);
    assert.equal(logs[0]!.details.requestId, result.details.requestId);
    assert.equal(logs[0]!.details.workspaceId, "workspace");
    assert.equal(logs[0]!.details.threadId, "thread");
    assert.ok(isApiResultError(logs[0]!.details.error));
  }
});

test("普通消息先交主助手澄清，精确确认语才启动 Super Agent", () => {
  assert.match(composerSource, /submittedText === SUPER_AGENT_START_CONFIRMATION/u);
  assert.match(composerSource, /buildSuperAgentLaunchContext\(conversation, workflowId, lastSuperAgentTask\.value\)/u);
  assert.match(composerSource, /workflowId, goal: launchContext.goal, context: launchContext.context/u);
  assert.doesNotMatch(composerSource, /superAgentDirectStart/u);
  assert.match(composerSource, /Super Agent 模式[\s\S]*确认启动 Super Agent/u);
  assert.match(composerSource, /先在主会话澄清需求，完成后发送/u);
});

test("Super Agent 总调度仅在 AI 团队内作为首个头像打开运行详情", () => {
  const roster = fs.readFileSync("apps/web/src/features/composer/components/super-agent-roster.vue", "utf8");
  const avatar = fs.readFileSync("apps/web/src/features/composer/components/super-agent-avatar.vue", "utf8");
  assert.match(roster, /<SuperAgentAvatar\s+[^>]*name="Super Agent 总调度"[^>]*caption="SA"[^>]*avatar="\/images\/role-avatars\/super-agent\.svg"[^>]*tooltip="Super Agent 总调度"[^>]*@select="emit\('open-run'\)"[^>]*\/\s*>\s*<SuperAgentAvatar\s+v-for=/u);
  assert.match(avatar, /const tooltipText = computed\(\(\) => props\.tooltip/u);
  assert.match(composerSource, /<SuperAgentRoster :items="superAgentRosterItems" @select="openSuperAgentRole" @open-run="openSuperAgentRun"/u);
  assert.match(composerSource, /<div class="composer__input-row">\s*<div v-if="showSuperAgentRoster" class="composer__super-agent-float">\s*<SuperAgentRoster[^>]*\/>\s*<\/div>\s*<div class="composer__toolbar">/u);
  assert.match(composerSource, /\.composer__super-agent-float \{\s*position: absolute;\s*right: 12px;\s*bottom: calc\(100% \+ 8px\);/u, "团队头像需脱离文档流浮在输入框上方");
  assert.doesNotMatch(desktopToolbarSource(), /<SuperAgentRoster|openSuperAgentRun/u);
  assert.doesNotMatch(desktopToolbarSource(), /运行详情/u, "工具栏不再显示旧文字按钮");
  assert.match(composerSource, /function openSuperAgentRun\(\): void \{\s*focusedSuperAgentRole\.value = null;\s*superAgentDrawerOpen\.value = true;/u);
  assert.match(composerSource, /!superAgentFloatCollapsed/u, "会话接管待补充或确认时收起团队头像");
});

test("普通需求可先在主会话澄清，确认启动时校验团队协作选择", () => {
  assert.match(composerSource, /请先选择一条 Super Agent 团队协作/u);
  assert.match(composerSource, /请先用 Super Agent 发送本次需求并完成澄清，再发送确认启动语/u);
  assert.doesNotMatch(composerSource, /sendAccessMode = superAgentClarify|writeSuperAgentPendingGoal|readSuperAgentPendingGoal/u);
});
