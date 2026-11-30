#!/usr/bin/env node
import { createRequire } from "node:module";
import fs from "node:fs";
import crypto from "node:crypto";

const require = createRequire(import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const platformKeys = manifest.codeflowai?.clientBundle?.platformKeys;
const platformKey = `${process.platform}-${process.arch}`;
const requestId = crypto.randomUUID();
if (Array.isArray(platformKeys) && !platformKeys.includes(platformKey)) {
  console.error(`[CLIENT_PLATFORM_UNSUPPORTED] 当前系统不在本包支持范围：${platformKey}；支持 ${platformKeys.join(", ")}`);
  process.exit(1);
}

/** 校验平台 Client 包内置的运行时 native 依赖可直接加载。 */
async function verifyDependency(dep) {
  try {
    require(require.resolve(dep, { paths: [process.cwd()] }));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ code: "CLIENT_NATIVE_LOAD_FAILED", requestId, platformKey, dependency: dep, rootCause: reason }));
    console.error(`[CLIENT_NATIVE_LOAD_FAILED] 内置依赖 ${dep} 无法在当前环境加载。`);
    console.error(`[codeflowai/client] 请确认安装包匹配当前系统与架构：${platformKey}。`);
    console.error("[codeflowai/client] 本安装包不会在客户机回退到本机编译。");
    console.error(`[codeflowai/client] 原始错误：${reason}`);
    process.exit(1);
  }
}

const deps = process.argv.slice(2).map((item) => String(item ?? "").trim()).filter(Boolean);
if (deps.length === 0) {
  console.error("[codeflowai/client] 缺少需要校验的 native 依赖名称。");
  process.exit(1);
}

for (const dep of deps) await verifyDependency(dep);
