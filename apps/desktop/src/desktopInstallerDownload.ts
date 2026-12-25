import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { assertDesktopStoragePath } from "./desktopStorageLocation.js";

export type DesktopInstallerDownloadInput = {
  /** 已配置的 Server origin，只允许 http(s)。 */
  serverOrigin: string;
  /** 当前进程架构，仅 arm64/x64 有登记安装包。 */
  arch: string;
  /** 保存安装包的目录，由宿主固定为系统下载目录。 */
  targetDir: string;
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  /** 下载完成后的打开动作；返回非空字符串表示系统拒绝。 */
  openPath: (filePath: string) => Promise<string>;
};

type InstallerPackage = {
  platform?: unknown;
  arch?: unknown;
  downloadPath?: unknown;
  sha256?: unknown;
  size?: unknown;
  version?: unknown;
};

export type CombinedDesktopInstaller = {
  releaseId: string; version: string; shellVersion: string; platform: "win32" | "darwin";
  arch: "x64" | "arm64"; fileName: string; size: number; sha256: string; archiveSha256: string;
};

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

type VerifiedInstallerIdentity = { dev: number; ino: number; size: number; mtimeMs: number; sha256: string };
/** 同一壳进程内已完整校验的文件身份；打开前复核命中时跳过整包重算。 */
const verifiedInstallerFiles = new Map<string, VerifiedInstallerIdentity>();
const VERIFIED_INSTALLER_CACHE_LIMIT = 8;

/** 只缓存摘要与文件身份，不延长文件句柄；超出上限按插入顺序淘汰。 */
function rememberVerifiedInstaller(file: string, installer: CombinedDesktopInstaller, stat: fs.Stats): void {
  verifiedInstallerFiles.set(path.resolve(file), { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, sha256: installer.sha256 });
  while (verifiedInstallerFiles.size > VERIFIED_INSTALLER_CACHE_LIMIT) {
    const oldest = verifiedInstallerFiles.keys().next().value;
    if (oldest === undefined) break;
    verifiedInstallerFiles.delete(oldest);
  }
}

/** 文件身份与最近一次完整校验一致才复用结果；替换、大小或修改时间变化都会强制重新计算摘要。 */
function matchesVerifiedInstaller(file: string, installer: CombinedDesktopInstaller, stat: fs.Stats): boolean {
  const cached = verifiedInstallerFiles.get(path.resolve(file));
  return Boolean(cached) && cached!.dev === stat.dev && cached!.ino === stat.ino
    && cached!.size === stat.size && cached!.mtimeMs === stat.mtimeMs && cached!.sha256 === installer.sha256;
}

/** 失败必须带可检索代码；调用方保留原错误对象。 */
function installerError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

/** 仅接受当前平台与架构的固定大小和摘要，文件名不得形成路径。 */
export function readCombinedDesktopInstaller(value: unknown, platform: string, arch: string): CombinedDesktopInstaller {
  const item = value as Partial<CombinedDesktopInstaller> | null;
  const ext = platform === "win32" ? ".exe" : ".dmg";
  if (!item || Object.keys(item).length !== 9 || item.platform !== platform || item.arch !== arch
    || !((platform === "win32" && arch === "x64") || (platform === "darwin" && (arch === "x64" || arch === "arm64")))
    || typeof item.releaseId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(item.releaseId)
    || typeof item.version !== "string" || typeof item.shellVersion !== "string"
    || typeof item.fileName !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(item.fileName) || !item.fileName.toLowerCase().endsWith(ext)
    || typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size <= 0
    || typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(item.sha256)
    || typeof item.archiveSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(item.archiveSha256)) {
    throw installerError("DESKTOP_COMBINED_INSTALLER_INVALID");
  }
  return item as CombinedDesktopInstaller;
}

/** 打开前检查本地文件的大小与摘要，拒绝符号链接；身份未变时复用本进程已完成的全量校验。 */
export async function verifyCombinedInstallerFile(file: string, installer: CombinedDesktopInstaller): Promise<void> {
  await assertDesktopStoragePath(file);
  const stat = await fsp.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== installer.size) {
    throw installerError("DESKTOP_INSTALLER_VERIFY_FAILED");
  }
  if (matchesVerifiedInstaller(file, installer, stat)) return;
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  await assertDesktopStoragePath(file);
  const current = await fsp.lstat(file);
  if (hash.digest("hex") !== installer.sha256 || current.dev !== stat.dev || current.ino !== stat.ino
    || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) throw installerError("DESKTOP_INSTALLER_VERIFY_FAILED");
  rememberVerifiedInstaller(file, installer, current);
}

/** 有效缓存直接复用；损坏缓存记录后替换，大小与摘要通过才返回安装路径。 */
export async function prepareCombinedInstaller(input: {
  installer: CombinedDesktopInstaller; dataDir: string; request: () => Promise<Response>;
  onInvalidCache: (error: unknown) => void;
  signal?: AbortSignal; onProgress?: (received: number, total: number) => void;
}): Promise<string> {
  const { installer, signal } = input;
  const parent = path.join(input.dataDir, "update-installers");
  const directory = path.join(parent, installer.sha256);
  for (const folder of [parent, directory]) {
    await assertDesktopStoragePath(folder);
    await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
    if (!(await fsp.lstat(folder)).isDirectory()) throw installerError("DESKTOP_INSTALLER_PATH_INVALID");
  }
  const file = path.join(directory, installer.platform === "win32" ? "CodeFlowAI-Update.exe" : "CodeFlowAI-Update.dmg");
  let exists = true;
  try { await fsp.lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; exists = false; }
  if (exists) {
    try { await verifyCombinedInstallerFile(file, installer); return file; }
    catch (error) {
      if ((error as { code?: string }).code !== "DESKTOP_INSTALLER_VERIFY_FAILED") throw error;
      signal?.throwIfAborted();
      try {
        input.onInvalidCache(error);
        await fsp.unlink(file);
      } catch (cause) { throw new AggregateError([error, cause], "DESKTOP_INSTALLER_CACHE_RECOVERY_FAILED", { cause: error }); }
    }
  }
  signal?.throwIfAborted();
  const temporary = `${file}.${crypto.randomUUID()}.part`;
  try {
    const response = await input.request();
    if (!response.ok || !response.body || response.headers.get("etag") !== `"${installer.sha256}"`) {
      await response.body?.cancel();
      throw installerError("DESKTOP_INSTALLER_DOWNLOAD_FAILED");
    }
    const hash = crypto.createHash("sha256");
    let size = 0;
    const progress = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > installer.size) { callback(installerError("DESKTOP_INSTALLER_VERIFY_FAILED")); return; }
        hash.update(chunk);
        input.onProgress?.(size, installer.size);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>), progress,
      fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 }), { signal });
    if (size !== installer.size || hash.digest("hex") !== installer.sha256) throw installerError("DESKTOP_INSTALLER_VERIFY_FAILED");
    signal?.throwIfAborted();
    await assertDesktopStoragePath(temporary);
    await fsp.rename(temporary, file);
    // 仅记录正常文件身份供打开前复核；异常身份留给后续完整校验处理，不引入新的失败路径。
    const finalStat = await fsp.lstat(file);
    if (finalStat.isFile() && !finalStat.isSymbolicLink() && finalStat.nlink === 1 && finalStat.size === installer.size) {
      rememberVerifiedInstaller(file, installer, finalStat);
    }
    return file;
  } catch (error) {
    try { await fsp.rm(temporary, { force: true }); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "DESKTOP_INSTALLER_CLEANUP_FAILED", { cause: error }); }
    throw error;
  }
}

/** 只接受服务端登记的当前芯片 macOS 安装包，并在完成后打开。 */
export async function downloadAndOpenMacInstaller(input: DesktopInstallerDownloadInput): Promise<{ filePath: string }> {
  const origin = new URL(input.serverOrigin);
  if (origin.protocol !== "http:" && origin.protocol !== "https:") throw installerError("DESKTOP_INSTALLER_ORIGIN_INVALID");
  if (input.arch !== "arm64" && input.arch !== "x64") throw installerError("DESKTOP_INSTALLER_ARCH_UNSUPPORTED");
  const listed = await input.fetchImpl(new URL("/api/public/desktop-download", origin).toString(), {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  if (!listed.ok) throw installerError("DESKTOP_INSTALLER_LIST_FAILED");
  const body = await listed.json().catch(() => null) as { ok?: unknown; packages?: unknown } | null;
  if (!body || body.ok !== true || !Array.isArray(body.packages)) throw installerError("DESKTOP_INSTALLER_LIST_INVALID");
  const target = (body.packages as InstallerPackage[]).find(item => item.platform === "darwin" && item.arch === input.arch);
  if (!target || typeof target.downloadPath !== "string" || !target.downloadPath) throw installerError("DESKTOP_INSTALLER_TARGET_MISSING");
  const fileUrl = new URL(target.downloadPath, origin);
  if (fileUrl.origin !== origin.origin) throw installerError("DESKTOP_INSTALLER_URL_INVALID");

  const download = await input.fetchImpl(fileUrl.toString(), { redirect: "error", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!download.ok || !download.body) throw installerError("DESKTOP_INSTALLER_DOWNLOAD_FAILED");
  const fileName = resolveInstallerFileName(download.headers.get("content-disposition"), target, input.arch);
  await fsp.mkdir(input.targetDir, { recursive: true });
  const filePath = path.join(input.targetDir, fileName);
  const tempPath = `${filePath}.part`;
  try {
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    const hasher = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(download.body as unknown as NodeReadableStream<Uint8Array>), hasher, fs.createWriteStream(tempPath));
    const expectedSize = typeof target.size === "number" ? target.size : null;
    const expectedSha = typeof target.sha256 === "string" ? target.sha256.toLowerCase() : null;
    if (expectedSize !== null && bytes !== expectedSize || expectedSha !== null && hash.digest("hex") !== expectedSha) {
      throw installerError("DESKTOP_INSTALLER_VERIFY_FAILED");
    }
    await fsp.rename(tempPath, filePath);
    const openError = await input.openPath(filePath);
    if (openError) throw installerError("DESKTOP_INSTALLER_OPEN_FAILED", `DESKTOP_INSTALLER_OPEN_FAILED: ${openError}`);
    return { filePath };
  } catch (error) {
    try {
      await fsp.rm(tempPath, { force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "DESKTOP_INSTALLER_CLEANUP_FAILED", { cause: error });
    }
    throw error;
  }
}

/** 拒绝的 ASCII 字符：引号、星号、斜杠、冒号、尖括号、问号、反斜杠、竖线。 */
const UNSAFE_FILE_NAME_CODES = new Set([34, 42, 47, 58, 60, 62, 63, 92, 124]);

/** 控制字符、双向/零宽格式字符和路径分隔符可能造成覆盖或视觉欺骗。 */
function isUnsafeFileNameChar(code: number): boolean {
  return code <= 0x1f || code >= 0x200b && code <= 0x200f || code >= 0x202a && code <= 0x202e
    || code >= 0x2060 && code <= 0x206f || code === 0xfeff || UNSAFE_FILE_NAME_CODES.has(code);
}

/** 优先沿用服务端文件名；拒绝路径分隔符、控制与双向格式字符，兜底生成 .dmg 名称。 */
function resolveInstallerFileName(disposition: string | null, target: InstallerPackage, arch: string): string {
  const match = disposition?.match(/filename\*?=(?:UTF-8''|")?([^";]+)/iu);
  let raw = match?.[1]?.replace(/"/gu, "") ?? "";
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // 非百分号编码的原始文件名保持原样，继续按安全字符过滤。
  }
  const base = [...path.basename(raw)].filter(char => !isUnsafeFileNameChar(char.codePointAt(0)!)).join("").trim().slice(0, 180);
  if (base.length > 4 && base.toLowerCase().endsWith(".dmg")) return base;
  const version = typeof target.version === "string" ? target.version.replace(/[^0-9A-Za-z._-]/gu, "") : "latest";
  return `CodeFlow-${version || "latest"}-${arch}.dmg`;
}
