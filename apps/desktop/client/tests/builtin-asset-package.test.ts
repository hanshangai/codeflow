import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getDefaultEngineModel, type Artifact, type ArtifactId, type OrchestrationInstance, type RoleDefinition } from "@codeflowai/shared";
import { getRuntimeEngineModels, resolveRuntimeRoleExecutionConfigForEngine } from "../src/engines/engineModelCatalogRuntime.js";
import { readDesktopBuiltinAssetBundles } from "../src/orchestration/orchAssetBundleValidation.js";
import { validateNodeResultContract } from "../src/orchestration/nodeResultContractValidator.js";
import { OrchestrationEngine } from "../src/orchestration/orchestrationEngine.js";
import { buildRoleExecutionGuidance } from "../src/orchestration/roleExecutionGuidance.js";
import { buildDocumentTitlePathSegment } from "../src/orchestration/artifactPathPolicy.js";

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

test("产品经理交付需求文档，涉及界面时可单独交付线框图", () => {
  const [bundle] = readDesktopBuiltinAssetBundles(assetDir);
  const role = bundle!.roles.find(({ sourceId }) => sourceId === "role.product-manager")!.role;
  const files = role.outputDefinition.files!;
  const requirementRule = files.find(file => file.key === "req")!.pathRule!;
  const wireframeRule = files.find(file => file.key === "ui")!.pathRule!;
  assert.equal(path.posix.dirname(wireframeRule), path.posix.dirname(requirementRule));
  const requirement = { key: "req", path: "codeflow-docs/功能开发/演示/需求分析/REQ.md" };
  const wireframe = { key: "ui", path: "codeflow-docs/功能开发/演示/需求分析/WIREFRAME.md" };
  /** 按真实文件交付契约验证产品经理的产物。 */
  function validate(files: Array<typeof requirement>) {
    return validateNodeResultContract({
      instanceId: "instance-product" as OrchestrationInstance["id"],
      nodeId: "req",
      resultName: "requirement-analysis-doc",
      role,
      answer: { mode: "file-set", files },
      nextAction: "continue",
      reviewVerdict: "pass",
    });
  }
  for (const files of [[requirement], [requirement, wireframe]]) {
    const result = validate(files);
    assert.equal(result.accepted, true, JSON.stringify(result.blockingIssues));
    assert.deepEqual(result.normalizedFiles.map(({ relPath }) => relPath), files.map(({ path }) => path));
  }
  assert.equal(validate([wireframe]).accepted, false);
  assert.equal(validate([requirement, { key: "integrated-prototype", path: "src/Prototype.vue" }]).accepted, false);
});

test("角色执行引导由聊天与编排提示词在代码侧注入", () => {
  const chatRuntime = fs.readFileSync(path.join(clientDir, "src", "app", "chatRoleRuntime.ts"), "utf8");
  const promptRenderer = fs.readFileSync(path.join(clientDir, "src", "orchestration", "promptRenderer.ts"), "utf8");
  const promptBuilder = fs.readFileSync(path.join(clientDir, "src", "orchestration", "nodePromptBuilder.ts"), "utf8");
  for (const source of [chatRuntime, promptRenderer]) {
    assert.match(source, /buildRoleExecutionGuidance\(role\)/u);
    assert.match(source, /role_execution_guidance/u);
  }
  assert.match(promptBuilder, /kind: input\.role\.kind/u, "编排提示词必须保留角色来源以注入内置引导");
});

test("内置资产只发布通用工程角色和一套完整研发团队协作", () => {
  const [bundle] = readDesktopBuiltinAssetBundles(assetDir);
  assert.ok(bundle);
  assert.equal(bundle.roles.length, 5);
  assert.equal(bundle.workflows.length, 1);
  assert.deepEqual(bundle.roles.map(({ role }) => role.name), ["产品经理", "技术专家", "评审专家", "测试专家", "交付专员"]);
  const technical = bundle.roles.find(({ sourceId }) => sourceId === "role.technical-expert")!.role;
  assert.equal(technical.outputDefinition.deliveryMode, "file", "研发实现必须落正式报告文件");
  assert.equal(technical.outputDefinition.resultKey, "implementation-report");
  assert.match(technical.outputDefinition.files?.[0]?.pathRule ?? "", /\/研发实现\/DEV-/u);
  const review = bundle.roles.find(({ sourceId }) => sourceId === "role.dev-review")!.role;
  assert.match(review.outputDefinition.files?.[0]?.pathRule ?? "", /\/代码评审\//u);
  assert.equal(review.name, "评审专家");
  assert.match(review.outputDefinition.files?.[0]?.pathRule ?? "", /CODE_REVIEW-/u);
  const tester = bundle.roles.find(({ sourceId }) => sourceId === "role.e2e")!.role;
  assert.equal(tester.name, "测试专家");
  assert.match(tester.outputDefinition.files?.[0]?.pathRule ?? "", /TEST_REPORT-/u);
  const productManager = bundle.roles.find(({ sourceId }) => sourceId === "role.product-manager")!.role;
  assert.match(productManager.systemPrompt, /answer\.summary/u, "产品经理应提交用于文档命名的简短项目名");
  assert.equal(buildDocumentTitlePathSegment("# Node.js 登录演示\n更多说明", "原始任务名"), "Node.js-登录演示");
  assert.equal(buildDocumentTitlePathSegment("", "原始任务名"), "原始任务名");
  assert.match(buildRoleExecutionGuidance(technical) ?? "", /优先使用 test-driven-development 技能/u);
  const product = bundle.roles[0]!.role;
  assert.equal(product.outputDefinition.deliveryMode, "file-set");
  assert.deepEqual(product.outputDefinition.files?.map(file => [file.key, file.required]), [["req", true], ["ui", false]]);
  for (const { role } of bundle.roles) {
    assert.doesNotMatch(`${role.name}\n${role.description}\n${role.responsibility}\n${role.systemPrompt}`, /Harness|Loop|TDD|仅服务/iu);
  }

  // 技能协作与并行执行引导由代码注入，不写入用户可见的角色提示词。
  const guidancePattern = /优先使用 ([a-z][a-z-]+) 技能/u;
  const skills = bundle.roles.map(({ role }) => {
    assert.doesNotMatch(role.systemPrompt, /技能协作|并行执行|Superpowers/u, `${role.name} 提示词不应包含平台执行引导`);
    const guidance = buildRoleExecutionGuidance(role);
    assert.ok(guidance, `${role.name} 缺少代码侧执行引导`);
    assert.match(guidance, /并行执行：[\s\S]*子代理/u, `${role.name} 缺少并行子代理引导`);
    return guidancePattern.exec(guidance)?.[1] ?? null;
  });
  assert.ok(skills.every(Boolean), `每个内置角色都应声明 Superpowers 技能引导：${JSON.stringify(skills)}`);
  assert.equal(new Set(skills).size, skills.length, `内置角色技能引导应互不相同：${JSON.stringify(skills)}`);
  assert.equal(buildRoleExecutionGuidance({ name: "软件工程师", kind: "custom" }), null, "自定义角色不注入内置技能引导");
  assert.equal(buildRoleExecutionGuidance({ name: "软件工程师", kind: "builtin", systemPrompt: "技能协作：旧版提示词已含引导" }), null, "旧提示词已含引导时不重复注入");
  // 内置角色头像必须是角色专属资源，且互不相同（不能复用用户头像）。
  const avatars = bundle.roles.map(({ role }) => role.avatar ?? "");
  assert.ok(avatars.every(avatar => avatar.startsWith("/images/role-avatars/")), `内置角色头像必须是角色专属资源：${JSON.stringify(avatars)}`);
  assert.equal(new Set(avatars).size, avatars.length, `内置角色头像应互不相同：${JSON.stringify(avatars)}`);
  assert.deepEqual(Object.fromEntries(bundle.roles.map(({ sourceId, role }) => [sourceId, role.avatar])), {
    "role.product-manager": "/images/role-avatars/pm-owl.svg",
    "role.technical-expert": "/images/role-avatars/tech-beaver.svg",
    "role.dev-review": "/images/role-avatars/review-lion.svg",
    "role.e2e": "/images/role-avatars/test-woodpecker.svg",
    "role.delivery-specialist": "/images/role-avatars/delivery-penguin.svg",
  }, "内置角色应使用专属职业头像");

  const workflow = bundle.workflows[0]!.workflow;
  assert.equal(workflow.name, "通用AI团队协作开发");
  const nodeById = new Map(workflow.nodes.map(node => [node.id, node]));
  assert.deepEqual(workflow.nodes.filter(node => node.type === "role").map(node => node.roleId), [
    "role.product-manager",
    "role.technical-expert",
    "role.dev-review",
    "role.e2e",
    "role.delivery-specialist",
  ]);
  assert.deepEqual([...nodeById.keys()], [
    "start", "worktree-decision", "req", "dev", "engineering-review", "test", "delivery-authorization", "delivery", "end",
  ]);
  assert.deepEqual(workflow.edges.map(edge => [edge.sourceNodeId, edge.targetNodeId, edge.conditionBranch]), [
    ["start", "worktree-decision", null],
    ["worktree-decision", "req", "是"],
    ["worktree-decision", "req", "否"],
    ["req", "dev", null],
    ["dev", "engineering-review", null],
    ["engineering-review", "test", null],
    ["test", "delivery-authorization", null],
    ["delivery-authorization", "delivery", "授权本地提交"],
    ["delivery-authorization", "end", "仅完成验证"],
    ["delivery", "end", null],
  ]);
  assert.equal(nodeById.get("req")?.approvalMode, "manual");
  assert.equal(nodeById.get("dev")?.label, "研发实现");
  assert.equal(nodeById.get("dev")?.approvalMode, "auto");
  assert.equal(nodeById.get("test")?.approvalMode, "manual");
  assert.equal(nodeById.get("dev")?.outputArtifactMode, "file");
  assert.deepEqual(nodeById.get("engineering-review")?.reworkPolicy?.allowedTargetNodeIds, ["dev"]);
  assert.deepEqual(nodeById.get("test")?.reworkPolicy?.allowedTargetNodeIds, ["dev"]);
  assert.equal(nodeById.get("worktree-decision")?.type, "condition");
  assert.equal(nodeById.get("worktree-decision")?.conditionDecisionMode, "manual");
  assert.equal(nodeById.get("delivery-authorization")?.type, "condition");
  assert.equal(nodeById.get("delivery-authorization")?.conditionDecisionMode, "manual");
  assert.equal(nodeById.get("delivery")?.startMode, "manual");
  assert.equal(nodeById.get("delivery")?.outputResultKey, "delivery-report");
  assert.ok(nodeById.get("delivery")?.manualStartPrompt);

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

test("研发实现接收需求和可选线框图，下游使用最新一轮研发报告", () => {
  const [bundle] = readDesktopBuiltinAssetBundles(assetDir);
  assert.ok(bundle);
  const { workflow } = bundle.workflows[0]!;
  const nodes = new Map(workflow.nodes.map(node => [node.id, node]));
  const instance = { id: "builtin-handoff", workflowSnapshot: workflow, nodeStates: {} } as OrchestrationInstance;
  const artifacts: Artifact[] = [];
  let hasWireframe = false;
  const longReport = "技术方案与自测报告\n" + "核对结果\n".repeat(3000) + "命令输出结束";
  const engine = new OrchestrationEngine({
    db: {
      orchArtifacts: {
        listByInstance: () => artifacts,
        get: (id: string) => artifacts.find(artifact => artifact.id === id),
      },
      orchArtifactFields: { listByArtifact: () => [] },
      orchArtifactFiles: { listByArtifact: (id: string) => {
        if (id === "req-1" && hasWireframe) return [{ id: "wireframe", fileKey: "ui", relPath: "wireframe.md", validationStatus: "valid" }];
        return id === "dev-2" ? [{ fileRole: "attachment", relPath: "evidence.log", publishedPath: "evidence.log" }] : [];
      } },
    },
  } as unknown as ConstructorParameters<typeof OrchestrationEngine>[0]);

  /** 用角色实际输出类型模拟已完成节点，并保留不同版本供输入解析。 */
  function complete(nodeId: string, version = 1, status: Artifact["status"] = "approved"): ArtifactId {
    const node = nodes.get(nodeId)!;
    const role = bundle!.roles.find(item => item.sourceId === node.roleId)!.role as RoleDefinition;
    const { kind } = engine["resolveOutputArtifactSpec"](node, role);
    const id = `${nodeId}-${version}` as ArtifactId;
    artifacts.push({
      id, instanceId: instance.id, nodeId, kind, version, status,
      payloadMode: nodeId === "dev" ? "text" : null,
      persistenceMode: nodeId === "dev" ? "db-only" : "dual-write",
      contentJson: JSON.stringify({ text: nodeId === "dev" && version === 2 ? longReport : id }),
    } as Artifact);
    return id;
  }

  /** 使用真实解析入口检查当前节点收到的输入，而不是复写配置解析逻辑。 */
  function resolve(nodeId: string) {
    const node = nodes.get(nodeId)!;
    const role = bundle!.roles.find(item => item.sourceId === node.roleId)!.role as RoleDefinition;
    return engine["resolveNodeInputArtifacts"](instance, node, role);
  }

  assert.equal(resolve("dev").resolutionStatus, "missing_required");
  const req = complete("req");
  assert.equal(resolve("dev").resolutionStatus, "resolved");
  assert.deepEqual(resolve("dev").ids, [req]);
  assert.equal(resolve("dev").fieldValues.ui, undefined);
  hasWireframe = true;
  assert.deepEqual(resolve("dev").ids, [req]);
  assert.equal(resolve("dev").fieldValues.ui, "wireframe.md");
  assert.equal(resolve("engineering-review").resolutionStatus, "missing_required");
  complete("dev");
  const latestDev = complete("dev", 2);
  complete("dev", 3, "superseded");
  complete("dev", 4, "rejected");
  assert.deepEqual(resolve("engineering-review").ids, [req, latestDev]);
  assert.equal(resolve("test").resolutionStatus, "missing_required");
  const review = complete("engineering-review");
  assert.deepEqual(resolve("test").ids, [req, latestDev, review]);
  for (const nodeId of ["engineering-review", "test"]) {
    const input = resolve(nodeId);
    const snapshot = engine["buildArtifactInputSnapshot"](instance, input.ids, input.fieldValues);
    const report = snapshot.artifacts.find(item => item.artifactId === latestDev);
    assert.ok(report);
    assert.ok(report.textContent.endsWith("命令输出结束"), nodeId);
    assert.equal(report.textContent.length, longReport.length);
    assert.equal(report.workspaceAttachmentRefs?.[0]?.path, "evidence.log");
  }

  hasWireframe = false;
  for (const nodeId of ["dev", "engineering-review", "test"]) {
    const result = resolve(nodeId);
    assert.equal(result.resolutionStatus, "resolved", nodeId);
    assert.equal(result.fieldValues.ui, undefined, nodeId);
  }
});

test("内置团队协作默认节点不重叠且同层保留间距", () => {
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
      width: terminal ? 134 : 168,
      height: condition ? 168 : 134,
    };
  }).sort((a, b) => a.left - b.left);
  for (let i = 1; i < boxes.length; i += 1) {
    const expectedPitch = ["delivery", "end"].includes(boxes[i]!.id) ? 300 : 250;
    assert.equal(boxes[i]!.left - boxes[i - 1]!.left, expectedPitch, `${boxes[i]!.id} 的默认列距`);
  }
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      if (a.top >= b.top + b.height || b.top >= a.top + a.height) continue;
      const gap = b.left - (a.left + a.width);
      assert.ok(gap >= 32, `${a.id} 与 ${b.id} 的水平留白不足：${gap}`);
    }
  }
});
