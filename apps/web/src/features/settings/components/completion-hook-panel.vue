<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import { message, Modal } from "ant-design-vue";
import { InfoCircleOutlined, PlusOutlined, ReloadOutlined } from "@ant-design/icons-vue";
import type {
  CompletionHookInput,
  CompletionHookRunItem,
  CompletionHookShell,
  CompletionHookTriggers,
  CompletionHookView,
  TestCompletionHookResponseBody,
} from "@codeflowai/shared";

import {
  deleteCompletionHook,
  listCompletionHookRuns,
  listCompletionHooks,
  setCompletionHookEnabled,
  testCompletionHook,
  upsertCompletionHook,
} from "../../../api/completionHook";
import { isCancelledRequestError } from "../../../api/request";
import { isDesktopShuttingDown, isDesktopWorkspace } from "../../../services/desktop";
import { useConfigStore } from "../../../store/config";

defineOptions({ name: "CompletionHookPanel" });

const props = withDefaults(defineProps<{
  active?: boolean;
  workspaceId?: string;
}>(), {
  active: true,
  workspaceId: "",
});

const config = useConfigStore();
const effectiveWorkspaceId = computed(() => String(props.workspaceId || config.workspaceId || "").trim());
/** 只有桌面本机或本机工作区能执行脚本；纯云端 Web 不提供。 */
const canUse = computed(() => config.isDesktop || isDesktopWorkspace(config, effectiveWorkspaceId.value));

const loading = ref(false);
const loadError = ref<string | null>(null);
const hooks = ref<CompletionHookView[]>([]);
const activeView = ref<"hooks" | "runs">("hooks");
const togglingId = ref<string | null>(null);
const deletingId = ref<string | null>(null);

const runs = ref<CompletionHookRunItem[]>([]);
const runsTotal = ref(0);
const runsLoading = ref(false);
const runsPage = ref(1);
const runsPageSize = 20;
const runsHookId = ref<string | null>(null);
const runsHookName = ref("");
let runsRequestSeq = 0;

const modalOpen = ref(false);
const saving = ref(false);
const testing = ref(false);
const errorMessage = ref<string | null>(null);
const testResult = ref<TestCompletionHookResponseBody | null>(null);

const form = reactive({
  id: "" as string,
  name: "",
  enabled: false,
  command: "",
  argsText: "",
  shell: "" as "" | CompletionHookShell,
  timeoutSeconds: 30,
  turnCompleted: true,
  turnError: true,
  turnInterrupted: true,
  turnAwaitingInput: true,
  orchestrationCompleted: true,
  orchestrationFailed: true,
  orchestrationCancelled: true,
  taskSuccess: true,
  taskFailed: true,
  taskTimeout: true,
});

/** 参数输入示例，换行分隔以匹配「每行一个参数」。 */
const argsPlaceholder = "示例：\n-NoProfile\n-ExecutionPolicy Bypass\n-File C:\\hooks\\notify.ps1";

/** 退出或请求取消不应展示为业务错误。 */
function shouldIgnoreRequestError(error: unknown): boolean {
  return isCancelledRequestError(error) || isDesktopShuttingDown();
}

const shellOptions = [
  { value: "", label: "直接执行命令（不经 shell）" },
  { value: "powershell", label: "PowerShell" },
  { value: "cmd", label: "CMD" },
  { value: "bash", label: "Bash" },
  { value: "sh", label: "sh" },
];

const columns = [
  { title: "名称", dataIndex: "name", key: "name", width: 180 },
  { title: "命令", dataIndex: "command", key: "command", ellipsis: true },
  { title: "触发范围", key: "triggers", width: 260 },
  { title: "启用", key: "enabled", width: 80 },
  { title: "操作", key: "actions", width: 260 },
];

const runColumns = [
  { title: "时间", key: "createdAt", width: 160 },
  { title: "钩子", key: "hookName", width: 180, ellipsis: true },
  { title: "来源", key: "source", width: 100 },
  { title: "状态", key: "state", width: 100 },
  { title: "退出码", key: "exitCode", width: 90 },
  { title: "耗时", key: "durationMs", width: 90 },
  { title: "错误码", key: "errorCode", ellipsis: true },
];

const pagination = computed(() => ({
  current: runsPage.value,
  pageSize: runsPageSize,
  total: runsTotal.value,
  showSizeChanger: false,
  showTotal: (total: number) => `共 ${total} 条记录`,
}));

/** 时间按本地时区展示，空值显示 -。 */
function formatTime(value: number | null): string {
  if (!value) return "-";
  return new Date(value).toLocaleString();
}

/** 触发范围摘要；只列出已勾选项。 */
function triggerSummary(hook: CompletionHookView): string {
  const t = hook.triggers;
  const parts: string[] = [];
  const turn = [t.turn.completed ? "完成" : "", t.turn.error ? "失败" : "", t.turn.interrupted ? "停止" : "",
    t.turn.awaitingInput ? "待补充" : ""].filter(Boolean);
  if (turn.length) parts.push(`会话·${turn.join("/")}`);
  const orch = [t.orchestration.completed ? "完成" : "", t.orchestration.failed ? "失败" : "", t.orchestration.cancelled ? "取消" : ""].filter(Boolean);
  if (orch.length) parts.push(`编排·${orch.join("/")}`);
  const task = [t.scheduledTask.success ? "成功" : "", t.scheduledTask.failed ? "失败" : "", t.scheduledTask.timeout ? "超时" : ""].filter(Boolean);
  if (task.length) parts.push(`定时任务·${task.join("/")}`);
  return parts.join("；") || "未选择";
}

function runStateLabel(state: CompletionHookRunItem["state"]): string {
  return state === "delivered" ? "成功" : state === "failed" ? "失败" : state === "interrupted" ? "已中断" : "进行中";
}

function runStateColor(state: CompletionHookRunItem["state"]): string {
  return state === "delivered" ? "green" : state === "failed" ? "red" : state === "interrupted" ? "orange" : "blue";
}

function runSourceLabel(source: CompletionHookRunItem["source"]): string {
  return source === "turn" ? "会话" : source === "orchestration" ? "编排" : "定时任务";
}

/** 列表读取失败显式提示，不保留旧数据伪装成功。 */
async function load(): Promise<void> {
  if (!canUse.value) return;
  loading.value = true;
  loadError.value = null;
  try {
    const res = await listCompletionHooks();
    if (!res.ok) {
      loadError.value = res.message;
      return;
    }
    hooks.value = res.hooks;
  } catch (error) {
    if (shouldIgnoreRequestError(error)) return;
    loadError.value = error instanceof Error ? error.message : "会话钩子读取失败";
  } finally {
    loading.value = false;
  }
}

/** 分页读取运行记录；旧请求返回不覆盖新筛选。 */
async function loadRuns(): Promise<void> {
  if (!canUse.value) return;
  const seq = ++runsRequestSeq;
  runsLoading.value = true;
  try {
    const res = await listCompletionHookRuns({
      hookId: runsHookId.value,
      offset: (runsPage.value - 1) * runsPageSize,
      limit: runsPageSize,
    });
    if (seq !== runsRequestSeq) return;
    if (!res.ok) {
      message.error(res.message);
      return;
    }
    runs.value = res.items;
    runsTotal.value = res.total;
  } catch (error) {
    if (seq === runsRequestSeq && !shouldIgnoreRequestError(error)) {
      message.error(error instanceof Error ? error.message : "运行记录读取失败");
    }
  } finally {
    if (seq === runsRequestSeq) runsLoading.value = false;
  }
}

/** 新建钩子默认启用全部触发范围，包括待补充。 */
function resetForm(): void {
  form.id = "";
  form.name = "";
  form.enabled = false;
  form.command = "";
  form.argsText = "";
  form.shell = "";
  form.timeoutSeconds = 30;
  form.turnCompleted = true;
  form.turnError = true;
  form.turnInterrupted = true;
  form.turnAwaitingInput = true;
  form.orchestrationCompleted = true;
  form.orchestrationFailed = true;
  form.orchestrationCancelled = true;
  form.taskSuccess = true;
  form.taskFailed = true;
  form.taskTimeout = true;
  errorMessage.value = null;
  testResult.value = null;
}

/** 编辑时从已保存的 trigger 填回全部范围。 */
function applyHook(hook: CompletionHookView): void {
  form.id = hook.id;
  form.name = hook.name;
  form.enabled = hook.enabled;
  form.command = hook.command;
  form.argsText = hook.args.join("\n");
  form.shell = hook.shell ?? "";
  form.timeoutSeconds = Math.round(hook.timeoutMs / 1000);
  form.turnCompleted = hook.triggers.turn.completed;
  form.turnError = hook.triggers.turn.error;
  form.turnInterrupted = hook.triggers.turn.interrupted;
  form.turnAwaitingInput = hook.triggers.turn.awaitingInput;
  form.orchestrationCompleted = hook.triggers.orchestration.completed;
  form.orchestrationFailed = hook.triggers.orchestration.failed;
  form.orchestrationCancelled = hook.triggers.orchestration.cancelled;
  form.taskSuccess = hook.triggers.scheduledTask.success;
  form.taskFailed = hook.triggers.scheduledTask.failed;
  form.taskTimeout = hook.triggers.scheduledTask.timeout;
  errorMessage.value = null;
  testResult.value = null;
}

function openCreate(): void {
  resetForm();
  modalOpen.value = true;
}

function openEdit(hook: CompletionHookView): void {
  applyHook(hook);
  modalOpen.value = true;
}

/** 保存当前面板中的全部触发开关。 */
function buildTriggers(): CompletionHookTriggers {
  return {
    turn: { completed: form.turnCompleted, error: form.turnError, interrupted: form.turnInterrupted, awaitingInput: form.turnAwaitingInput },
    orchestration: { completed: form.orchestrationCompleted, failed: form.orchestrationFailed, cancelled: form.orchestrationCancelled },
    scheduledTask: { success: form.taskSuccess, failed: form.taskFailed, timeout: form.taskTimeout },
  };
}

/** 表单收敛为保存/测试输入；args 每行一个。 */
function buildInput(): CompletionHookInput {
  return {
    id: form.id || null,
    name: form.name.trim(),
    enabled: form.enabled,
    command: form.command.trim(),
    args: form.argsText.split("\n").map(item => item.trim()).filter(Boolean),
    shell: form.shell === "" ? null : form.shell,
    timeoutMs: Math.max(1, Math.min(120, Math.round(form.timeoutSeconds))) * 1000,
    triggers: buildTriggers(),
  };
}

/** 从禁用切换为启用时确认脚本执行风险。 */
/** 启用脚本属于高危操作，保存与列表开关共用同一风险确认。 */
async function confirmEnableHook(): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    Modal.confirm({
      title: "启用会话钩子？",
      content: "脚本会以当前系统用户权限在本机执行，可读取本机文件。请确认命令来源可信；环境变量只注入白名单，不包含 API Key。",
      okText: "启用",
      cancelText: "取消",
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

/** 从禁用切换为启用时确认脚本执行风险。 */
async function confirmEnable(): Promise<boolean> {
  const current = hooks.value.find(item => item.id === form.id);
  if (!form.enabled || (current?.enabled && form.id)) return true;
  return await confirmEnableHook();
}

async function handleSave(): Promise<void> {
  if (!canUse.value) return;
  if (!await confirmEnable()) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    const res = await upsertCompletionHook(buildInput());
    if (!res.ok) {
      errorMessage.value = res.message;
      return;
    }
    applyHook(res.hook);
    modalOpen.value = false;
    message.success(form.id ? "会话钩子已保存" : "会话钩子已创建");
    await load();
  } catch (error) {
    if (shouldIgnoreRequestError(error)) return;
    errorMessage.value = error instanceof Error ? error.message : "会话钩子保存失败";
  } finally {
    saving.value = false;
  }
}

async function handleTest(): Promise<void> {
  if (!canUse.value) return;
  testing.value = true;
  errorMessage.value = null;
  testResult.value = null;
  try {
    const res = await testCompletionHook(buildInput(), effectiveWorkspaceId.value || null);
    if (!res.ok) {
      errorMessage.value = res.message;
      return;
    }
    testResult.value = res;
  } catch (error) {
    if (shouldIgnoreRequestError(error)) return;
    errorMessage.value = error instanceof Error ? error.message : "会话钩子测试运行失败";
  } finally {
    testing.value = false;
  }
}

async function handleToggle(hook: CompletionHookView, checked: boolean): Promise<void> {
  if (!canUse.value || togglingId.value) return;
  if (checked && !hook.enabled && !(await confirmEnableHook())) return;
  togglingId.value = hook.id;
  try {
    const res = await setCompletionHookEnabled(hook.id, checked);
    if (!res.ok) {
      message.error(res.message);
      return;
    }
    const index = hooks.value.findIndex(item => item.id === hook.id);
    if (index >= 0) hooks.value[index] = res.hook;
  } catch (error) {
    if (!shouldIgnoreRequestError(error)) message.error(error instanceof Error ? error.message : "会话钩子状态更新失败");
  } finally {
    togglingId.value = null;
  }
}

function confirmDelete(hook: CompletionHookView): void {
  Modal.confirm({
    title: "删除会话钩子",
    content: `确认删除“${hook.name}”？已有运行记录会保留。`,
    okText: "删除",
    okType: "danger",
    cancelText: "取消",
    onOk: async () => {
      deletingId.value = hook.id;
      try {
        const res = await deleteCompletionHook(hook.id);
        if (!res.ok) {
          message.error(res.message);
          return;
        }
        message.success("会话钩子已删除");
        await load();
        if (runsHookId.value === hook.id) {
          runsHookId.value = null;
          runsHookName.value = "";
          runsPage.value = 1;
          if (activeView.value === "runs") await loadRuns();
        }
      } catch (error) {
        if (!shouldIgnoreRequestError(error)) {
          message.error(error instanceof Error ? error.message : "会话钩子删除失败");
        }
      } finally {
        deletingId.value = null;
      }
    },
  });
}

async function openRuns(hook: CompletionHookView): Promise<void> {
  activeView.value = "runs";
  runsHookId.value = hook.id;
  runsHookName.value = hook.name;
  runsPage.value = 1;
  await loadRuns();
}

async function clearRunsFilter(): Promise<void> {
  runsHookId.value = null;
  runsHookName.value = "";
  runsPage.value = 1;
  await loadRuns();
}

async function handleRunsPageChange(page: { current?: number }): Promise<void> {
  runsPage.value = page.current ?? 1;
  await loadRuns();
}

async function handleViewChange(key: string | number): Promise<void> {
  if (key === "runs") await loadRuns();
  else await load();
}

/** 工具栏刷新按当前视图分别重载。 */
async function refresh(): Promise<void> {
  if (activeView.value === "runs") await loadRuns();
  else await load();
}

// 激活时刷新当前视图；运行记录视图不能只刷新钩子列表。
onMounted(() => { if (props.active) void refresh(); });
watch(() => props.active, (active) => { if (active) void refresh(); });
</script>

<template>
  <div class="completion-hook">
    <a-alert
      v-if="!canUse"
      class="settings-inline-note"
      type="info"
      show-icon
      message="会话钩子只在本机桌面 Client 或本机工作区可用"
      description="当前是云端 Web 工作区，脚本无法在本机执行。请在桌面客户端中配置。"
    />
    <a-alert v-else-if="loadError" type="error" show-icon :message="loadError">
      <template #action><a-button size="small" @click="load" data-analytics-event="completion_hook_panel_load">重试</a-button></template>
    </a-alert>

    <div class="completion-hook__toolbar">
      <div class="completion-hook__title">
        <h2>会话钩子</h2>
        <a-popover
          trigger="click"
          placement="bottomRight"
          :overlay-style="{ width: '560px', maxWidth: 'calc(100vw - 32px)' }"
        >
          <template #content>
            <div class="completion-hook__guide-body" :style="{ maxHeight: '60vh', overflow: 'auto' }">
              <p><strong>触发时机</strong></p>
              <ul>
                <li>会话：正常完成、真实错误、用户主动停止、待补充。待补充时，脚本通过 JSON 摘要收到问题和选项。</li>
                <li>编排：完成、失败、用户取消；</li>
                <li>定时任务：脚本任务成功、失败、超时。</li>
              </ul>
              <p>不触发：桌面更新/退出中断、客户端重启收敛、切换 Key 或工作区等系统操作；定时任务的 workflow 类型在启动时不触发，由编排完成事件覆盖。</p>
              <p><strong>执行方式</strong></p>
              <p>脚本在本机 Client 内以当前系统用户权限执行，配置只保存在本机，不上传 Server。完整事件 JSON 通过 stdin 传入，同时注入以下环境变量：</p>
              <ul class="completion-hook__vars">
                <li><code>CODEFLOW_HOOK_SOURCE</code>：turn / orchestration / scheduled_task</li>
                <li><code>CODEFLOW_HOOK_STATUS</code>：completed / error / interrupted / awaiting_input / failed / cancelled / success / timeout</li>
                <li><code>CODEFLOW_WORKSPACE_ID</code>、<code>CODEFLOW_WORKSPACE_PATH</code></li>
                <li><code>CODEFLOW_THREAD_ID</code>、<code>CODEFLOW_TURN_ID</code>、<code>CODEFLOW_ENGINE</code></li>
                <li><code>CODEFLOW_INSTANCE_ID</code>、<code>CODEFLOW_TASK_ID</code>、<code>CODEFLOW_RUN_ID</code></li>
              </ul>
              <p><strong>示例</strong></p>
              <pre class="completion-hook__example">Windows: powershell -NoProfile -ExecutionPolicy Bypass -File C:\hooks\notify.ps1
macOS:  bash /Users/me/hooks/notify.sh</pre>
              <p><strong>限制</strong></p>
              <ul>
                <li>环境变量只注入 PATH、HOME、TEMP 等白名单，不继承 API Key 等凭据；</li>
                <li>默认超时 30 秒，可配 1–120 秒；</li>
                <li>最多 4 个并发，排队上限 32；</li>
                <li>输出截断保存，日志不记录命令和参数；</li>
                <li>脚本失败不影响任务终态；崩溃或更新时可能漏一次，不自动重试；</li>
                <li>没有工作区的脚本任务，工作目录为 <code>~/.codeflowai/scheduled-tasks</code>。</li>
              </ul>
              <p><strong>测试运行</strong>：用模拟上下文执行当前表单配置，不写投递记录，也不影响真实任务。</p>
            </div>
          </template>
          <a-button type="text" size="small" class="completion-hook__info" aria-label="使用说明" data-analytics-event="completion_hook_panel_open_guide">
            <InfoCircleOutlined />
          </a-button>
        </a-popover>
      </div>
      <div class="completion-hook__actions">
        <a-tag v-if="activeView === 'runs' && runsHookId" closable @close="clearRunsFilter">会话钩子：{{ runsHookName }}</a-tag>
        <a-button :loading="activeView === 'runs' ? runsLoading : loading" @click="refresh" data-analytics-event="completion_hook_panel_refresh">
          <ReloadOutlined />
          刷新
        </a-button>
        <a-button type="primary" :disabled="!canUse" @click="openCreate" data-analytics-event="completion_hook_panel_open_create">
          <PlusOutlined />
          新建
        </a-button>
      </div>
    </div>

    <a-spin :spinning="loading" wrapper-class-name="completion-hook__body">
      <a-tabs v-model:activeKey="activeView" class="completion-hook__tabs" @change="handleViewChange">

        <a-tab-pane key="hooks" tab="会话钩子">
          <a-table
            class="completion-hook__table"
            :columns="columns"
            :data-source="hooks"
            :pagination="false"
            row-key="id"
            size="small"
            :scroll="{ x: 1000, y: '100%' }"
            :locale="{ emptyText: '暂无会话钩子，点击「新建钩子」创建' }"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'name'">
                <div class="completion-hook__name">{{ record.name }}</div>
              </template>
              <template v-else-if="column.key === 'command'">
                <span class="completion-hook__command" :title="record.command">{{ record.command || "未配置命令" }}</span>
              </template>
              <template v-else-if="column.key === 'triggers'">
                <span class="completion-hook__triggers-summary">{{ triggerSummary(record) }}</span>
              </template>
              <template v-else-if="column.key === 'enabled'">
                <a-switch
                  :checked="record.enabled"
                  :loading="togglingId === record.id"
                  :disabled="Boolean(togglingId) || !canUse"
                  :aria-label="`启用 ${record.name}`"
                  @change="(checked: boolean | string | number) => handleToggle(record, Boolean(checked))"
                />
              </template>
              <template v-else-if="column.key === 'actions'">
                <a-space>
                  <a-button size="small" aria-label="编辑" @click="openEdit(record)" data-analytics-event="completion_hook_panel_open_edit">编辑</a-button>
                  <a-button size="small" aria-label="运行记录" @click="openRuns(record)" data-analytics-event="completion_hook_panel_open_runs">记录</a-button>
                  <a-button size="small" danger :loading="deletingId === record.id" aria-label="删除" @click="confirmDelete(record)" data-analytics-event="completion_hook_panel_confirm_delete">删除</a-button>
                </a-space>
              </template>
            </template>
          </a-table>
        </a-tab-pane>

        <a-tab-pane key="runs" tab="运行记录">
          <a-table
            class="completion-hook__table"
            :columns="runColumns"
            :data-source="runs"
            :pagination="pagination"
            row-key="id"
            size="small"
            :loading="runsLoading"
            :scroll="{ x: 900, y: '100%' }"
            :locale="{ emptyText: '暂无运行记录' }"
            @change="handleRunsPageChange"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'createdAt'">{{ formatTime(record.createdAt) }}</template>
              <template v-else-if="column.key === 'hookName'">{{ record.hookName }}</template>
              <template v-else-if="column.key === 'source'">{{ runSourceLabel(record.source) }}</template>
              <template v-else-if="column.key === 'state'">
                <a-tag :color="runStateColor(record.state)">{{ runStateLabel(record.state) }}</a-tag>
              </template>
              <template v-else-if="column.key === 'exitCode'">{{ record.exitCode ?? "-" }}</template>
              <template v-else-if="column.key === 'durationMs'">{{ record.durationMs == null ? "-" : `${record.durationMs} ms` }}</template>
              <template v-else-if="column.key === 'errorCode'">{{ record.errorCode ?? "-" }}</template>
            </template>
          </a-table>
        </a-tab-pane>
      </a-tabs>
    </a-spin>

    <a-modal
      v-model:open="modalOpen"
      :title="form.id ? '编辑会话钩子' : '新建会话钩子'"
      :width="720"
      :footer="null"
      destroy-on-close
    >
      <a-form layout="vertical" :colon="false" :disabled="!canUse" class="completion-hook__form">
        <a-alert v-if="errorMessage" class="completion-hook__modal-alert" type="error" show-icon :message="errorMessage" />
        <a-row :gutter="12">
          <a-col :span="16">
            <a-form-item label="名称">
              <a-input v-model:value="form.name" :maxlength="200" placeholder="例如：完成任务通知" />
            </a-form-item>
          </a-col>
          <a-col :span="8">
            <a-form-item label="启用">
              <a-switch v-model:checked="form.enabled" />
            </a-form-item>
          </a-col>
        </a-row>
        <a-form-item label="命令" extra="可执行文件或脚本路径；选择执行方式后会作为解释器参数执行">
          <a-input v-model:value="form.command" placeholder="例如 C:\hooks\notify.ps1 或 /Users/me/hooks/notify.sh" />
        </a-form-item>
        <a-form-item label="参数（每行一个）">
          <a-textarea
            v-model:value="form.argsText"
            :rows="4"
            :placeholder="argsPlaceholder"
          />
        </a-form-item>
        <a-row :gutter="12">
          <a-col :span="14">
            <a-form-item label="执行方式">
              <a-select v-model:value="form.shell" :options="shellOptions" />
            </a-form-item>
          </a-col>
          <a-col :span="10">
            <a-form-item label="超时（秒）">
              <a-input-number v-model:value="form.timeoutSeconds" :min="1" :max="120" :precision="0" />
            </a-form-item>
          </a-col>
        </a-row>
        <a-form-item label="触发范围">
          <div class="completion-hook__trigger-groups">
            <div class="completion-hook__trigger-group">
              <span class="completion-hook__group-title">会话</span>
              <a-checkbox v-model:checked="form.turnCompleted">完成</a-checkbox>
              <a-checkbox v-model:checked="form.turnError">失败</a-checkbox>
              <a-checkbox v-model:checked="form.turnInterrupted">用户停止</a-checkbox>
              <a-checkbox v-model:checked="form.turnAwaitingInput">待补充</a-checkbox>
            </div>
            <div class="completion-hook__trigger-group">
              <span class="completion-hook__group-title">编排</span>
              <a-checkbox v-model:checked="form.orchestrationCompleted">完成</a-checkbox>
              <a-checkbox v-model:checked="form.orchestrationFailed">失败</a-checkbox>
              <a-checkbox v-model:checked="form.orchestrationCancelled">取消</a-checkbox>
            </div>
            <div class="completion-hook__trigger-group">
              <span class="completion-hook__group-title">定时任务</span>
              <a-checkbox v-model:checked="form.taskSuccess">成功</a-checkbox>
              <a-checkbox v-model:checked="form.taskFailed">失败</a-checkbox>
              <a-checkbox v-model:checked="form.taskTimeout">超时</a-checkbox>
            </div>
          </div>
        </a-form-item>
        <a-space class="completion-hook__modal-actions">
          <a-button type="primary" :loading="saving" :disabled="!canUse" @click="handleSave" data-analytics-event="completion_hook_panel_handle_save">保存</a-button>
          <a-button :loading="testing" :disabled="!canUse || !form.command.trim()" @click="handleTest" data-analytics-event="completion_hook_panel_handle_test">测试运行</a-button>
          <a-button @click="modalOpen = false" data-analytics-event="completion_hook_panel_modal_open">取消</a-button>
        </a-space>
        <a-alert
          v-if="testResult"
          class="completion-hook__test-result"
          :type="testResult.timedOut || testResult.exitCode !== 0 ? 'warning' : 'success'"
          show-icon
          :message="testResult.timedOut ? '测试运行超时' : testResult.exitCode === 0 ? '测试运行成功' : `测试运行结束，退出码 ${testResult.exitCode ?? 'unknown'}`"
        >
          <template #description>
            <div v-if="testResult.errorMessage">{{ testResult.errorMessage }}</div>
            <pre v-if="testResult.outputExcerpt" class="completion-hook__output">{{ testResult.outputExcerpt }}</pre>
          </template>
        </a-alert>
      </a-form>
    </a-modal>
  </div>
</template>

<style scoped>
.completion-hook {
  display: flex;
  flex-direction: column;
  gap: 14px;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

.completion-hook > :deep(.ant-alert) {
  flex: 0 0 auto;
}

.completion-hook__toolbar {
  flex: 0 0 auto;
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  width: 100%;
}

.completion-hook__body {
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.completion-hook__body :deep(.ant-spin-container) {
  display: flex;
  flex-direction: column;
  flex: 1 1 0;
  min-height: 0;
}

.completion-hook__tabs {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  min-height: 0;
}

.completion-hook__tabs :deep(.ant-tabs-nav) {
  flex: 0 0 auto;
  margin-bottom: 12px;
}

.completion-hook__tabs :deep(.ant-tabs-content-holder),
.completion-hook__tabs :deep(.ant-tabs-content),
.completion-hook__tabs :deep(.ant-tabs-tabpane) {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  min-height: 0;
}

.completion-hook__table {
  display: flex;
  flex-direction: column;
  flex: 1 1 0;
  width: 100%;
  min-height: 0;
  overflow: hidden;
}

.completion-hook__table :deep(.ant-spin-nested-loading),
.completion-hook__table :deep(.ant-spin-container),
.completion-hook__table :deep(.ant-table),
.completion-hook__table :deep(.ant-table-container) {
  display: flex;
  flex-direction: column;
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  height: 100%;
  max-width: 100%;
}

.completion-hook__table :deep(.ant-table-content) {
  flex: 1;
  min-width: 0;
  min-height: 0;
  max-width: 100%;
  overflow: auto;
}

.completion-hook__table :deep(.ant-table-header) {
  flex: 0 0 auto;
}

.completion-hook__table :deep(.ant-table-body) {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto !important;
}

.completion-hook__table :deep(.ant-table-pagination) {
  flex: 0 0 auto;
}

.completion-hook__title {
  display: flex;
  align-items: center;
  gap: 2px;
}

.completion-hook__title h2 {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
}

.completion-hook__info {
  color: var(--app-muted);
}

.completion-hook__actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}

.completion-hook__guide-body {
  color: var(--app-muted);
  font-size: 12px;
  line-height: 1.7;
}

.completion-hook__guide-body p {
  margin: 0 0 6px;
}

.completion-hook__guide-body ul {
  margin: 0 0 10px;
  padding-left: 18px;
}

.completion-hook__vars code,
.completion-hook__guide-body code {
  font-size: 11px;
}

.completion-hook__example,
.completion-hook__output {
  margin: 0 0 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--app-bg);
  color: var(--app-text);
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.completion-hook__name {
  font-weight: 600;
}

.completion-hook__command,
.completion-hook__triggers-summary {
  color: var(--app-muted);
  font-size: 12px;
}

.completion-hook__modal-alert {
  margin-bottom: 10px;
}

.completion-hook__form :deep(.ant-form-item) {
  margin-bottom: 10px;
}

.completion-hook__form :deep(.ant-form-item-label) {
  padding-bottom: 2px;
}

.completion-hook__trigger-groups {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 22px;
}

.completion-hook__trigger-group {
  display: flex;
  align-items: center;
  gap: 2px;
}

.completion-hook__group-title {
  margin-right: 4px;
  color: var(--app-text);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.completion-hook__modal-actions {
  margin-top: 2px;
}

.completion-hook__test-result {
  margin-top: 12px;
}
</style>
