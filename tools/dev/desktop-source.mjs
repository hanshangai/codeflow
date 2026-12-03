import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const webUrl = "http://localhost:39281";
let web = null;
let desktop = null;
let shuttingDown = false;

/** 统一在仓库根启动子进程；Windows 经 shell 解析 pnpm.cmd。 */
function run(args) {
  return spawn(pnpm, args, {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
    detached: process.platform !== "win32",
  });
}

function waitExit(child) {
  return new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
}

/** 结束整棵子进程树，避免退出后残留 Vite 或 Electron。 */
function terminate(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  terminate(desktop);
  terminate(web);
  process.exit(code);
}

/** 等待 Vite 就绪；期间 Web 进程提前退出时立即失败。 */
async function waitForWeb(timeoutMs = 120_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(webUrl, { method: "HEAD" });
      if (response.ok) return;
    } catch {
      // Vite 尚未监听，继续等待。
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("WEB_DEV_SERVER_TIMEOUT");
}

async function main() {
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  if (!fs.existsSync(path.join(root, "node_modules"))) {
    throw new Error("请先执行 pnpm install --frozen-lockfile");
  }
  const portBusy = await fetch(webUrl, { method: "HEAD" }).then(() => true).catch(() => false);
  if (portBusy) throw new Error("端口 39281 已被占用，请先停止现有 Web 开发服务");
  for (const args of [["--filter", "@codeflowai/shared", "build"], ["--filter", "@codeflowai/client", "build"]]) {
    const child = run(args);
    const result = await waitExit(child);
    if (result.code !== 0) throw new Error(`构建失败：pnpm ${args.join(" ")}`);
  }

  web = run(["dev:web"]);
  const webExit = waitExit(web);
  const ready = await Promise.race([waitForWeb().then(() => true), webExit.then(() => false)]);
  if (!ready) throw new Error("Web 开发服务已退出");

  desktop = run(["dev:desktop"]);
  const first = await Promise.race([
    webExit.then((result) => ({ source: "web", ...result })),
    waitExit(desktop).then((result) => ({ source: "desktop", ...result })),
  ]);
  terminate(desktop);
  terminate(web);
  process.exitCode = first.source === "desktop" ? (first.code ?? 1) : (first.code || 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  shutdown(1);
});
