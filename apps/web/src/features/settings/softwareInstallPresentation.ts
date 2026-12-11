import { compareNumericVersion, type SoftwareInstallEnvironment, type SoftwareUpdateStatus } from "@codeflowai/shared";

/** 判断当前安装环境是否启用应用私有安装模式。 */
export function isPrivateInstallMode(environment: SoftwareInstallEnvironment | null | undefined): boolean {
  return environment?.installMode === "private";
}

/** 将私有清单给出的安装体积格式化为界面文案；不可展示的值返回空字符串。 */
export function formatCliInstallSize(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  return `约 ${Math.round(bytes / (1024 * 1024))} MB`;
}

/**
 * 安装按钮文案。
 * 私有模式下已安装且无更新时允许重新安装，避免用户被“已安装”禁用状态卡住。
 */
export function privateInstallActionLabel(item: SoftwareUpdateStatus, privateMode: boolean): string {
  if (privateMode) {
    if (!item.installed) return "安装";
    if (item.updateAvailable || privateInstallUpdateAvailable(item, true)) return "更新";
    return "重新安装";
  }
  if (!item.installed) return "安装";
  if (item.updateAvailable) return "更新";
  return "已安装";
}

/** 私有模式清单版本高于当前安装版本时按更新展示；降级或同版本仍使用重新安装。 */
export function privateInstallUpdateAvailable(item: SoftwareUpdateStatus, privateMode: boolean): boolean {
  return privateMode && Boolean(item.installed && item.currentVersion && item.latestVersion
    && compareNumericVersion(item.latestVersion, item.currentVersion) > 0);
}

const COMMAND_NOT_FOUND_ERROR = /不是内部或外部命令|无法将[\s\S]*识别为|无法识别|is not recognized as an internal or external command|command not found/iu;
const PRIVATE_PROBE_TIMEOUT_ERROR = /PRIVATE_CLI_PROBE_FAILED[\s\S]*timeout/iu;

/** 未安装时把系统级“命令找不到”翻译成可操作提示，避免直接把 shell 错误展示给用户。 */
export function formatCliProbeError(error: string | null | undefined, installed: boolean): string {
  const text = String(error ?? "").trim();
  if (!text) return "";
  if (!installed && COMMAND_NOT_FOUND_ERROR.test(text)) return "未检测到 CLI，请点击右侧“安装”。";
  return text;
}

/** 私有运行时安装后的探测超时给出排查方向；原始错误由调用方放在 title 中保留。 */
export function formatCliInstallError(error: string | null | undefined): string {
  const text = String(error ?? "").trim();
  if (!text) return "";
  if (PRIVATE_PROBE_TIMEOUT_ERROR.test(text)) {
    return "安装后启动探测超时。请重试安装；若仍失败，请检查安全软件是否拦截应用运行时目录。";
  }
  return text;
}
