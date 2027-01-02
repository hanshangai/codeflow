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
