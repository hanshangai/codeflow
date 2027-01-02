import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";

import { logger } from "../logger.js";

/** DSH 固定 npm 包与精确版本；升级必须同步更新版本校验与安装探测。 */
export const DSH_NPM_PACKAGE = "@deepseek-ai/dsh";
export const DSH_PINNED_VERSION = "0.4.0-rc.2";
/** 独立 Node 运行时固定版本，满足 DSH engines 的 ^24.22.3 || >=26.13.1。 */
export const DSH_PINNED_NODE_VERSION = "24.24.0";
/** 磁盘预检：独立 Node 与 dsh 依赖安装约需 1.1GB 临时与最终空间。 */
export const DSH_RUNTIME_ESTIMATED_BYTES = 1_100_000_000;
const DSH_RUNTIME_OUTPUT_LIMIT = 16_384;
const SEMVER_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export const DSH_RUNTIME_ENTRY_INVALID = "DSH_RUNTIME_ENTRY_INVALID";
export const DSH_RUNTIME_NOT_INSTALLED = "DSH_RUNTIME_NOT_INSTALLED";
export const DSH_RUNTIME_CONFIG_INVALID = "DSH_RUNTIME_CONFIG_INVALID";
export const DSH_RUNTIME_INSTALL_FAILED = "DSH_RUNTIME_INSTALL_FAILED";
export const DSH_RUNTIME_UNSUPPORTED_PLATFORM = "DSH_RUNTIME_UNSUPPORTED_PLATFORM";
export const DSH_RUNTIME_DISK_INSUFFICIENT = "DSH_RUNTIME_DISK_INSUFFICIENT";
export const DSH_RUNTIME_DISK_CHECK_UNAVAILABLE = "DSH_RUNTIME_DISK_CHECK_UNAVAILABLE";
export const DSH_RUNTIME_PREVIOUS_CLEANUP_FAILED = "DSH_RUNTIME_PREVIOUS_CLEANUP_FAILED";
export const DSH_RUNTIME_STAGING_CLEANUP_FAILED = "DSH_RUNTIME_STAGING_CLEANUP_FAILED";

/** `<engineRoot>/runtime.json` 的严格记录；路径相对 DSH 运行时目录。 */
export type DshRuntimeEntry = {
  schemaVersion: 1;
  engine: "dsh";
  npmPackage: typeof DSH_NPM_PACKAGE;
  dshVersion: string;
  nodeVersion: string;
  nodeBinPath: string;
  dshBinPath: string;
  installedAt: string;
  verifiedAt: string;
};

const DSH_RUNTIME_ENTRY_KEYS = [
  "schemaVersion",
  "engine",
  "npmPackage",
  "dshVersion",
  "nodeVersion",
  "nodeBinPath",
  "dshBinPath",
  "installedAt",
  "verifiedAt",
] as const;

/** 统一构造带稳定 code 的 DSH 运行时错误。 */
function codedError(code: string, message: string, cause?: unknown): Error {
  return Object.assign(new Error(`${code}: ${message}`, cause === undefined ? undefined : { cause }), { code });
}

/** DSH 私有运行时引擎根目录，仅此入口拼接运行时路径。 */
export function dshEngineRoot(runtimeRoot: string): string {
  return path.join(path.resolve(runtimeRoot), "dsh");
}

/** 判断平台与架构是否提供官方独立 Node 发行包。 */
export type DshNodeDistribution = {
  archiveName: string;
  archiveKind: "zip" | "tar.gz";
  /** 解压目录内 Node 可执行文件相对路径。 */
  nodeBinInArchive: string;
};

/** 返回目标平台独立 Node 发行包信息；不支持时显式失败。 */
export function resolveDshNodeDistribution(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  nodeVersion: string = DSH_PINNED_NODE_VERSION,
): DshNodeDistribution {
  if (!SEMVER_PATTERN.test(nodeVersion)) {
    throw codedError(DSH_RUNTIME_CONFIG_INVALID, `DSH Node 版本必须是精确 semver：${nodeVersion}`);
  }
  if (platform !== "win32" && platform !== "darwin" && platform !== "linux") {
    throw codedError(DSH_RUNTIME_UNSUPPORTED_PLATFORM, `不支持在 ${platform} 安装 DSH 运行时`);
  }
  if (arch !== "x64" && arch !== "arm64") {
    throw codedError(DSH_RUNTIME_UNSUPPORTED_PLATFORM, `不支持在 ${platform}-${arch} 安装 DSH 运行时`);
  }
  const platformName = platform === "win32" ? "win" : platform;
  const base = `node-v${nodeVersion}-${platformName}-${arch}`;
  if (platform === "win32") {
    return { archiveName: `${base}.zip`, archiveKind: "zip", nodeBinInArchive: path.posix.join(base, "node.exe") };
  }
  return { archiveName: `${base}.tar.gz`, archiveKind: "tar.gz", nodeBinInArchive: path.posix.join(base, "bin", "node") };
}

/** 解析 Node 官方 SHASUMS256.txt；重复或非法行视为下载源内容不可信。 */
export function parseShasums256(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of String(text ?? "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{64}) {2}(.+)$/u.exec(line);
    if (!match) throw codedError(DSH_RUNTIME_INSTALL_FAILED, `SHASUMS256.txt 存在非法行：${line.slice(0, 120)}`);
    const fileName = match[2]!.trim();
    if (result[fileName]) throw codedError(DSH_RUNTIME_INSTALL_FAILED, `SHASUMS256.txt 存在重复条目：${fileName}`);
    result[fileName] = match[1]!;
  }
  return result;
}

/** 规范化 DSH 管理的隔离 DSH_HOME，避免用户 ~/.dsh 凭据覆盖注入的环境变量。 */
export function resolveDshHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(env.CODEFLOWAI_DSH_HOME ?? "").trim();
  if (explicit) return path.resolve(explicit);
  const configPath = String(env.CODEFLOWAI_CLIENT_CONFIG_PATH ?? "").trim();
  if (configPath) return path.join(path.dirname(path.resolve(configPath)), "dsh-home");
  return path.join(os.homedir(), ".codeflowai", "dsh-home");
}

function readStrictRecord(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, `${label} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, `${label} must be a plain object`);
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.some((key) => typeof key !== "string")) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, `${label} must not contain symbol keys`);
  }
  const names = ownKeys as string[];
  if (names.length !== keys.length || keys.some((key) => !names.includes(key))) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, `${label} has unexpected or missing keys`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (descriptor === undefined || !("value" in descriptor)) {
      throw codedError(DSH_RUNTIME_ENTRY_INVALID, `${label}.${key} must be a data property`);
    }
    result[key] = descriptor.value;
  }
  return result;
}

function parseCanonicalTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, `${label} must be a canonical ISO timestamp`);
  }
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp) || new Date(timestamp).toISOString() !== value) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, `${label} must be a canonical ISO timestamp`);
  }
  return value;
}

/** binPath 必须是运行时目录内的相对路径。 */
function parseRelativeRuntimePath(value: unknown, label: string, engineRoot: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, `${label} must be a non-empty relative path`);
  }
  if (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, `${label} must be a relative path`);
  }
  const resolved = path.resolve(engineRoot, value);
  const relative = path.relative(engineRoot, resolved);
  if (relative.length === 0 || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, `${label} must stay inside the dsh runtime directory`);
  }
  return value;
}

/** 严格解析运行时记录：字段、包名、精确版本与相对路径全部校验。 */
export function parseDshRuntimeEntry(value: unknown): DshRuntimeEntry {
  const record = readStrictRecord(value, DSH_RUNTIME_ENTRY_KEYS, "dsh runtime entry");
  if (record.schemaVersion !== 1) throw codedError(DSH_RUNTIME_ENTRY_INVALID, "schemaVersion must be 1");
  if (record.engine !== "dsh") throw codedError(DSH_RUNTIME_ENTRY_INVALID, "engine must be dsh");
  if (record.npmPackage !== DSH_NPM_PACKAGE) throw codedError(DSH_RUNTIME_ENTRY_INVALID, "npmPackage is not the expected package");
  if (typeof record.dshVersion !== "string" || !SEMVER_PATTERN.test(record.dshVersion)) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, "dshVersion must be an exact semver version");
  }
  if (typeof record.nodeVersion !== "string" || !SEMVER_PATTERN.test(record.nodeVersion)) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, "nodeVersion must be an exact semver version");
  }
  const engineRoot = dshEngineRoot("/");
  return {
    schemaVersion: 1,
    engine: "dsh",
    npmPackage: DSH_NPM_PACKAGE,
    dshVersion: record.dshVersion,
    nodeVersion: record.nodeVersion,
    nodeBinPath: parseRelativeRuntimePath(record.nodeBinPath, "nodeBinPath", engineRoot),
    dshBinPath: parseRelativeRuntimePath(record.dshBinPath, "dshBinPath", engineRoot),
    installedAt: parseCanonicalTimestamp(record.installedAt, "installedAt"),
    verifiedAt: parseCanonicalTimestamp(record.verifiedAt, "verifiedAt"),
  };
}

/** 读取 `<root>/dsh/runtime.json`；不存在返回 null，非法内容显式抛错。 */
export function readDshRuntimeEntry(runtimeRoot: string): DshRuntimeEntry | null {
  const engineRoot = dshEngineRoot(runtimeRoot);
  const filePath = path.join(engineRoot, "runtime.json");
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(UTF8_DECODER.decode(buffer));
  } catch (error) {
    throw codedError(DSH_RUNTIME_ENTRY_INVALID, "runtime.json is not valid UTF-8 JSON", error);
  }
  return parseDshRuntimeEntry(raw);
}

export type ResolvedDshCli = {
  command: string;
  argsPrefix: string[];
  label: string;
};

/**
 * DSH 私有运行时根目录：打包态使用宿主注入的 CODEFLOWAI_CLI_RUNTIME_ROOT；
 * 开发态未注入时落到 Client 数据目录（或默认配置目录）下的 cli-runtime。
 */
export function resolveDshRuntimeRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(env.CODEFLOWAI_CLI_RUNTIME_ROOT ?? "").trim();
  if (explicit) return path.resolve(explicit);
  const configPath = String(env.CODEFLOWAI_CLIENT_CONFIG_PATH ?? "").trim();
  if (configPath) return path.join(path.dirname(path.resolve(configPath)), "cli-runtime");
  return path.join(os.homedir(), ".codeflowai", "cli-runtime");
}

/** 在 PATH 与 npm 前缀目录中定位 npm-cli.js，用于开发态未注入私有 npm 时的回退。 */
export function resolveFallbackNpmCliPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const dirs = [...new Set([
    ...String(env.PATH ?? env.Path ?? "").split(path.delimiter),
    String(env.npm_config_prefix ?? "").trim(),
    String(env.NPM_CONFIG_PREFIX ?? "").trim(),
    platform === "win32" && env.APPDATA ? path.join(env.APPDATA, "npm") : "",
  ].map((dir) => String(dir ?? "").trim()).filter(Boolean))];
  const names = platform === "win32" ? ["npm.cmd", "npm"] : ["npm"];
  for (const dir of dirs) {
    for (const name of names) {
      const shim = path.join(dir, name);
      const stat = fs.statSync(shim, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      if (platform !== "win32") {
        try {
          const real = fs.realpathSync(shim);
          if (real.toLowerCase().endsWith(".js")) return real;
        } catch {
          // 符号链接解析失败时继续检查安装前缀候选。
        }
        const prefixCandidate = path.resolve(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
        if (fs.statSync(prefixCandidate, { throwIfNoEntry: false })?.isFile()) return prefixCandidate;
      }
      const npmCli = path.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
      if (fs.statSync(npmCli, { throwIfNoEntry: false })?.isFile()) return npmCli;
    }
  }
  return null;
}

/**
 * 解析 DSH 启动命令：只接受应用私有运行时（独立 Node + @deepseek-ai/dsh），
 * 未安装或 runtime.json 非法时显式失败，不回退系统 PATH。
 */
export function resolveDshCli(env: NodeJS.ProcessEnv = process.env): ResolvedDshCli {
  const runtimeRoot = resolveDshRuntimeRoot(env);
  const entry = readDshRuntimeEntry(runtimeRoot);
  if (!entry) {
    throw codedError(DSH_RUNTIME_NOT_INSTALLED, "DSH CLI 未安装，请在新建会话窗口或设置中安装 DSH 引擎");
  }
  const engineRoot = dshEngineRoot(runtimeRoot);
  return {
    command: path.resolve(engineRoot, entry.nodeBinPath),
    argsPrefix: [path.resolve(engineRoot, entry.dshBinPath)],
    label: "dsh (private)",
  };
}

export type DshInstallAttemptSource = {
  source: string;
  env: NodeJS.ProcessEnv;
};

export type DshRuntimeInstallRunResult = {
  ok: boolean;
  stdout: string;
  error: string | null;
};

export type DshRuntimeInstallRun = (opts: {
  command: string;
  args: string[];
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
}) => Promise<DshRuntimeInstallRunResult>;

export type DshRuntimeInstallOptions = {
  runtimeRoot: string;
  npmCliPath: string;
  attempts: readonly DshInstallAttemptSource[];
  runCli: DshRuntimeInstallRun;
  execPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => Date;
  diskFreeBytes?: (dir: string) => Promise<number>;
};

export type DshRuntimeInstallResult = {
  success: boolean;
  installedVersion: string | null;
  output: string;
  error: string | null;
};

/** 限制累计安装输出，避免失败原因绕过输出上限。 */
function boundInstallOutput(value: string): string {
  const text = String(value ?? "");
  return text.length > DSH_RUNTIME_OUTPUT_LIMIT ? text.slice(-DSH_RUNTIME_OUTPUT_LIMIT) : text;
}

/** Node 发行包下载根地址；npmmirror 安装源使用国内镜像。 */
function nodeDistributionBaseUrl(source: string, nodeVersion: string): string {
  return source === "npmmirror"
    ? `https://npmmirror.com/mirrors/node/v${nodeVersion}`
    : `https://nodejs.org/dist/v${nodeVersion}`;
}

async function fileSha256(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });
  return hash.digest("hex");
}

async function resolveDefaultDiskFreeBytes(dir: string): Promise<number> {
  if (typeof fsp.statfs !== "function") {
    throw codedError(DSH_RUNTIME_DISK_CHECK_UNAVAILABLE, "当前运行时无法读取磁盘可用空间");
  }
  const stats = await fsp.statfs(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

/** 严格按行比对输出中的版本号，避免把发布说明误当版本。 */
function outputContainsVersion(output: string, version: string): boolean {
  return output.split(/\r?\n/u).some((line) => line.trim() === version || line.trim() === `v${version}`);
}

/** 解压 Node 发行包：Windows 使用 PowerShell Expand-Archive，其余平台使用系统 tar。 */
async function extractNodeArchive(input: {
  archiveKind: "zip" | "tar.gz";
  archivePath: string;
  targetDir: string;
  runCli: DshRuntimeInstallRun;
  env: NodeJS.ProcessEnv;
}): Promise<string | null> {
  const result = input.archiveKind === "zip"
    ? await input.runCli({
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `Expand-Archive -LiteralPath '${input.archivePath.replace(/'/gu, "''")}' -DestinationPath '${input.targetDir.replace(/'/gu, "''")}' -Force`,
        ],
        timeoutMs: 5 * 60_000,
        env: input.env,
        shell: false,
      })
    : await input.runCli({
        command: "tar",
        args: ["-xzf", input.archivePath, "-C", input.targetDir],
        timeoutMs: 5 * 60_000,
        env: input.env,
        shell: false,
      });
  return result.ok ? null : (result.error ?? "解压独立 Node 发行包失败");
}

/**
 * 安装 DSH 私有运行时：下载独立 Node 并校验 SHA256，npm 安装固定版本 @deepseek-ai/dsh，
 * 探测版本后原子替换 `<root>/dsh`。任何一步失败都返回失败结果并保留原运行时。
 */
export async function installDshRuntime(input: DshRuntimeInstallOptions): Promise<DshRuntimeInstallResult> {
  const platform = input.platform ?? process.platform;
  const arch = input.arch ?? process.arch;
  const execPath = input.execPath ?? process.execPath;
  const now = input.now ?? (() => new Date());
  const outputParts: string[] = [];
  const output = () => boundInstallOutput(outputParts.filter(Boolean).join("\n"));
  const failure = (error: string): DshRuntimeInstallResult => ({ success: false, installedVersion: null, output: output(), error });
  let staging: string | null = null;
  let previous: string | null = null;
  try {
    if (!path.isAbsolute(input.runtimeRoot) || !path.isAbsolute(input.npmCliPath)) {
      return failure(`${DSH_RUNTIME_CONFIG_INVALID}: 私有 CLI 运行时路径必须是绝对路径`);
    }
    if (!input.attempts.length) return failure(`${DSH_RUNTIME_INSTALL_FAILED}: 缺少可用安装源`);
    const distribution = resolveDshNodeDistribution(platform, arch);
    const engineRoot = dshEngineRoot(input.runtimeRoot);
    await fsp.mkdir(path.resolve(input.runtimeRoot), { recursive: true });

    let freeBytes: number;
    try {
      freeBytes = await (input.diskFreeBytes ?? resolveDefaultDiskFreeBytes)(path.resolve(input.runtimeRoot));
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    if (freeBytes < DSH_RUNTIME_ESTIMATED_BYTES) {
      return failure(`${DSH_RUNTIME_DISK_INSUFFICIENT}: 可用空间 ${freeBytes} 字节，低于所需的 ${DSH_RUNTIME_ESTIMATED_BYTES} 字节`);
    }

    staging = path.join(path.resolve(input.runtimeRoot), `.dsh-staging-${crypto.randomUUID()}`);
    const attemptErrors: string[] = [];
    let ready = false;
    for (const attempt of input.attempts) {
      await fsp.rm(staging, { recursive: true, force: true });
      await fsp.mkdir(staging, { recursive: false });
      const baseUrl = nodeDistributionBaseUrl(attempt.source, DSH_PINNED_NODE_VERSION);
      const downloadEnv = attempt.env;
      const shasumsPath = path.join(staging, "SHASUMS256.txt");
      const shasums = await input.runCli({
        command: "curl",
        args: ["-fsSL", "--connect-timeout", "20", "--max-time", "120", "-o", shasumsPath, `${baseUrl}/SHASUMS256.txt`],
        timeoutMs: 130_000,
        env: downloadEnv,
        shell: false,
      });
      if (!shasums.ok) {
        attemptErrors.push(`${attempt.source}: 下载 SHASUMS256.txt 失败：${shasums.error ?? "未知错误"}`);
        continue;
      }
      let expectedSha: string | undefined;
      try {
        expectedSha = parseShasums256(await fsp.readFile(shasumsPath, "utf8"))[distribution.archiveName];
      } catch (error) {
        attemptErrors.push(`${attempt.source}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!expectedSha) {
        attemptErrors.push(`${attempt.source}: SHASUMS256.txt 缺少 ${distribution.archiveName}`);
        continue;
      }
      const archivePath = path.join(staging, distribution.archiveName);
      const download = await input.runCli({
        command: "curl",
        args: ["-fsSL", "--connect-timeout", "20", "--max-time", "600", "-o", archivePath, `${baseUrl}/${distribution.archiveName}`],
        timeoutMs: 610_000,
        env: downloadEnv,
        shell: false,
      });
      if (!download.ok) {
        attemptErrors.push(`${attempt.source}: 下载独立 Node 失败：${download.error ?? "未知错误"}`);
        continue;
      }
      const actualSha = await fileSha256(archivePath);
      if (actualSha !== expectedSha) {
        attemptErrors.push(`${attempt.source}: 独立 Node 校验失败（期望 ${expectedSha}，实际 ${actualSha}）`);
        continue;
      }
      const nodeDir = path.join(staging, "node");
      await fsp.mkdir(nodeDir, { recursive: true });
      const extractError = await extractNodeArchive({
        archiveKind: distribution.archiveKind,
        archivePath,
        targetDir: nodeDir,
        runCli: input.runCli,
        env: downloadEnv,
      });
      if (extractError) {
        attemptErrors.push(`${attempt.source}: ${extractError}`);
        continue;
      }
      const nodeBinRel = path.posix.join("node", distribution.nodeBinInArchive);
      const nodeBin = path.join(staging, ...nodeBinRel.split("/"));
      const nodeStat = await fsp.stat(nodeBin).catch(() => null);
      if (!nodeStat?.isFile()) {
        attemptErrors.push(`${attempt.source}: 解压后缺少 Node 可执行文件 ${nodeBinRel}`);
        continue;
      }
      if (platform !== "win32") await fsp.chmod(nodeBin, 0o755);
      const nodeVersionResult = await input.runCli({ command: nodeBin, args: ["--version"], timeoutMs: 15_000, env: downloadEnv, shell: false });
      if (!nodeVersionResult.ok || !outputContainsVersion(nodeVersionResult.stdout, DSH_PINNED_NODE_VERSION)) {
        attemptErrors.push(`${attempt.source}: 独立 Node 版本校验失败：${nodeVersionResult.error ?? nodeVersionResult.stdout}`);
        continue;
      }

      const dshDir = path.join(staging, "dsh");
      await fsp.mkdir(dshDir, { recursive: true });
      await fsp.writeFile(path.join(dshDir, "package.json"), `${JSON.stringify({
        name: "codeflow-dsh-runtime",
        private: true,
        dependencies: { [DSH_NPM_PACKAGE]: DSH_PINNED_VERSION },
      }, null, 2)}\n`, "utf8");
      const npmResult = await input.runCli({
        command: execPath,
        args: [input.npmCliPath, "install", "--prefix", dshDir, "--ignore-scripts", "--include=optional", "--no-audit", "--no-fund"],
        timeoutMs: 15 * 60_000,
        env: { ...attempt.env, ELECTRON_RUN_AS_NODE: "1", npm_config_engine_strict: "false" },
        shell: false,
      });
      if (npmResult.stdout) outputParts.push(npmResult.stdout);
      if (!npmResult.ok) {
        attemptErrors.push(`${attempt.source}: npm 安装 @deepseek-ai/dsh 失败：${npmResult.error ?? "未知错误"}`);
        continue;
      }
      const dshBinRel = path.posix.join("dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
      const dshBin = path.join(staging, ...dshBinRel.split("/"));
      const installedPackagePath = path.join(dshDir, "node_modules", "@deepseek-ai", "dsh", "package.json");
      let installedRaw: unknown;
      try {
        installedRaw = JSON.parse(await fsp.readFile(installedPackagePath, "utf8"));
      } catch (error) {
        attemptErrors.push(`${attempt.source}: 读取已安装 dsh 版本失败：${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if ((installedRaw as { version?: unknown } | null)?.version !== DSH_PINNED_VERSION) {
        attemptErrors.push(`${attempt.source}: 已安装 dsh 版本与固定版本不一致`);
        continue;
      }
      const dshVersionResult = await input.runCli({ command: nodeBin, args: [dshBin, "--version"], timeoutMs: 60_000, env: downloadEnv, shell: false });
      if (!dshVersionResult.ok || !outputContainsVersion(dshVersionResult.stdout, DSH_PINNED_VERSION)) {
        attemptErrors.push(`${attempt.source}: dsh 版本探测失败：${dshVersionResult.error ?? dshVersionResult.stdout}`);
        continue;
      }
      const timestamp = now().toISOString();
      const entry: DshRuntimeEntry = {
        schemaVersion: 1,
        engine: "dsh",
        npmPackage: DSH_NPM_PACKAGE,
        dshVersion: DSH_PINNED_VERSION,
        nodeVersion: DSH_PINNED_NODE_VERSION,
        nodeBinPath: nodeBinRel,
        dshBinPath: dshBinRel,
        installedAt: timestamp,
        verifiedAt: timestamp,
      };
      parseDshRuntimeEntry(entry);
      await fsp.writeFile(path.join(staging, "runtime.json"), `${JSON.stringify(entry, null, 2)}\n`, "utf8");
      ready = true;
      break;
    }
    if (!ready) {
      return failure(`${DSH_RUNTIME_INSTALL_FAILED}: ${attemptErrors.join("；") || "安装失败"}`);
    }
    const existing = await fsp.stat(engineRoot).then(() => true, (error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    });
    if (existing) {
      previous = path.join(path.resolve(input.runtimeRoot), `.dsh-previous-${crypto.randomUUID()}`);
      await fsp.rename(engineRoot, previous);
    }
    try {
      await fsp.rename(staging, engineRoot);
    } catch (renameError) {
      // 新运行时切换失败时恢复旧运行时，避免安装失败留下不可用目录。
      if (previous) {
        const restoreSource = previous;
        previous = null;
        await fsp.rename(restoreSource, engineRoot).catch((restoreError: unknown) => {
          logger.error("dsh-runtime", "dsh runtime restore after failed swap failed", {
            code: DSH_RUNTIME_INSTALL_FAILED,
            restoreSource,
            rootCause: restoreError instanceof Error ? restoreError.message : String(restoreError),
          });
        });
      }
      throw renameError;
    }
    staging = null;
    if (previous) {
      const previousDir = previous;
      previous = null;
      await fsp.rm(previousDir, { recursive: true, force: true }).catch((cleanupError: unknown) => {
        // 旧运行时已不再使用，清理失败只记录，不回滚已完成的新运行时切换。
        logger.warn("dsh-runtime", "previous dsh runtime cleanup failed", {
          code: DSH_RUNTIME_PREVIOUS_CLEANUP_FAILED,
          previousDir,
          rootCause: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      });
    }
    return { success: true, installedVersion: DSH_PINNED_VERSION, output: output(), error: null };
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error));
  } finally {
    if (staging) {
      const stagingDir = staging;
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch((cleanupError: unknown) => {
        // 安装失败后的临时目录清理失败只记录，不覆盖原始失败原因。
        logger.warn("dsh-runtime", "dsh staging cleanup failed", {
          code: DSH_RUNTIME_STAGING_CLEANUP_FAILED,
          stagingDir,
          rootCause: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      });
    }
  }
}
