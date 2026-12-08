import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createDesktopReleasePlan, readDesktopReleasePlan } from "./desktop-release-plan.mjs";
import { buildDesktopResources, currentDesktopPlatform, verifySharedResourceBaseline } from "./desktop-resources.mjs";
import { prepareResourcePublication, verifyResourcePublication } from "./desktop-publish.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const valueOptions = new Set(["--platforms", "--platform", "--key-id", "--expires-at", "--plan", "--private-key", "--trust",
  "--mode", "--output", "--publication-output", "--update-origin", "--artifacts", "--shared-dir", "--npm-package", "--client-archive",
  "--shared-targets", "--resource-dir", "--shared-bundle-dir", "--arch"]);
const flagOptions = new Set(["--test", "--prod", "--publish", "--allow-dirty", "--allow-unsigned-production"]);

/** 解析简单 CLI；未知项直接失败，避免静默忽略发布参数。 */
function parse(argv) {
  const [command, ...rest] = argv;
  const options = { command };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (valueOptions.has(arg)) {
      const value = rest[++index];
      if (value === undefined || value.startsWith("--")) throw new Error(`参数缺少值：${arg}`);
      options[arg.slice(2)] = value;
    } else if (flagOptions.has(arg)) options[arg.slice(2)] = true;
    else {
      const name = /^--[a-z][a-z0-9-]{0,63}(?:=|$)/iu.exec(arg)?.[0].replace(/=$/u, "") ?? "<value>";
      throw new Error(`未知参数：${name}`);
    }
  }
  return options;
}

function platformKey(value) {
  if (value === "win") return "win32/x64";
  if (value === "mac-arm64" || value === "mac") return "darwin/arm64";
  if (value === "mac-x64" || value === "mac-intel") return "darwin/x64";
  throw new Error(`不支持的平台：${value}`);
}

function resolveTarget(options) {
  if (options.test && options.prod) throw new Error("--test 与 --prod 不能同时使用");
  return options.prod ? "production" : "test";
}

/** 共享目标必须显式列出并保持合法；实际计划校验由资源构建入口完成。 */
function resolveSharedTargets(value) {
  if (value === undefined) return null;
  const targets = String(value).split(",").filter(Boolean);
  const canonical = ["win32/x64", "darwin/x64", "darwin/arm64"].filter(target => targets.includes(target));
  if (!targets.length || new Set(targets).size !== targets.length || targets.some(target => !canonical.includes(target))
    || JSON.stringify(targets) !== JSON.stringify(canonical)) throw new Error("DESKTOP_SHARED_TARGETS_INVALID");
  return targets;
}

async function planNew(options) {
  const environment = resolveTarget(options);
  const platforms = String(options.platforms ?? "win,mac-arm64,mac-x64").split(",").filter(Boolean).map(platformKey);
  if (!options["key-id"]) throw new Error("plan:new 需要 --key-id");
  // --allow-dirty 跳过干净工作区校验；计划仍绑定当前 HEAD，产物会携带未提交内容。
  const { file, plan } = await createDesktopReleasePlan({ root, platforms, keyId: options["key-id"], expiresAt: options["expires-at"], environment,
    allowDirty: Boolean(options["allow-dirty"]) });
  console.log(JSON.stringify({ code: "DESKTOP_PLAN_READY", file, plan }));
}

async function readPlan(options) {
  if (!options.plan) throw new Error("需要 --plan");
  return { file: path.resolve(options.plan), plan: await readDesktopReleasePlan({ root, file: path.resolve(options.plan), allowDirty: Boolean(options["allow-dirty"]) }) };
}

/** 资源与完整包共用计划；完整包显式传递精确壳号的唯一来源。 */
async function build(options) {
  const { plan, file } = await readPlan(options);
  if (!options["private-key"] || !options.trust) throw new Error("build 需要 --private-key 与 --trust");
  const target = currentDesktopPlatform(options.arch);
  if (options.platform && platformKey(options.platform) !== target.key) throw new Error(`构建机平台不匹配：${options.platform}`);
  const mode = options.mode ?? "resources";
  if (!["resources", "installer", "dmg"].includes(mode)) throw new Error(`不支持的 mode：${mode}`);
  if (mode === "installer" && target.platform !== "win32") throw new Error("installer 只能由 Windows 构建");
  if (mode === "dmg" && target.platform !== "darwin") throw new Error("dmg 只能由 macOS 构建");
  // 资源包携带本机 Client 运行时事实；交叉构建只能走 Windows 生成的共享资源，不能在本机重建。
  if (mode === "resources" && target.arch !== process.arch) throw new Error("DESKTOP_CROSS_BUILD_RESOURCES_UNSUPPORTED");
  if (mode !== "resources" && !options["update-origin"]) throw new Error("installer/dmg 模式需要 --update-origin");
  if (options["allow-unsigned-production"] && plan.environment !== "production") throw new Error("--allow-unsigned-production 仅用于生产计划");
  const sharedTargets = resolveSharedTargets(options["shared-targets"]);
  if (options["resource-dir"] && sharedTargets) throw new Error("--resource-dir 不能与 --shared-targets 同时使用");
  if (options["resource-dir"] && mode === "resources") throw new Error("--resource-dir 只用于 installer/dmg 模式");
  const outputDir = path.resolve(options.output ?? path.join(root, "release", "desktop", plan.version, sharedTargets ? "shared" : target.key.replace("/", "-")));
  let result;
  if (options["resource-dir"]) {
    const resourcesDir = path.resolve(options["resource-dir"]);
    await verifySharedResourceBaseline({ resourcesDir, plan, trustFile: path.resolve(options.trust), target });
    result = { target, resourcesDir };
  } else {
    result = await buildDesktopResources({ root, plan, outputDir, privateKeyFile: path.resolve(options["private-key"]),
      trustedReleaseKeysFile: path.resolve(options.trust), updateServerOrigin: options["update-origin"],
      npmPackageDir: options["npm-package"], clientArchive: options["client-archive"], sharedTargets,
      targetArch: target.arch });
  }
  const packagingArgs = [result.resourcesDir, "", "--require-baseline-proof", "--target", mode === "dmg" ? "dmg" : "nsis",
    ...(mode === "dmg" ? ["--arch", target.arch] : []),
    "--plan", file, "--environment", plan.environment, ...(options["allow-dirty"] ? ["--allow-dirty"] : []),
    ...(options["allow-unsigned-production"] ? ["--allow-unsigned-production"] : [])];
  if (mode === "installer") {
    const installerDir = path.join(outputDir, "installer");
    packagingArgs[1] = installerDir;
    runNode(path.join(root, "apps/desktop/scripts/package-local-win.mjs"), packagingArgs);
  } else if (mode === "dmg") {
    const dmgDir = path.join(outputDir, "dmg");
    packagingArgs[1] = dmgDir;
    runNode(path.join(root, "apps/desktop/scripts/package-local-mac.mjs"), packagingArgs);
  }
  if (options["shared-dir"]) {
    const sharedDir = path.resolve(options["shared-dir"]);
    await fs.mkdir(sharedDir, { recursive: true });
    await fs.cp(outputDir, path.join(sharedDir, sharedTargets ? "shared" : target.key.replace("/", "-")), { recursive: true, errorOnExist: true, force: false });
  }
  console.log(JSON.stringify({ code: "DESKTOP_BUILD_READY", mode, outputDir, plan: plan.version, target: target.key }));
}

function runNode(script, args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`DESKTOP_COMMAND_FAILED: ${path.basename(script)} exit=${result.status}`);
}

async function release(options) {
  await build(options);
  if (options.publish) {
    const publishOptions = { ...options, output: undefined };
    if (options["shared-dir"] && !options.artifacts) publishOptions.artifacts = options["shared-dir"];
    if (options["shared-targets"] && !publishOptions["shared-bundle-dir"]) {
      const { plan } = await readPlan(options);
      publishOptions["shared-bundle-dir"] = path.join(path.resolve(options.output ??
        path.join(root, "release", "desktop", plan.version, "shared")), "bundle");
    }
    await publish(publishOptions);
  }
}

/** 仅在本地汇总并复验发布材料；上传和登记由私有发布入口负责。 */
async function publish(options) {
  const { plan } = await readPlan(options);
  if (!options.trust) throw new Error("publish 需要 --trust");
  const artifactsRoot = path.resolve(options.artifacts ?? path.join(root, "release", "desktop", plan.version));
  const outputDir = path.resolve(options["publication-output"] ?? options.output ?? path.join(root, "release", "desktop-publication", plan.version));
  // 分步 publish 也必须识别共享目标，不能退回按平台目录读旧清单。
  const sharedTargets = resolveSharedTargets(options["shared-targets"]);
  if (sharedTargets && JSON.stringify(sharedTargets) !== JSON.stringify(plan.platformSet)) throw new Error("DESKTOP_SHARED_TARGETS_PLAN_MISMATCH");
  let sharedBundleDir = options["shared-bundle-dir"] ? path.resolve(options["shared-bundle-dir"])
    : sharedTargets ? path.join(root, "release", "desktop", plan.version, "shared", "bundle") : null;
  if (sharedTargets && !options["shared-bundle-dir"]) {
    // 分步 publish 必须从 --artifacts 推导共享 bundle，不能静默使用同版本旧目录。
    const candidates = [path.join(artifactsRoot, "shared", "bundle"), path.join(artifactsRoot, "bundle")];
    const existing = [];
    for (const candidate of candidates) {
      try { await fs.access(path.join(candidate, "manifest.json")); existing.push(candidate); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    if (existing.length !== 1) throw new Error(existing.length ? "DESKTOP_SHARED_BUNDLE_AMBIGUOUS" : "DESKTOP_SHARED_BUNDLE_MISSING");
    sharedBundleDir = existing[0];
  }
  const sharedResourcesDir = sharedBundleDir ? path.join(path.dirname(sharedBundleDir), "resources") : null;
  let result;
  try {
    await fs.access(outputDir);
    result = await verifyResourcePublication({ outputDir, trustFile: path.resolve(options.trust), plan });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    result = await prepareResourcePublication({ plan, artifactsRoot, outputDir, trustFile: path.resolve(options.trust),
      ...(sharedBundleDir ? { sharedBundleDir, sharedResourcesDir } : {}) });
  }
  console.log(JSON.stringify({ code: "DESKTOP_PUBLICATION_READY", outputDir, plan: plan.version, releaseId: result.publishInput.releaseId }));
}

const requestId = randomUUID();
let operation = "parse";
try {
  const options = parse(process.argv.slice(2));
  operation = ["plan:new", "build", "publish", "release"].includes(options.command) ? options.command : "unknown";
  if (options.command === "plan:new") await planNew(options);
  else if (options.command === "build") await build(options);
  else if (options.command === "publish") await publish(options);
  else if (options.command === "release") await release(options);
  else throw new Error("用法：desktop-release.mjs plan:new|build|publish|release ...");
} catch (error) {
  console.error(JSON.stringify({ code: "DESKTOP_RELEASE_FAILED", requestId, operation,
    rootCause: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined }));
  process.exitCode = 1;
}
