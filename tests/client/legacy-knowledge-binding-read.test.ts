import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createDefaultRoleExecutionConfig,
  createDefaultRoleInputDefinition,
  createDefaultRoleOutputDefinition,
  type RoleId,
  type WorkspaceId,
} from "../../packages/shared/src/index.ts";
import { openClientDb } from "../../apps/desktop/client/src/db/clientDb.ts";

test("legacy local role rows drop removed knowledge bindings on read and write", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-legacy-role-"));
  const db = openClientDb({ dbPath: path.join(directory, "client.db") });
  t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const workspaceId = "local:legacy-role" as WorkspaceId;
  db.workspaces.upsert({ id: workspaceId, title: "Legacy", path: directory });
  const workspaceDb = db.forWorkspace(workspaceId);
  const legacyRole = {
    id: "role-legacy",
    workspaceId,
    name: "旧角色",
    description: "历史角色",
    responsibility: "继续运行",
    systemPrompt: "保持兼容读取",
    inputDefinition: createDefaultRoleInputDefinition(),
    outputDefinition: createDefaultRoleOutputDefinition(),
    gateCriteria: [],
    executionConfig: createDefaultRoleExecutionConfig("codex"),
    defaultKnowledgeBundleIds: ["kb-legacy"],
    defaultSkillIds: [],
    toolRefs: [],
    kind: "custom",
    createdAt: 100,
    updatedAt: 100,
  };
  workspaceDb.db.prepare(
    `INSERT INTO orch_roles (id, workspace_id, name, description, system_prompt, execution_config_json,
      definition_json, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "role-legacy", String(workspaceId), "旧角色", "历史角色", "保持兼容读取",
    JSON.stringify(legacyRole.executionConfig), JSON.stringify(legacyRole), "custom", 100, 100,
  );

  const role = workspaceDb.orchRoles.get("role-legacy" as RoleId);
  assert.ok(role);
  assert.equal(Object.hasOwn(role, "defaultKnowledgeBundleIds"), false);

  const saved = workspaceDb.orchRoles.upsert({ ...role, defaultKnowledgeBundleIds: ["kb-legacy"] } as typeof role);
  assert.equal(Object.hasOwn(saved, "defaultKnowledgeBundleIds"), false);
  const stored = workspaceDb.db.prepare("SELECT definition_json FROM orch_roles WHERE id = ?").get("role-legacy") as { definition_json: string };
  assert.equal(Object.hasOwn(JSON.parse(stored.definition_json), "defaultKnowledgeBundleIds"), false);
});

test("legacy instance snapshots remain readable after knowledge bundle removal", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-legacy-instance-"));
  const db = openClientDb({ dbPath: path.join(directory, "client.db") });
  t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const workspaceId = "local:legacy-instance" as WorkspaceId;
  db.workspaces.upsert({ id: workspaceId, title: "Legacy", path: directory });
  const workspaceDb = db.forWorkspace(workspaceId);
  const workflow = workspaceDb.orchWorkflows.upsert({
    id: "" as any,
    workspaceId,
    name: "旧流程",
    description: "历史流程",
    nodes: [
      { id: "start", type: "start", label: "开始", position: { x: 0, y: 0 } },
      { id: "end", type: "end", label: "结束", position: { x: 160, y: 0 } },
    ],
    edges: [],
    version: 1,
    kind: "custom",
  });
  const intake = workspaceDb.orchIntakes.create({
    workspaceId,
    title: "历史需求",
    goal: "验证旧快照可读",
    triggerMode: "manual",
    taskType: "feature",
    workspaceScope: { scopeType: "local_workspace", scopeId: workspaceId },
  });
  const instance = workspaceDb.orchInstances.create({
    workspaceId,
    workflowId: workflow.id,
    workflowSnapshot: workflow,
    intakeSnapshot: intake,
  });
  const row = workspaceDb.db.prepare("SELECT workflow_snapshot_json FROM orch_instances WHERE id = ?").get(instance.id) as { workflow_snapshot_json: string };
  const cleanWorkflow = JSON.parse(row.workflow_snapshot_json);
  const legacyWorkflow = {
    ...cleanWorkflow,
    workflowKnowledgeBundleIds: ["kb-flow"],
    nodes: cleanWorkflow.nodes.map((node: Record<string, unknown>, index: number) => index === 0
      ? { ...node, knowledgeOverrideBundleIds: ["kb-node"] }
      : node),
  };
  const legacySnapshot = {
    authorityMode: "legacy",
    workflow: { assetType: "workflow", assetId: workflow.id, definition: legacyWorkflow, source: null },
    roles: {},
    knowledgeBundles: {},
    toolsets: {},
    skills: {},
  };
  const legacyRoleSnapshot = {
    id: "role-legacy",
    workspaceId,
    name: "旧角色",
    description: "历史角色",
    systemPrompt: "保持兼容读取",
    inputDefinition: createDefaultRoleInputDefinition(),
    outputDefinition: createDefaultRoleOutputDefinition(),
    gateCriteria: [],
    executionConfig: createDefaultRoleExecutionConfig("codex"),
    defaultKnowledgeBundleIds: ["kb-flow"],
    defaultSkillIds: [],
    toolRefs: [],
    kind: "custom",
  };
  workspaceDb.db.prepare(
    `UPDATE orch_instances SET workflow_snapshot_json = ?, asset_runtime_snapshot_json = ?, role_snapshots_json = ?
     WHERE id = ?`,
  ).run(
    JSON.stringify(legacyWorkflow),
    JSON.stringify(legacySnapshot),
    JSON.stringify({ "role-legacy": legacyRoleSnapshot }),
    instance.id,
  );

  const loaded = workspaceDb.orchInstances.get(instance.id);
  assert.ok(loaded);
  assert.equal(Object.hasOwn(loaded.workflowSnapshot, "workflowKnowledgeBundleIds"), false);
  assert.equal(Object.hasOwn(loaded.workflowSnapshot.nodes[0]!, "knowledgeOverrideBundleIds"), false);
  assert.equal(Object.hasOwn(loaded.assetRuntimeSnapshot!, "knowledgeBundles"), false);
  assert.equal(Object.hasOwn(loaded.assetRuntimeSnapshot!.workflow.definition, "workflowKnowledgeBundleIds"), false);
  assert.equal(Object.hasOwn(loaded.assetRuntimeSnapshot!.workflow.definition.nodes[0]!, "knowledgeOverrideBundleIds"), false);
  assert.equal(Object.hasOwn(loaded.roleSnapshots?.["role-legacy"]!, "defaultKnowledgeBundleIds"), false);
});
