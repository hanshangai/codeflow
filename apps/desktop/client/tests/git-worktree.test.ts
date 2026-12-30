import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assertDeliveryWorktreeMergeReady,
  commitAuthorizedStagedFiles,
  createCleanDeliveryWorktree,
  mergeDeliveryWorktree,
} from "../src/git/gitService.ts";
import { allowedExecutionWorkspaceRoots } from "../src/orchestration/executionWorkspaceRoots.ts";

function createRepoFixture(t: test.TestContext) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-worktree-"));
  const workspace = path.join(sandbox, "repo");
  fs.mkdirSync(workspace);
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(workspace, "init", "-q");
  git(workspace, "config", "user.name", "CodeFlow Test");
  git(workspace, "config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(workspace, "a.txt"), "base\n", "utf8");
  fs.writeFileSync(path.join(workspace, ".gitignore"), ".codeflowai/\n", "utf8");
  git(workspace, "add", "--", "a.txt", ".gitignore");
  git(workspace, "commit", "-q", "-m", "initial");
  return { sandbox, workspace, git };
}

test("创建 worktree 要求工作区干净，成功后使用同级目录和独立分支", async (t) => {
  const { workspace, git } = createRepoFixture(t);
  fs.writeFileSync(path.join(workspace, "dirty.txt"), "未跟踪\n", "utf8");
  await assert.rejects(createCleanDeliveryWorktree(workspace, "abc12345"), /需要工作区干净/u);
  assert.equal(git(workspace, "branch", "--list", "--format=%(refname:short)", "codeflow/worktree/abc12345"), "");

  fs.rmSync(path.join(workspace, "dirty.txt"));
  const info = await createCleanDeliveryWorktree(workspace, "abc12345");
  assert.equal(info.repoRoot, path.resolve(workspace));
  assert.equal(info.path, path.join(`${path.resolve(workspace)}.codeflow-worktrees`, "abc12345"));
  assert.equal(info.branch, "codeflow/worktree/abc12345");
  assert.equal(info.baseBranch, git(workspace, "branch", "--show-current"));
  assert.equal(info.baseCommit, git(workspace, "rev-parse", "HEAD"));
  assert.equal(git(info.path, "branch", "--show-current"), info.branch);
});

test("新 worktree 复制工作区私有配置且不污染干净校验", async (t) => {
  const { workspace } = createRepoFixture(t);
  fs.mkdirSync(path.join(workspace, ".codeflowai"));
  const config = JSON.stringify({ paths: { workflowDocsRoot: "docs-custom" } });
  fs.writeFileSync(path.join(workspace, ".codeflowai", "codeflowai.json"), config, "utf8");
  const info = await createCleanDeliveryWorktree(workspace, "config01");
  assert.equal(fs.readFileSync(path.join(info.path, ".codeflowai", "codeflowai.json"), "utf8"), config);
});

test("worktree 提交后合并回启动分支并生成合并提交", async (t) => {
  const { workspace, git } = createRepoFixture(t);
  const info = await createCleanDeliveryWorktree(workspace, "merge001");
  fs.writeFileSync(path.join(info.path, "a.txt"), "worktree change\n", "utf8");
  git(info.path, "add", "--", "a.txt");
  git(info.path, "commit", "-q", "-m", "worktree commit");

  await assertDeliveryWorktreeMergeReady(info);
  const merged = await mergeDeliveryWorktree(info);
  assert.equal(git(workspace, "show", "HEAD:a.txt"), "worktree change");
  assert.equal(git(workspace, "rev-parse", "HEAD"), merged.mergeCommit);
  assert.equal(git(workspace, "rev-parse", `${merged.mergeCommit}^1`), info.baseCommit);
  assert.match(git(workspace, "status", "--porcelain"), /^$/u);
});

test("本地授权的暂存文件在 worktree 分支提交后可合并回原分支", async (t) => {
  const { workspace, git } = createRepoFixture(t);
  const info = await createCleanDeliveryWorktree(workspace, "deliver1");
  fs.writeFileSync(path.join(info.path, "a.txt"), "delivery change\n", "utf8");
  git(info.path, "add", "--", "a.txt");
  const receipt = await commitAuthorizedStagedFiles(info.path, "a.txt", async () => {}, "attempt-worktree");
  assert.equal(git(info.path, "rev-parse", "HEAD"), receipt.hash);
  assert.equal(git(info.path, "show", "HEAD:a.txt"), "delivery change");

  const merged = await mergeDeliveryWorktree(info);
  assert.equal(git(workspace, "show", `HEAD:a.txt`), "delivery change");
  assert.equal(git(workspace, "rev-parse", "HEAD"), merged.mergeCommit);
  assert.equal((await mergeDeliveryWorktree(info)).mergeCommit, merged.mergeCommit);
});

test("仅绑定当前工作区的激活或已合并 worktree 可作为脚本与服务执行根", () => {
  const workspacePath = path.resolve("/tmp/project");
  const worktreePath = path.resolve("/tmp/project.codeflow-worktrees/abc12345");
  assert.deepEqual(allowedExecutionWorkspaceRoots(workspacePath, null), [workspacePath]);
  assert.deepEqual(allowedExecutionWorkspaceRoots(workspacePath, {
    status: "active", repoRoot: workspacePath, path: worktreePath,
  }), [workspacePath, worktreePath]);
  assert.deepEqual(allowedExecutionWorkspaceRoots(workspacePath, {
    status: "merged", repoRoot: workspacePath, path: worktreePath,
  }), [workspacePath, worktreePath]);
  assert.deepEqual(allowedExecutionWorkspaceRoots(workspacePath, {
    status: "active", repoRoot: path.resolve("/tmp/other"), path: worktreePath,
  }), [workspacePath]);
  assert.deepEqual(allowedExecutionWorkspaceRoots(workspacePath, {
    status: "pending", repoRoot: workspacePath, path: worktreePath,
  }), [workspacePath]);
});

test("worktree 合并冲突时立即失败、恢复原工作区并保留 worktree 与分支", async (t) => {
  const { workspace, git } = createRepoFixture(t);
  const info = await createCleanDeliveryWorktree(workspace, "conflict1");
  fs.writeFileSync(path.join(info.path, "a.txt"), "worktree change\n", "utf8");
  git(info.path, "add", "--", "a.txt");
  git(info.path, "commit", "-q", "-m", "worktree commit");
  fs.writeFileSync(path.join(workspace, "a.txt"), "main change\n", "utf8");
  git(workspace, "add", "--", "a.txt");
  git(workspace, "commit", "-q", "-m", "main commit");

  await assert.rejects(mergeDeliveryWorktree(info), /合并 worktree 分支.*失败/u);
  assert.equal(git(workspace, "show", "HEAD:a.txt"), "main change");
  assert.match(git(workspace, "status", "--porcelain"), /^$/u);
  assert.equal(fs.existsSync(info.path), true);
  assert.equal(git(workspace, "branch", "--list", "--format=%(refname:short)", info.branch), info.branch);
  assert.throws(() => git(workspace, "rev-parse", "--verify", "-q", "MERGE_HEAD"));
});

test("原工作区切换分支或存在未提交改动时拒绝合并", async (t) => {
  const { workspace, git } = createRepoFixture(t);
  const info = await createCleanDeliveryWorktree(workspace, "guard001");
  fs.writeFileSync(path.join(info.path, "a.txt"), "worktree change\n", "utf8");
  git(info.path, "add", "--", "a.txt");
  git(info.path, "commit", "-q", "-m", "worktree commit");

  fs.writeFileSync(path.join(workspace, "a.txt"), "dirty\n", "utf8");
  await assert.rejects(mergeDeliveryWorktree(info), /原工作区干净/u);
  fs.rmSync(path.join(workspace, "a.txt"));
  git(workspace, "checkout", "--", "a.txt");
  fs.writeFileSync(path.join(workspace, "other.txt"), "占位\n", "utf8");
  git(workspace, "add", "--", "other.txt");
  git(workspace, "commit", "-q", "-m", "advance main");
  git(workspace, "switch", "-q", "-c", "other-branch");

  await assert.rejects(mergeDeliveryWorktree(info), /要求原工作区位于分支/u);
});
