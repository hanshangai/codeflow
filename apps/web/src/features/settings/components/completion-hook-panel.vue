<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import { message, Modal } from "ant-design-vue";
import type {
  CompletionHookConfigView,
  CompletionHookShell,
  TestCompletionHookResponseBody,
  UpdateCompletionHookConfigInput,
} from "@codeflowai/shared";

import { useApiContext } from "../../../composables/useApiContext";
import { getCompletionHook, saveCompletionHook, testCompletionHook } from "../../../api/completionHook";
import { isDesktopWorkspace } from "../../../services/desktop";
import { useConfigStore } from "../../../store/config";

defineOptions({ name: "CompletionHookPanel" });

const props = withDefaults(defineProps<{
  active?: boolean;
  surface?: "default" | "h5";
  workspaceId?: string;
}>(), {
  active: true,
  surface: "default",
  workspaceId: "",
});

const config = useConfigStore();
const { ctx } = useApiContext();
const effectiveWorkspaceId = computed(() => String(props.workspaceId || config.workspaceId || "").trim());
/** 只有桌面本机或本机工作区能执行脚本；纯云端 Web 不提供。 */
const canUse = computed(() => config.isDesktop || isDesktopWorkspace(config, effectiveWorkspaceId.value));

const loading = ref(false);
const saving = ref(false);
const testing = ref(false);
const loadError = ref<string | null>(null);
const loadedEnabled = ref(false);
const testResult = ref<TestCompletionHookResponseBody | null>(null);

const form = reactive({
  enabled: false,
  command: "",
  argsText: "",
  shell: "" as "" | CompletionHookShell,
  timeoutSeconds: 30,
  turnCompleted: true,
  turnError: true,
  turnInterrupted: true,
  orchestrationCompleted: true,
  orchestrationFailed: true,
  orchestrationCancelled: true,
  taskSuccess: true,
  taskFailed: true,
  taskTimeout: true,
});

const shellOptions = [
  { value: "", label: "直接执行命令（不经 shell）" },
  { value: "powershell", label: "PowerShell" },
  { value: "cmd", label: "CMD" },
  { value: "bash", label: "Bash" },
  { value: "sh", label: "sh" },
];

/** 把接口配置写回表单；args 每行一个，避免空格拆分歧义。 */
function applyConfig(value: CompletionHookConfigView): void {
  form.enabled = value.enabled;
  form.command = value.command;
  form.argsText = value.args.join("\n");
  form.shell = value.shell ?? "";
  form.timeoutSeconds = Math.round(value.timeoutMs / 1000);
  form.turnCompleted = value.triggers.turn.completed;
  form.turnError = value.triggers.turn.error;
  form.turnInterrupted = value.triggers.turn.interrupted;
  form.orchestrationCompleted = value.triggers.orchestration.completed;
  form.orchestrationFailed = value.triggers.orchestration.failed;
  form.orchestrationCancelled = value.triggers.orchestration.cancelled;
  form.taskSuccess = value.triggers.scheduledTask.success;
  form.taskFailed = value.triggers.scheduledTask.failed;
  form.taskTimeout = value.triggers.scheduledTask.timeout;
  loadedEnabled.value = value.enabled;
}

/** 把表单收敛为保存/测试请求体。 */
function buildConfig(): UpdateCompletionHookConfigInput {
  return {
    enabled: form.enabled,
    command: form.command.trim(),
    args: form.argsText.split("\n").map(item => item.trim()).filter(Boolean),
    shell: form.shell === "" ? null : form.shell,
    timeoutMs: Math.max(1, Math.min(120, Math.round(form.timeoutSeconds))) * 1000,
    triggers: {
      turn: { completed: form.turnCompleted, error: form.turnError, interrupted: form.turnInterrupted },
      orchestration: { completed: form.orchestrationCompleted, failed: form.orchestrationFailed, cancelled: form.orchestrationCancelled },
      scheduledTask: { success: form.taskSuccess, failed: form.taskFailed, timeout: form.taskTimeout },
    },
  };
}

/** 读取配置；失败显式展示，不保留旧值伪装成功。 */
async function load(): Promise<void> {
  if (!canUse.value) return;
  loading.value = true;
  loadError.value = null;
  try {
    const res = await getCompletionHook(ctx.value);
    if (!res.ok) {
      loadError.value = res.message;
      return;
    }
    applyConfig(res.config);
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : "会话钩子配置读取失败";
  } finally {
    loading.value = false;
  }
}

/** 首次启用前确认风险；用户取消则不保存。 */
async function confirmEnable(): Promise<boolean> {
  if (!form.enabled || loadedEnabled.value) return true;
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

/** 保存配置；启用状态变化时先确认风险。 */
async function handleSave(): Promise<void> {
  if (!canUse.value) return;
  if (!await confirmEnable()) return;
  saving.value = true;
  try {
    const res = await saveCompletionHook(ctx.value, buildConfig());
    if (!res.ok) {
      message.error(res.message);
      return;
    }
    applyConfig(res.config);
    testResult.value = null;
    message.success("会话钩子配置已保存");
  } catch (error) {
    message.error(error instanceof Error ? error.message : "会话钩子配置保存失败");
  } finally {
    saving.value = false;
  }
}

/** 测试运行当前表单，不写投递记录。 */
async function handleTest(): Promise<void> {
  if (!canUse.value) return;
  testing.value = true;
  testResult.value = null;
  try {
    const res = await testCompletionHook(ctx.value, buildConfig(), effectiveWorkspaceId.value || null);
    if (!res.ok) {
      message.error(res.message);
      return;
    }
    testResult.value = res;
  } catch (error) {
    message.error(error instanceof Error ? error.message : "会话钩子测试运行失败");
  } finally {
    testing.value = false;
  }
}

const testResultType = computed(() => {
  const result = testResult.value;
  if (!result) return "info" as const;
  // 退出码为 null（被信号终止）同样算失败，不显示成功。
  return result.timedOut || result.exitCode !== 0 ? "warning" as const : "success" as const;
});

onMounted(() => { if (props.active) void load(); });
watch(() => props.active, (active) => { if (active) void load(); });
</script>

<template>
  <div class="completion-hook">
    <a-alert
      v-if="!canUse"
      type="info"
      show-icon
      message="会话钩子只在本机桌面 Client 或本机工作区可用"
      description="当前是云端 Web 工作区，脚本无法在本机执行。请在桌面客户端中配置。"
    />
    <a-alert v-else-if="loadError" type="error" show-icon :message="loadError">
      <template #action><a-button size="small" @click="load">重试</a-button></template>
    </a-alert>

    <a-spin :spinning="loading">
      <a-collapse class="completion-hook__guide" :bordered="false">
        <a-collapse-panel key="guide" header="使用说明">
          <div class="completion-hook__guide-body">
            <p><strong>触发时机</strong></p>
            <ul>
              <li>会话：正常完成、真实错误、用户主动停止；</li>
              <li>编排：完成、失败、用户取消；</li>
              <li>计划任务：脚本任务成功、失败、超时。</li>
            </ul>
            <p>不触发：桌面更新/退出中断、客户端重启收敛、切换 Key 或工作区等系统操作；计划任务的 workflow 类型在启动时不触发，由编排完成事件覆盖。</p>
            <p><strong>执行方式</strong></p>
            <p>脚本在本机 Client 内以当前系统用户权限执行，配置只保存在本机，不上传 Server。完整事件 JSON 通过 stdin 传入，同时注入以下环境变量：</p>
            <ul class="completion-hook__vars">
              <li><code>CODEFLOW_HOOK_SOURCE</code>：turn / orchestration / scheduled_task</li>
              <li><code>CODEFLOW_HOOK_STATUS</code>：completed / error / interrupted / failed / cancelled / success / timeout</li>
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
        </a-collapse-panel>
      </a-collapse>

      <a-form layout="vertical" :colon="false" :disabled="!canUse" class="completion-hook__form">
        <a-form-item label="启用">
          <a-switch v-model:checked="form.enabled" />
        </a-form-item>
        <a-form-item label="命令" extra="可执行文件或脚本路径；选择执行方式后会作为解释器参数执行">
          <a-input v-model:value="form.command" placeholder="例如 C:\hooks\notify.ps1 或 /Users/me/hooks/notify.sh" />
        </a-form-item>
        <a-form-item label="参数（每行一个）">
          <a-textarea v-model:value="form.argsText" :rows="3" placeholder="可选，每行一个参数" />
        </a-form-item>
        <a-form-item label="执行方式">
          <a-select v-model:value="form.shell" :options="shellOptions" />
        </a-form-item>
        <a-form-item label="超时（秒）">
          <a-input-number v-model:value="form.timeoutSeconds" :min="1" :max="120" :precision="0" />
        </a-form-item>

        <a-form-item label="触发范围">
          <div class="completion-hook__triggers">
            <div>
              <div class="completion-hook__group-title">会话</div>
              <a-checkbox v-model:checked="form.turnCompleted">完成</a-checkbox>
              <a-checkbox v-model:checked="form.turnError">失败</a-checkbox>
              <a-checkbox v-model:checked="form.turnInterrupted">用户停止</a-checkbox>
            </div>
            <div>
              <div class="completion-hook__group-title">编排</div>
              <a-checkbox v-model:checked="form.orchestrationCompleted">完成</a-checkbox>
              <a-checkbox v-model:checked="form.orchestrationFailed">失败</a-checkbox>
              <a-checkbox v-model:checked="form.orchestrationCancelled">取消</a-checkbox>
            </div>
            <div>
              <div class="completion-hook__group-title">计划任务（脚本）</div>
              <a-checkbox v-model:checked="form.taskSuccess">成功</a-checkbox>
              <a-checkbox v-model:checked="form.taskFailed">失败</a-checkbox>
              <a-checkbox v-model:checked="form.taskTimeout">超时</a-checkbox>
            </div>
          </div>
        </a-form-item>

        <a-space>
          <a-button type="primary" :loading="saving" :disabled="!canUse" @click="handleSave">保存</a-button>
          <a-button :loading="testing" :disabled="!canUse || !form.command.trim()" @click="handleTest">测试运行</a-button>
        </a-space>
      </a-form>

      <a-alert
        v-if="testResult"
        class="completion-hook__result"
        :type="testResultType"
        show-icon
        :message="testResult.timedOut ? '测试运行超时' : testResult.exitCode === 0 ? '测试运行成功' : `测试运行结束，退出码 ${testResult.exitCode ?? 'unknown'}`"
        :description="testResult.errorMessage || undefined"
      >
        <pre v-if="testResult.outputExcerpt" class="completion-hook__output">{{ testResult.outputExcerpt }}</pre>
      </a-alert>
    </a-spin>
  </div>
</template>

<style scoped>
.completion-hook {
  display: grid;
  gap: 14px;
  align-content: start;
}

.completion-hook__guide :deep(.ant-collapse-content-box) {
  padding-top: 4px;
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

.completion-hook__form {
  max-width: 720px;
}

.completion-hook__triggers {
  display: grid;
  gap: 12px;
}

.completion-hook__group-title {
  margin-bottom: 4px;
  color: var(--app-text);
  font-size: 12px;
  font-weight: 600;
}

.completion-hook__result :deep(.ant-alert-description) {
  display: grid;
  gap: 8px;
}
</style>
