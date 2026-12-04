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

test("轻量 Loop 和 TDD 的角色跟随 Codex 默认模型并保留节点配置", () => {
  const [bundle] = readDesktopBuiltinAssetBundles(assetDir);
  assert.ok(bundle);
  const codexDefault = getDefaultEngineModel("codex", getRuntimeEngineModels("codex"));
  assert.ok(codexDefault);
  const roles = new Map(bundle.roles.map(({ sourceId, role }) => [sourceId, role]));

  for (const workflowName of ["轻量Loop开发工作流", "TDD 测试驱动开发工作流"]) {
    const workflow = bundle.workflows.find(entry => entry.workflow.name === workflowName)?.workflow;
    assert.ok(workflow, workflowName);
    const roleNodes = workflow.nodes.filter(node => node.type === "role");
    assert.equal(roleNodes.length, 4, workflowName);
    for (const [index, node] of roleNodes.entries()) {
      assert.ok(node.roleId, node.label);
      const config = roles.get(node.roleId)?.executionConfig;
      assert.ok(config, node.label);
      assert.equal(config.preferredEngine, "codex", node.label);
      assert.equal(config.engineProfiles.codex.customConfig?.model, "", node.label);
      const resolved = resolveRuntimeRoleExecutionConfigForEngine(config, "codex");
      assert.equal(resolved.model, codexDefault.id, node.label);
      assert.equal(resolved.effort, ["high", "xhigh", "high", "medium"][index], node.label);
      assert.equal(resolved.accessMode, "full-access", node.label);
      assert.equal(resolved.serviceTier, "fast", node.label);
    }
  }
});
