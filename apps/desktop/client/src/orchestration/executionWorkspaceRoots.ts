import path from "node:path";

export type ExecutionWorktreeRoot = {
  status?: string | null;
  repoRoot?: string | null;
  path?: string | null;
};

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 返回工作区允许作为脚本、Skill 与进程执行根的目录：注册工作区及绑定到它的 worktree。 */
export function allowedExecutionWorkspaceRoots(
  registeredWorkspacePath: string,
  worktree: ExecutionWorktreeRoot | null | undefined,
): string[] {
  const roots = [registeredWorkspacePath];
  if (!registeredWorkspacePath || !worktree || (worktree.status !== "active" && worktree.status !== "merged")) return roots;
  const repoRoot = String(worktree.repoRoot ?? "").trim();
  const worktreePath = String(worktree.path ?? "").trim();
  if (!repoRoot || !worktreePath || pathKey(repoRoot) !== pathKey(registeredWorkspacePath)) return roots;
  roots.push(worktreePath);
  return roots;
}
