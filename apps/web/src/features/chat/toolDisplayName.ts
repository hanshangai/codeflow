import { isManagedServiceToolName } from "@codeflowai/shared";

/** 知识工具在会话状态里的中文名；键为去掉 MCP 前缀后的工具 ID。 */
const KNOWLEDGE_TOOL_LABELS: Record<string, string> = {
  "knowledge.source.read": "读取项目来源",
  "knowledge.source.list": "浏览项目目录",
  "knowledge.node.read": "读取知识正文",
  "knowledge.tree.read": "读取知识目录",
  "knowledge.revision.read": "读取待采用版本",
  "knowledge.review.report.read": "读取复检报告",
  "knowledge.asset.submit": "提交知识正文",
};

const MANAGED_SERVICE_TOOL_DISPLAY_NAME = "mcp__codeflow_manageBackgroundService";

/** 在工具卡片和过程摘要中统一进程工具名，并把历史 aidt 前缀展示为 codeflow。 */
export function formatManagedServiceToolName(text: string): string {
  return isManagedServiceToolName(text) ? MANAGED_SERVICE_TOOL_DISPLAY_NAME : normalizeLegacyPlatformToolName(text);
}

/** 把 provider 侧工具名转成用户可读文案；未知工具保留去掉 MCP 前缀后的名字。 */
export function formatToolDisplayName(raw: string | null | undefined): string {
  const name = formatManagedServiceToolName(String(raw ?? "").trim());
  if (!name) return "调用工具";
  const id = stripMcpPrefix(name).replace(/^(?:aidt|codeflow)_/i, "");
  return KNOWLEDGE_TOOL_LABELS[id.replace(/_/g, ".").toLowerCase()] ?? id;
}

/** 兼容历史事件中的 aidt 服务器与前缀，仅替换完整工具标识，避免误改命令或摘要文本。 */
function normalizeLegacyPlatformToolName(name: string): string {
  const normalizedServer = name.replace(/^mcp__aidt_runtime__(?=[A-Za-z0-9_-]+$)/i, "mcp__codeflow_runtime__");
  return normalizedServer.replace(/^(mcp__(?:codeflow|codeflow_runtime)__)?aidt_([A-Za-z0-9_-]+)$/i,
    (_, prefix: string | undefined, rest: string) => `${prefix ?? ""}codeflow_${rest}`);
}

/** mcp__aidt_runtime__aidt_knowledge_source_read → aidt_knowledge_source_read。 */
function stripMcpPrefix(name: string): string {
  return /^mcp__.+?__(.+)$/i.exec(name)?.[1] ?? name;
}
