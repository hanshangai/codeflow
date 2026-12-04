import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { PERFORMANCE_LIMITS, assessPerformance, dismissStartupOverlay, probeWorkspaceSwitcher, summarizePerformanceSamples as summarize } from "./support/desktop-performance-acceptance.mjs";

/**
 * 打包态桌面性能：外部启动真实 exe，经远程调试 CDP 驱动页面。
 * 使用固定 6000ms 冷启动 UI 可操作与 p95 500ms 本机读取预算；
 * UI 就绪边界为工作区切换面板（登录态与未登录态一致）。
 */
const [input, output, ...extra] = process.argv.slice(2);
if (!input || !output || extra.length) throw new Error("用法：electron-packaged-performance.smoke.mjs <exe> <不存在的仓库外报告目录>");
const repository = fileURLToPath(new URL("../../..", import.meta.url));
const root = path.resolve(output);
const observedPids = new Set();
const report = { requestId: crypto.randomUUID(), status: "running", root, runs: [],
  scope: "windows_unsigned_packaged_performance", acceptance: { status: "pending", limits: PERFORMANCE_LIMITS },
  timing: "controller_monotonic_clock_including_cdp_and_bridge_round_trip",
  launch: "external_process_remote_debugging_cdp", uiReadiness: "workspace_switcher_panel_opened",
  percentile: "nearest_rank", samplesPerMethodPerRun: 5 };
let application, browser, child, page;

/** 输入与输出必须离开源码树，报告目录必须独占且不可复用。 */
function outsideRepository(target) {
  const relative = path.relative(repository, target);
  assert.ok(relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative), "DESKTOP_PERF_PATH_MUST_BE_OUTSIDE_REPOSITORY");
}
outsideRepository(root);
const realOutput = path.join(await fs.realpath(path.dirname(root)), path.basename(root));
outsideRepository(realOutput);
const artifactDirectory = path.dirname(await fs.realpath(path.resolve(input)));
assertSeparateDirectories(artifactDirectory, realOutput);
await fs.mkdir(root);
const reportPath = path.join(root, "verification.json");

/** 输入工件与输出互不包含；必须在创建报告目录前拒绝误写输入。 */
function assertSeparateDirectories(artifact, outputDirectory) {
  const separate = (left, right) => {
    const relative = path.relative(left, right);
    return relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  };
  assert.ok(separate(artifact, outputDirectory) && separate(outputDirectory, artifact), "DESKTOP_PERF_INPUT_OUTPUT_OVERLAP");
}

/** 只保留运行必需的进程环境，其余写到报告目录内。 */
async function isolatedEnvironment() {
  const allowed = /^(?:path|pathext|systemroot|windir|comspec|systemdrive|number_of_processors|processor_architecture)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) {
    env[key] = path.join(root, key.toLowerCase());
    await fs.mkdir(env[key]);
  }
  env.CODEFLOWAI_DESKTOP_DATA_DIR = path.join(root, "runtime");
  return env;
}

/** 为精确测量对象留指纹，测试前后核对同一输入工件。 */
async function artifactHashes(executablePath) {
  const resources = path.join(path.dirname(executablePath), "resources");
  const entries = { exe: executablePath, asar: path.join(resources, "app.asar"),
    client: path.join(resources, "client/dist/index.cjs"), web: path.join(resources, "web/index.html") };
  return Object.fromEntries(await Promise.all(Object.entries(entries).map(async ([key, filename]) =>
    [key, crypto.createHash("sha256").update(await fs.readFile(filename)).digest("hex")])));
}

/** 每次调用核验真实失败码及正文，耗时包含控制器到页面和原受限桥的往返。 */
async function request(target, method, body) {
  const started = performance.now();
  const response = await bounded(target.evaluate(input => window.codeflowDesktop.request(input), { method, ...(body ? { body } : {}) }),
    35_000, "DESKTOP_PERF_REQUEST_TIMEOUT");
  const milliseconds = performance.now() - started;
  assert.equal(response.status, 200, JSON.stringify(response));
  assert.equal(response.body?.ok, true, JSON.stringify(response));
  return { milliseconds, response };
}

/** 首次启动的本地迁移可能晚于页面 ready；仅对该明确状态做有界重试，其余错误立即上抛。 */
async function requestReady(target, method, body) {
  const deadline = performance.now() + 120_000;
  for (;;) {
    try { return await request(target, method, body); }
    catch (error) {
      const message = String(error?.message ?? error);
      if (!message.includes("DESKTOP_MIGRATION_IN_PROGRESS")) throw error;
      if (performance.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
}

/** 单次调用超时保护；超时保留明确失败码。 */
async function bounded(flight, timeoutMs, code) {
  let timer;
  try {
    return await Promise.race([flight, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(code)), timeoutMs); })]);
  } finally { clearTimeout(timer); }
}

/** 申请本机空闲端口，避免与既有调试实例冲突。 */
async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

/** 轮询远程调试端点，直到 Electron 暴露 CDP。 */
async function waitForCdp(port, timeoutMs = 60_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch { /* 端点未就绪时继续轮询 */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("DESKTOP_PERF_CDP_UNAVAILABLE");
}

/** 启动过程会重载并可能替换窗口，按当前页面集合查找 codeflow 页面。 */
async function waitForDesktopPage(target, timeoutMs = 60_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const found = target.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().startsWith("codeflow://desktop/"));
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("DESKTOP_PERF_PAGE_UNAVAILABLE");
}

/** 仅 ESRCH 视为已退出，权限和查询异常保持失败。 */
function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

/** 等待子进程退出；超时返回 null。 */
async function waitChildExit(process, timeoutMs = 40_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (process.exitCode !== null) return { code: process.exitCode, signal: process.signalCode };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return null;
}

/** 失败只清理本次已观测进程；终止错误与查询错误保留并返回失败。 */
async function cleanup() {
  const errors = [];
  try { if (browser) await bounded(browser.close(), 5_000, "DESKTOP_PERF_BROWSER_CLOSE_TIMEOUT"); }
  catch (error) { errors.push(error); }
  browser = undefined;
  for (const pid of observedPids) {
    try {
      if (!alive(pid)) continue;
      spawnSync(path.join(process.env.SystemRoot ?? "C:/Windows", "System32/taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000, encoding: "utf8" });
      if (alive(pid)) errors.push(new Error(`DESKTOP_PERF_KILL_FAILED: pid=${pid}`));
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "DESKTOP_PERF_CLEANUP_FAILED");
}

/** 报告保留原错误链和清理错误，不将采样失败转为成功基线。 */
function failure(error) {
  return { name: error?.name ?? "Error", message: error?.message ?? String(error), stack: error?.stack,
    ...(error?.cause ? { cause: failure(error.cause) } : {}),
    ...(error instanceof AggregateError ? { errors: [...error.errors].map(failure) } : {}) };
}

try {
  const executablePath = await fs.realpath(path.resolve(input));
  outsideRepository(executablePath);
  assert.equal(process.platform, "win32", "DESKTOP_PERF_WINDOWS_REQUIRED");
  assert.equal(path.extname(executablePath).toLowerCase(), ".exe", "DESKTOP_PERF_EXE_REQUIRED");
  report.executablePath = executablePath;
  report.artifactBefore = await artifactHashes(executablePath);
  const webRequire = createRequire(new URL("../../web/package.json", import.meta.url));
  const { chromium } = webRequire("@playwright/test");
  const env = await isolatedEnvironment();
  const userData = path.join(root, "profile"), project = path.join(root, "project");
  await fs.mkdir(userData); await fs.mkdir(project);
  let clientId, workspaceId;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const run = { attempt, profile: attempt === 1 ? "fresh" : "reused", samples: { "runtime.info": [], "workspaces.list": [] }, stderr: "" };
    report.runs.push(run);
    const port = await freePort();
    const started = performance.now();
    application = spawn(executablePath, [
      `--user-data-dir=${userData}`,
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
      "--remote-allow-origins=*",
      "--disable-gpu",
    ], { env, cwd: root, windowsHide: true });
    child = application;
    observedPids.add(child.pid);
    child.stderr.setEncoding("utf8").on("data", chunk => { run.stderr = (run.stderr + chunk).slice(-65_536); });
    await waitForCdp(port);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 60_000 });
    page = await waitForDesktopPage(browser);
    page.setDefaultTimeout(30_000);
    // 与 dismissStartupOverlay 配合，避免未登录提示在关闭后自动重现。
    await page.evaluate(() => localStorage.setItem("codeflowai.desktop-login-prompt.dismissed", "1")).catch(() => {});
    run.firstWindowMs = performance.now() - started;
    await page.waitForFunction(async () => (await window.codeflowDesktop?.getState())?.status === "ready", undefined, { timeout: 60_000 });
    run.bridgeReadyMs = performance.now() - started;
    const runtime = await requestReady(page, "runtime.info");
    run.firstRuntimeInfoMs = performance.now() - started;
    if (attempt === 1) run.startupOverlay = await dismissStartupOverlay(page);
    await probeWorkspaceSwitcher(page);
    run.uiActionableMs = performance.now() - started;
    const currentId = runtime.response.body.client.clientId;
    assert.ok(typeof currentId === "string" && currentId.trim(), "DESKTOP_PERF_CLIENT_ID_REQUIRED");
    if (attempt === 1) clientId = currentId;
    else assert.equal(currentId, clientId, "DESKTOP_PERF_CLIENT_ID_CHANGED");
    run.clientId = currentId;
    const renderer = await page.evaluate(() => ({ href: location.href, requireType: typeof globalThis.require }));
    run.renderer = renderer;
    assert.ok(renderer.href.startsWith("codeflow://desktop/"), "DESKTOP_PERF_RENDERER_URL_INVALID");
    assert.equal(renderer.requireType, "undefined", "DESKTOP_PERF_NODE_INTEGRATION_ENABLED");
    const state = await bounded(page.evaluate(() => window.codeflowDesktop.getState()), 15_000, "DESKTOP_PERF_STATE_TIMEOUT");
    run.health = state.health;
    assert.equal(state.health.database, "ready");
    await request(page, "workspaces.list");
    if (attempt === 1) {
      // 未登录隔离机首次启动可能自动创建默认工作区；只要求性能基线工作区存在。
      const created = await request(page, "workspaces.upsert", { workspaceId: "performance-baseline", title: "性能基线", path: project });
      workspaceId = created.response.body.workspace.id;
    }
    for (let sample = 0; sample < 5; sample++) {
      const runtimeSample = await request(page, "runtime.info");
      assert.equal(runtimeSample.response.body.client.clientId, clientId);
      run.samples["runtime.info"].push(runtimeSample.milliseconds);
      const listSample = await request(page, "workspaces.list");
      const workspaces = listSample.response.body.workspaces;
      assert.ok(workspaces.some(item => item.id === workspaceId && item.path === project), JSON.stringify(workspaces));
      run.samples["workspaces.list"].push(listSample.milliseconds);
    }
    run.summary = Object.fromEntries(Object.entries(run.samples).map(([method, samples]) => [method, summarize(samples)]));
    const exitStarted = performance.now();
    let exitRequestError;
    try { await bounded(page.evaluate(() => { void window.codeflowDesktop.exit(); }), 5_000, "DESKTOP_PERF_EXIT_REQUEST_TIMEOUT"); }
    catch (error) { exitRequestError = error; }
    const exited = await waitChildExit(child, 40_000);
    if (!exited) throw exitRequestError ?? new Error("DESKTOP_PERF_EXIT_TIMEOUT");
    assert.equal(exited.code, 0, "DESKTOP_PERF_EXIT_FAILED");
    run.exitMs = performance.now() - exitStarted;
    run.exitCode = exited.code;
    run.observedPids = [...observedPids];
    try { await bounded(browser.close(), 5_000, "DESKTOP_PERF_BROWSER_CLOSE_TIMEOUT"); }
    catch (error) { if (!/close|closed|disconnect/iu.test(String(error?.message ?? error))) throw error; }
    application = undefined; browser = undefined; child = undefined; page = undefined;
    observedPids.clear();
  }
  report.summary = Object.fromEntries(["runtime.info", "workspaces.list"].map(method =>
    [method, summarize(report.runs.flatMap(run => run.samples[method]))]));
  report.artifactAfter = await artifactHashes(executablePath);
  assert.deepEqual(report.artifactAfter, report.artifactBefore, "DESKTOP_PERF_ARTIFACT_CHANGED");
  report.remainingPids = [];
  report.acceptance = assessPerformance(report.runs);
  assert.equal(report.acceptance.status, "passed", "DESKTOP_PERF_BUDGET_EXCEEDED");
  report.status = "measured";
} catch (error) {
  try { await cleanup(); }
  catch (cleanupError) { error = new AggregateError([error, cleanupError], "DESKTOP_PERF_MEASUREMENT_AND_CLEANUP_FAILED"); }
  report.status = "failed";
  report.failure = failure(error);
  process.exitCode = 1;
}
try { await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8"); }
catch (error) { throw new AggregateError([...(report.failure ? [new Error(JSON.stringify(report.failure))] : []), error], "DESKTOP_PERF_REPORT_WRITE_FAILED"); }
console[report.status === "measured" ? "log" : "error"](JSON.stringify({ code: `DESKTOP_PERF_${report.status.toUpperCase()}`,
  requestId: report.requestId, reportPath, acceptance: report.acceptance, ...(report.failure ? { failure: report.failure } : {}) }));
