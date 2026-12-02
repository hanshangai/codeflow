import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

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

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

/** 失败必须带可检索代码；调用方保留原错误对象。 */
function installerError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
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
