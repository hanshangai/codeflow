import { workspaceIdAliasChain, type OrchAssetBundle, type OrchestrationId, type WorkspaceId } from "@codeflowai/shared";
import type { ClientDb } from "../db/clientDb.js";
import { isLocalOrchestrationExecutionFacts, OrchInstanceScopeError } from "../db/repos/orchInstanceRepo.js";
import { applyOrchAssetBundle, buildActiveServerDefaultAssetIds, buildLegacyBuiltinAssetId, preserveBuiltinWorkflowRoleReferences,
  pruneStaleServerDefaultAssets } from "./assetBundleService.js";
import { OrchAssetDefinitionError } from "../db/repos/orchAssetDefinitionError.js";
import { assertDesktopBuiltinBundles } from "./orchAssetBundleValidation.js";
import { OrchAssetAuthorityRuntimeReadService, createClientDbOrchAssetLegacyRuntimeReader } from "./orchAssetAuthorityRuntimeReadService.js";
import { OrchAssetLaunchSnapshotError, OrchAssetLaunchSnapshotService } from "./orchAssetLaunchSnapshotService.js";
import { OrchAssetLegacyInstanceBackfillService } from "./orchAssetLegacyInstanceBackfillService.js";
export { readDesktopBuiltinAssetBundles } from "./orchAssetBundleValidation.js";

/** 本地资产安装确认的工作区数据错误；事务回滚后才会到达启动恢复边界。 */
export class DesktopWorkspaceBuiltinAssetError extends Error {
  /** 记录可信的安装目标和实际冲突资产，不包含定义原文。 */
  constructor(readonly code: string, readonly workspaceId: WorkspaceId, readonly assetId: string, message: string, cause?: unknown) {
    super(message, { cause });
  }
}

const DEFAULT_ASSET_BUNDLE_ID = "codeflow-default-assets";
const LEGACY_DEFAULT_ROLE_IDS = [
  "role.loop.dev", "role.loop.dev-review", "role.loop.e2e", "role.loop.git",
  "role.requirement-analysis", "role.requirement-review", "role.ui", "role.arc",
  "role.solution-designer", "role.dgn", "role.plan", "role.dev", "role.runtime-verify",
  "role.e2e", "role.git", "role.design-review", "role.dev-review", "role.independent-reviewer", "role.technical-expert",
  "8065b00e-26ac-46aa-bf45-ff6be2ed91d1", "e325d698-e112-42fe-9d6b-5e40e1946fe1",
];

/** 先校验整组包，再逐工作区原子覆盖；失败停止后续，已提交工作区与个人副本保留。 */
export function installDesktopBuiltinAssets(input: {
  db: ClientDb;
  bundles: readonly OrchAssetBundle[];
  workspaces: ReadonlyMap<WorkspaceId, string>;
  onLegacyInstanceFailure?: (workspaceId: WorkspaceId, instanceId: OrchestrationId, error: OrchInstanceScopeError | OrchAssetLaunchSnapshotError) => void;
}): void {
  assertDesktopBuiltinBundles(input.bundles);
  for (const [workspaceId, workspacePath] of input.workspaces) {
    try {
      input.db.withWorkspaceAssetWrite(workspaceId, db => {
        assertBuiltinTargets(db, workspaceId, input.bundles);
        const defaultBundle = input.bundles.find(bundle => bundle.bundleId === DEFAULT_ASSET_BUNDLE_ID);
        if (defaultBundle && defaultBundle.bundleVersion >= 102) {
          preserveLegacyDefaultRoleContracts(db, workspaceId, defaultBundle, input.onLegacyInstanceFailure);
        }
        for (const bundle of input.bundles) {
          applyOrchAssetBundle({ db, workspaceId, workspacePath, bundle,
            strictDependencies: true, overwriteExisting: true, workspaceConfigMode: "read" });
        }
        assertPersonalBuiltinDependencies(db, workspaceId, input.bundles, buildActiveServerDefaultAssetIds({
          db, workspaceId, bundles: [...input.bundles],
        }));
        pruneStaleServerDefaultAssets({ db, workspaceId, bundles: [...input.bundles] });
      });
    } catch (error) {
      if (error instanceof OrchAssetDefinitionError && error.workspaceId === workspaceId) {
        throw new DesktopWorkspaceBuiltinAssetError(error.code, workspaceId, error.assetId, error.message, error);
      }
      throw error;
    }
  }
}

/** 覆盖退役或合同变化的角色前，保留本机未结束实例及自定义流程的角色定义。 */
function preserveLegacyDefaultRoleContracts(db: ClientDb, workspaceId: WorkspaceId, bundle: OrchAssetBundle,
  onFailure: Parameters<typeof installDesktopBuiltinAssets>[0]["onLegacyInstanceFailure"]): void {
  const nextRoles = new Map(bundle.roles.map(({ sourceId, role }) => [sourceId, role]));
  const legacyIds = LEGACY_DEFAULT_ROLE_IDS.flatMap(sourceId => workspaceIdAliasChain(workspaceId).map(alias => [
    buildLegacyBuiltinAssetId({ bundleId: bundle.bundleId, workspaceId: alias, assetType: "role", sourceId }),
    { role: nextRoles.get(sourceId), preservePrompt: sourceId === "role.e2e" },
  ] as const));
  const expectedRoles = new Map(legacyIds);
  const roleIds = new Set<string>(db.orchRoles.listByWorkspace(workspaceId)
    .filter(role => {
      if (role.kind !== "builtin" || !expectedRoles.has(role.id)) return false;
      const { role: next, preservePrompt } = expectedRoles.get(role.id)!;
      return !next || role.name !== next.name
        || role.outputDefinition.deliveryMode !== next.outputDefinition.deliveryMode
        || role.outputDefinition.resultKey !== next.outputDefinition.resultKey
        || preservePrompt && role.systemPrompt !== next.systemPrompt;
    })
    .map(role => role.id));
  if (!roleIds.size) return;
  freezeLegacyBuiltinInstances(db, workspaceId, roleIds, onFailure);
  preserveBuiltinWorkflowRoleReferences({ db, workspaceId, roleIds });
}

/** 在覆盖旧角色前补录未结束的本机实例，延续其冻结的流程和运行合同。 */
function freezeLegacyBuiltinInstances(db: ClientDb, workspaceId: WorkspaceId, builtinRoles: ReadonlySet<string>,
  onFailure: Parameters<typeof installDesktopBuiltinAssets>[0]["onLegacyInstanceFailure"]): void {
  const rows = db.db.prepare(`SELECT id FROM orch_instances WHERE workspace_id = ? AND asset_runtime_snapshot_json IS NULL
    AND status NOT IN ('completed', 'failed', 'cancelled') AND EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(workflow_snapshot_json) THEN workflow_snapshot_json ELSE '{}' END, '$.nodes') AS node
      WHERE node.type = 'object' AND node.value ->> '$.roleId' IN (SELECT value FROM json_each(?))
    )`).all(workspaceId, JSON.stringify([...builtinRoles])) as Array<{ id: OrchestrationId }>;
  const reader = new OrchAssetAuthorityRuntimeReadService(createClientDbOrchAssetLegacyRuntimeReader(db, { requireCompleteDefinitions: true }));
  const backfill = new OrchAssetLegacyInstanceBackfillService(db, new OrchAssetLaunchSnapshotService(reader));
  for (const { id } of rows) {
    try {
      const instance = db.orchInstances.get(id, { strictScope: true });
      if (!instance) throw new Error(`编排实例不存在：${id}`);
      if (isLocalOrchestrationExecutionFacts(instance)) backfill.ensureForExecution(id, workspaceId);
    } catch (error) {
      if (!onFailure || !(error instanceof OrchInstanceScopeError || error instanceof OrchAssetLaunchSnapshotError)) throw error;
      onFailure(workspaceId, id, error);
    }
  }
}

/** 确定 ID 被个人定义或其他工作区占用时中止整组安装，禁止覆盖个人数据。 */
function assertBuiltinTargets(db: ClientDb, workspaceId: WorkspaceId, bundles: readonly OrchAssetBundle[]): void {
  const ids = buildActiveServerDefaultAssetIds({ db, workspaceId, bundles: [...bundles] });
  const targets = [
    [ids.roles, db.orchRoles], [ids.workflows, db.orchWorkflows], [ids.knowledgeBundles, db.orchKnowledgeBundles],
    [ids.skills, db.orchSkills], [ids.toolsets, db.orchToolsets],
  ] as const;
  for (const [assetIds, repository] of targets) {
    for (const assetId of assetIds) {
      const asset = repository.get(assetId as never);
      if (asset && (asset.kind !== "builtin" || asset.workspaceId !== workspaceId)) {
        throw new DesktopWorkspaceBuiltinAssetError("DESKTOP_BUILTIN_TARGET_CONFLICT", workspaceId, assetId,
          `DESKTOP_BUILTIN_TARGET_CONFLICT: workspaceId=${workspaceId}, assetId=${assetId}`);
      }
    }
  }
}

/** 当前包删除仍被个人图引用的内置资产或工具时拒绝切换，不改写个人定义。 */
function assertPersonalBuiltinDependencies(db: ClientDb, workspaceId: WorkspaceId, bundles: readonly OrchAssetBundle[],
  nextIds: ReturnType<typeof buildActiveServerDefaultAssetIds>): void {
  /** 只检查现有同步清理会删除的包内 builtin，与原 prune 边界一致。 */
  const removed = (assets: Array<{ id: string; kind?: string | null }>, kind: string, active: Set<string>): Set<string> =>
    new Set(assets.filter(asset => asset.kind === "builtin" && asset.id.startsWith(`bundle-${kind}-`) && !active.has(asset.id)).map(asset => asset.id));
  const removedRoles = removed(db.orchRoles.listByWorkspace(workspaceId), "role", nextIds.roles);
  const removedKnowledge = removed(db.orchKnowledgeBundles.listByWorkspace(workspaceId), "knowledge", nextIds.knowledgeBundles);
  const removedSkills = removed(db.orchSkills.listByWorkspace(workspaceId), "skill", nextIds.skills);
  const removedToolsets = removed(db.orchToolsets.listByWorkspace(workspaceId), "toolset", nextIds.toolsets);
  const nextTools = new Map<string, Set<string>>();
  for (const bundle of bundles) {
    for (const entry of bundle.toolsets) {
      const ids = buildActiveServerDefaultAssetIds({ db, workspaceId, bundles: [{ ...bundle, toolsets: [entry] }] });
      for (const id of ids.toolsets) nextTools.set(id, new Set(entry.toolset.tools.map(tool => tool.id)));
    }
  }
  /** 失败上下文进入既有安装错误边界，保留个人主键、引用路径和目标标识。 */
  const requireRetained = (missing: boolean, ownerId: string, reference: string, targetId: string): void => {
    if (missing) throw new DesktopWorkspaceBuiltinAssetError("DESKTOP_BUILTIN_CUSTOM_DEPENDENCY_REMOVED", workspaceId, ownerId,
      `DESKTOP_BUILTIN_CUSTOM_DEPENDENCY_REMOVED: workspaceId=${workspaceId}, assetId=${ownerId}, reference=${reference}, targetId=${targetId}`);
  };
  for (const item of db.orchRoles.listByWorkspace(workspaceId)) {
    if (item.kind !== "custom") continue;
    const role = db.orchRoles.get(item.id, { requireCompleteDefinition: true })!;
    for (const id of role.defaultKnowledgeBundleIds ?? []) requireRetained(removedKnowledge.has(id), role.id, "defaultKnowledgeBundleIds", id);
    for (const id of role.defaultSkillIds ?? []) requireRetained(removedSkills.has(id), role.id, "defaultSkillIds", id);
    for (const ref of role.toolRefs ?? []) {
      requireRetained(removedToolsets.has(ref.toolsetId), role.id, "toolRefs.toolsetId", ref.toolsetId);
      requireRetained(nextTools.has(ref.toolsetId) && !nextTools.get(ref.toolsetId)!.has(ref.toolId), role.id,
        "toolRefs.toolId", `${ref.toolsetId}/${ref.toolId}`);
    }
  }
  for (const item of db.orchWorkflows.listByWorkspace(workspaceId)) {
    if (item.kind !== "custom") continue;
    const workflow = db.orchWorkflows.get(item.id, { requireCompleteDefinition: true })!;
    for (const id of workflow.workflowKnowledgeBundleIds ?? []) requireRetained(removedKnowledge.has(id), workflow.id, "workflowKnowledgeBundleIds", id);
    for (const node of workflow.nodes) {
      if (node.roleId) requireRetained(removedRoles.has(node.roleId), workflow.id, `nodes[${node.id}].roleId`, node.roleId);
      for (const id of node.knowledgeOverrideBundleIds ?? []) requireRetained(removedKnowledge.has(id), workflow.id, `nodes[${node.id}].knowledgeOverrideBundleIds`, id);
    }
  }
}

/** 安装目标只认当前承载的精确命名空间；共享请求权威由可信上下文决定。 */
export function isDesktopLocalAssetWorkspace(clientId: string, workspaces: ReadonlyMap<WorkspaceId, string>, workspaceId?: string): boolean {
  if (!workspaceId || !workspaces.has(workspaceId as WorkspaceId)) return false;
  const prefix = `${clientId}:`;
  return workspaceId.startsWith(prefix) && workspaceId.length > prefix.length && !workspaceId.slice(prefix.length).includes(":");
}
