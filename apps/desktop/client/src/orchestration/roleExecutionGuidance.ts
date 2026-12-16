/**
 * 内置角色的执行引导由代码注入，不写入角色提示词资产：
 * 技能协作与并行子代理要求属于平台行为，用户不应在角色编辑器里看到或改写。
 */
const BUILTIN_ROLE_SKILL_GUIDANCE: Readonly<Record<string, { skill: string; purpose: string }>> = {
  产品经理: { skill: "brainstorming", purpose: "协助澄清需求、验收标准与界面线框" },
  技术专家: { skill: "test-driven-development", purpose: "协助按已明确的需求实现和自测" },
  评审专家: { skill: "requesting-code-review", purpose: "协助组织评审证据与返工要求" },
  代码评审专家: { skill: "requesting-code-review", purpose: "协助组织评审证据与返工要求" },
  需求分析师: { skill: "brainstorming", purpose: "协助需求澄清与方案发散" },
  "UI/UX 设计师": { skill: "dispatching-parallel-agents", purpose: "协助并行探索多个界面方案或设计变体" },
  架构设计师: { skill: "writing-plans", purpose: "协助组织技术方案与实施计划" },
  软件工程师: { skill: "test-driven-development", purpose: "协助实现与自测" },
  交付专员: { skill: "finishing-a-development-branch", purpose: "协助核对交付证据和平台回执，执行操作以用户授权为准" },
  工程评审师: { skill: "requesting-code-review", purpose: "协助组织评审证据与返工要求" },
  测试专家: { skill: "verification-before-completion", purpose: "协助验证闭环与证据核对" },
  测试工程师: { skill: "verification-before-completion", purpose: "协助验证闭环与证据核对" },
};

const PARALLEL_SUBAGENT_GUIDANCE = "并行执行：在子任务可独立拆分且不会产生共享文件写入冲突时，尽量启动可用的子代理（subagent）并行处理，以提升执行速度；存在顺序依赖、写冲突或需人工确认的步骤必须串行，并在收口时汇总子代理结果、命令与验证证据，不得伪造子代理产出。";

/** 生成内置角色的执行引导；自定义角色或旧提示词已含引导时返回 null，避免重复注入。 */
export function buildRoleExecutionGuidance(
  role: { name?: string | null; kind?: string | null; systemPrompt?: string | null } | null | undefined,
): string | null {
  if (role?.kind !== "builtin") return null;
  if (String(role.systemPrompt ?? "").includes("技能协作：")) return null;
  const entry = BUILTIN_ROLE_SKILL_GUIDANCE[String(role.name ?? "").trim()];
  if (!entry) return null;
  return `技能协作：如果当前环境提供 Superpowers 技能，优先使用 ${entry.skill} 技能${entry.purpose}；技能不可用或与任务无关时按本角色原有流程执行，不得伪造技能调用。\n\n${PARALLEL_SUBAGENT_GUIDANCE}`;
}
