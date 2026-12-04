<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { copyToClipboard } from "../../composables/useClipboard";
import { requestDesktopApi } from "../../services/desktop";
import { checkWorkspacePersistenceRecovery, getWorkspacePersistenceFailure, type WorkspacePersistenceFailure } from "../../utils/workspacePersistenceFailure";

const props = defineProps<{ workspaceId: string }>();
const failure = computed(() => getWorkspacePersistenceFailure(props.workspaceId));
const expanded = ref(false);
const checking = ref(false);
const checkError = ref<string | null>(null);
const copyStatus = ref("");
const reason = computed(() => failure.value?.code === "CLIENT_DB_LOCK_TIMEOUT" ? "工作区数据库被占用" : "本地工作区保存失败");
const firstObservedAt = computed(() => failure.value ? new Date(failure.value.firstObservedAt).toLocaleString() : "");
const operationLabels: Readonly<Record<string, string>> = {
  "orch.roles.list": "编排角色",
  "reminders.items": "提醒",
  "threads.fileChanges.list": "会话文件变更",
  "threads.load": "加载会话",
  "threads.list": "会话列表",
  "runtime.persistence.status": "恢复检查",
};
const affectedFunctions = computed(() => [...new Set(failure.value?.operations
  .map(operation => Object.hasOwn(operationLabels, operation) ? operationLabels[operation] : operation))]);
watch([() => props.workspaceId, () => failure.value?.faultId, () => failure.value?.epoch], () => {
  expanded.value = false;
  checkError.value = null;
  copyStatus.value = "";
}, { flush: "sync" });

/** 弹窗和剪贴板仅使用可关联日志的固定字段。 */
const diagnosticText = computed(() => {
  const current = failure.value;
  if (!current) return "";
  return [
    `错误码：${current.code}`,
    `故障编号：${current.faultId}`,
    `工作区：${current.workspaceId}`,
    `首次发现：${new Date(current.firstObservedAt).toISOString()}`,
    ...(current.originRequestId ? [`原始请求：${current.originRequestId}`] : []),
    ...current.requests.map(request => `${request.operation} · ${request.requestId ?? "请求已在本机暂停"}`),
  ].join("\n");
});

/** 迟到的检查或复制结果只能更新发起操作时的工作区故障。 */
function isCurrentFailure(expected: WorkspacePersistenceFailure): boolean {
  const current = failure.value;
  return current?.workspaceId === expected.workspaceId && current.faultId === expected.faultId
    && current.revision === expected.revision && current.epoch === expected.epoch;
}

/** 仅当前故障接收复制结果，失败时保留可选取的诊断文本。 */
async function copyDiagnostics(): Promise<void> {
  const current = failure.value;
  if (!current) return;
  try {
    await copyToClipboard(diagnosticText.value);
    if (isCurrentFailure(current)) copyStatus.value = "诊断已复制";
  } catch {
    if (isCurrentFailure(current)) copyStatus.value = "复制失败，可选中下方文字手动复制。";
  }
}

/** 只检查宿主实际恢复状态；失败保留同一条提示，不清标记或重放业务。 */
async function checkRecovery(): Promise<void> {
  const expected = failure.value;
  if (!expected || checking.value) return;
  checking.value = true;
  checkError.value = null;
  try {
    const recovered = await checkWorkspacePersistenceRecovery(expected, requestDesktopApi);
    if (!recovered && isCurrentFailure(expected)) {
      checkError.value = "工作区尚未恢复。处理故障并重启应用后，可再次检查。";
    }
  } catch (error) {
    console.error("[workspace.persistence.check.failed]", { workspaceId: expected.workspaceId, faultId: expected.faultId,
      code: (error as { code?: unknown } | null)?.code ?? "WORKSPACE_PERSISTENCE_CHECK_FAILED",
      rootCause: error instanceof Error ? error.message : String(error) });
    if (isCurrentFailure(expected)) {
      checkError.value = "恢复状态检查失败，请检查本机运行环境后重试；故障状态仍保留。";
    }
  } finally { checking.value = false; }
}
</script>

<template>
  <a-alert v-if="failure" class="workspace-persistence-notice" type="error" show-icon banner>
    <template #message>
      <div class="workspace-persistence-notice__row">
        <div class="workspace-persistence-notice__summary">
          <strong>工作区保存已暂停</strong>
          <span>队列、草稿和会话暂未更新，当前内容可能滞后。</span>
          <span v-if="checkError" class="workspace-persistence-notice__error" role="status">{{ checkError }}</span>
        </div>
        <a-space>
          <a-button size="small" type="primary" :loading="checking" @click="checkRecovery"
            data-analytics-event="workspace_persistence_notice_check_recovery">检查恢复</a-button>
          <a-button size="small" aria-haspopup="dialog" @click="expanded = true"
            data-analytics-event="workspace_persistence_notice_expanded">详情</a-button>
        </a-space>
      </div>
    </template>
  </a-alert>
  <a-modal v-if="failure" :open="expanded" centered title="工作区保存故障" :width="'min(560px, calc(100vw - 24px))'"
    :body-style="{ maxHeight: 'calc(100dvh - 180px)', overflow: 'auto' }" @cancel="expanded = false">
    <div class="workspace-persistence-detail">
      <section>
        <h3>{{ reason }}</h3>
        <p>首次发现于 {{ firstObservedAt }}。处理故障并重启应用后，可检查工作区是否恢复。</p>
      </section>
      <section v-if="affectedFunctions.length">
        <h3>受影响功能</h3>
        <a-space wrap><a-tag v-for="feature in affectedFunctions" :key="feature">{{ feature }}</a-tag></a-space>
      </section>
      <section>
        <div class="workspace-persistence-detail__heading">
          <h3>技术诊断</h3>
          <a-button size="small" @click="copyDiagnostics">复制诊断</a-button>
        </div>
        <p v-if="copyStatus" role="status">{{ copyStatus }}</p>
        <dl class="workspace-persistence-detail__codes">
          <dt>错误码</dt><dd><code>{{ failure.code }}</code></dd>
          <dt>故障编号</dt><dd><code>{{ failure.faultId }}</code></dd>
          <dt>工作区</dt><dd><code>{{ failure.workspaceId }}</code></dd>
          <template v-if="failure.originRequestId">
            <dt>原始请求</dt><dd><code>{{ failure.originRequestId }}</code></dd>
          </template>
        </dl>
        <ul v-if="failure.requests.length" class="workspace-persistence-detail__requests" aria-label="受影响请求">
          <li v-for="request in failure.requests" :key="`${request.operation}:${request.requestId}`">
            <code>{{ request.operation }}</code>
            <span>{{ request.requestId || '请求已在本机暂停' }}</span>
          </li>
        </ul>
      </section>
    </div>
    <template #footer><a-button @click="expanded = false">关闭</a-button></template>
  </a-modal>
</template>

<style scoped>
.workspace-persistence-notice {
  flex: 0 0 auto;
  margin: 8px clamp(8px, 2vw, 24px) 0;
  border-radius: 8px;
}

.workspace-persistence-notice__row,
.workspace-persistence-detail__heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  flex-wrap: wrap;
}

.workspace-persistence-notice__summary {
  display: grid;
  gap: 2px;
  overflow-wrap: anywhere;
}

.workspace-persistence-notice__summary span,
.workspace-persistence-detail p,
.workspace-persistence-detail__requests span {
  color: color-mix(in srgb, currentColor 74%, transparent);
}

.workspace-persistence-notice__summary span {
  font-size: 12px;
}

.workspace-persistence-notice__summary .workspace-persistence-notice__error {
  color: inherit;
}

.workspace-persistence-detail {
  display: grid;
  gap: 16px;
  overflow-wrap: anywhere;
}

.workspace-persistence-detail h3,
.workspace-persistence-detail p {
  margin: 0 0 6px;
}

.workspace-persistence-detail h3 {
  font-size: 14px;
}

.workspace-persistence-detail__heading h3 {
  margin: 0;
}

.workspace-persistence-detail__codes {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 6px 12px;
  margin: 8px 0 0;
  padding: 12px;
  background: color-mix(in srgb, currentColor 5%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 12%, transparent);
  border-radius: 8px;
  font-size: 12px;
}

.workspace-persistence-detail__codes dd {
  margin: 0;
  word-break: break-all;
}

.workspace-persistence-detail__requests {
  display: grid;
  gap: 6px;
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
  font-size: 12px;
}

.workspace-persistence-detail__requests li {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 12px;
}
</style>
