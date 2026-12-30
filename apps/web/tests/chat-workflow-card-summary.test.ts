import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../src/features/chat/components/chat-workflow-panel.vue", import.meta.url), "utf8");

test("主会话待办编译后不会留在不可见的 HTML template 中", () => {
  const { parse, compileTemplate } = createRequire(import.meta.url)("vue/compiler-sfc") as typeof import("vue/compiler-sfc");
  const filename = "chat-workflow-panel.vue";
  const { descriptor, errors } = parse(source, { filename });
  assert.deepEqual(errors, []);
  assert.ok(descriptor.template);
  const compiled = compileTemplate({ source: descriptor.template.content, filename, id: "chat-workflow-panel" });
  assert.deepEqual(compiled.errors, []);
  assert.match(compiled.code, /key: `\$\{todo\.nodeId\}:\$\{todo\.version\}`/u);
  assert.doesNotMatch(compiled.code, /_create(?:Element(?:VNode|Block)|VNode|Block)\("template",\s*null,\s*\[[\s\S]*?key: `\$\{todo\.nodeId\}:\$\{todo\.version\}`/u);
});

test("待办只提交当前任务及版本的分支选择和意见", () => {
  const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
  const functions = ["todoKey", "todoActionPayload"].map(name => {
    const declaration = source.match(new RegExp(`^function ${name}\\([^]*?^\\}`, "mu"));
    assert.ok(declaration, `未找到 ${name}`);
    return declaration[0];
  });
  const { outputText } = ts.transpileModule(functions.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  const branches = { value: { "run:choose-ui:v1": "architecture" } };
  const payload = vm.runInNewContext(`${outputText}\ntodoActionPayload`, { branches, feedback: { value: { "run:choose-ui:v1": "当前待办意见" } } });
  const view = { task: { id: "run" } };
  const todo = { nodeId: "choose-ui", version: "v1" };
  assert.equal(payload(view, todo).targetNodeId, "architecture");
  assert.equal(payload(view, todo).feedback, "当前待办意见");
  assert.equal(payload(view, { ...todo, version: "v2" }).feedback, undefined);
  assert.equal(payload({ task: { id: "other-run" } }, todo).feedback, undefined);
  assert.equal(payload(view, { ...todo, version: "v2" }).targetNodeId, undefined);
  assert.equal(payload({ task: { id: "other-run" } }, todo).targetNodeId, undefined);

  branches.value["run:worktree-decision:v1"] = "worktree-decision-req-create";
  const branchTodo = {
    nodeId: "worktree-decision",
    version: "v1",
    branches: [
      { edgeId: "worktree-decision-req-create", nodeId: "req" },
      { edgeId: "worktree-decision-req-direct", nodeId: "req" },
    ],
  };
  const branchPayload = payload(view, branchTodo);
  assert.equal(branchPayload.targetNodeId, "req");
  assert.equal(branchPayload.branchEdgeId, "worktree-decision-req-create");
});

test("交付授权卡限定为主会话中的内置交付待办", () => {
  const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
  const declaration = source.match(/^function isDeliveryAuthorization\([^]*?^\}/mu);
  assert.ok(declaration);
  const { outputText } = ts.transpileModule(declaration[0], { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  const supports = (compact: boolean) => vm.runInNewContext(`${outputText}\nisDeliveryAuthorization`, { props: { compact } });
  const builtin = { task: { workflow: { kind: "builtin" } } };
  const todo = {
    nodeId: "delivery-authorization",
    actions: [{ action: "choose_branch" }],
    branches: [{ nodeId: "delivery" }, { nodeId: "end" }],
  };
  assert.equal(supports(true)(builtin, todo), true);
  assert.equal(supports(false)(builtin, todo), false);
  assert.equal(supports(true)({ task: { workflow: { kind: "custom" } } }, todo), false);
  assert.equal(supports(true)(builtin, { ...todo, nodeId: "select-design" }), false);
  assert.equal(supports(true)(builtin, { ...todo, actions: [] }), false);
  assert.equal(supports(true)(builtin, { ...todo, branches: [{ nodeId: "delivery" }, { nodeId: "other" }] }), false);
});

/** 折叠行模板块：从摘要容器类名到包住完整卡片的 <template v-else>。 */
function summaryBlock(): string {
  const start = source.indexOf('<div v-if="isFolded(view)" class="chat-workflow__summary"');
  const end = source.indexOf("<template v-else>", start);
  assert.ok(start >= 0 && end > start, "未找到折叠行模板块");
  return source.slice(start, end);
}

test("主会话不展示流程状态卡，只保留待办、待返工和待验收操作", () => {
  const failed = { status: "failed", task: {}, todos: [] };
  const running = { status: "running", task: {}, todos: [] };
  const waiting = { status: "waiting-feedback", task: {}, todos: [{ label: "补充需求" }] };
  const completed = { status: "completed", task: {}, todos: [], canAccept: true };
  const rework = { status: "completed", task: { rework: {} }, todos: [], accepted: true };
  const all = [failed, running, waiting, completed, rework];
  const start = source.indexOf("const visibleTasks = computed(");
  const end = source.indexOf("const roleDetailsByTask", start);
  const expression = source.slice(start, end) + "\nvisibleTasks";
  const select = (props: object) => vm.runInNewContext(expression, { props, tasks: { value: all }, computed: (fn: () => unknown) => fn() });
  assert.deepEqual(select({ compact: true }), [waiting, completed, rework]);
  assert.deepEqual(select({ detailOnly: true }), all);
  assert.match(source, /<article v-for="view in visibleTasks" :key="view\.task\.id" :class="\{ 'chat-workflow__task': !props\.compact \}"/u);
});

test("模板改读可见列表，折叠行取代完整卡片", () => {
  assert.match(source, /<section v-if="props\.focusedRoleId \|\| visibleTasks\.length \|\| visibleFailures\.length \|\| error"[^>]*:class="\{ 'chat-workflow': !props\.focusedRoleId, 'chat-workflow--detail': !props\.focusedRoleId && props\.detailOnly, 'chat-workflow--compact': !props\.focusedRoleId && props\.compact \}"/u);
  const failureRow = source.match(/<details v-for="failure in visibleFailures"[\s\S]*?<\/details>/u)?.[0];
  assert.ok(failureRow);
  const summary = failureRow.match(/<summary[^>]*>[\s\S]*?<\/summary>/u)?.[0];
  assert.ok(summary);
  assert.match(summary, /本地数据访问失败/u);
  assert.doesNotMatch(summary, /\{\{\s*failure\.reason\s*\}\}/u);
  assert.match(failureRow.slice(failureRow.indexOf("</summary>")), /\{\{\s*failure\.reason\s*\}\}/u);
  assert.match(source, /<article v-for="view in visibleTasks" :key="view\.task\.id"/u);
  // 流程级动作仍是 3 处：折叠行与「收起」按钮不得掺进 startRework（会话框表达不了返工）。
  assert.equal(source.match(/@click="startRework\(view\)"/gu)?.length, 3);
});

test("待审核角色的抽屉提供返回主会话的入口，主会话保留审核动作", () => {
  const drawer = readFileSync(new URL("../src/features/composer/components/super-agent-run-drawer.vue", import.meta.url), "utf8");
  assert.match(drawer, /@return-to-chat="returnToChat"/u);
  assert.match(drawer, /pendingTodo\.value = target;\s*emit\("update:open", false\)/u);
  assert.match(source, /<a-button v-if="hasDrawerTodo"[^>]*@click="emit\('return-to-chat'\)"[^>]*>\s*返回主会话处理/u);
  assert.match(drawer, /<div class="role-drawer-title">[\s\S]*?\/images\/role-avatars\/super-agent\.svg[\s\S]*?\{\{\s*focusedRoleName \|\| "Super Agent 总调度"\s*\}\}/u);
  assert.match(source, /'chat-workflow--detail': !props\.focusedRoleId && props\.detailOnly/u);
  assert.match(source, /\.chat-workflow\.chat-workflow--detail \{ margin-left: 0; \}/u);
  assert.match(source, /:type="choice\.action === 'approve' \? 'primary' : 'default'"/u);
  const start = source.indexOf("const hasDrawerTodo = computed(");
  const end = source.indexOf("const visibleFailures", start);
  const waiting = { task: { id: "run" }, todos: [{ nodeId: "requirements" }] };
  const detailsFor = (nodeId: string) => new Map([["run", { stages: [{ nodeId }] }]]);
  const showReturn = (detailOnly: boolean, focusedRoleId: string | null, nodeId: string, tasks: object[]) => vm.runInNewContext(
    source.slice(start, end) + "\nhasDrawerTodo", {
      props: { detailOnly, focusedRoleId }, visibleTasks: { value: tasks },
      roleDetailsByTask: { value: detailsFor(nodeId) }, computed: (read: () => unknown) => read(),
    },
  );
  assert.equal(showReturn(true, "analyst", "requirements", [waiting]), true);
  assert.equal(showReturn(true, "developer", "development", [waiting]), false);
  assert.equal(showReturn(true, null, "development", [waiting]), true);
  assert.equal(showReturn(true, "analyst", "requirements", []), false);
  assert.equal(showReturn(false, null, "requirements", [waiting]), false);
});

test("折叠行只放状态标签、标题、团队协作名与展开 / 隐藏", () => {
  const block = summaryBlock();
  assert.match(block, /v-if="isFolded\(view\)"/u);
  // 状态标签必须保留：折叠后「验收通过」等终态文案仍要可见。
  assert.match(block, /<a-tag :color="labelColor\(view\)">\{\{ label\(view\) \}\}<\/a-tag>/u);
  assert.match(block, /\{\{ view\.task\.title \}\}/u);
  assert.match(block, /\{\{ view\.task\.workflow\.name \}\}/u);
  assert.match(block, /aria-expanded="false"/u);
  assert.match(block, /toggleCardExpanded\(view\.task\.id\)/u);
  // 不得复用待办提示类名（那条样式有独立断言，且语义不同）。
  assert.doesNotMatch(block, /chat-workflow__todo-hint/u);
});

test("隐藏入口仅只读会话之外渲染，函数内再做一次守卫", () => {
  assert.match(summaryBlock(), /<a-popconfirm v-if="!readOnly"[\s\S]*?@confirm="hideCard\(view\.task\.id\)"/u);
  assert.match(
    source,
    /function hideCard\(taskId: string\): void \{\s*if \(props\.readOnly\) return;\s*hideChatWorkflowCard\(props\.threadId, taskId\);\s*\}/u,
  );
});

test("展开态用写时复制，且随会话切换复位", () => {
  assert.match(source, /const expandedTaskIds = ref<Set<string>>\(new Set\(\)\);/u);
  assert.match(source, /const next = new Set\(expandedTaskIds\.value\);[\s\S]*?expandedTaskIds\.value = next;/u);
  // 复位块：:key 重挂载覆盖不到「key 未变而 threadId 变」的场景。
  assert.match(source, /watch\(\(\) => \[props\.workspaceId, props\.threadId\][\s\S]*?expandedTaskIds\.value = new Set\(\);/u);
});

test("判定用的原始快照不被隐藏过滤污染", () => {
  // 接管判定必须读未过滤的 snapshot：读 visibleTasks 会让被隐藏卡上的待办漏算。
  assert.match(source, /const composerInputKey = computed\(\(\) => \{\s*const candidates = snapshot\.value\.tasks\.flatMap\(/u);
  assert.match(source, /const composerApprovalKey = computed\(\(\) => \{\s*const candidates = snapshot\.value\.tasks\.flatMap\(/u);
  // 失败分支改为抛带 code 的结构化错误（createApiResultError），快照只接成功结果。
  assert.match(source, /if \(!result\.ok\) throw createApiResultError\(result\);\s*chat\.setChatWorkflowSnapshot\(props\.threadId, result, snapshotOrder\);/u);
  assert.doesNotMatch(source, /snapshot\.value = [^\n]*visibleTasks/u);
});

test("角色抽屉待办提示使用自定义提示卡", () => {
  const block = source.match(/<div v-if="roleTodo" class="role-run__pending"[\s\S]*?<\/div>\s*<\/header>/u)?.[0];
  assert.ok(block, "未找到角色待办提示卡");
  assert.match(block, /\{\{ roleTodo\.label \}\}/u);
  assert.match(block, /\{\{ roleTodo\.question \}\}/u);
  assert.match(block, /@click="emit\('return-to-chat', \{ taskId: roleView\.task\.id, nodeId: roleTodo\.nodeId \}\)"/u);
  assert.match(block, /去主会话处理/u);
  assert.doesNotMatch(source, /<a-alert v-if="roleTodo"/u);
});

test("折叠行样式不引入滚动盒、断点与保留类名", () => {
  const rules = [...source.matchAll(/\.chat-workflow__summary[^{]*\{([^}]*)\}/gu)];
  assert.ok(rules.length >= 2, "未找到折叠行样式规则");
  for (const rule of rules) assert.doesNotMatch(rule[1], /overflow/u, "折叠行不得新增滚动盒（会连带改滚动条分组断言）");
  assert.match(source, /\.chat-workflow__summary :deep\(\.ant-btn\)/u);
  // 折叠行不得新增断点：目前允许无障碍降级、既有移动端断点与弹窗标题移动端断点各一条。
  assert.deepEqual(
    [...source.matchAll(/@media[^{]*/gu)].map((match) => match[0].trim()),
    ["@media (prefers-reduced-motion: reduce)", "@media (max-width: 767px)", "@media (max-width: 640px)"],
  );
  assert.doesNotMatch(source, /chat-workflow__toggle|chat-workflow__toolbar|chat-workflow__icon|刷新团队协作状态/u);
});
