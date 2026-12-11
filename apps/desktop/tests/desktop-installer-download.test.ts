import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { downloadAndOpenMacInstaller, verifyCombinedInstallerFile, type CombinedDesktopInstaller, type DesktopInstallerDownloadInput } from "../src/desktopInstallerDownload.js";

const sampleBytes = Buffer.from("fake-dmg-content", "utf8");
const sampleSha256 = crypto.createHash("sha256").update(sampleBytes).digest("hex");

/** 构造只覆盖列表与文件两个请求的 fetch，并记录调用顺序。 */
function fakeFetch(input: {
  packages?: Array<Record<string, unknown>>;
  fileName?: string | null;
  bytes?: Buffer;
  failFile?: boolean;
}): { fetchImpl: DesktopInstallerDownloadInput["fetchImpl"]; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = async (url: string) => {
    urls.push(url);
    if (url.endsWith("/api/public/desktop-download")) {
      return new Response(JSON.stringify({ ok: true, packages: input.packages ?? [] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    if (input.failFile) return new Response("failed", { status: 500 });
    const headers: Record<string, string> = {};
    if (input.fileName) headers["content-disposition"] = `attachment; filename="${input.fileName}"`;
    return new Response(Uint8Array.from(input.bytes ?? sampleBytes), { status: 200, headers });
  };
  return { fetchImpl, urls };
}

function packageFor(arch: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { platform: "darwin", arch, downloadPath: `/api/public/desktop-download/darwin-${arch}`,
    sha256: sampleSha256, size: sampleBytes.length, version: "1.2.3", ...extra };
}

test("按当前芯片下载安装包，校验后交给系统打开", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-installer-download-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { fetchImpl, urls } = fakeFetch({ packages: [packageFor("x64"), packageFor("arm64")], fileName: "CodeFlow-test-arm64.dmg" });
  const opened: string[] = [];
  const result = await downloadAndOpenMacInstaller({ serverOrigin: "https://codeflow.example", arch: "arm64", targetDir: root,
    fetchImpl, openPath: async filePath => { opened.push(filePath); return ""; } });
  assert.equal(result.filePath, path.join(root, "CodeFlow-test-arm64.dmg"));
  assert.deepEqual(opened, [result.filePath]);
  assert.deepEqual(fs.readFileSync(result.filePath), sampleBytes);
  assert.deepEqual(urls, ["https://codeflow.example/api/public/desktop-download",
    "https://codeflow.example/api/public/desktop-download/darwin-arm64"]);
});

test("缺少服务端文件名时按版本与芯片生成 dmg 名称", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-installer-name-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { fetchImpl } = fakeFetch({ packages: [packageFor("arm64")] });
  const result = await downloadAndOpenMacInstaller({ serverOrigin: "https://codeflow.example", arch: "arm64", targetDir: root,
    fetchImpl, openPath: async () => "" });
  assert.equal(path.basename(result.filePath), "CodeFlow-1.2.3-arm64.dmg");
});

test("校验失败时不打开并清理临时文件", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-installer-verify-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { fetchImpl } = fakeFetch({ packages: [packageFor("arm64", { sha256: "0".repeat(64) })], fileName: "CodeFlow.dmg" });
  let opened = 0;
  await assert.rejects(downloadAndOpenMacInstaller({ serverOrigin: "https://codeflow.example", arch: "arm64", targetDir: root,
    fetchImpl, openPath: async () => { opened += 1; return ""; } }), error => (error as { code?: string }).code === "DESKTOP_INSTALLER_VERIFY_FAILED");
  assert.equal(opened, 0);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("没有对应芯片或文件下载失败时显式拒绝且不打开", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-installer-missing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let opened = 0;
  const missing = fakeFetch({ packages: [packageFor("x64")] });
  await assert.rejects(downloadAndOpenMacInstaller({ serverOrigin: "https://codeflow.example", arch: "arm64", targetDir: root,
    fetchImpl: missing.fetchImpl, openPath: async () => { opened += 1; return ""; } }),
  error => (error as { code?: string }).code === "DESKTOP_INSTALLER_TARGET_MISSING");
  const failed = fakeFetch({ packages: [packageFor("arm64")], failFile: true });
  await assert.rejects(downloadAndOpenMacInstaller({ serverOrigin: "https://codeflow.example", arch: "arm64", targetDir: root,
    fetchImpl: failed.fetchImpl, openPath: async () => { opened += 1; return ""; } }),
  error => (error as { code?: string }).code === "DESKTOP_INSTALLER_DOWNLOAD_FAILED");
  assert.equal(opened, 0);
});

test("非法服务器地址与未支持的芯片直接拒绝，不发起请求", async () => {
  let requests = 0;
  const fetchImpl = async () => { requests += 1; return new Response("{}", { status: 200 }); };
  await assert.rejects(downloadAndOpenMacInstaller({ serverOrigin: "file:///tmp", arch: "arm64", targetDir: os.tmpdir(),
    fetchImpl, openPath: async () => "" }), error => (error as { code?: string }).code === "DESKTOP_INSTALLER_ORIGIN_INVALID");
  await assert.rejects(downloadAndOpenMacInstaller({ serverOrigin: "https://codeflow.example", arch: "ia32", targetDir: os.tmpdir(),
    fetchImpl, openPath: async () => "" }), error => (error as { code?: string }).code === "DESKTOP_INSTALLER_ARCH_UNSUPPORTED");
  assert.equal(requests, 0);
});

test("系统拒绝打开时保留已下载文件并显式报错", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-installer-open-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { fetchImpl } = fakeFetch({ packages: [packageFor("arm64")], fileName: "CodeFlow-open.dmg" });
  await assert.rejects(downloadAndOpenMacInstaller({ serverOrigin: "https://codeflow.example", arch: "arm64", targetDir: root,
    fetchImpl, openPath: async () => "The file could not be opened" }),
  error => (error as { code?: string }).code === "DESKTOP_INSTALLER_OPEN_FAILED"
    && String((error as Error).message).includes("DESKTOP_INSTALLER_OPEN_FAILED"));
  assert.deepEqual(fs.readdirSync(root), ["CodeFlow-open.dmg"]);
});

test("列表响应不是有效 JSON 时返回固定代码", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-installer-invalid-list-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await assert.rejects(downloadAndOpenMacInstaller({ serverOrigin: "https://codeflow.example", arch: "arm64", targetDir: root,
    fetchImpl: async () => new Response("<html>bad gateway</html>", { status: 200 }), openPath: async () => "" }),
  error => (error as { code?: string }).code === "DESKTOP_INSTALLER_LIST_INVALID");
});

/** 组合安装包只校验类型所需字段，摘要按实际内容生成。 */
function combinedInstaller(bytes: Buffer): CombinedDesktopInstaller {
  return { releaseId: "release-1", version: "1.2.3", shellVersion: "1.0.0", platform: "win32", arch: "x64",
    fileName: "CodeFlowAI-Update.exe", size: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"), archiveSha256: "a".repeat(64) };
}

test("已校验的安装包身份不变时复用校验结果，文件被替换后重新校验并拒绝", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-installer-combined-verify-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "CodeFlowAI-Update.exe");
  const installer = combinedInstaller(sampleBytes);
  fs.writeFileSync(file, sampleBytes);
  await verifyCombinedInstallerFile(file, installer);
  await verifyCombinedInstallerFile(file, installer);

  // 同名替换会改变 inode，缓存身份失效，必须按新内容重新计算摘要。
  const tampered = Buffer.from(sampleBytes);
  tampered[0] = tampered[0]! ^ 0xff;
  const replacement = path.join(root, "replacement.exe");
  fs.writeFileSync(replacement, tampered);
  fs.renameSync(replacement, file);
  await assert.rejects(verifyCombinedInstallerFile(file, installer),
    error => (error as { code?: string }).code === "DESKTOP_INSTALLER_VERIFY_FAILED");
});

test("安装包原地改写后修改时间变化，同样重新校验并拒绝", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-installer-combined-rewrite-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "CodeFlowAI-Update.exe");
  const installer = combinedInstaller(sampleBytes);
  fs.writeFileSync(file, sampleBytes);
  await verifyCombinedInstallerFile(file, installer);

  const tampered = Buffer.from(sampleBytes);
  tampered[1] = tampered[1]! ^ 0xff;
  fs.writeFileSync(file, tampered);
  const changed = new Date(Date.now() + 5_000);
  fs.utimesSync(file, changed, changed);
  await assert.rejects(verifyCombinedInstallerFile(file, installer),
    error => (error as { code?: string }).code === "DESKTOP_INSTALLER_VERIFY_FAILED");
});
