import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  installCommunitySkills,
  isCommunitySkillsOptedOut,
  normalizeSkillSuiteInfo,
  uninstallCommunitySkills,
} from "../src/skills/communitySkillsInstaller.ts";

test("normalizeSkillSuiteInfo 按安装类型校验来源字段", () => {
  // github（默认类型）
  const github = normalizeSkillSuiteInfo({ suiteId: "a", name: "A", repoUrl: "https://github.com/org/repo", source: "custom" });
  assert.equal(github?.installType, "github");
  assert.equal(github?.repoUrl, "https://github.com/org/repo");
  assert.equal(github?.gitUrl, undefined);
  assert.equal(github?.localPath, undefined);
  assert.equal(github?.archiveUrl, undefined);

  // git 类型
  const git = normalizeSkillSuiteInfo({ suiteId: "b", name: "B", installType: "git", gitUrl: "https://gitlab.example.com/org/repo", source: "custom" });
  assert.equal(git?.installType, "git");
  assert.equal(git?.gitUrl, "https://gitlab.example.com/org/repo");
  assert.equal(git?.repoUrl, undefined);

  // local 类型
  const local = normalizeSkillSuiteInfo({ suiteId: "c", name: "C", installType: "local", localPath: "/tmp/skills", source: "custom" });
  assert.equal(local?.installType, "local");
  assert.equal(local?.localPath, "/tmp/skills");

  // url 类型
  const url = normalizeSkillSuiteInfo({ suiteId: "d", name: "D", installType: "url", archiveUrl: "https://example.com/skills.zip", source: "custom" });
  assert.equal(url?.installType, "url");
  assert.equal(url?.archiveUrl, "https://example.com/skills.zip");
});

test("normalizeSkillSuiteInfo 缺少对应来源字段时返回 null", () => {
  assert.equal(normalizeSkillSuiteInfo({ suiteId: "e", name: "E", installType: "git" }), null);
  assert.equal(normalizeSkillSuiteInfo({ suiteId: "f", name: "F", installType: "local" }), null);
  assert.equal(normalizeSkillSuiteInfo({ suiteId: "g", name: "G", installType: "url" }), null);
  // 缺 name
  assert.equal(normalizeSkillSuiteInfo({ suiteId: "h", repoUrl: "https://github.com/org/repo" }), null);
  // 缺 suiteId
  assert.equal(normalizeSkillSuiteInfo({ name: "I", repoUrl: "https://github.com/org/repo" }), null);
});

test("normalizeSkillSuiteInfo 保留来源字段用于状态往返回读", () => {
  const normalized = normalizeSkillSuiteInfo({ suiteId: "x", name: "X", installType: "git", gitUrl: "https://g/org", source: "custom" });
  assert.ok(normalized);
  // 模拟 writeState 后 listInstalledCustomSkillSuites 回读
  const roundtrip = normalizeSkillSuiteInfo(normalized);
  assert.equal(roundtrip?.installType, "git");
  assert.equal(roundtrip?.gitUrl, "https://g/org");
  assert.equal(roundtrip?.source, "custom");
});

test("手动卸载写入退出标记，显式安装重新启用自动安装", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "community-skills-opt-out-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  fs.mkdirSync(path.join(source, "brainstorming"), { recursive: true });
  fs.writeFileSync(path.join(source, "brainstorming", "SKILL.md"), "# Brainstorming\n", "utf8");
  const workspacePath = path.join(root, "workspace");
  fs.mkdirSync(workspacePath);
  const suite = normalizeSkillSuiteInfo({ suiteId: "local-suite", name: "Local", installType: "local", localPath: source });
  assert.ok(suite);
  const skillsRoot = path.join(workspacePath, ".codex", "skills");

  const installed = await installCommunitySkills({ suite, workspacePath, targets: ["codex"] });
  assert.equal(installed[0]?.ok, true);
  assert.equal(isCommunitySkillsOptedOut(skillsRoot, "local-suite"), false);

  const uninstalled = await uninstallCommunitySkills({ suiteId: "local-suite", workspacePath, targets: ["codex"] });
  assert.equal(uninstalled[0]?.ok, true);
  assert.equal(isCommunitySkillsOptedOut(skillsRoot, "local-suite"), true);

  const reinstalled = await installCommunitySkills({ suite, workspacePath, targets: ["codex"] });
  assert.equal(reinstalled[0]?.ok, true);
  assert.equal(isCommunitySkillsOptedOut(skillsRoot, "local-suite"), false);
});

test("未安装时卸载保持无副作用，不写退出标记", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "community-skills-noop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspacePath = path.join(root, "workspace");
  fs.mkdirSync(workspacePath);
  const results = await uninstallCommunitySkills({ suiteId: "local-suite", workspacePath, targets: ["codex"] });
  assert.equal(results[0]?.ok, true);
  assert.equal(results[0]?.message, "未安装");
  assert.equal(isCommunitySkillsOptedOut(path.join(workspacePath, ".codex", "skills"), "local-suite"), false);
});
