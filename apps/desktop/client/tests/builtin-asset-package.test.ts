import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getDefaultEngineModel } from "@codeflowai/shared";
import { getRuntimeEngineModels, resolveRuntimeRoleExecutionConfigForEngine } from "../src/engines/engineModelCatalogRuntime.js";
import { readDesktopBuiltinAssetBundles } from "../src/orchestration/orchAssetBundleValidation.js";

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assetDir = path.join(clientDir, "assets", "orchestration-builtin");

/** 读取 Client 自带内置资产清单并校验版本与内容摘要一致；manifest 放在资产目录同级，避免被资产加载器当包解析。 */
function readManifest(): { schemaVersion: number; bundleVersion: number; files: Record<string, string> } {
  return JSON.parse(fs.readFileSync(path.join(clientDir, "assets", "orchestration-builtin.manifest.json"), "utf8"));
}

test("client builtin assets carry a versioned manifest", () => {
  const manifest = readManifest();
  const bytes = fs.readFileSync(path.join(assetDir, "defaultAssetBundle.v1.json"));
  const bundle = JSON.parse(bytes.toString("utf8")) as { bundleVersion: number };

  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.bundleVersion, bundle.bundleVersion);
  assert.equal(
    manifest.files["defaultAssetBundle.v1.json"],
    crypto.createHash("sha256").update(bytes).digest("hex"),
  );
});

test("client build and source runtime read client-owned builtin assets", () => {
  const build = fs.readFileSync(path.join(clientDir, "scripts", "build-bundle.mjs"), "utf8");
  const source = fs.readFileSync(path.join(clientDir, "src", "index.ts"), "utf8");

  assert.match(build, /"assets"[\s\S]*"orchestration-builtin"/u);
  assert.doesNotMatch(build, /apps[\/\\]server[\/\\]src[\/\\]orchestration/u);
  assert.match(source, /orchestration-builtin/u);
  assert.doesNotMatch(source, /server[\/\\]src[\/\\]orchestration/u);
});

test("内置资产只发布通用工程角色和一套完整研发工作流", () => {
  const [bundle] = readDesktopBuiltinAssetBundles(assetDir);
  assert.ok(bundle);
  assert.equal(bundle.roles.length, 6);
  assert.equal(bundle.workflows.length, 1);
  assert.deepEqual(bundle.roles.map(({ sourceId }) => sourceId), [
    "role.requirement-analysis",
    "role.ui",
    "role.arc",
    "role.dev",
    "role.dev-review",
    "role.e2e",
  ]);
  for (const { role } of bundle.roles) {
    assert.doesNotMatch(`${role.name}\n${role.description}\n${role.responsibility}\n${role.systemPrompt}`, /Harness|Loop|TDD|仅服务/iu);
  }

  const workflow = bundle.workflows[0]!.workflow;
  assert.equal(workflow.name, "通用软件研发工作流");
  const nodeById = new Map(workflow.nodes.map(node => [node.id, node]));
  assert.deepEqual(workflow.nodes.filter(node => node.type === "role").map(node => node.roleId), [
    "role.requirement-analysis",
    "role.ui",
    "role.arc",
    "role.dev",
    "role.dev-review",
    "role.e2e",
    "role.dev",
  ]);
  assert.equal(nodeById.get("choose-ui")?.type, "condition");
  assert.equal(nodeById.get("delivery-authorization")?.type, "condition");
  for (const edge of workflow.edges) {
    assert.ok(nodeById.has(edge.sourceNodeId), edge.id);
    assert.ok(nodeById.has(edge.targetNodeId), edge.id);
  }
  assert.ok(workflow.edges.some(edge => edge.sourceNodeId === "choose-ui" && edge.conditionBranch === "需要 UI/UX 设计"));
  assert.ok(workflow.edges.some(edge => edge.sourceNodeId === "delivery-authorization" && edge.conditionBranch === "授权本地提交"));
  assert.equal(nodeById.get("architecture")?.approvalMode, "manual");
  assert.deepEqual(nodeById.get("engineering-review")?.reworkPolicy?.allowedTargetNodeIds, ["architecture", "dev"]);
  assert.deepEqual(nodeById.get("test")?.reworkPolicy?.allowedTargetNodeIds, ["dev"]);
  assert.equal(nodeById.get("delivery-authorization")?.conditionDecisionMode, "manual");
  assert.equal(nodeById.get("delivery")?.startMode, "manual");
  assert.equal(nodeById.get("delivery")?.outputResultKey, "delivery-report");
  assert.ok(nodeById.get("delivery")?.manualStartPrompt);
  assert.deepEqual(workflow.edges.filter(edge => edge.targetNodeId === "delivery").map(edge => [
    edge.sourceNodeId, edge.conditionBranch,
  ]), [["delivery-authorization", "授权本地提交"]]);

  const codexDefault = getDefaultEngineModel("codex", getRuntimeEngineModels("codex"));
  assert.ok(codexDefault);
  const roles = new Map(bundle.roles.map(({ sourceId, role }) => [sourceId, role]));
  for (const node of workflow.nodes.filter(node => node.type === "role")) {
    assert.ok(node.roleId, node.label);
    const config = roles.get(node.roleId)?.executionConfig;
    assert.ok(config, node.label);
    assert.equal(config.preferredEngine, "codex", node.label);
    const resolved = resolveRuntimeRoleExecutionConfigForEngine(config, "codex");
    assert.equal(resolved.model, codexDefault.id, node.label);
  }
});

test("内置工作流默认节点不重叠且同层保留间距", () => {
  const [bundle] = readDesktopBuiltinAssetBundles(assetDir);
  const nodes = bundle!.workflows[0]!.workflow.nodes;
  const boxes = nodes.map(node => {
    const terminal = node.type === "start" || node.type === "end";
    const condition = node.type === "condition";
    return {
      id: node.id,
      left: node.position.x,
      top: node.position.y,
      // 与 Web 端 WORKFLOW_NODE_CONDITION_SIZE / 卡片尺寸保持一致。
      width: terminal ? 126 : condition ? 200 : 208,
      height: condition ? 200 : 126,
    };
  });
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const overlaps = a.left < b.left + b.width && b.left < a.left + a.width
        && a.top < b.top + b.height && b.top < a.top + a.height;
      assert.ok(!overlaps, `${a.id} 与 ${b.id} 的默认位置重叠`);
    }
  }

  // 与画布节点卡片的水平间距口径一致，避免只做到“边框不重叠”。
  const rows = new Map<number, number[]>();
  for (const node of nodes) {
    if (node.type === "start" || node.type === "end") continue;
    const xs = rows.get(node.position.y) ?? [];
    xs.push(node.position.x);
    rows.set(node.position.y, xs);
  }
  for (const [y, xs] of rows) {
    xs.sort((a, b) => a - b);
    for (let i = 1; i < xs.length; i += 1) {
      assert.ok(xs[i]! - xs[i - 1]! >= 300, `y=${y} 的第 ${i} 个节点与前一节点间距不足`);
    }
  }
});
