import { expect, test } from "@playwright/test";

test("首页呈现 Super Agent 四层架构和桌面下载", async ({ page }) => {
  await page.goto("/");
  const hero = page.locator(".hero");
  await expect(hero.locator(".product-shot")).toHaveCount(0);
  const heroArchitecture = hero.getByRole("region", { name: "AI团队调度架构" });
  await expect(heroArchitecture.getByRole("heading", { name: "Super Agent", exact: true })).toBeVisible();
  await expect(heroArchitecture.getByRole("list", { name: "适配模型" }).getByRole("listitem")).toHaveText(["GPT", "Claude", "Deepseek", "GLM", "Kimi", "Qwen", "自定义"]);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("让 Super Agent 调度专家团队，推进 AI 研发任务");
  await expect(hero.locator(".hero__desc")).toHaveText("描述你的需求，Super Agent 按 AI 团队协作流程调度五位内置产研专家，从需求澄清推进到交付。您也可以自定义专家和协作模式，由 Super Agent 调度完成任务。");
  await expect(hero.getByRole("link", { name: /查看功能演示/u })).toBeVisible();
  await expect(page.locator(".architecture")).toHaveCount(1);
  await expect(page.locator(".landing-nav").getByRole("link", { name: "协作架构", exact: true })).toHaveCount(0);
  await expect(page.locator("#super-agent-architecture")).toHaveCount(0);
  const architecture = heroArchitecture;
  await expect(architecture.getByRole("heading", { name: "Super Agent", exact: true })).toBeInViewport();
  await expect(architecture.getByRole("heading", { level: 3 })).toHaveText(["Super Agent", "五位内置产研专家", "工作流 · 规格 · 技能 · 工具"]);
  await expect(architecture.getByRole("list", { name: "五位内置产研专家" }).getByRole("listitem")).toHaveText(["产品经理", "技术专家", "评审专家", "测试专家", "交付专员"]);
  await expect(architecture.getByRole("list", { name: "协作资源：工作流、规格、技能 Skills、MCP、工具" }).getByRole("listitem")).toHaveText(["工作流", "规格", "技能 Skills", "MCP", "工具"]);
  const engines = architecture.locator(".engine-list");
  await expect(engines).toHaveAttribute("aria-label", "AI 执行引擎");
  await expect(engines.locator("span")).toHaveText(["Codex", "Claude"]);
  await expect(architecture.getByRole("list", { name: "适配模型" }).getByRole("listitem")).toHaveText(["GPT", "Claude", "Deepseek", "GLM", "Kimi", "Qwen", "自定义"]);
  for (const name of ["可视化规格管理", "引擎与模型切换", "协作度量"]) {
    await expect(page.locator(".features").getByRole("heading", { name, exact: true })).toBeVisible();
  }
  await expect(page).toHaveTitle("CodeFlow｜AI Native 研发协作平台");
  await page.locator(".landing-nav").getByRole("link", { name: "产品能力", exact: true }).click();
  await expect(page.locator(".features")).toBeInViewport();
  await expect(page).toHaveURL(/\/$/u);
  await page.locator(".landing-nav").getByRole("link", { name: "下载桌面版", exact: true }).click();
  await expect(page).toHaveURL(/\/download$/u);
});

test("功能演示、公开内容导航与统一源码入口可操作", async ({ page }) => {
  const modelRequests: string[] = [];
  page.on("request", request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/api/") && /(?:send|execute|completion)/u.test(pathname)) modelRequests.push(pathname);
  });
  await page.goto("/");
  const nav = page.locator(".landing-nav");
  await expect(nav.getByRole("link", { name: "最佳实践", exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "更新日志", exact: true })).toBeVisible();
  const demo = page.getByRole("region", { name: "从需求到交付，看看专家如何协作" });
  await demo.getByRole("button", { name: "发起协作" }).click();
  await expect(demo.getByRole("heading", { name: "由 Super Agent 调度专家协作" })).toBeVisible();
  await expect(demo.getByRole("button", { name: "发起协作" })).toHaveAttribute("aria-pressed", "true");
  await demo.getByRole("button", { name: "检查结果" }).click();
  await expect(demo.getByRole("img", { name: "CodeFlow 文件差异与执行记录" })).toBeVisible();
  const sourceLinks = page.getByRole("link", { name: /查看源码/u });
  expect(await sourceLinks.count()).toBeGreaterThan(0);
  for (const link of await sourceLinks.all()) {
    await expect(link).toHaveAttribute("href", "https://github.com/hanshangai/codeflow");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  }
  await nav.getByRole("link", { name: "最佳实践", exact: true }).click();
  await expect(page).toHaveURL(/\/best-practices$/u);
  await expect(nav.getByRole("link", { name: "最佳实践", exact: true })).toHaveClass(/landing-nav__link--active/u);
  await nav.getByRole("link", { name: "更新日志", exact: true }).click();
  await expect(page).toHaveURL(/\/upgrade$/u);
  await expect(nav.getByRole("link", { name: "更新日志", exact: true })).toHaveClass(/landing-nav__link--active/u);
  expect(modelRequests).toEqual([]);
});

test("首页滚动时保持导航和内容区块可用", async ({ page }) => {
  await page.goto("/");
  await page.locator(".productivity").scrollIntoViewIfNeeded();
  await expect(page.locator(".landing-nav")).toBeInViewport();
  await page.locator(".security").scrollIntoViewIfNeeded();
  await expect(page.locator(".security").getByRole("heading", { name: "系统开源，安全可控", exact: true })).toBeVisible();
});

test("桌面首页鼠标滚轮滚动首页容器", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  const landing = page.locator(".landing");
  await expect.poll(() => landing.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await landing.hover();
  await page.mouse.wheel(0, 600);

  await expect.poll(() => landing.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await expect(page.locator(".features")).toBeInViewport();
});

test("桌面最佳实践支持滚轮浏览，打开文章时回到顶部", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 600 });
  const items = Array.from({ length: 10 }, (_, index) => ({
    slug: `practice-${index}`, title: `最佳实践 ${index + 1}`, summary: "用于验证滚动和导航的摘要",
    publishedAt: 1760000000000, updatedAt: 1760000000000,
  }));
  await page.route("**/api/public/best-practice-articles?*", route => route.fulfill({
    json: { ok: true, items, total: items.length, limit: 10, offset: 0 },
  }));
  await page.route("**/api/public/best-practice-articles/practice-9", route => route.fulfill({
    json: { ok: true, article: { ...items[9], bodyMarkdown: "文章正文。\n\n".repeat(40) } },
  }));
  await page.goto("/best-practices");
  const root = page.locator(".best-practice-page");
  const lastArticle = root.locator('a[href="/best-practices/practice-9"]');
  await expect(lastArticle).toBeVisible();
  await page.mouse.move(720, 400);
  await page.mouse.wheel(0, 600);
  await expect.poll(() => root.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await lastArticle.click();
  await expect(page.getByRole("heading", { name: "最佳实践 10", exact: true })).toBeInViewport();
  await expect.poll(() => root.evaluate(element => element.scrollTop)).toBe(0);
});

test("图片加载失败明确显示错误，正文保持可读", async ({ page }) => {
  await page.route("**/images/landing/desktop-workbench.png", route => route.abort("failed"));
  await page.goto("/");
  await page.locator(".productivity").scrollIntoViewIfNeeded();
  await expect(page.locator(".productivity").getByRole("status").first()).toContainText("图片加载失败");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

test("更新日志页跟随暗色主题", async ({ page }, testInfo) => {
  /** color-mix 在 Chromium 下可能输出 color(srgb ...)，统一换算成 0-255。 */
  function channels(value: string): number[] {
    const numbers = value.match(/-?\d*\.?\d+/g)?.map(Number) ?? [];
    return value.startsWith("color(srgb") ? numbers.slice(0, 3).map(item => item * 255) : numbers.slice(0, 3);
  }
  await page.route("**/api/release-notes", route => route.fulfill({ json: { ok: true, items: [{ version: "2026.10.19.01", releasedAt: "2026-10-18", title: "", scope: "full" }] } }));
  await page.route("**/api/release-notes/**", route => route.fulfill({ json: { ok: true, note: { version: "2026.10.19.01", releasedAt: "2026-10-18", title: "", scope: "full", content: "## 新增功能\n\n测试更新内容\n\n- 测试条目" } } }));
  await page.goto("/upgrade");
  const root = page.locator(".upgrade-page");
  await expect(root).toBeVisible();
  await expect(page.locator(".upgrade-page__card")).toBeVisible();
  const lightColor = await root.evaluate(element => getComputedStyle(element).color);
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await page.locator("html").getAttribute("data-theme")).toBeNull();
  await expect.poll(() => root.evaluate(element => getComputedStyle(element).color)).not.toBe(lightColor);
  expect(channels(await root.evaluate(element => getComputedStyle(element).color)).reduce((sum, value) => sum + value, 0) / 3).toBeGreaterThan(150);
  expect(channels(await page.locator(".landing-nav__inner").evaluate(element => getComputedStyle(element).backgroundColor)).reduce((sum, value) => sum + value, 0) / 3).toBeLessThan(100);
  expect(channels(await page.locator(".upgrade-page__sidebar-inner").evaluate(element => getComputedStyle(element).backgroundColor)).reduce((sum, value) => sum + value, 0) / 3).toBeLessThan(100);
  expect(channels(await page.locator(".upgrade-page__card-body p").first().evaluate(element => getComputedStyle(element).color)).reduce((sum, value) => sum + value, 0) / 3).toBeGreaterThan(150);
  await page.screenshot({ path: testInfo.outputPath("upgrade-dark.png"), fullPage: true });
});

for (const width of [800, 1024, 1440]) {
  test(`首页在 ${width}px 和减少动态效果设置下无溢出`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto("/");
    const nav = page.locator(".landing-nav");
    const architecture = page.getByRole("region", { name: "AI团队调度架构" });
    await expect(architecture).toBeInViewport();
    const [navBox, architectureBox] = await Promise.all([nav.boundingBox(), architecture.boundingBox()]);
    expect(architectureBox!.y).toBeGreaterThanOrEqual(navBox!.y + navBox!.height);
    await page.locator(".security").scrollIntoViewIfNeeded();
    await page.evaluate(async () => {
      await Promise.all([...document.querySelectorAll<HTMLImageElement>(".landing img")].map(image => {
        image.loading = "eager";
        return image.decode();
      }));
    });
    expect(await page.locator(".landing").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(errors).toEqual([]);
    await page.locator(".landing").evaluate(element => element.scrollTo(0, 0));
    await page.screenshot({ path: testInfo.outputPath(`homepage-${width}.png`), fullPage: true });
    if (width === 1440) {
      await page.evaluate(async () => {
        const { pinia } = await import("../src/store/pinia.ts");
        const { useUiStore } = await import("../src/store/ui.ts");
        useUiStore(pinia).themeMode = "dark";
      });
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await page.screenshot({ path: testInfo.outputPath("homepage-dark.png"), fullPage: true });
    }
  });
}
