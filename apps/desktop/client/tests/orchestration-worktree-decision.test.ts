import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { OrchestrationInstance, WorkspaceId, WorkflowNode, WorkflowRuntimeDefinition } from "@codeflowai/shared";

import { openClientDb } from "../src/db/clientDb.ts";
import { OrchestrationEngine, type OrchestrationEngineContext } from "../src/orchestration/orchestrationEngine.ts";
import { materializeSkillRuntimePackage } from "../src/orchestration/skillRuntimePackage.ts";
import { ToolRuntimeService } from "../src/orchestration/toolRuntimeService.ts";

function setup(t: test.TestContext) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "orch-worktree-"));
  const workspace = path.join(sandbox, "repo");
  fs.mkdirSync(workspace);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(workspace, "init", "-q");
  git(workspace, "config", "user.name", "CodeFlow Test");
  git(workspace, "config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(workspace, "a.txt"), "base\n", "utf8");
  git(workspace, "add", "--", "a.txt");
  git(workspace, "commit", "-q", "-m", "initial");

  const db = openClientDb({ dbPath: path.join(sandbox, "client.db") });
  t.after(() => { db.close(); fs.rmSync(path.join(sandbox, "repo.codeflow-worktrees"), { recursive: true, force: true }); });
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const workspaceId = "ws-worktree" as WorkspaceId;
  db.workspaces.upsert({ id: workspaceId, title: "worktree", path: workspace });
  const engine = new OrchestrationEngine({
    db,
    workspaces: new Map([[workspaceId, workspace]]),
    threads: { get: () => null, create: () => { throw new Error("unused"); } },
    sessions: {},
  } as unknown as OrchestrationEngineContext);
  const workflow = {
    id: "workflow.development.unified",
    workspaceId,
    name: "通用AI团队协作开发",
    description: "",
    family: "feature-dev",
    kind: "builtin",
    version: 90,
    nodes: [
      { id: "start", label: "开始", type: "start" },
      { id: "worktree-decision", label: "是否创建 worktree？", type: "condition", conditionDecisionMode: "manual" },
      { id: "req", label: "需求分析", type: "role" },
    ],
    edges: [
      { id: "start-worktree-decision", sourceNodeId: "start", targetNodeId: "worktree-decision", conditionBranch: null, dataMappings: [] },
      { id: "worktree-decision-req-create", sourceNodeId: "worktree-decision", targetNodeId: "req", conditionBranch: "是", dataMappings: [] },
      { id: "worktree-decision-req-direct", sourceNodeId: "worktree-decision", targetNodeId: "req", conditionBranch: "否", dataMappings: [] },
    ],
  } as WorkflowRuntimeDefinition;
  const created = db.orchInstances.create({
    workspaceId,
    workflowId: workflow.id,
    workflowSnapshot: workflow,
    intakeSnapshot: {
      id: "intake-worktree", workspaceId, triggerMode: "manual", taskType: "feature",
      title: "worktree 测试", goal: "验证 worktree 分支决策",
    } as never,
  });
  const instance = db.orchInstances.get(created.id)!;
  const node = workflow.nodes.find((item) => item.id === "worktree-decision") as WorkflowNode;
  return { sandbox, workspace, git, db, engine, instance, node, workspaceId };
}

test("同一目标节点的分支必须按出边 ID 选择，且未选分支不会误跳过共享目标", (t) => {
  const h = setup(t);
  assert.throws(
    () => h.engine["resolveConditionBranchSelection"](h.instance, h.node, "req"),
    /存在多个指向 req 的分支/u,
  );
  const createBranch = h.engine["resolveConditionBranchSelection"](h.instance, h.node, "req", "worktree-decision-req-create");
  assert.equal(createBranch.branchTaken, "是");
  assert.equal(createBranch.edge.id, "worktree-decision-req-create");
  const directBranch = h.engine["resolveConditionBranchSelection"](h.instance, h.node, "", "worktree-decision-req-direct");
  assert.equal(directBranch.branchTaken, "否");

  const skipped: string[] = [];
  (h.engine as unknown as { skipBranch: (instanceId: string, nodeId: string) => void }).skipBranch = (_instanceId, nodeId) => {
    skipped.push(nodeId);
  };
  h.engine["skipUnselectedConditionBranches"]("instance", h.node, h.instance, createBranch.branchTaken);
  assert.deepEqual(skipped, []);

  const unattended = { ...h.instance, runtimeConfig: { interactionMode: "unattended" as const } };
  assert.equal(
    h.engine["resolveUnattendedWorktreeDefaultBranch"](unattended, h.node, h.instance.workflowSnapshot.edges),
    "否",
  );
  assert.equal(h.engine["resolveUnattendedWorktreeDefaultBranch"](h.instance, h.node, h.instance.workflowSnapshot.edges), null);
});

test("选择创建 worktree 时持久化状态并把节点执行目录切到独立 worktree", async (t) => {
  const h = setup(t);
  const selection = h.engine["resolveConditionBranchSelection"](h.instance, h.node, "req", "worktree-decision-req-create");
  const updated = await h.engine["ensureWorktreeForConditionBranch"](h.instance, h.node, selection);
  const worktree = h.db.orchInstances.get(h.instance.id)?.runtimeConfig?.worktree;
  assert.ok(worktree);
  assert.equal(worktree.status, "active");
  assert.equal(worktree.branch, `codeflow/worktree/${h.instance.id.replace(/[^A-Za-z0-9]/gu, "").slice(0, 8)}`);
  assert.equal(worktree.baseBranch, h.git(h.workspace, "branch", "--show-current"));
  assert.equal(worktree.baseCommit, h.git(h.workspace, "rev-parse", "HEAD"));
  assert.equal(updated.runtimeConfig?.worktree?.path, worktree.path);
  assert.equal(fs.existsSync(worktree.path), true);
  assert.equal(h.engine["resolveExecutionWorkspacePath"](updated), worktree.path);
  const merged = {
    ...updated,
    runtimeConfig: { ...updated.runtimeConfig, worktree: { ...worktree, status: "merged" as const } },
  };
  assert.equal(h.engine["resolveExecutionWorkspacePath"](merged), worktree.path);
  assert.equal(h.engine["resolveArtifactWorkspacePathIndex"](merged), null);

  const skill = {
    id: "skill-worktree", workspaceId: h.workspaceId, name: "演示 Skill",
    files: [{ relPath: "run.mjs", contentText: "console.log('ok');" }], skillMd: "# 演示",
  } as never;
  const context = { db: h.db, workspaceId: h.workspaceId, requestId: "skill-worktree", instanceId: h.instance.id };
  const runtimeDir = materializeSkillRuntimePackage(worktree.path, "demo-skill", skill, context);
  assert.match(runtimeDir, /^\.codeflowai\/skill-runtime\//u);
  assert.equal(fs.existsSync(path.join(worktree.path, runtimeDir, "SKILL.md")), true);
  const unrelated = path.join(h.sandbox, "unrelated");
  fs.mkdirSync(unrelated);
  assert.throws(
    () => materializeSkillRuntimePackage(unrelated, "demo-skill", skill, context),
    /Skill 运行副本工作区与注册物理路径不一致/u,
  );
  const runtime = new ToolRuntimeService(worktree.path, { db: h.db, workspaceId: h.workspaceId, instanceId: h.instance.id });
  assert.doesNotThrow(() => runtime["assertScriptWorkspace"]());
  const unrelatedRuntime = new ToolRuntimeService(unrelated, { db: h.db, workspaceId: h.workspaceId, instanceId: h.instance.id });
  assert.throws(() => unrelatedRuntime["assertScriptWorkspace"](), /工具工作区与持久归属或注册物理路径不一致/u);
});

test("选择直接在当前工作区开发时不创建 worktree", async (t) => {
  const h = setup(t);
  const selection = h.engine["resolveConditionBranchSelection"](h.instance, h.node, "req", "worktree-decision-req-direct");
  await h.engine["ensureWorktreeForConditionBranch"](h.instance, h.node, selection);
  assert.equal(h.db.orchInstances.get(h.instance.id)?.runtimeConfig?.worktree ?? null, null);
  assert.equal(fs.existsSync(`${h.workspace}.codeflow-worktrees`), false);
});

test("工作区不干净时不创建 worktree 也不写入运行时状态", async (t) => {
  const h = setup(t);
  fs.writeFileSync(path.join(h.workspace, "dirty.txt"), "未跟踪\n", "utf8");
  const selection = h.engine["resolveConditionBranchSelection"](h.instance, h.node, "req", "worktree-decision-req-create");
  await assert.rejects(
    h.engine["ensureWorktreeForConditionBranch"](h.instance, h.node, selection),
    /创建 worktree 需要工作区干净/u,
  );
  assert.equal(h.db.orchInstances.get(h.instance.id)?.runtimeConfig?.worktree ?? null, null);
  assert.equal(fs.existsSync(`${h.workspace}.codeflow-worktrees`), false);
});
