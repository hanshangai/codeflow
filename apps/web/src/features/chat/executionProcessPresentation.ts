import type { ConversationItem, ManagedServiceSnapshot } from "@codeflowai/shared";
import {
  formatManagedServiceDuration,
  isManagedServiceFailure,
  managedServiceDurationMs,
  managedServiceStateDescription,
  managedServiceStatusLabel,
} from "./managedServicePresentation";

export type ExecutionProcessStep = {
  id: string;
  label: string;
  detail: string;
  status: "running" | "completed" | "failed" | "waiting";
};

export type ExecutionProcess = {
  summary: string;
  status: "running" | "completed" | "failed" | "waiting" | "stopped";
  steps: ExecutionProcessStep[];
};

/** 将会话条目和托管进程快照投影为不含输入、输出正文的执行摘要。 */
export function buildExecutionProcess(
  items: readonly ConversationItem[],
  services: readonly ManagedServiceSnapshot[],
  running: boolean,
  now: number,
): ExecutionProcess {
  const scopedItems = items.slice(findLatestUserMessageIndex(items));
  const latestUserCreatedAt = scopedItems[0]?.kind === "message" && scopedItems[0].role === "user"
    ? scopedItems[0].createdAt : undefined;
  const steps: ExecutionProcessStep[] = [];
  const stepIndexes = new Map<string, number>();
  for (const item of scopedItems) {
    const step = conversationStep(item);
    if (!step) continue;
    const existingIndex = stepIndexes.get(step.id);
    if (existingIndex === undefined) {
      stepIndexes.set(step.id, steps.length);
      steps.push(step);
    } else {
      steps[existingIndex] = step;
    }
  }
  const latestServices = new Map<string, ManagedServiceSnapshot>();
  for (const service of services.filter(item => isServiceRelevant(item, latestUserCreatedAt))) {
    const current = latestServices.get(service.serviceId);
    if (!current || service.startedAt >= current.startedAt) latestServices.set(service.serviceId, service);
  }
  for (const service of latestServices.values()) steps.push(managedServiceStep(service, now));

  const hasError = scopedItems.some(item => item.kind === "systemMessage" && item.type === "error");
  const failedService = [...latestServices.values()].some(isManagedServiceFailure);
  const stopped = scopedItems.some(item => item.kind === "systemMessage" && item.type === "warning" && item.code === "turn_interrupted");
  const waiting = scopedItems.some(item => item.kind === "approvalRequest" && item.state === "pending"
    || item.kind === "userInputRequest" && item.state === "pending" && item.delivery !== "async");
  const failed = hasError || failedService;
  const status = failed ? "failed" : waiting ? "waiting" : stopped ? "stopped" : running ? "running" : "completed";
  const errorItem = scopedItems.find(item => item.kind === "systemMessage" && item.type === "error");
  const errorCode = errorItem?.kind === "systemMessage" ? errorItem.code : null;
  const activeStep = [...steps].reverse().find(step => step.status === "running" || step.status === "waiting");
  const failedStep = [...steps].reverse().find(step => step.status === "failed");
  const summary = status === "failed"
    ? errorCode ? `执行失败 · ${errorCode}` : failedStep ? `${failedStep.label}失败 · ${failedStep.detail}` : "执行失败"
    : status === "waiting" ? "等待您的处理"
      : status === "stopped" ? "执行已停止"
        : status === "running" ? activeStep ? `正在${activeStep.label}` : "AI 正在处理"
          : "执行完成";
  return { summary, status, steps };
}

/** 保留运行中的长驻服务，剔除最近用户回合之前已结束的旧进程。 */
function isServiceRelevant(item: ManagedServiceSnapshot, latestUserCreatedAt: number | undefined): boolean {
  if (latestUserCreatedAt === undefined || item.status === "starting" || item.status === "ready") return true;
  return item.startedAt >= latestUserCreatedAt;
}

/** 从最近一条用户消息开始展示，隔离此前回合的错误和执行步骤。 */
function findLatestUserMessageIndex(items: readonly ConversationItem[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === "message" && item.role === "user") return index;
  }
  return 0;
}

/** 只把安全的工具类别、状态和耗时放入执行时间线。 */
function conversationStep(item: ConversationItem): ExecutionProcessStep | null {
  if (item.kind === "tool") {
    const label = safeToolLabel(item.toolType);
    const status = item.status === "started" ? "running"
      : item.status === "failed" || item.status === "incomplete" ? "failed" : "completed";
    const detail = item.status === "failed" ? "执行失败"
      : item.status === "incomplete" ? "未正常结束"
      : item.status === "started" ? "正在执行"
        : typeof item.durationMs === "number" ? `耗时 ${formatManagedServiceDuration(item.durationMs)}` : "已完成";
    return { id: item.id, label, detail, status };
  }
  if (item.kind === "review") return {
    id: item.id, label: "代码评审", detail: item.state === "started" ? "正在评审" : "已完成",
    status: item.state === "started" ? "running" : "completed",
  };
  if (item.kind === "explore") return {
    id: item.id, label: "探索项目", detail: item.status === "exploring" ? "正在探索" : "已完成",
    status: item.status === "exploring" ? "running" : "completed",
  };
  if (item.kind === "subagent") return {
    id: item.id, label: "协作任务", detail: item.status === "running" ? "正在执行" : item.status === "failed" ? "执行失败" : "已完成",
    status: item.status === "running" ? "running" : item.status === "failed" ? "failed" : "completed",
  };
  if (item.kind === "systemMessage" && item.type === "error") return {
    id: item.id, label: "执行错误", detail: item.code ? `错误码 ${item.code}` : "执行失败", status: "failed",
  };
  if (item.kind === "systemMessage" && item.type === "warning" && item.code === "turn_interrupted") return {
    id: item.id, label: "执行已停止", detail: "已按请求中断", status: "completed",
  };
  if (item.kind === "approvalRequest" && item.state === "pending"
    || item.kind === "userInputRequest" && item.state === "pending" && item.delivery !== "async") return {
    id: item.id, label: "等待您的处理", detail: "需要继续执行", status: "waiting",
  };
  return null;
}

/** 将工具名称归一化为不包含命令参数或路径的类别文案。 */
function safeToolLabel(toolType: string): string {
  const normalized = toolType.toLowerCase();
  if (normalized.includes("command") || normalized.includes("shell")) return "执行命令";
  if (normalized.includes("read")) return "读取文件";
  if (normalized.includes("write")) return "修改文件";
  if (normalized.includes("search")) return "搜索内容";
  if (normalized.includes("browser")) return "浏览网页";
  return "工具执行";
}

/** 复用托管进程状态说明，保留失败退出码与耗时。 */
function managedServiceStep(item: ManagedServiceSnapshot, now: number): ExecutionProcessStep {
  const failed = isManagedServiceFailure(item);
  const status = failed ? "failed" : item.status === "starting" ? "waiting"
    : item.status === "ready" ? "running" : "completed";
  const duration = managedServiceDurationMs(item, now);
  const detail = [
    duration === null ? null : `${item.status === "exited" || item.status === "stopped" ? "耗时" : "已运行"} ${formatManagedServiceDuration(duration)}`,
    managedServiceStatusLabel(item),
    failed ? managedServiceStateDescription(item) : null,
  ].filter((value, index, values) => value && (index === 0 || value !== values[index - 1])).join(" · ");
  return { id: `service:${item.serviceId}:${item.startedAt}`, label: item.displayName || "托管进程", detail, status };
}
