import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

import {
  shouldAllowComposerSend,
  shouldEnqueueInsteadOfSend,
  shouldSubmitOnEnter,
} from "../src/features/composer/send-guard.ts";

const composerSource = readFileSync(new URL("../src/features/composer/components/chat-composer.vue", import.meta.url), "utf8");

/** 执行真实键盘入口，确认手机回车直接发送且不会触发候选执行。 */
test("手机及 H5 回车直接发送，桌面回车与辅助键行为保持不变", () => {
  const script = composerSource.match(/<script setup[^>]*>([\s\S]*?)<\/script>/u)![1]!;
  const ast = ts.createSourceFile("composer.ts", script, ts.ScriptTarget.Latest, true);
  const handler = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "onInputKeydown");
  assert.ok(handler);
  for (const mobile of [true, false]) for (const surface of ["default", "h5"]) {
    const calls: string[] = [];
    const context = vm.createContext({ isMobile: mobile, props: { surface, runningTurnId: null, allowQueue: true }, shouldSubmitOnEnter,
      canSubmitDuringTurn: { value: true },
      handleInputActionKeydown: () => { calls.push("actions"); return false; },
      handleMentionKeydown: () => { calls.push("mentions"); return false; },
      insertLineBreakAtCursor: () => { calls.push("modified-newline"); }, send: () => { calls.push("send"); } });
    vm.runInContext(ts.transpileModule(handler.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
      + "\nglobalThis.keydown = onInputKeydown;", context);
    for (const shiftKey of [false, true]) {
      calls.length = 0;
      let prevented = false;
      context.keydown({ key: "Enter", shiftKey, ctrlKey: false, metaKey: false, altKey: false, isComposing: false,
        preventDefault() { prevented = true; } });
      if (mobile || surface === "h5") {
        if (shiftKey) assert.deepEqual(calls, ["actions", "mentions", "modified-newline"]);
        else { assert.deepEqual(calls, ["actions", "mentions", "send"]); assert.equal(prevented, true); }
      } else if (shiftKey) assert.deepEqual(calls, ["actions", "mentions", "modified-newline"]);
      else { assert.deepEqual(calls, ["actions", "mentions", "send"]); assert.equal(prevented, true); }
    }
    calls.length = 0;
    context.keydown({ key: "Enter", isComposing: true, preventDefault() { throw new Error("IME不应阻止默认输入"); } });
    assert.equal(calls.includes("send"), false);
  }
  assert.match(composerSource, /:enterkeyhint="[^"\n]*'send'/u);
});

test("真实本机聊天无需云端会话即可发送，其他发送约束仍生效", () => {
  const input = { disabled: false, connected: false, hasWebSession: false, localReady: true, sending: false,
    hasModelRequirement: true, hasSelectedModel: true, hasContent: true, runningTurnId: null };
  assert.equal(shouldAllowComposerSend(input), true);
  assert.equal(shouldAllowComposerSend({ ...input, localReady: false }), false);
  assert.equal(shouldAllowComposerSend({ ...input, disabled: true }), false);
  assert.equal(shouldAllowComposerSend({ ...input, hasSelectedModel: false }), false);
});

test("H5 composer balances circular actions while keeping the input slightly toward attachment", () => {
  assert.match(composerSource, /grid-template-columns: 44px minmax\(0, 1fr\) 44px;\s*align-items: center;\s*column-gap: 0;/u);
  assert.match(composerSource, /:type="props\.surface === 'h5' \? 'default' : 'text'"\s*:shape="props\.surface === 'h5' \? 'circle' : 'default'"/u);
  assert.match(composerSource, /\.composer--h5 \.composer__toolbar-primary \{[^}]*padding: 0;[^}]*-webkit-mask-image: none;[^}]*mask-image: none;/su);
  assert.match(composerSource, /\.composer--h5 \.composer__toolbar-primary :deep\(\.ant-btn\) \{[^}]*border-radius: 50%;/su);
  // H5 用原生 input 覆盖附件按钮接收点击，避免 iOS 对 display:none 输入编程触发时菜单定位错位。
  assert.match(composerSource, /class="composer__file-input"[\s\S]*?:role="props\.surface === 'h5' \? 'button' : undefined"/u);
  assert.match(composerSource, /\.composer--h5 \.composer__file-input \{[^}]*position: absolute;[^}]*opacity: 0;[^}]*\}/su);
  assert.match(composerSource, /:aria-hidden="props\.surface === 'h5' \? 'true' : undefined"/u);
  assert.match(composerSource, /\.composer--h5 \.composer__textarea \{[^}]*width: auto;[^}]*margin: 0 6px 0 4px;/su);
  assert.match(composerSource, /\.composer--h5 \.composer__footer \{[^}]*align-self: center;[^}]*justify-content: center;/su);
});

test("node thread always enqueues while idle chat and node discussion keep direct-send behavior", () => {
  assert.equal(shouldEnqueueInsteadOfSend({
    threadSubtype: "node",
    runningTurnId: null,
    queueLength: 0,
  }), true);
  assert.equal(shouldEnqueueInsteadOfSend({
    threadSubtype: null,
    runningTurnId: null,
    queueLength: 0,
  }), false);
  assert.equal(shouldEnqueueInsteadOfSend({
    threadSubtype: "node-discussion",
    runningTurnId: null,
    queueLength: 0,
  }), false);
  assert.equal(shouldEnqueueInsteadOfSend({
    threadSubtype: "node-discussion",
    runningTurnId: "turn-node-discussion-running",
    queueLength: 0,
  }), true);
});

test("user interruption and turn errors allow new input in idle chat", () => {
  // 队列因用户中断暂停：再次发消息表示要继续会话，走直发让宿主端恢复队列并投递待发送项。
  assert.equal(shouldEnqueueInsteadOfSend({
    threadSubtype: null,
    runningTurnId: null,
    queueLength: 2,
    queuePausedReason: "user_stop",
  }), false);

  // 回合失败后主动发出的新消息直发，旧队列仍由 Client 保持暂停。
  for (const threadSubtype of [null, "node-discussion"] as const) {
    assert.equal(shouldEnqueueInsteadOfSend({
      threadSubtype,
      runningTurnId: null,
      queueLength: 2,
      queuePausedReason: "turn_error",
    }), false);
  }
});

test("busy turns, workflow nodes and other paused queues keep enqueueing", () => {
  for (const reason of ["user_pause", "send_failed", "session_invalidated", "rollback", "transient_cleanup"] as const) {
    assert.equal(shouldEnqueueInsteadOfSend({
      threadSubtype: null,
      runningTurnId: null,
      queueLength: 2,
      queuePausedReason: reason,
    }), true, `${reason} 暂停期间的新输入仍应入队`);
  }

  for (const queuePausedReason of ["user_stop", "turn_error"] as const) {
    assert.equal(shouldEnqueueInsteadOfSend({
      threadSubtype: null,
      runningTurnId: "turn-running",
      queueLength: 2,
      queuePausedReason,
    }), true);
    assert.equal(shouldEnqueueInsteadOfSend({
      threadSubtype: "node",
      runningTurnId: null,
      queueLength: 2,
      queuePausedReason,
    }), true);
  }
});

test("composer passes thread subtype into the enqueue decision", () => {
  assert.match(composerSource, /threadSubtype: thread\.value\?\.threadSubtype \?\? null,/u);
  assert.match(composerSource, /if \(!recoveryHandled && sendShouldEnqueue\) \{\s*(?:\/\/[^\n]*\s*)?await threadQueueStore\.append\(/u);
});

test("node thread keeps queue transport internal and labels the action as send", () => {
  assert.match(composerSource, /const isNodeExecutionThread = computed\(\(\) => thread\.value\?\.threadSubtype === "node"\);/u);
  assert.match(composerSource, /if \(isNodeExecutionThread\.value\) return "发送";/u);
});
