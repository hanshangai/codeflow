import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as tar from "tar";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 16;

/** 仅导出固定诊断文件；不存在跳过，符号链接或超大文件显式失败。 */
export async function exportDesktopDiagnosticBundle(input: {
  dataDir: string; shellVersion: string | null; now?: () => number; maxBytesPerFile?: number;
}): Promise<{ fileName: string; directory: string }> {
  const dataDir = path.resolve(input.dataDir), logsDir = path.join(dataDir, "logs");
  const maxBytes = input.maxBytesPerFile ?? MAX_FILE_BYTES;
  const staging = await fsp.mkdtemp(path.join(os.tmpdir(), "codeflow-diag-"));
  const outputDir = path.join(dataDir, "diagnostics");
  try {
    const sources = await collectSources(dataDir, logsDir);
    if (sources.length === 0) throw Object.assign(new Error("DESKTOP_DIAGNOSTIC_BUNDLE_EMPTY"), { code: "DESKTOP_DIAGNOSTIC_BUNDLE_EMPTY" });
    if (sources.length > MAX_FILES) throw Object.assign(new Error("DESKTOP_DIAGNOSTIC_BUNDLE_TOO_MANY_FILES"), { code: "DESKTOP_DIAGNOSTIC_BUNDLE_TOO_MANY_FILES" });
    const copied: string[] = [];
    for (const source of sources) {
      const target = path.join(staging, source.name);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await copyTail(source.file, target, maxBytes);
      copied.push(source.name);
    }
    const metadata = {
      schemaVersion: 1, exportedAt: new Date(input.now?.() ?? Date.now()).toISOString(), shellVersion: input.shellVersion,
      platform: process.platform, arch: process.arch, files: copied,
    };
    await fsp.writeFile(path.join(staging, "metadata.json"), `${JSON.stringify(metadata, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await fsp.mkdir(outputDir, { recursive: true, mode: 0o700 });
    const stamp = metadata.exportedAt.replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
    const fileName = `codeflow-diagnostics-${stamp}.tar.gz`;
    const finalPath = path.join(outputDir, fileName), tempPath = `${finalPath}.${crypto.randomUUID()}.tmp`;
    try {
      await tar.c({ gzip: true, cwd: staging, file: tempPath, portable: true }, [...copied, "metadata.json"]);
      await fsp.rename(tempPath, finalPath);
    } catch (error) {
      try { await fsp.rm(tempPath, { force: true }); }
      catch (cleanupError) {
        throw Object.assign(new Error("DESKTOP_DIAGNOSTIC_BUNDLE_WRITE_FAILED", { cause: new AggregateError([error, cleanupError], "DESKTOP_DIAGNOSTIC_BUNDLE_CLEANUP_FAILED") }),
          { code: "DESKTOP_DIAGNOSTIC_BUNDLE_WRITE_FAILED" });
      }
      throw Object.assign(new Error("DESKTOP_DIAGNOSTIC_BUNDLE_WRITE_FAILED", { cause: error }), { code: "DESKTOP_DIAGNOSTIC_BUNDLE_WRITE_FAILED" });
    }
    return { fileName, directory: outputDir };
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
}

/** 固定文件白名单与日志目录中的 Client 当前/最近轮转日志；避免导出任意路径。 */
async function collectSources(dataDir: string, logsDir: string): Promise<Array<{ file: string; name: string }>> {
  const candidates: Array<{ file: string; name: string }> = [
    { file: path.join(logsDir, "desktop-errors.jsonl"), name: "logs/desktop-errors.jsonl" },
    { file: path.join(logsDir, "desktop-runtime-errors.jsonl"), name: "logs/desktop-runtime-errors.jsonl" },
    { file: path.join(logsDir, "client-fatal.json"), name: "logs/client-fatal.json" },
    { file: path.join(logsDir, "client-stderr.log"), name: "logs/client-stderr.log" },
    { file: path.join(dataDir, "errors.jsonl"), name: "update-errors.jsonl" },
    { file: path.join(dataDir, "crash-reports.jsonl"), name: "crash-reports.jsonl" },
    { file: path.join(dataDir, "crash-session.json"), name: "crash-session.json" },
  ];
  try {
    const entries = await fsp.readdir(logsDir, { withFileTypes: true });
    const clientLogs = await Promise.all(entries
      .filter(entry => entry.isFile() && /^client(?:-\d{8}(?:\.\d+)?)?\.log(?:\.\d+)?$/u.test(entry.name))
      .map(async entry => {
        const file = path.join(logsDir, entry.name);
        const stat = await fsp.lstat(file);
        if (!stat.isFile()) return null;
        return { file, name: `logs/${entry.name}`, mtime: stat.mtimeMs };
      }));
    const latest = clientLogs.filter((item): item is { file: string; name: string; mtime: number } => item !== null)
      .sort((left, right) => right.mtime - left.mtime).slice(0, 3);
    for (const item of latest) candidates.push({ file: item.file, name: item.name });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
  }
  const existing: Array<{ file: string; name: string }> = [];
  for (const candidate of candidates) {
    let stat: fs.Stats;
    try { stat = await fsp.lstat(candidate.file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") continue;
      throw error;
    }
    if (!stat.isFile()) throw Object.assign(new Error("DESKTOP_DIAGNOSTIC_BUNDLE_SOURCE_INVALID"), { code: "DESKTOP_DIAGNOSTIC_BUNDLE_SOURCE_INVALID" });
    existing.push(candidate);
  }
  return existing;
}

/** 只复制文件尾部窗口；窗口从行中开始时跳至下一行，避免截断 JSONL。 */
async function copyTail(source: string, target: string, maxBytes: number): Promise<void> {
  const stat = await fsp.stat(source);
  let bytes: Buffer;
  if (stat.size <= maxBytes) bytes = await fsp.readFile(source);
  else {
    const handle = await fsp.open(source, "r");
    try {
      bytes = Buffer.alloc(maxBytes);
      await handle.read(bytes, 0, maxBytes, stat.size - maxBytes);
    } finally { await handle.close(); }
    const newline = bytes.indexOf(0x0a);
    if (newline >= 0) bytes = bytes.subarray(newline + 1);
  }
  await fsp.writeFile(target, bytes, { mode: 0o600 });
}
