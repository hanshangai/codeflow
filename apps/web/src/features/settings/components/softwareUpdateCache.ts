import type { EngineType, SoftwareInstallEnvironment, SoftwareUpdateStatus } from "@codeflowai/shared";

export type SoftwareUpdateSnapshot = {
  items: SoftwareUpdateStatus[];
  environment: SoftwareInstallEnvironment | null;
  updatingEngineTypes?: EngineType[];
};

/** 按工作区保留上次快照；模块级缓存才能跨面板卸载/重新挂载复用。 */
export const softwareUpdateSnapshots = new Map<string, SoftwareUpdateSnapshot>();
const invalidationListeners = new Set<(workspaceId: string) => void>();

/** 后台更新改变状态后清理快照，通知已打开的面板重新拉取最新版本。 */
export function invalidateSoftwareUpdateSnapshot(workspaceId: string): void {
  softwareUpdateSnapshots.delete(workspaceId);
  for (const listener of [...invalidationListeners]) listener(workspaceId);
}

/** 订阅快照失效通知，返回注销函数。 */
export function subscribeSoftwareUpdateInvalidated(listener: (workspaceId: string) => void): () => void {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
}
