import assert from "node:assert/strict";

export const PERFORMANCE_LIMITS = Object.freeze({ uiActionableMs: 6000, localReadP95Ms: 500 });
const READ_METHODS = ["runtime.info", "workspaces.list"];

/** 原始样本按 nearest-rank 汇总，不改输入，不把缺失或非法值变成零。 */
export function summarizePerformanceSamples(samples) {
  assert.ok(Array.isArray(samples) && samples.length > 0 && [...samples].every(value =>
    typeof value === "number" && Number.isFinite(value) && value >= 0), "DESKTOP_PERF_INVALID_SAMPLES");
  const sorted = [...samples].sort((a, b) => a - b);
  return { count: sorted.length, min: sorted[0], p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
}

/** 只接受原三轮完整采样；冷启动与各读取方法分别核预算，摘要不能替代原值。 */
export function assessPerformance(runs) {
  assert.ok(Array.isArray(runs) && runs.length === 3, "DESKTOP_PERF_INVALID_EVIDENCE: runs");
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index];
    assert.ok(run?.attempt === index + 1 && run.profile === (index === 0 ? "fresh" : "reused"),
      "DESKTOP_PERF_INVALID_EVIDENCE: run identity");
    assert.ok(typeof run.uiActionableMs === "number" && Number.isFinite(run.uiActionableMs) && run.uiActionableMs >= 0,
      "DESKTOP_PERF_INVALID_EVIDENCE: UI timing");
    for (const method of READ_METHODS) {
      const samples = run.samples?.[method];
      assert.ok(Array.isArray(samples) && samples.length === 5 && [...samples].every(value =>
        typeof value === "number" && Number.isFinite(value) && value >= 0),
      `DESKTOP_PERF_INVALID_EVIDENCE: ${method} samples`);
    }
  }
  const startup = { attempt: 1, profile: "fresh", uiActionableMs: runs[0].uiActionableMs,
    limitMs: PERFORMANCE_LIMITS.uiActionableMs, passed: runs[0].uiActionableMs <= PERFORMANCE_LIMITS.uiActionableMs };
  const reads = Object.fromEntries(READ_METHODS.map(method => {
    const summary = summarizePerformanceSamples(runs.flatMap(run => run.samples[method]));
    return [method, { ...summary, limitMs: PERFORMANCE_LIMITS.localReadP95Ms, passed: summary.p95 <= PERFORMANCE_LIMITS.localReadP95Ms }];
  }));
  const violations = [];
  if (!startup.passed) violations.push({ metric: "fresh.uiActionableMs", actualMs: startup.uiActionableMs, limitMs: startup.limitMs });
  for (const method of READ_METHODS) {
    if (!reads[method].passed) violations.push({ metric: `${method}.p95`, actualMs: reads[method].p95, limitMs: reads[method].limitMs });
  }
  return { status: violations.length ? "failed" : "passed", limits: PERFORMANCE_LIMITS, startup, reads, violations };
}

/** 打开工作区切换面板，作为登录态与未登录态一致的 UI 就绪边界。 */
export async function probeWorkspaceSwitcher(page) {
  await page.getByRole("button", { name: /^切换工作区(?:，当前 .+)?$/ }).click();
  await page.locator(".ws-compact-panel").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
}

/**
 * 关闭首次启动的登录提醒或设置面板；都未出现时返回 none。
 * 登录提醒关闭后可能再次弹出，需等待弹层稳定消失才继续。
 */
export async function dismissStartupOverlay(page) {
  const deadline = Date.now() + 5_000;
  const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  while (Date.now() < deadline) {
    const auth = page.locator(".desktop-auth-modal-host");
    if (await auth.count()) {
      for (let attempt = 0; attempt < 20; attempt++) {
        if (await auth.count() === 0) {
          await sleep(500);
          if (await auth.count() === 0) return "login";
          continue;
        }
        // 非重载页面可能拒绝 localStorage；持久化失败不影响本次关闭动作。
        await page.evaluate(() => { try { localStorage.setItem("codeflowai.desktop-login-prompt.dismissed", "1"); } catch { /* 忽略存储不可用 */ } });
        await page.evaluate(() => {
          const host = document.querySelector(".desktop-auth-modal-host");
          const close = host?.querySelector(".ant-modal-close, button[aria-label='Close'], button[aria-label='关闭']");
          if (close instanceof HTMLElement) close.click();
        });
        await sleep(500);
      }
      throw new Error("DESKTOP_PERF_LOGIN_OVERLAY_BLOCKED");
    }
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    if (await settings.isVisible()) {
      await settings.getByRole("button", { name: "Close", exact: true }).click();
      await settings.waitFor({ state: "hidden" });
      return "settings";
    }
    // 未登录首启还可能弹出“接入模型/暂不配置”的普通弹层，同样必须在计时前关闭。
    const modal = page.locator(".ant-modal-wrap:visible").first();
    if (await modal.count()) {
      const skip = modal.getByText("暂不配置，先浏览", { exact: true });
      if (await skip.isVisible()) await skip.evaluate(node => node.click());
      else {
        const close = modal.locator(".ant-modal-close, button[aria-label='Close']").first();
        if (await close.isVisible()) await close.evaluate(node => node.click());
        else await page.keyboard.press("Escape");
      }
      await sleep(500);
      if (await page.locator(".ant-modal-wrap:visible").count() === 0) return "modal";
      continue;
    }
    await sleep(200);
  }
  return "none";
}
