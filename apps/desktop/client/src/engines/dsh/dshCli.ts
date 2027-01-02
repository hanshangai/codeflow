import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { EngineCredentialConfig } from "../../enginesConfig.js";
import { buildClientChildProcessEnv } from "../../runtime/clientProcessEnv.js";
import { resolveDshCli, resolveDshHomeDir, type ResolvedDshCli } from "../../cli-runtime/dshRuntime.js";

export { resolveDshCli, resolveDshHomeDir, type ResolvedDshCli };

/** 继承环境中由本轮显式托管的变量，避免外部 DeepSeek 配置绕过凭据准入。 */
const MANAGED_AUTH_ENV_KEYS = new Set([
  "DEEPSEEK_API_KEY",
  "DEEPSEEK_BASE_URL",
  "DSH_HOME",
]);

/** 隔离继承的 DeepSeek 凭据和 DSH 状态目录，仅为本轮启用凭据注入对应变量。 */
export function buildDshEnv(
  cli: ResolvedDshCli,
  credentialConfig: EngineCredentialConfig | null = null,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const result = buildClientChildProcessEnv(env, cli.command);
  for (const key of Object.keys(result)) {
    if (MANAGED_AUTH_ENV_KEYS.has(process.platform === "win32" ? key.toUpperCase() : key)) delete result[key];
  }
  result.DSH_HOME = resolveDshHomeDir(env);
  if (credentialConfig?.apiKey) {
    result.DEEPSEEK_API_KEY = credentialConfig.apiKey;
    if (credentialConfig.baseUrl) result.DEEPSEEK_BASE_URL = credentialConfig.baseUrl;
  }
  return result;
}

/** 启动 ACP profile 时覆盖默认模型为多模态 deepseek-flash，使 initialize 公布图片输入能力。 */
const DSH_ACP_IMAGE_PATCH = [
  "- id: acp",
  "  config:",
  "    provider: deepseek-official",
  "    model: deepseek-flash",
  "",
].join("\n");

/** 以原子替换写入隔离 DSH_HOME 下的 ACP profile patch 文件，返回绝对路径。 */
export function prepareDshAcpImagePatch(env: NodeJS.ProcessEnv = process.env): string {
  const home = String(env.DSH_HOME ?? "").trim() || resolveDshHomeDir(env);
  const patchFile = path.resolve(home, "codeflow-acp-image.patch.yml");
  fs.mkdirSync(path.dirname(patchFile), { recursive: true });
  try {
    if (fs.readFileSync(patchFile, "utf8") === DSH_ACP_IMAGE_PATCH) return patchFile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tempFile = `${patchFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempFile, DSH_ACP_IMAGE_PATCH, "utf8");
  fs.renameSync(tempFile, patchFile);
  return patchFile;
}
