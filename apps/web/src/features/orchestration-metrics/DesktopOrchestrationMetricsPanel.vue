<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, reactive, ref, watch } from "vue";
import type { OrchestrationMetricCollectResponse } from "@codeflowai/shared";
import { useConfigStore } from "../../store/config";
import { useWorkspacesStore } from "../../store/workspaces";
import { isDesktopWorkspace, requestDesktopApi } from "../../services/desktop";
import { createBrowserUuid } from "../../utils/browserUuid";
import { createDesktopMetricsReader, createDesktopMetricsState, readDesktopMetricToken, summarizeDesktopMetrics } from "./desktopOrchestrationMetrics";

const config = useConfigStore();
const workspaces = useWorkspacesStore();
const selectedWorkspaceId = ref("");
const state = reactive(createDesktopMetricsState());
const reader = createDesktopMetricsReader(requestDesktopApi<OrchestrationMetricCollectResponse>, state);
const summary = computed(() => summarizeDesktopMetrics(state.pages));
const lastPage = computed(() => state.pages.at(-1));
const localWorkspaceIds = computed(() => (config.desktopClient?.workspaceIds ?? []).filter(id => isDesktopWorkspace(config, id)));
const workspaceOptions = computed(() => localWorkspaceIds.value.map(id => ({
  value: id,
  label: workspaces.workspaces.find(item => String(item.id) === id)?.title || id,
})));
const nodeColumns = [
  { title: "节点", dataIndex: "nodeLabel", key: "nodeLabel" },
  { title: "状态", dataIndex: "status", key: "status" },
  { title: "尝试", dataIndex: "attemptNo", key: "attemptNo" },
  { title: "耗时", dataIndex: "durationMs", key: "durationMs" },
];
const traceColumns = [
  { title: "模型 / 引擎", dataIndex: "model", key: "model" },
  { title: "输入 Token", dataIndex: "inputTokens", key: "inputTokens" },
  { title: "输出 Token", dataIndex: "outputTokens", key: "outputTokens" },
  { title: "总 Token", dataIndex: "totalTokens", key: "totalTokens" },
  { title: "耗时", dataIndex: "durationMs", key: "durationMs" },
  { title: "证据 / Trace 标识", dataIndex: "evidenceStatus", key: "evidenceStatus" },
];
const runStatusLabels: Record<string, string> = {
  pending: "等待中", running: "运行中", paused: "已暂停",
  "waiting-start": "等待启动", "waiting-approval": "等待审核", "waiting-feedback": "等待补充",
  completed: "已完成", failed: "失败", cancelled: "已取消",
};

/** 运行状态中文标签；未知状态原样展示，避免出现空白。 */
function runStatusLabel(status: string): string {
  return runStatusLabels[status] ?? status;
}

/** 运行状态标签色，与中文状态语义一致。 */
function runStatusColor(status: string): string {
  if (status === "completed") return "success";
  if (status === "failed") return "error";
  if (status === "running") return "processing";
  if (status === "paused" || status.startsWith("waiting")) return "warning";
  return "default";
}

/** 数值仅格式化真实已记录值；缺失证据明确显示未记录。 */
function count(value: number | null | undefined): string {
  return value == null ? "未记录" : value.toLocaleString("zh-CN");
}

/** 卡片主值缺失证据时用破折号占位，避免把“未记录”放大成统计数值。 */
function headlineCount(value: number | null | undefined): string {
  return value == null ? "—" : value.toLocaleString("zh-CN");
}

/** 精确耗时文案，供悬停提示保留原始换算值。 */
function exactDuration(value: number | null | undefined): string {
  return value == null ? "未记录" : `${(value / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} 秒`;
}

/** 耗时按量级取整展示：1 分钟内保留小数秒，以上向下取整到分或小时分，避免夸大。 */
function duration(value: number | null | undefined): string {
  if (value == null) return "未记录";
  if (value < 60_000) return exactDuration(value);
  const totalSeconds = Math.floor(value / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  if (hours > 0) return minutes ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  return totalSeconds % 60 ? `${Math.floor(totalSeconds / 60)} 分 ${totalSeconds % 60} 秒` : `${Math.floor(totalSeconds / 60)} 分`;
}

/** 卡片主值耗时：缺失证据时用破折号占位，与 Token 卡片口径一致。 */
function headlineDuration(value: number | null | undefined): string {
  return value == null ? "—" : duration(value);
}

/** 固定宽度补零采集时间，避免位数变化导致状态行抖动。 */
function collectedAt(value: number | undefined): string {
  if (value == null) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  const date = new Date(value);
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 成功仅提交当前范围；失败由本面板记录结构化上下文并展示失败态。 */
async function load(): Promise<void> {
  const requestId = createBrowserUuid();
  try {
    await reader.load(requestId);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return;
    console.error("[desktop-orchestration-metrics]", {
      code: state.error?.code ?? "DESKTOP_METRICS_COLLECT_FAILED", requestId,
      workspaceId: state.workspaceId, method: "orch.metrics.collect",
      rootCause: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 刷新从第一页重读，成功前不展示旧快照作为本次结果。 */
function refresh(): void {
  reader.select(selectedWorkspaceId.value);
  if (selectedWorkspaceId.value) void load();
}

watch([() => config.workspaceId, () => localWorkspaceIds.value.join("\n")], () => {
  const current = String(config.workspaceId ?? "");
  if (localWorkspaceIds.value.includes(current)) selectedWorkspaceId.value = current;
  else if (!localWorkspaceIds.value.includes(selectedWorkspaceId.value)) selectedWorkspaceId.value = localWorkspaceIds.value[0] ?? "";
}, { immediate: true });
watch(selectedWorkspaceId, refresh, { immediate: true });
onDeactivated(reader.cancel);
onBeforeUnmount(reader.cancel);
onActivated(() => {
  if (selectedWorkspaceId.value && !state.loading && !state.pages.length && !state.error) void load();
});
</script>

<template>
  <section class="desktop-metrics" aria-label="本机编排度量">
    <div class="desktop-metrics__toolbar">
      <a-select v-model:value="selectedWorkspaceId" :options="workspaceOptions" :disabled="!workspaceOptions.length" placeholder="选择本机工作区" aria-label="本机工作区" class="desktop-metrics__workspace" />
      <a-button :loading="state.loading" :disabled="!selectedWorkspaceId" @click="refresh" data-analytics-event="desktop_orchestration_metrics_panel_refresh">刷新</a-button>
      <div v-if="summary.instances.length" class="desktop-metrics__summary">
        已加载 {{ summary.instances.length }} 条运行（{{ lastPage?.hasMore ? "仍有后续" : "已全部加载" }}）· {{ summary.nodes.length }} 节点 · 最近采集 {{ collectedAt(lastPage?.collectedAt) }}
      </div>
    </div>
    <div class="desktop-metrics__scroll">
      <div class="desktop-metrics__note">
        <span class="desktop-metrics__note-title">本机运行事实</span>
        <span>仅统计此设备、所选工作区已加载的编排记录，未登录或 Server 断开时也可读取。</span>
        <a-tooltip title="Token 为已记录用量，账单与账号汇总请切换「账号 / 企业云端分析」。">
          <span class="desktop-metrics__note-more" tabindex="0">说明</span>
        </a-tooltip>
      </div>
      <a-alert v-if="state.error" type="error" show-icon message="本机度量采集失败，请刷新重试" :description="`${state.error.message}（${state.error.code}；requestId: ${state.error.requestId}）已加载事实仅代表此前成功的分页。`" />
      <a-empty v-if="!config.localRuntimeReady" description="本机运行时尚未就绪" />
      <a-empty v-else-if="!selectedWorkspaceId" description="暂无可读取的本机工作区；共享或其他设备的数据请进入云端分析" />
      <div v-else-if="state.loading && !state.pages.length" class="desktop-metrics__loading"><a-spin /><div>正在读取本机运行事实</div></div>
      <a-empty v-else-if="state.pages.length && !summary.instances.length" description="此工作区暂无编排运行记录" />
      <template v-else-if="summary.instances.length">
        <div class="desktop-metrics__cards">
          <a-card size="small">
            <div :title="exactDuration(summary.durationMs)"><a-statistic title="已记录运行耗时合计" :value="headlineDuration(summary.durationMs)" /></div>
            <div>{{ summary.durationSamples }} / {{ summary.instances.length }} 条有耗时事实</div>
          </a-card>
          <a-card size="small">
            <a-statistic title="已记录 Token 合计" :value="headlineCount(summary.tokens.total)" />
            <div>输入 {{ count(summary.tokens.input) }} · 输出 {{ count(summary.tokens.output) }}</div>
            <div>{{ summary.tokens.measuredTraces }} / {{ summary.traces.length }} 条字段完整</div>
          </a-card>
          <a-card size="small"><a-statistic title="Trace 记录" :value="summary.traces.length" /><div>{{ summary.incompleteTraceCount }} 条证据不完整</div></a-card>
          <a-card size="small"><a-statistic title="原始引擎事件" :value="summary.rawEngineEventCount" /><div>会话事件 {{ count(summary.conversationEventCount) }}</div></a-card>
        </div>
        <a-alert v-if="summary.missingRawTraceCount || summary.invalidPayloadCount" type="warning" show-icon :message="`证据缺口：${summary.missingRawTraceCount} 条运行缺少原始 Trace，${summary.invalidPayloadCount} 条运行存在无效源数据`" />
        <a-collapse>
          <a-collapse-panel v-for="run in summary.instances" :key="run.sourceInstanceId">
            <template #header>
              <div class="desktop-metrics__run-header">
                <span class="desktop-metrics__run-title" :title="run.titleSummary">{{ run.titleSummary }}</span>
                <a-tag :color="runStatusColor(run.status)">{{ runStatusLabel(run.status) }}</a-tag>
                <span class="desktop-metrics__run-duration" :title="exactDuration(run.durationMs)">{{ duration(run.durationMs) }}</span>
              </div>
            </template>
            <div class="desktop-metrics__identity">运行 ID：{{ run.sourceInstanceId }} · 流程：{{ run.workflowName }} · 会话事件 {{ run.conversationEventCount }} · 原始事件 {{ run.rawEngineEventCount }}</div>
            <div class="desktop-metrics__section-title">节点执行</div>
            <a-table size="small" :columns="nodeColumns" :data-source="summary.nodes.filter(node => node.sourceInstanceId === run.sourceInstanceId)" row-key="nodeExecutionId" :pagination="false" :scroll="{ x: 480 }">
              <template #bodyCell="{ column, record }"><template v-if="column.key === 'durationMs'"><span :title="exactDuration(record.durationMs)">{{ duration(record.durationMs) }}</span></template></template>
            </a-table>
            <div class="desktop-metrics__section-title">Trace 记录</div>
            <a-table size="small" :columns="traceColumns" :data-source="summary.traces.filter(trace => trace.sourceInstanceId === run.sourceInstanceId)" row-key="promptSnapshotId" :pagination="false" :scroll="{ x: 780 }">
              <template #emptyText>暂无已持久化的 Prompt / Trace 记录</template>
              <template #bodyCell="{ column, record }">
                <template v-if="column.key === 'model'">{{ record.model || record.engine }}</template>
                <template v-else-if="['inputTokens', 'outputTokens', 'totalTokens'].includes(column.key)">{{ count(readDesktopMetricToken(record, column.key)) }}</template>
                <template v-else-if="column.key === 'durationMs'"><span :title="exactDuration(record.durationMs)">{{ duration(record.durationMs) }}</span></template>
                <template v-else-if="column.key === 'evidenceStatus'">
                  <a-tag :color="record.evidenceStatus === 'complete' ? 'success' : 'warning'">{{ record.evidenceStatus === 'complete' ? '完整' : '不完整' }}</a-tag>
                  <div>{{ record.evidenceReasons.join('、') }}</div>
                  <div>Prompt：{{ record.promptSnapshotId }}</div><div>Thread：{{ record.threadId }} · Turn：{{ record.turnId }}</div>
                </template>
              </template>
            </a-table>
          </a-collapse-panel>
        </a-collapse>
      </template>
      <div v-if="lastPage?.hasMore" class="desktop-metrics__more"><a-button :loading="state.loading" :disabled="Boolean(state.error)" @click="load" data-analytics-event="desktop_orchestration_metrics_panel_load">加载更多运行记录</a-button></div>
    </div>
  </section>
</template>

<style scoped>
.desktop-metrics {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  gap: 12px;
}
.desktop-metrics__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  padding-inline: max(0px, calc((100% - 1200px) / 2));
}
.desktop-metrics__workspace { flex: 0 1 260px; min-width: 160px; width: 260px; }
.desktop-metrics__summary { margin-left: auto; color: var(--app-muted); font-size: 12px; }
.desktop-metrics__scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: grid;
  grid-auto-rows: max-content;
  align-content: start;
  gap: 12px;
  padding-inline: max(0px, calc((100% - 1200px) / 2));
  padding-bottom: 12px;
}
.desktop-metrics__note { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; color: var(--app-muted); font-size: 12px; }
.desktop-metrics__note-title { font-weight: 600; }
.desktop-metrics__note-more { cursor: help; text-decoration: underline dotted; }
.desktop-metrics__cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }
.desktop-metrics :deep(.ant-collapse-header-text) { min-width: 0; }
.desktop-metrics__run-header { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; }
.desktop-metrics__run-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desktop-metrics__run-header :deep(.ant-tag) { margin-inline-end: 0; flex-shrink: 0; }
.desktop-metrics__run-duration { flex-shrink: 0; color: var(--app-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.desktop-metrics__identity { margin-bottom: 12px; overflow-wrap: anywhere; }
.desktop-metrics__section-title { margin: 8px 0 6px; font-weight: 600; }
.desktop-metrics__loading, .desktop-metrics__more { padding: 24px; text-align: center; }
</style>
