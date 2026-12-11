import { expect, test, type Page } from "@playwright/test";

/** 用真实软件更新面板和 Pinia，只替换可信的本机桌面请求边界。 */
async function installSoftwareUpdateFixture(page: Page): Promise<void> {
  await page.route("**/api/engine-keys*", route => route.fulfill({ json: { ok: true, keys: [] } }));
  await page.route("**/__software-update-smoke", route => route.fulfill({ contentType: "text/html", body: `
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
    <body style="margin:0"><div id="fixture" style="height:100dvh;padding:16px;box-sizing:border-box"></div>
    <script type="module">
      import { createApp, h } from '/node_modules/.vite/deps/vue.js';
      import { createPinia } from '/node_modules/.vite/deps/pinia.js';
      import Antd from '/node_modules/.vite/deps/ant-design-vue.js';
      import Panel from '/src/features/settings/components/software-update-panel.vue';
      import { useConfigStore } from '/src/store/config.ts';
      import '/src/styles.css';
      import '/node_modules/ant-design-vue/dist/reset.css';
      const status = {
        ok: true,
        items: [
          { engineType: 'claude', installed: true, currentVersion: '2.1.337', latestVersion: '2.1.337',
            binPath: 'C:/fixture/claude.exe', npmPackage: '@anthropic-ai/claude-code', updateAvailable: false,
            error: null, installMode: 'private', installSizeBytes: 391000000 },
          { engineType: 'codex', installed: false, currentVersion: null, latestVersion: '0.174.0',
            binPath: 'codex', npmPackage: '@openai/codex', updateAvailable: false,
            error: "'codex' 不是内部或外部命令，也不是可运行的程序或批处理文件。",
            installMode: 'private', installSizeBytes: 496000000 },
        ],
        environment: { platform: 'windows', npmGlobalPrefix: null, npmGlobalInstallWritable: null,
          requiresPrivilege: false, installMode: 'private' },
      };
      window.codeflowDesktop = {
        getState: async () => ({ status: 'ready', requestId: 'fixture', releaseId: null, errorCode: null }),
        onEvent: () => () => {},
        openWindow: async () => {},
        exit: async () => {},
        request: async request => {
          if (request.method === 'software.update.status') return { status: 200, body: status };
          if (request.method === 'software.npm.install') {
            return { status: 200, body: { ok: true, npmPackage: '@openai/codex', success: false,
              installedVersion: null, output: 'added 2 packages in 5s',
              error: 'PRIVATE_CLI_PROBE_FAILED: 执行 node_modules/@openai/codex/bin/codex.js --version 失败：timeout',
              attempts: [{ source: 'npmmirror', registry: 'https://registry.npmmirror.com', success: false,
                error: 'PRIVATE_CLI_PROBE_FAILED: 执行 node_modules/@openai/codex/bin/codex.js --version 失败：timeout',
                durationMs: 5000 }] } };
          }
          return { status: 200, body: { ok: true } };
        },
      };
      const app = createApp({ render: () => h(Panel, { active: true, compact: true, autoEnableBuiltInRelayOnFreshInstall: false }) });
      const pinia = createPinia();
      app.use(pinia);
      app.use(Antd);
      useConfigStore(pinia).$patch({
        desktopRuntime: { status: 'ready', requestId: 'fixture', releaseId: null, errorCode: null },
        desktopClient: { clientId: 'local', workspaceIds: [], connectedAt: 1, version: 'test' },
        workspaceId: null,
        sessionToken: 'fixture-session',
        serverWsOrigin: 'ws://127.0.0.1:39290',
      });
      app.mount('#fixture');
    </script></body></html>` }));
  await page.goto("/__software-update-smoke");
  await expect(page.locator(".swupd__items")).toBeVisible();
  await expect(page.getByText("Codex CLI", { exact: true })).toBeVisible();
}

test("CLI 安装失败冒烟：不向用户展示原始 shell 错误", async ({ page }) => {
  await installSoftwareUpdateFixture(page);

  await expect(page.getByText("未检测到 CLI，请点击右侧“安装”。")).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "未检测到 CLI" })).toBeVisible();
  await expect(page.getByRole("alert", { name: /不是内部或外部命令/u })).toHaveCount(0);
  await expect(page.getByText("'codex' 不是内部或外部命令", { exact: false })).toHaveCount(0);

  const codexCard = page.locator(".swupd__items > div").filter({ hasText: "Codex CLI" });
  await codexCard.getByRole("button", { name: /^安\s*装$/u }).click();

  await expect(page.getByText(/安装后启动探测超时/u).first()).toBeVisible();
  await expect(page.getByText("PRIVATE_CLI_PROBE_FAILED", { exact: false })).toHaveCount(0);
});
