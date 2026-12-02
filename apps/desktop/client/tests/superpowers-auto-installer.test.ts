import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { installSuperpowersIfMissing } from "../src/skills/superpowersAutoInstaller.ts";
import { SKILLS_TARGETS } from "../src/skills/skillsTargets.ts";

/** 在指定目标写入安装状态或卸载标记，模拟已有安装与用户退出自动安装。 */
function writeCommunityFile(root: string, targetId: string, fileName: string, body: object): void {
  const target = SKILLS_TARGETS.find((item) => item.targetId === targetId)!;
  const stateDir = path.join(target.resolveSkillsRoot(root), "_community");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, fileName), JSON.stringify(body), "utf8");
}

/** 构造最小安装状态。 */
function installedState(): object {
  return { suiteId: "obra-superpowers", installedAt: 1, entries: ["brainstorming"] };
}

/** 两个目标都已有安装状态时，启动任务必须静默跳过且不触发下载。 */
test("Superpowers already installed in every target is skipped", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "superpowers-auto-install-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const target of SKILLS_TARGETS) writeCommunityFile(root, target.targetId, "obra-superpowers.json", installedState());
  const result = await installSuperpowersIfMissing({ workspaces: new Map([["client:workspace" as never, root]]) });
  assert.deepEqual(result, { installed: 0, skipped: 1, failed: 0 });
});

test("用户卸载过的目标保留退出标记，自动安装不再装回", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "superpowers-auto-opt-out-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const target of SKILLS_TARGETS) {
    writeCommunityFile(root, target.targetId, "obra-superpowers.opt-out.json", { suiteId: "obra-superpowers", optedOutAt: 1 });
  }
  let called = false;
  const result = await installSuperpowersIfMissing(
    { workspaces: new Map([["client:workspace" as never, root]]) },
    { install: async () => { called = true; return []; } },
  );
  assert.deepEqual(result, { installed: 0, skipped: 1, failed: 0 });
  assert.equal(called, false);
});

test("只补齐未安装且未退出的目标", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "superpowers-auto-partial-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeCommunityFile(root, "codex", "obra-superpowers.json", installedState());
  writeCommunityFile(root, "claude", "obra-superpowers.opt-out.json", { suiteId: "obra-superpowers", optedOutAt: 1 });
  const requested: string[] = [];
  const result = await installSuperpowersIfMissing(
    { workspaces: new Map([["client:workspace" as never, root]]) },
    { install: async (args) => { requested.push(...args.targets); return args.targets.map((targetId) => ({ targetId, ok: true })); } },
  );
  assert.deepEqual(requested, []);
  assert.deepEqual(result, { installed: 0, skipped: 1, failed: 0 });

  // 再移除 claude 的退出标记，缺失目标应单独安装。
  const claudeRoot = SKILLS_TARGETS.find((item) => item.targetId === "claude")!.resolveSkillsRoot(root);
  fs.rmSync(path.join(claudeRoot, "_community", "obra-superpowers.opt-out.json"));
  const installed = await installSuperpowersIfMissing(
    { workspaces: new Map([["client:workspace" as never, root]]) },
    { install: async (args) => { requested.push(...args.targets); return args.targets.map((targetId) => ({ targetId, ok: true })); } },
  );
  assert.deepEqual(requested, ["claude"]);
  assert.deepEqual(installed, { installed: 1, skipped: 0, failed: 0 });
});
