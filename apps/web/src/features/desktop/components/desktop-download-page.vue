<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { getDesktopDownload, resolveDesktopDownloadBase, type DesktopDownloadInfo, type DesktopDownloadPackage } from "../../../api/desktopDownload";
import { trackProductEvent } from "../../../analytics/analytics";
import { useConfigStore } from "../../../store/config";
import LandingNav from "../../landing/components/LandingNav.vue";

defineOptions({ name: "DesktopDownloadPage" });
const emit = defineEmits<{
  (e: "open-settings"): void;
  (e: "enter-app"): void;
}>();
const config = useConfigStore();
const router = useRouter();
const route = useRoute();
const migrationSection = ref<HTMLElement | null>(null);
const info = ref<DesktopDownloadInfo | null>(null);
const loading = ref(false);
const error = ref("");
let request: AbortController | undefined;
const windowsPackage = computed<DesktopDownloadPackage | null>(() => info.value?.packages.find(
  item => item.platform === "win32" && item.arch === "x64") ?? null);
const macPackages = computed<Array<DesktopDownloadPackage | null>>(() => (["arm64", "x64"] as const).map(arch => info.value?.packages.find(
  item => item.platform === "darwin" && item.arch === arch) ?? null));

/** 下载地址只由服务端登记的相对路径拼接；浏览器保持页面同源。 */
function downloadUrl(item: DesktopDownloadPackage): string {
  return `${resolveDesktopDownloadBase(config.serverWsOrigin, config.isDesktop)}${item.downloadPath}`;
}
/** 保留服务端真实展示号；缺少事实时只展示资源号。 */
function versionLabel(item: DesktopDownloadPackage): string {
  return item.displayVersion ? `版本 ${item.displayVersion}` : `应用版本未标记（资源版本 ${item.version}）`;
}
/** 卡片内的版本、日期与大小使用同一格式。 */
function packageMeta(item: DesktopDownloadPackage): string {
  return `${versionLabel(item)} · ${formatDate(item.publishedAt)} · ${(item.size / 1024 / 1024).toFixed(1)} MB`;
}

type DownloadPlatform = "windows" | "macos" | "other";
/** 仅用于排序和“当前设备”标记，不改变下载接口；Safari 无法可靠区分 Mac 芯片架构。 */
const currentPlatform = computed<DownloadPlatform>(() => {
  if (typeof navigator === "undefined") return "other";
  const userAgent = navigator.userAgent || "";
  if (/Macintosh|Mac OS X/iu.test(userAgent)) return "macos";
  if (/Windows/iu.test(userAgent)) return "windows";
  return "other";
});

type DownloadPlatformTab = "windows" | "macos";
const activePlatform = ref<DownloadPlatformTab>(currentPlatform.value === "macos" ? "macos" : "windows");

/** 切换系统 tab；默认跟随当前设备，未知平台落在 Windows。 */
function selectPlatform(value: DownloadPlatformTab): void {
  activePlatform.value = value;
}

/** 系统 tab 使用左右方向键切换，保持焦点与面板同步。 */
function movePlatformTab(event: KeyboardEvent): void {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  selectPlatform(activePlatform.value === "windows" ? "macos" : "windows");
  void nextTick(() => document.getElementById(`desktop-download-tab-${activePlatform.value}`)?.focus());
}

/** 统一展示日期，避免不同地区格式不一致。 */
function formatDate(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "-";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** 服务切换或重试均作废旧响应，失败在页面明确展示并记录请求归属。 */
async function load(): Promise<void> {
  request?.abort();
  const controller = new AbortController();
  request = controller;
  const origin = config.serverWsOrigin;
  const requestId = `desktop-download-${Date.now()}`;
  info.value = null; error.value = ""; loading.value = true;
  try {
    const result = await getDesktopDownload(origin, controller.signal);
    if (request === controller) info.value = result;
  } catch (cause) {
    if (controller.signal.aborted) return;
    error.value = cause instanceof Error ? cause.message : "桌面安装包信息读取失败";
    console.error("[DESKTOP_DOWNLOAD_LOAD_FAILED]", { errorCode: "DESKTOP_DOWNLOAD_LOAD_FAILED", requestId, serverOrigin: origin, rootCause: error.value });
  } finally {
    if (request === controller) loading.value = false;
  }
}

/** 仅记录下载点击，安装与迁移结果由桌面端真实流程决定。 */
function trackDownload(item: DesktopDownloadPackage): void {
  trackProductEvent("desktop_download_clicked", { source: "download_page", platform: item.platform, arch: item.arch, download_type: "full_installer" });
}
/** 异步页面挂载后定位内滚动区，兼容直达链接和旧 guide 重定向。 */
async function scrollToMigration(): Promise<void> {
  if (route.hash !== "#migration") return;
  await nextTick();
  migrationSection.value?.scrollIntoView({ block: "start" });
}
onMounted(scrollToMigration);
watch(() => route.hash, scrollToMigration, { flush: "post" });
watch(() => config.serverWsOrigin, load, { immediate: true });
onBeforeUnmount(() => request?.abort());
</script>

<template>
  <div class="desktop-download">
    <LandingNav @open-settings="emit('open-settings')" @enter-app="emit('enter-app')" />
    <main class="desktop-download__content">
    <p class="desktop-download__intro">CodeFlow 是开源系统，安装包未做商业代码签名，首次运行需要按系统提示手动放行，按提示完成安装。</p>
    <div class="desktop-download__platform-bar">
      <div class="desktop-download__tabs" role="tablist" aria-label="选择操作系统" @keydown="movePlatformTab">
        <button id="desktop-download-tab-windows" type="button" role="tab" aria-controls="desktop-download-panel-windows"
          :aria-selected="activePlatform === 'windows'" :tabindex="activePlatform === 'windows' ? 0 : -1"
          :class="{ active: activePlatform === 'windows' }" @click="selectPlatform('windows')">
          Windows <span v-if="currentPlatform === 'windows'" class="desktop-download__current">当前设备</span>
        </button>
        <button id="desktop-download-tab-macos" type="button" role="tab" aria-controls="desktop-download-panel-macos"
          :aria-selected="activePlatform === 'macos'" :tabindex="activePlatform === 'macos' ? 0 : -1"
          :class="{ active: activePlatform === 'macos' }" @click="selectPlatform('macos')">
          macOS <span v-if="currentPlatform === 'macos'" class="desktop-download__current">当前设备</span>
        </button>
      </div>
      <a
        class="desktop-download__releases-link"
        href="https://github.com/hanshangai/codeflow/releases"
        target="_blank"
        rel="noopener noreferrer"
        data-analytics-event="desktop_download_page_open_releases"
      >
        <span>历史版本下载</span>
        <span class="desktop-download__releases-hint">GitHub Releases ↗</span>
      </a>
    </div>

    <section id="desktop-download-panel-windows" role="tabpanel" aria-labelledby="desktop-download-tab-windows"
      v-show="activePlatform === 'windows'" class="desktop-download__panel" aria-label="Windows 下载与安装">
      <article class="desktop-download__package">
        <header class="desktop-download__platform-head"><h2>Windows x64</h2></header>
        <a-spin v-if="loading" tip="读取可用版本..." />
        <template v-else-if="windowsPackage">
          <p>{{ packageMeta(windowsPackage) }}</p>
          <a-button type="primary" size="large" :href="downloadUrl(windowsPackage)" @click="trackDownload(windowsPackage)" data-analytics-event="desktop_download_page_track_download">下载 Windows 桌面版（x64）</a-button>
        </template>
        <template v-else>
          <a-alert type="warning" show-icon :message="error || 'Windows 安装包准备中'" />
          <a-button v-if="error" @click="load" data-analytics-event="desktop_download_page_load">重新获取安装包</a-button>
        </template>
      </article>
      <article class="desktop-download__guide">
        <h2>安装与首次运行</h2>
        <p class="desktop-download__guide-note">安装包未做商业代码签名，Windows 会提示风险；请按下面步骤放行。</p>
        <ol class="download-steps">
          <li class="download-step">
            <div class="download-step__body"><strong>1. 保留安装包</strong><p>浏览器提示“不常下载”或“可能有害”时，选择“保留”或“仍要下载”。</p></div>
            <figure class="download-step__shot"><img src="/images/download/windows-browser-keep.svg" alt="浏览器下载提示示意：选择保留文件" loading="lazy" /><figcaption>示意图，实际提示随浏览器版本略有差异</figcaption></figure>
          </li>
          <li class="download-step">
            <div class="download-step__body"><strong>2. 通过 SmartScreen</strong><p>双击安装包，出现“Windows 已保护你的电脑”时，点击“更多信息”，再点“仍要运行”。</p></div>
            <figure class="download-step__shot"><img src="/images/download/windows-smartscreen.svg" alt="Windows SmartScreen 提示示意：更多信息后仍要运行" loading="lazy" /><figcaption>示意图，实际提示随 Windows 版本略有差异</figcaption></figure>
          </li>
          <li class="download-step">
            <div class="download-step__body"><strong>3. 完成安装</strong><p>系统权限提示选择“是”，按安装向导完成安装。</p></div>
          </li>
          <li class="download-step">
            <div class="download-step__body"><strong>4. 启动并使用</strong><p>打开 CodeFlow 创建工作区；需要企业、Token 和云端功能时，使用原账号登录或注册账号。</p></div>
          </li>
        </ol>
      </article>
    </section>

    <section id="desktop-download-panel-macos" role="tabpanel" aria-labelledby="desktop-download-tab-macos"
      v-show="activePlatform === 'macos'" class="desktop-download__panel" aria-label="macOS 下载与安装">
      <article class="desktop-download__package">
        <header class="desktop-download__platform-head"><h2>macOS</h2></header>
        <p>支持 Apple Silicon 与 Intel</p>
        <div class="desktop-download__arch-list">
          <div v-for="(item, index) in macPackages" :key="index" class="desktop-download__arch-row">
            <div>
              <strong>{{ index === 0 ? "Apple Silicon" : "Intel" }}</strong>
              <span>{{ index === 0 ? "M1 / M2 / M3 及后续芯片" : "Intel 芯片 Mac" }}</span>
              <small v-if="item">{{ packageMeta(item) }}</small>
              <small v-else-if="loading">读取中…</small>
              <small v-else-if="error">读取失败</small>
            </div>
            <a-button v-if="item" type="primary" :href="downloadUrl(item)" @click="trackDownload(item)" data-analytics-event="desktop_download_page_track_download">
              下载 {{ index === 0 ? "Apple Silicon" : "Intel" }} 版
            </a-button>
            <a-button v-else disabled>{{ loading ? "读取中" : error ? "读取失败" : "准备中" }}</a-button>
          </div>
        </div>
        <p class="desktop-download__arch-hint">不确定芯片类型：苹果菜单 → 关于本机 → 芯片。Apple Silicon 也可通过 Rosetta 运行 Intel 版本。</p>
      </article>
      <article class="desktop-download__guide">
        <h2>安装与首次运行</h2>
        <p class="desktop-download__guide-note">安装包未做商业代码签名，macOS 会阻止首次打开；请按下面步骤放行。</p>
        <ol class="download-steps">
          <li class="download-step">
            <div class="download-step__body"><strong>1. 下载对应芯片</strong><p>打开 DMG，将 CodeFlow 拖入“应用程序”。Apple Silicon 与 Intel 请选择对应安装包。</p></div>
          </li>
          <li class="download-step">
            <div class="download-step__body"><strong>2. 从 Finder 右键打开</strong><p>打开 Finder → “应用程序”，找到 CodeFlow，右键（或按住 Control 点击）选择“打开”，弹窗中再点击“打开”。若首次被系统拦截，按下一步在隐私与安全性中放行。</p></div>
            <figure class="download-step__shot"><img src="/images/download/macos-gatekeeper.svg" alt="macOS 无法验证开发者提示示意" loading="lazy" /><figcaption>示意图，实际提示随 macOS 版本略有差异</figcaption></figure>
          </li>
          <li class="download-step">
            <div class="download-step__body"><strong>3. 在隐私与安全性中放行</strong><p>打开“系统设置 → 隐私与安全性”，在安全性区域点击“仍要打开”，输入管理员密码确认。</p></div>
            <figure class="download-step__shot"><img src="/images/download/macos-privacy-settings.svg" alt="macOS 隐私与安全性设置示意：点击仍要打开" loading="lazy" /><figcaption>示意图，实际界面随 macOS 版本略有差异</figcaption></figure>
          </li>
          <li class="download-step">
            <div class="download-step__body"><strong>4. 启动并使用</strong><p>打开 CodeFlow 创建工作区；需要企业、Token 和云端功能时，使用原账号登录或注册账号。</p></div>
          </li>
        </ol>
      </article>
    </section>
    <section id="migration" ref="migrationSection" class="desktop-download__steps">
      <h2>从旧 Client 迁移</h2>
      <ol class="desktop-download__migration-steps">
        <li><strong>原机安装</strong>在旧 Client 所在电脑、同一系统用户下安装桌面版。迁移前不要卸载旧 Client，也不要删除旧 Client 数据目录（用户目录下的 .codeflowai）或移动项目目录。</li>
        <li><strong>首次启动确认</strong>启动后会自动检测可迁移的工作区数量，核对后点击“开始迁移”。迁移会自动停止旧 Client 的后台服务，期间请保持桌面版运行。</li>
        <li><strong>等待迁移完成</strong>工作区、会话与本地配置会一并迁移；数据量较大时需要等待一段时间，旧数据会保留备份。</li>
        <li><strong>核对并继续</strong>迁移后会自动恢复原账号登录；若旧登录凭据已失效，用原账号重新登录，核对工作区、会话和配置后继续使用。</li>
      </ol>
      <h3>注意事项</h3>
      <ul class="desktop-download__migration-notes">
        <li>仅在原电脑、原系统用户下支持自动检测；跨电脑或更换系统用户不会自动迁移。</li>
        <li>迁移需要能连接旧 Client 使用的 Server 核对账号；连接不可用时本次会跳过迁移并保留旧数据。</li>
        <li>新桌面一旦已有使用数据（工作区、登录账号等），不再提供迁移；请先完成迁移再使用新桌面。</li>
        <li>非内置模型 Key 不迁移，需要在桌面版中重新录入。</li>
        <li>迁移失败时原数据保留，可重试；提示允许时可暂不迁移先进入新桌面。确认新桌面正常后再卸载旧 Client。</li>
      </ul>
      <a-alert type="info" show-icon class="settings-inline-note" message="未检测到可迁移数据或迁移失败时，请先不要清理旧 Client 与项目目录；可联系支持协助排查。" />
      <a-button type="link" @click="router.push('/contact')" data-analytics-event="desktop_download_page_push">获取迁移帮助</a-button>
    </section>
    </main>
  </div>
</template>

<style scoped>
.desktop-download {
  min-height: 100vh;
  overflow: auto;
  background:
    radial-gradient(1100px 420px at 50% -120px, rgba(217, 119, 87, 0.11), transparent 70%),
    var(--app-bg);
  color: var(--app-text);
}
.desktop-download__content { padding: 16px max(24px, calc((100vw - 1180px) / 2)) 72px; }
.desktop-download__intro { max-width: 780px; margin: 0 0 20px; font-size: 14px; }
.desktop-download p, .desktop-download li { color: var(--app-muted); line-height: 1.8; }
.desktop-download__platform-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin: 0 0 18px; }
.desktop-download__tabs { display: inline-flex; gap: 4px; margin: 0; padding: 4px; border: 1px solid var(--app-border); border-radius: 12px; background: color-mix(in srgb, var(--app-panel-bg) 70%, var(--app-bg)); }
.desktop-download__releases-link { display: inline-flex; align-items: center; gap: 8px; min-height: 38px; padding: 0 14px; border: 1px solid var(--app-border); border-radius: 10px; background: var(--app-panel-bg); color: var(--app-text); font-size: 13px; font-weight: 600; text-decoration: none; white-space: nowrap; }
.desktop-download__releases-link:hover { border-color: var(--app-accent); color: var(--app-accent); }
.desktop-download__releases-link:focus-visible { outline: 2px solid var(--app-accent); outline-offset: 2px; }
.desktop-download__releases-hint { color: var(--app-muted); font-size: 12px; font-weight: 400; }
.desktop-download__releases-link:hover .desktop-download__releases-hint { color: inherit; }
.desktop-download__tabs button { display: inline-flex; align-items: center; gap: 8px; min-height: 38px; padding: 0 18px; border: 0; border-radius: 9px; background: transparent; color: var(--app-muted); font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; }
.desktop-download__tabs button.active { background: var(--app-panel-bg); color: var(--app-text); box-shadow: 0 2px 8px rgba(92, 64, 38, 0.1); }
.desktop-download__tabs button:focus-visible { outline: 2px solid var(--app-accent); outline-offset: 2px; }
.desktop-download__panel { display: grid; gap: 24px; }
.desktop-download__package,
.desktop-download__guide,
.desktop-download__steps {
  border: 1px solid var(--app-border);
  border-radius: 22px;
  padding: 28px;
  background: var(--app-panel-bg);
  box-shadow: 0 12px 30px rgba(92, 64, 38, 0.05);
}
.desktop-download__package h2, .desktop-download__guide h2, .desktop-download__steps h2 { margin: 0 0 10px; font-size: 22px; }
.desktop-download__package > p:first-of-type { margin-top: 0; }
.desktop-download__package > p { margin: 8px 0; }
.desktop-download__platform-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.desktop-download__guide-note { margin: 0 0 4px; font-size: 13px; }
.desktop-download__current {
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--app-accent) 12%, transparent);
  color: var(--app-accent);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
.desktop-download__arch-list { display: grid; gap: 10px; margin: 4px 0 12px; }
.desktop-download__arch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px;
  border: 1px solid var(--app-border);
  border-radius: 12px;
}
.desktop-download__arch-row > div { display: grid; gap: 2px; min-width: 0; }
.desktop-download__arch-row strong { font-size: 14px; }
.desktop-download__arch-row span { color: var(--app-muted); font-size: 12px; }
.desktop-download__arch-row small { color: var(--app-muted); font-size: 12px; }
.desktop-download__arch-hint { margin: 0; font-size: 12px; }
.download-steps { list-style: none; margin: 0; padding: 0; }
.download-step { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 480px); gap: 24px; align-items: start; padding: 20px 0; border-top: 1px solid var(--app-border); }
.download-step:first-child { border-top: 0; padding-top: 8px; }
.download-step__body strong { display: block; margin-bottom: 4px; font-size: 15px; color: var(--app-text); }
.download-step__body p { margin: 0; font-size: 13px; line-height: 1.75; }
.download-step__shot { margin: 0; }
.download-step__shot img { display: block; box-sizing: border-box; width: 100%; border: 1px solid var(--app-border); border-radius: 12px; background: #fff; }
.download-step__shot figcaption { margin-top: 6px; font-size: 11px; color: var(--app-muted); text-align: center; }
.desktop-download__guide .ant-alert { margin-top: 16px; }
.desktop-download__steps { margin-top: 24px; scroll-margin-top: 24px; }
.desktop-download__steps h3 { margin: 22px 0 8px; font-size: 16px; }
.desktop-download__migration-steps, .desktop-download__migration-notes { display: grid; gap: 8px; margin: 0; padding-left: 22px; }
.desktop-download__migration-steps li, .desktop-download__migration-notes li { font-size: 13px; }
.desktop-download__migration-steps strong { margin-right: 6px; color: var(--app-text); }
.desktop-download__steps .ant-alert { margin-top: 16px; }
@media (max-width: 900px) {
  .download-step { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .download-step__shot { max-width: 520px; }
}
@media (max-width: 720px) {
  .desktop-download__content { padding-top: 16px; }
  .desktop-download__platform-bar { margin-bottom: 14px; }
  .desktop-download__tabs { display: flex; width: 100%; }
  .desktop-download__tabs button { flex: 1; justify-content: center; padding: 0 12px; }
  .desktop-download__releases-link { margin-left: auto; }
  .desktop-download__package, .desktop-download__guide, .desktop-download__steps { padding: 20px; border-radius: 16px; }
  .desktop-download__arch-row { flex-direction: column; align-items: stretch; }
  .desktop-download__arch-row .ant-btn { width: 100%; }
}
</style>
