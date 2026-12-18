import { resolveChatWorkflowNaturalAction, type ChatWorkflowActionInput, type ChatWorkflowView, type ItemId, type ThreadId, type WorkspaceId } from "@codeflowai/shared";
import { rejectPausedTaskAdmission, type ApiHandlerContext, type ApiRequestMessage } from "../handleApiRequest.js";
import { ChatWorkflowService, chatWorkflowError } from "../../orchestration/chatWorkflowService.js";
import { describeWorkspaceProfileFailure } from "../../db/clientDb.js";
import { SUPER_AGENT_SOURCE_MESSAGE_PREFIX } from "../../db/repos/eventRepo.js";
import { logger } from "../../logger.js";
import { readSharedWorkspaceToolExecutionContext } from "../sharedWorkspaceToolPolicy.js";

const pendingStartMessages = new Map<string, Promise<void>>();

/** 受理后的需求走会话事件管道。并发重试共享写入，已落库的需求不再发布。 */
async function recordDirectStartMessage(
  ctx: ApiHandlerContext, service: ChatWorkflowService, view: ChatWorkflowView, requestId: string,
  database: <T>(operation: () => T) => Promise<T>,
): Promise<void> {
  const { task } = view;
  const pending = pendingStartMessages.get(task.id);
  if (pending) return await pending;
  const write = (async () => {
    const workspaceId = task.workspaceId as WorkspaceId;
    const threadId = task.threadId as ThreadId;
    const itemId = `${SUPER_AGENT_SOURCE_MESSAGE_PREFIX}${task.id}` as ItemId;
    const emitted = await database(() => {
      const { engine } = service.requireThread(workspaceId, threadId);
      const receipt = ctx.db.db.prepare(`SELECT json_extract(result_json, '$.sourceMessageRecorded') AS recorded
        FROM chat_workflow_actions WHERE request_id = ? AND task_id = ?`).get(requestId, task.id) as { recorded: number | null } | undefined;
      if (!receipt) throw chatWorkflowError("CHAT_WORKFLOW_START_RECEIPT_MISSING", "未找到团队协作启动回执");
      if (receipt.recorded === 1 || ctx.db.conversationEvents.isMessageDeleted(threadId, itemId)) return false;
      const event = { ts: Date.now(), workspaceId, threadId, engine, type: "item.userMessage.created" as const,
        payload: { itemId, text: task.goal } };
      ctx.onBeforeEmitConversationEvent?.(event);
      ctx.send({ t: "conversation.event", event });
      return true;
    });
    if (emitted) await ctx.flushLocalEvents?.(workspaceId, threadId);
  })();
  pendingStartMessages.set(task.id, write);
  try { await write; }
  finally { pendingStartMessages.delete(task.id); }
}

/** 快照在同一次许可内校验线程并投影；动作仍分段准入，异步执行在许可外。 */
export async function handleChatWorkflowRequest(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const workspaceId = String(body.workspaceId ?? "");
  const threadId = String(body.threadId ?? "");
  const actorUserId = String(body.actorUserId ?? "");
  let taskId = body.taskId;
  /** 同步卡片投影与准备独立准入，action 的异步执行由原服务 owner 协调。 */
  const database = <T>(operation: () => T): Promise<T> => ctx.withDatabase ? ctx.withDatabase(req.id, operation) : Promise.resolve(operation());
  try {
    if (!actorUserId) throw chatWorkflowError("CHAT_WORKFLOW_ACTOR_REQUIRED", "缺少操作人身份", 403);
    if (req.method === "orch.chat.get") {
      const snapshot = await database(() => new ChatWorkflowService(ctx).snapshot(workspaceId, threadId, actorUserId));
      ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, ...snapshot } });
      return;
    }
    const service = await database(() => {
      const service = new ChatWorkflowService(ctx);
      service.requireThread(workspaceId, threadId);
      return service;
    });
    let result: unknown;
    if (req.method === "orch.chat.settings") {
      if (typeof body.enabled !== "boolean") throw chatWorkflowError("CHAT_WORKFLOW_INPUT_INVALID", "推荐开关必须是布尔值", 400);
      result = await database(() => {
        service.repo.setEnabled(threadId, body.enabled as boolean);
        return service.snapshot(workspaceId, threadId, actorUserId);
      });
    } else if (req.method === "orch.chat.prepare") result = { view: await database(() => service.prepareStart(workspaceId, threadId, String(body.taskId ?? ""), Number(body.expectedVersion), actorUserId)) };
    else if (req.method === "orch.chat.rework") result = { view: await database(() => service.planRework(workspaceId, threadId, String(body.taskId ?? ""), String(body.nodeId ?? ""), String(body.reason ?? ""), actorUserId)) };
    else if (req.method === "orch.chat.delete") {
      const removed = await database(() => service.remove(workspaceId, threadId, String(body.taskId ?? ""), Number(body.expectedVersion), actorUserId));
      logger.info("chat-workflow", "chat workflow card deleted", {
        code: "CHAT_WORKFLOW_CARD_DELETED", requestId: req.id, callerRequestId: String(body.requestId ?? "").trim() || null,
        workspaceId, threadId, taskId: removed.taskId, actorUserId,
        cancelledContinuationQueueItemId: removed.cancelledContinuationQueueItemId, deletedIntakeId: removed.deletedIntakeId,
      });
      result = { removed: { taskId: removed.taskId } };
    } else if (req.method === "orch.chat.action" || (req.method === "orch.chat.natural" && ctx.localWorkspaceOnly === true)) {
      const natural = req.method === "orch.chat.natural";
      let command = { ...body } as unknown as ChatWorkflowActionInput;
      if (natural) {
        const text = String(body.text ?? "");
        const resolved = text.length <= 2000 ? await database(() => resolveChatWorkflowNaturalAction(text, service.snapshot(workspaceId, threadId, actorUserId))) : null;
        if (!resolved) {
          ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, handled: false } });
          return;
        }
        command = { ...resolved, workspaceId, threadId, requestId: String(body.requestId ?? "") };
        taskId = resolved.taskId;
        if (rejectPausedTaskAdmission(ctx, { ...req, method: "orch.chat.action", body: command })) return;
      }
      let startedView: ChatWorkflowView | undefined;
      // 直达启动：任务由 workflowId 现场创建，允许经 Server 转发到本机 Host 执行。
      const directStart = command.action === "start"
        && Boolean(String(command.workflowId ?? "").trim()) && !String(command.taskId ?? "").trim();
      if (directStart) {
        // 按团队协作先落推荐任务，随后沿用既有 start 分支生成提案并启动。
        if (!command.requestId) throw chatWorkflowError("CHAT_WORKFLOW_IDENTITY_REQUIRED", "操作缺少真实用户或请求标识", 400);
        await database(() => {
          const task = service.prepareDirectStart(workspaceId, threadId, {
            workflowId: String(command.workflowId),
            goal: String(command.goal ?? ""),
            context: String(command.context ?? ""),
            requestId: String(command.requestId ?? ""),
          }, actorUserId);
          taskId = command.taskId = task.id;
          if (task.initiatorUserId !== actorUserId || task.workflow.id !== String(command.workflowId).trim()
            || (String(command.goal ?? "").trim() && task.goal !== String(command.goal).trim())
            || (String(command.context ?? "").trim() && task.context !== String(command.context).trim())) {
            throw chatWorkflowError("CHAT_WORKFLOW_REQUEST_CONFLICT", "重复请求的需求、团队协作或发起人不一致");
          }
          command.expectedVersion = task.version;
        });
      }
      if (directStart || (ctx.localWorkspaceOnly === true && command.action === "start")) {
        if (!command.requestId) throw chatWorkflowError("CHAT_WORKFLOW_IDENTITY_REQUIRED", "操作缺少真实用户或请求标识", 400);
        await database(() => {
          const task = service.requireTask(workspaceId, threadId, command.taskId);
          if (task.instanceId) startedView = service.view(task, actorUserId);
          else {
            // 恢复可能已提升任务版本。先识别无实例的终止回执，避免把原请求误判为内容冲突。
            if (directStart) {
              const action = ctx.db.db.prepare("SELECT state FROM chat_workflow_actions WHERE request_id = ? AND task_id = ? AND actor_user_id = ?")
                .get(command.requestId, task.id, actorUserId) as { state: string } | undefined;
              if (action?.state === "interrupted" || action?.state === "failed") {
                throw chatWorkflowError("CHAT_WORKFLOW_START_INTERRUPTED", "上次启动未创建实例，请重新发送需求");
              }
            }
            command.expectedVersion = service.prepareStart(workspaceId, threadId, task.id, command.expectedVersion, actorUserId).task.version;
          }
        });
      }
      const view = startedView ?? await service.action(command, actorUserId, {
        executionProfileScope: body.executionProfileScope,
        sharedRequirementContext: body.sharedRequirementContext,
        sharedWorkspaceToolContext: readSharedWorkspaceToolExecutionContext(body),
      });
      // 根据已保存的任务判断来源，省略 context 的重试不能重复生成用户消息。
      if (directStart && !view.task.context) {
        await recordDirectStartMessage(ctx, service, view, command.requestId, database);
      }
      result = natural ? { view, handled: true, action: command.action, feedbackAction: command.feedbackAction } : { view };
    } else throw chatWorkflowError("CHAT_WORKFLOW_METHOD_INVALID", "未知会话团队协作方法", 400);
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, ...(result as object) } });
  } catch (error) {
    const code = String((error as { code?: string }).code ?? "CHAT_WORKFLOW_FAILED");
    const message = error instanceof Error ? error.message : String(error);
    logger.error("chat-workflow", "chat workflow request failed", { code, requestId: req.id, callerRequestId: String(body.requestId ?? "").trim() || null,
      workspaceId, threadId, taskId, actorUserId, operation: req.method, cause: message,
      // Profile 访问失败只暴露包装文案；这里补有界因果树，保留 SQLite 原因与阶段。
      ...(code === "WORKSPACE_EXECUTION_PROFILE_STORAGE_FAILED" ? { rootCause: describeWorkspaceProfileFailure(error) } : {}) });
    ctx.onApiFailureLogged?.();
    ctx.send({ t: "api.res", id: req.id, status: Number((error as { status?: number }).status ?? 500), body: { ok: false, code, message } });
  }
}
