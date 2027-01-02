import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  DSH_NPM_PACKAGE,
  DSH_PINNED_NODE_VERSION,
  DSH_PINNED_VERSION,
  DSH_RUNTIME_ENTRY_INVALID,
  DSH_RUNTIME_INSTALL_FAILED,
  DSH_RUNTIME_NOT_INSTALLED,
  DSH_RUNTIME_UNSUPPORTED_PLATFORM,
  dshEngineRoot,
  installDshRuntime,
  parseDshRuntimeEntry,
  parseShasums256,
  readDshRuntimeEntry,
  resolveDshCli,
  resolveDshHomeDir,
  resolveDshNodeDistribution,
  resolveDshRuntimeRoot,
  resolveFallbackNpmCliPath,
  type DshRuntimeEntry,
} from "../src/cli-runtime/dshRuntime.js";
import { buildDshEnv } from "../src/engines/dsh/dshCli.js";

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-runtime-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function sampleEntry(overrides: Partial<DshRuntimeEntry> = {}): DshRuntimeEntry {
  return {
    schemaVersion: 1,
    engine: "dsh",
    npmPackage: DSH_NPM_PACKAGE,
    dshVersion: DSH_PINNED_VERSION,
    nodeVersion: DSH_PINNED_NODE_VERSION,
    nodeBinPath: "node/node-v24.24.0-linux-x64/bin/node",
    dshBinPath: "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js",
    installedAt: "2027-01-01T00:00:00.000Z",
    verifiedAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("DSH Node 发行包按平台与架构解析，不支持平台显式失败", () => {
  assert.deepEqual(resolveDshNodeDistribution("win32", "x64", "24.24.0"), {
    archiveName: "node-v24.24.0-win-x64.zip",
    archiveKind: "zip",
    nodeBinInArchive: "node-v24.24.0-win-x64/node.exe",
  });
  assert.deepEqual(resolveDshNodeDistribution("darwin", "arm64", "24.24.0"), {
    archiveName: "node-v24.24.0-darwin-arm64.tar.gz",
    archiveKind: "tar.gz",
    nodeBinInArchive: "node-v24.24.0-darwin-arm64/bin/node",
  });
  assert.deepEqual(resolveDshNodeDistribution("linux", "x64", "24.24.0"), {
    archiveName: "node-v24.24.0-linux-x64.tar.gz",
    archiveKind: "tar.gz",
    nodeBinInArchive: "node-v24.24.0-linux-x64/bin/node",
  });
  assert.throws(
    () => resolveDshNodeDistribution("freebsd" as NodeJS.Platform, "x64", "24.24.0"),
    (error: unknown) => (error as { code?: string }).code === DSH_RUNTIME_UNSUPPORTED_PLATFORM,
  );
});

test("SHASUMS256 解析拒绝非法行与重复条目", () => {
  const hash = "a".repeat(64);
  assert.deepEqual(parseShasums256(`${hash}  node-v24.24.0-linux-x64.tar.gz\n`), {
    "node-v24.24.0-linux-x64.tar.gz": hash,
  });
  assert.throws(() => parseShasums256("not-a-hash  file"), /SHASUMS256\.txt/);
  assert.throws(() => parseShasums256(`${hash}  same\n${hash}  same\n`), /重复/);
});

test("DSH 运行时记录严格校验并解析启动命令", (t) => {
  const root = tempRoot(t);
  const engineRoot = dshEngineRoot(root);
  assert.equal(readDshRuntimeEntry(root), null);
  assert.throws(
    () => resolveDshCli({ CODEFLOWAI_CLI_RUNTIME_ROOT: root }),
    (error: unknown) => (error as { code?: string }).code === DSH_RUNTIME_NOT_INSTALLED,
  );
  fs.mkdirSync(engineRoot, { recursive: true });
  const entry = sampleEntry();
  fs.writeFileSync(path.join(engineRoot, "runtime.json"), JSON.stringify(entry), "utf8");
  assert.deepEqual(readDshRuntimeEntry(root), entry);
  const cli = resolveDshCli({ CODEFLOWAI_CLI_RUNTIME_ROOT: root });
  assert.equal(cli.command, path.resolve(engineRoot, entry.nodeBinPath));
  assert.deepEqual(cli.argsPrefix, [path.resolve(engineRoot, entry.dshBinPath)]);
  assert.equal(cli.label, "dsh (private)");

  fs.writeFileSync(path.join(engineRoot, "runtime.json"), JSON.stringify({ ...entry, extra: true }), "utf8");
  assert.throws(() => readDshRuntimeEntry(root), (error: unknown) => (error as { code?: string }).code === DSH_RUNTIME_ENTRY_INVALID);
  assert.throws(
    () => parseDshRuntimeEntry({ ...entry, dshBinPath: "../outside.js" }),
    (error: unknown) => (error as { code?: string }).code === DSH_RUNTIME_ENTRY_INVALID,
  );
});

test("开发态未注入私有 CLI 运行时环境时按数据目录解析运行时根与系统 npm", (t) => {
  const root = tempRoot(t);
  const dataDir = path.join(root, "runtime-data");
  const env = { CODEFLOWAI_CLIENT_CONFIG_PATH: path.join(dataDir, "config.json") };
  assert.equal(resolveDshRuntimeRoot(env), path.join(dataDir, "cli-runtime"));
  assert.equal(resolveDshRuntimeRoot({ ...env, CODEFLOWAI_CLI_RUNTIME_ROOT: path.join(root, "explicit") }), path.join(root, "explicit"));

  const unusedRoot = tempRoot(t);
  assert.throws(
    () => resolveDshCli(env),
    (error: unknown) => (error as { code?: string }).code === DSH_RUNTIME_NOT_INSTALLED,
  );
  const engineRoot = dshEngineRoot(path.join(dataDir, "cli-runtime"));
  fs.mkdirSync(engineRoot, { recursive: true });
  const entry = sampleEntry();
  fs.writeFileSync(path.join(engineRoot, "runtime.json"), JSON.stringify(entry), "utf8");
  assert.equal(resolveDshCli(env).command, path.resolve(engineRoot, entry.nodeBinPath));

  const winBin = path.join(unusedRoot, "bin");
  fs.mkdirSync(winBin, { recursive: true });
  fs.writeFileSync(path.join(winBin, "npm.cmd"), "@echo off", "utf8");
  const winNpmCli = path.join(winBin, "node_modules", "npm", "bin", "npm-cli.js");
  fs.mkdirSync(path.dirname(winNpmCli), { recursive: true });
  fs.writeFileSync(winNpmCli, "// npm", "utf8");
  assert.equal(resolveFallbackNpmCliPath({ PATH: winBin }, "win32"), winNpmCli);

  const unixPrefix = path.join(root, "unix");
  const unixBin = path.join(unixPrefix, "bin");
  const unixNpmCli = path.join(unixPrefix, "lib", "node_modules", "npm", "bin", "npm-cli.js");
  fs.mkdirSync(unixBin, { recursive: true });
  fs.mkdirSync(path.dirname(unixNpmCli), { recursive: true });
  fs.writeFileSync(path.join(unixBin, "npm"), "#!/usr/bin/env node", "utf8");
  fs.writeFileSync(unixNpmCli, "// npm", "utf8");
  assert.equal(resolveFallbackNpmCliPath({ PATH: unixBin }, "linux"), unixNpmCli);
  assert.equal(resolveFallbackNpmCliPath({ PATH: path.join(root, "missing") }, "linux"), null);
});

test("DSH 环境隔离继承凭据与状态目录，仅注入本轮 DeepSeek 配置", () => {
  const home = path.join(os.tmpdir(), "codeflow-dsh-home");
  const env = buildDshEnv(
    { command: "/opt/node/bin/node", argsPrefix: ["/opt/dsh/lib/bin.js"], label: "dsh (private)" },
    { apiKey: "sk-test", baseUrl: "http://127.0.0.1:8080" },
    {
      PATH: "/usr/bin",
      DEEPSEEK_API_KEY: "sk-inherited",
      DEEPSEEK_BASE_URL: "https://api.deepseek.com/anthropic",
      DSH_HOME: "/root/.dsh",
      CODEFLOWAI_DSH_HOME: home,
    },
  );
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.DSH_HOME, home);
  assert.equal(env.DEEPSEEK_API_KEY, "sk-test");
  assert.equal(env.DEEPSEEK_BASE_URL, "http://127.0.0.1:8080");
  const cleared = buildDshEnv(
    { command: "/opt/node/bin/node", argsPrefix: ["/opt/dsh/lib/bin.js"], label: "dsh (private)" },
    null,
    { DEEPSEEK_API_KEY: "sk-inherited", DEEPSEEK_BASE_URL: "https://api.deepseek.com/anthropic", CODEFLOWAI_DSH_HOME: home },
  );
  assert.equal(cleared.DEEPSEEK_API_KEY, undefined);
  assert.equal(cleared.DEEPSEEK_BASE_URL, undefined);
  assert.equal(cleared.DSH_HOME, home);
  assert.equal(resolveDshHomeDir({ CODEFLOWAI_CLIENT_CONFIG_PATH: path.join(os.tmpdir(), "data", "config.json") }),
    path.join(os.tmpdir(), "data", "dsh-home"));
});

test("installDshRuntime 安装独立 Node 与固定版本 dsh 并原子写入运行时记录", async (t) => {
  const root = tempRoot(t);
  const npmCliPath = path.join(root, "npm-cli.js");
  fs.writeFileSync(npmCliPath, "// fake npm", "utf8");
  const archiveContent = "fake node archive";
  const archiveHash = crypto.createHash("sha256").update(archiveContent).digest("hex");
  const distribution = resolveDshNodeDistribution("linux", "x64", DSH_PINNED_NODE_VERSION);
  const calls: string[] = [];

  const result = await installDshRuntime({
    runtimeRoot: path.join(root, "cli-runtime"),
    npmCliPath,
    platform: "linux",
    arch: "x64",
    execPath: "/electron/electron",
    diskFreeBytes: async () => 5_000_000_000,
    attempts: [{ source: "official", env: { PATH: "/usr/bin" } }],
    runCli: async ({ command, args }) => {
      calls.push(`${path.basename(command)} ${args[0] ?? ""}`);
      if (command === "curl") {
        const url = args[args.length - 1]!;
        const output = args[args.indexOf("-o") + 1]!;
        if (url.endsWith("SHASUMS256.txt")) {
          await fsp.writeFile(output, `${archiveHash}  ${distribution.archiveName}\n`, "utf8");
        } else {
          await fsp.writeFile(output, archiveContent, "utf8");
        }
        return { ok: true, stdout: "", error: null };
      }
      if (command === "tar") {
        const target = args[args.indexOf("-C") + 1]!;
        const nodeDir = path.join(target, "node-v24.24.0-linux-x64", "bin");
        await fsp.mkdir(nodeDir, { recursive: true });
        await fsp.writeFile(path.join(nodeDir, "node"), "fake node binary", "utf8");
        return { ok: true, stdout: "", error: null };
      }
      if (args[0] === "--version") return { ok: true, stdout: `v${DSH_PINNED_NODE_VERSION}\n`, error: null };
      if (args[1] === "--version" && args[0]!.endsWith(path.join("dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"))) {
        return { ok: true, stdout: `${DSH_PINNED_VERSION}\n`, error: null };
      }
      if (command === "/electron/electron" && args[0] === npmCliPath) {
        const prefix = args[args.indexOf("--prefix") + 1]!;
        const packageDir = path.join(prefix, "node_modules", "@deepseek-ai", "dsh");
        await fsp.mkdir(path.join(packageDir, "lib"), { recursive: true });
        await fsp.writeFile(path.join(packageDir, "package.json"), JSON.stringify({ name: DSH_NPM_PACKAGE, version: DSH_PINNED_VERSION }), "utf8");
        await fsp.writeFile(path.join(packageDir, "lib", "bin.js"), "// fake dsh", "utf8");
        return { ok: true, stdout: "added 1 package", error: null };
      }
      return { ok: false, stdout: "", error: `unexpected command ${command} ${args.join(" ")}` };
    },
  });

  assert.equal(result.success, true, result.error ?? undefined);
  assert.equal(result.installedVersion, DSH_PINNED_VERSION);
  const entry = readDshRuntimeEntry(path.join(root, "cli-runtime"));
  assert.equal(entry?.nodeVersion, DSH_PINNED_NODE_VERSION);
  assert.equal(entry?.dshVersion, DSH_PINNED_VERSION);
  assert.equal(entry?.nodeBinPath, "node/node-v24.24.0-linux-x64/bin/node");
  assert.equal(entry?.dshBinPath, "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js");
  assert.ok(calls.some((call) => call.startsWith("curl ")));
  assert.ok(calls.some((call) => call.startsWith("tar ")));
});

test("installDshRuntime 校验失败时显式失败且不覆盖已有运行时", async (t) => {
  const root = tempRoot(t);
  const runtimeRoot = path.join(root, "cli-runtime");
  const engineRoot = dshEngineRoot(runtimeRoot);
  fs.mkdirSync(engineRoot, { recursive: true });
  const existing = sampleEntry();
  fs.writeFileSync(path.join(engineRoot, "runtime.json"), JSON.stringify(existing), "utf8");

  const result = await installDshRuntime({
    runtimeRoot,
    npmCliPath: path.join(root, "npm-cli.js"),
    platform: "linux",
    arch: "x64",
    diskFreeBytes: async () => 5_000_000_000,
    attempts: [{ source: "official", env: {} }],
    runCli: async ({ command, args }) => {
      if (command === "curl") {
        const output = args[args.indexOf("-o") + 1]!;
        const url = args[args.length - 1]!;
        if (url.endsWith("SHASUMS256.txt")) {
          await fsp.writeFile(output, `${"b".repeat(64)}  node-v24.24.0-linux-x64.tar.gz\n`, "utf8");
        } else {
          // 模拟服务器返回被篡改的归档内容，校验必须失败。
          await fsp.writeFile(output, "tampered archive", "utf8");
        }
        return { ok: true, stdout: "", error: null };
      }
      return { ok: false, stdout: "", error: "unexpected" };
    },
  });

  assert.equal(result.success, false);
  assert.match(result.error ?? "", /校验失败/);
  assert.match(result.error ?? "", new RegExp(DSH_RUNTIME_INSTALL_FAILED));
  assert.deepEqual(readDshRuntimeEntry(runtimeRoot), existing);
});
