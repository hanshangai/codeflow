import { KNOWLEDGE_SPECIFICATION_CHAR_LIMIT, type ConversationEventInput, type EngineType, type ThreadId, type TurnId, type WorkspaceId } from "@codeflowai/shared";
import { KnowledgeAssetStore, KnowledgeSpecificationLimitError } from "./knowledgeAssetStore.js";
import { KnowledgeChangeStore } from "./knowledgeChangeStore.js";
import { KnowledgeAssetError } from "./knowledgeAssetFiles.js";
import { executeKnowledgeAssetReadTool, knowledgeTool } from "./knowledgeAssetTools.js";
import type { HostToolExecutionResult } from "../engines/threadSession.js";
import type { createKnowledgeSpecificationTurn } from "./knowledgeSpecificationTurn.js";
import { logger } from "../logger.js";

export const KNOWLEDGE_CHANGE_RULE = [
  "发现知识与代码、已确认需求不一致时，读取当前节点与直接证据，用 knowledge.change.propose 保存完整修改建议。",
  "提案立即出现在规格知识库的待确认更新区，审批独立于当前会话或流程。正式文档在人工批准前保持不变；不要等待审批、请求流程暂停或把审批当作完成门禁。",
  "提交成功后只提示本轮有哪些知识修改建议及审核入口，然后继续完成原任务。不要把未批准内容当作正式知识，不得直接改知识文件。",
].join("\n");

/** 声明文档修改建议工具，保留正式版本校验与人工采用边界。 */
export function buildKnowledgeChangeTool() {
  return knowledgeTool("knowledge.change.propose", "提交现有资产的完整修改建议和来源，立即保存至规格库待确认更新区；不修改正式知识，不等待人工审批。先用 node.read 获取 expectedHash，用 source.read 获取来源指纹。", {
    type: "object", additionalProperties: false,
    properties: {
      nodeId: { type: "string" }, expectedHash: { type: ["string", "null"] },
      summary: { type: "string", description: "说明修正点、原因与证据差异，不复制会话记录。" },
      content: { type: "string", description: "修改后的完整 Markdown 文档。" },
      sources: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false, properties: {
        kind: { enum: ["code", "document", "requirement"] }, path: { type: "string" }, contentHash: { type: "string" },
        symbol: { type: "string" }, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 },
        requirement: { type: "string" }, relation: { type: "string" },
      }, required: ["kind", "relation"] } },
    }, required: ["nodeId", "expectedHash", "summary", "content", "sources"],
  });
}

/** 同一回合只记录一次超限告警，工具仍返回本次读取的失败详情。 */
export function createKnowledgeSpecificationLimitReporter(input: {
  workspaceId: string; threadId: string; turnId: string; engine: EngineType; requestId?: string;
  emit: (event: ConversationEventInput) => void;
}): (error: KnowledgeSpecificationLimitError) => HostToolExecutionResult {
  let reported = false;
  return error => {
    if (!reported) {
      const text = `适用规格正文已读取 ${error.readChars} 字符，超过 ${KNOWLEDGE_SPECIFICATION_CHAR_LIMIT} 字符上限。本次规格读取未完成，会话继续执行。可缩小适用范围或精简全局规则后重读。`;
      logger.error("workspace-knowledge", "适用规格超限，本次读取未完成", {
        code: error.code, requestId: input.requestId ?? input.turnId, workspaceId: input.workspaceId,
        threadId: input.threadId, turnId: input.turnId, rootCause: error.message,
        readChars: error.readChars, limitChars: KNOWLEDGE_SPECIFICATION_CHAR_LIMIT, pathCount: error.pathCount,
      });
      input.emit({ ts: Date.now(), workspaceId: input.workspaceId as WorkspaceId, threadId: input.threadId as ThreadId,
        engine: input.engine, type: "system.notice", payload: { level: "warning", text } });
      reported = true;
    }
    return { ok: false, code: error.code, message: error.message,
      output: { specificationsLoaded: false, readChars: error.readChars, limitChars: KNOWLEDGE_SPECIFICATION_CHAR_LIMIT, continueCurrentTask: true } };
  };
}

/** 使用平台消息做轻量提示，超限返回失败结果但允许回合继续。 */
export function createKnowledgeSuggestionTurn(input: {
  store: KnowledgeAssetStore; workspaceId: string; threadId: string; turnId: string; engine: EngineType;
  origin: "chat" | "workflow"; canPropose: boolean; isActive: () => boolean;
  emit: (event: ConversationEventInput) => void;
  specificationTurn?: ReturnType<typeof createKnowledgeSpecificationTurn> | null;
  requestId?: string;
}) {
  const changes = new Map<string, string>();
  let revision = 0;
  const reportSpecificationLimit = createKnowledgeSpecificationLimitReporter(input);
  const tools = {
    reportSpecificationLimit,
    /** 历史从宿主按需传入，保留同步工具和编排的原调用边界。 */
    execute(toolId: string, raw: unknown, history?: readonly string[]): HostToolExecutionResult {
      if (toolId !== "knowledge.change.propose") {
        try {
          if (toolId === "knowledge.acceptance.record") {
            if (!input.specificationTurn) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_INPUT_REQUIRED", "当前回合尚未提供可追踪规格，不能记录验收依据", 400);
            return input.specificationTurn.record(raw, history);
          }
          const result = executeKnowledgeAssetReadTool(input.store, toolId, raw);
          if (toolId === "knowledge.rules.read" && result.ok && input.specificationTurn) {
            const rules = result.output as ReturnType<KnowledgeAssetStore["rules"]>;
            input.specificationTurn.recordRules(rules, rules.paths ?? []);
          }
          return result;
        } catch (error) {
          if (!(error instanceof KnowledgeSpecificationLimitError) || !input.isActive()) throw error;
          return reportSpecificationLimit(error);
        }
      }
      if (!input.canPropose) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_PERMISSION_DENIED", "当前回合没有提交知识修改建议的可信身份", 403);
      if (!input.isActive()) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_INTERRUPTED", "回合已停止，本次建议未保存");
      const change = new KnowledgeChangeStore(input.store).submit(raw, input);
      changes.set(change.id, change.title);
      const href = `/knowledge?view=approvals&workspaceId=${encodeURIComponent(input.workspaceId)}&changeId=${encodeURIComponent(change.id)}`;
      input.emit({
        ts: Date.now(), workspaceId: input.workspaceId as WorkspaceId, threadId: input.threadId as ThreadId, engine: input.engine,
        type: "item.agentMessage.completed",
        payload: { turnId: input.turnId as TurnId, itemId: `knowledge-changes-${input.turnId}`, engineMessageId: `knowledge-changes-${input.turnId}`,
          text: `本轮已提交 ${changes.size} 项文档修改建议：${[...changes.values()].join("、")}。请到[规格知识库 → 待确认更新](${href})审核，正式文档尚未变更。`,
          revision: ++revision },
      });
      return { ok: true, output: { proposalId: change.id, status: "pending", approvalUrl: href, formalKnowledgeChanged: false, continueCurrentTask: true } };
    },
    /** 历史查询在同步数据库许可外执行，记录时重新验证回合状态。 */
    async executeWithHistory(toolId: string, raw: unknown, run: <T>(operation: () => T) => Promise<T>,
      readHistory: () => Promise<readonly string[]>): Promise<HostToolExecutionResult> {
      const result = await run(() => toolId === "knowledge.acceptance.record" && input.specificationTurn?.needsUserHistory(raw)
        ? null : tools.execute(toolId, raw));
      if (result !== null) return result;
      const history = await readHistory();
      return run(() => tools.execute(toolId, raw, history));
    },
  };
  return tools;
}
