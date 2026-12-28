/** CLI 自动更新开关；未写入时默认开启。 */
export const CLI_AUTO_UPDATE_KEY = "codeflowai.cli-auto-update";

const listeners = new Set<(enabled: boolean) => void>();

/** 读取自动更新设置，默认选中。 */
export function isCliAutoUpdateEnabled(): boolean {
  return localStorage.getItem(CLI_AUTO_UPDATE_KEY) !== "0";
}

/** 保存自动更新设置；开启时移除显式关闭标记，并通知当前运行窗口。 */
export function setCliAutoUpdateEnabled(value: boolean): void {
  const previous = isCliAutoUpdateEnabled();
  if (value) localStorage.removeItem(CLI_AUTO_UPDATE_KEY);
  else localStorage.setItem(CLI_AUTO_UPDATE_KEY, "0");
  if (previous !== value) {
    for (const listener of [...listeners]) listener(value);
  }
}

/** 订阅自动更新开关变化，返回注销函数。 */
export function subscribeCliAutoUpdate(listener: (enabled: boolean) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
