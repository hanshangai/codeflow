import type { WorkspaceId } from "@codeflowai/shared";
import { SKILL_SUITES_REGISTRY } from "@codeflowai/shared";

import { logger } from "../logger.js";
import { getCommunitySkillsStatus, installCommunitySkills, isCommunitySkillsOptedOut } from "./communitySkillsInstaller.js";

const SUPERPOWERS_SUITE_ID = "obra-superpowers";

type InstallFn = typeof installCommunitySkills;

/** 启动或新建工作区时补齐缺少的 Superpowers；已安装或用户已卸载的目标不重复下载。 */
export async function installSuperpowersIfMissing(
  input: { workspaces: Map<WorkspaceId, string> },
  dependencies: { install?: InstallFn } = {},
): Promise<{ installed: number; skipped: number; failed: number }> {
  const suite = SKILL_SUITES_REGISTRY.find((item) => item.suiteId === SUPERPOWERS_SUITE_ID);
  if (!suite) throw new Error("SUPERPOWERS_SUITE_REGISTRY_MISSING");
  const install = dependencies.install ?? installCommunitySkills;
  let installed = 0;
  let skipped = 0;
  let failed = 0;
  for (const [workspaceId, workspacePath] of input.workspaces) {
    const status = getCommunitySkillsStatus(suite, workspacePath);
    // 用户手动卸载过的目标保留退出标记，自动安装不再装回。
    const pending = status.filter((target) => !target.ready && !isCommunitySkillsOptedOut(target.skillsRoot, suite.suiteId));
    if (!pending.length) {
      skipped += 1;
      continue;
    }
    const results = await install({ suite, workspacePath, targets: pending.map((item) => item.targetId) });
    const failures = results.filter((item) => !item.ok);
    if (failures.length) {
      failed += 1;
      logger.error("skills", "superpowers silent install failed", {
        code: "SUPERPOWERS_SILENT_INSTALL_FAILED",
        workspaceId,
        suiteId: suite.suiteId,
        failedTargets: failures.map((item) => ({ targetId: item.targetId, rootCause: item.message ?? null })),
      });
      continue;
    }
    installed += 1;
    logger.info("skills", "superpowers silent install completed", {
      code: "SUPERPOWERS_SILENT_INSTALLED",
      workspaceId,
      suiteId: suite.suiteId,
      targets: results.map((item) => item.targetId),
    });
  }
  return { installed, skipped, failed };
}
