import { ref } from "vue";
import { useRouter } from "vue-router";

import { getDesktopDownload, resolveDesktopDownloadBase, type DesktopDownloadInfo } from "../../api/desktopDownload";
import { trackProductEvent } from "../../analytics/analytics";
import { resolveSiteOrigin } from "../../seo/pageSeo";
import { useConfigStore } from "../../store/config";

export type DesktopDownloadPlatform = "win32" | "darwin" | "linux" | "unknown";
export type DesktopDownloadTarget = { kind: "direct"; url: string } | { kind: "page" };

/** 从浏览器事实判断下载平台；未知平台回落到下载页。 */
export function detectDesktopDownloadPlatform(
  userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): DesktopDownloadPlatform {
  const ua = userAgent.toLowerCase();
  const value = platform.toLowerCase();
  if (value.includes("win") || ua.includes("windows")) return "win32";
  if (value.includes("mac") || /mac os|macintosh|darwin/u.test(ua)) return "darwin";
  if (value.includes("linux") || value.includes("x11") || /linux|x11/u.test(ua)) return "linux";
  return "unknown";
}

/** 只有已登记当前平台安装包时才直接下载；其它平台或读取失败回到下载页。 */
export async function resolveDesktopDownloadTarget(input: {
  platform: DesktopDownloadPlatform;
  origin: string;
  desktop?: boolean;
  load: () => Promise<DesktopDownloadInfo>;
  onError?: (error: unknown) => void;
}): Promise<DesktopDownloadTarget> {
  if (input.platform !== "win32") return { kind: "page" };
  try {
    const info = await input.load();
    // 只有登记了 Windows x64 包才直达；仅发布 macOS 时不把 dmg 交给 Windows 用户。
    const target = info.packages.find(item => item.platform === "win32" && item.arch === "x64");
    return target ? { kind: "direct", url: `${resolveDesktopDownloadBase(input.origin, input.desktop)}${target.downloadPath}` } : { kind: "page" };
  } catch (error) {
    input.onError?.(error);
    return { kind: "page" };
  }
}

/** macOS 壳只能整包手动安装：交给系统浏览器打开当前环境的下载页，由用户选择芯片版本。 */
export function openDesktopDownloadPage(): void {
  if (typeof window === "undefined") return;
  // 打包壳运行在 codeflow:// 自定义协议下，窗口 origin 不是可访问地址；回落到构建期站点地址。
  const siteOrigin = (import.meta as ImportMeta & { env?: { VITE_CODEFLOWAI_SITE_ORIGIN?: string } }).env?.VITE_CODEFLOWAI_SITE_ORIGIN;
  const origin = window.location.protocol === "http:" || window.location.protocol === "https:"
    ? window.location.origin
    : resolveSiteOrigin(siteOrigin);
  // 桌面壳主进程 setWindowOpenHandler 会把 http(s) 链接转交系统浏览器。
  window.open(`${origin}/download`, "_blank");
}

/** 官网下载入口：按平台直达安装包，未提供时进入下载页说明。 */
export function useDesktopDownloadEntry(source: string) {
  const router = useRouter();
  const config = useConfigStore();
  const pending = ref(false);

  async function download(): Promise<void> {
    if (pending.value) return;
    pending.value = true;
    const platform = detectDesktopDownloadPlatform();
    trackProductEvent("desktop_download_entry", { source, platform });
    try {
      const target = await resolveDesktopDownloadTarget({
        platform,
        origin: config.serverWsOrigin,
        desktop: config.isDesktop,
        load: () => getDesktopDownload(config.serverWsOrigin),
        onError: (error) => {
          console.warn("[DESKTOP_DOWNLOAD_ENTRY_RESOLVE_FAILED]", {
            code: "DESKTOP_DOWNLOAD_ENTRY_RESOLVE_FAILED",
            source,
            platform,
            rootCause: error instanceof Error ? error.message : String(error),
          });
        },
      });
      if (target.kind === "direct") {
        window.location.assign(target.url);
        return;
      }
      void router.push("/download");
    } finally {
      pending.value = false;
    }
  }

  return { download, pending };
}
