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
const KNOWLEDGE_TOOL_ID = /^knowledge\.[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/i;

/** 在工具卡片和过程摘要中统一进程工具名，并把历史 aidt 前缀展示为 codeflow。 */
export function formatManagedServiceToolName(text: string): string {
  if (isManagedServiceToolName(text)) return MANAGED_SERVICE_TOOL_DISPLAY_NAME;
  const normalized = normalizeLegacyPlatformToolName(text);
  return KNOWLEDGE_TOOL_ID.test(normalized) ? `codeflow.${normalized}` : normalized;
}

/** 把 provider 侧工具名转成用户可读文案；未知知识工具保留带 codeflow. 前缀的名称。 */
export function formatToolDisplayName(raw: string | null | undefined): string {
  const name = formatManagedServiceToolName(String(raw ?? "").trim());
  if (!name) return "调用工具";
  const id = stripMcpPrefix(name).replace(/^(?:aidt|codeflow)[._]/i, "");
  const key = id.replace(/_/g, ".").toLowerCase();
  return KNOWLEDGE_TOOL_LABELS[key] ?? (key.startsWith("knowledge.") ? `codeflow.${key}` : id);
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
