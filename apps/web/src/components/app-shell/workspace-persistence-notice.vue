<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { requestDesktopApi } from "../../services/desktop";
import { checkWorkspacePersistenceRecovery, getWorkspacePersistenceFailure } from "../../utils/workspacePersistenceFailure";

const props = defineProps<{ workspaceId: string }>();
const failure = computed(() => getWorkspacePersistenceFailure(props.workspaceId));
const expanded = ref(false);
const checking = ref(false);
const checkError = ref<string | null>(null);
watch(() => [props.workspaceId, failure.value?.faultId], () => { expanded.value = false; checkError.value = null; });

/** 只检查宿主实际恢复状态；失败保留同一条提示，不清标记或重放业务。 */
async function checkRecovery(): Promise<void> {
  const expected = failure.value;
  if (!expected || checking.value) return;
  checking.value = true;
  checkError.value = null;
  try {
    const recovered = await checkWorkspacePersistenceRecovery(expected, requestDesktopApi);
    if (!recovered && failure.value?.faultId === expected.faultId && failure.value.epoch === expected.epoch) {
      checkError.value = "工作区尚未恢复，请在处理占用并重启应用后再次检查。";
    }
  } catch (error) {
    console.error("[workspace.persistence.check.failed]", { workspaceId: expected.workspaceId, faultId: expected.faultId,
      code: (error as { code?: unknown } | null)?.code ?? "WORKSPACE_PERSISTENCE_CHECK_FAILED",
      rootCause: error instanceof Error ? error.message : String(error) });
    if (failure.value?.faultId === expected.faultId && failure.value.epoch === expected.epoch) {
      checkError.value = "恢复状态检查失败，请检查本机运行环境后重试；故障状态仍保留。";
    }
  } finally { checking.value = false; }
}
</script>

<template>
  <a-alert v-if="failure" type="error" show-icon :closable="false" message="工作区数据处理已暂停" role="alert">
    <template #description>
      <div>{{ failure.code === 'CLIENT_DB_LOCK_TIMEOUT' ? '数据库锁等待超时' : '工作区数据保存失败' }}，队列、草稿和会话更新已暂停，现有内容可能不是最新。请查看故障详情，处理后重启应用，再检查恢复状态。</div>
      <div v-if="checkError">{{ checkError }}</div>
      <a-button type="link" size="small" @click="expanded = !expanded" data-analytics-event="workspace_persistence_notice_expanded">{{ expanded ? '收起详情' : '查看详情' }}</a-button>
    </template>
    <template #action><a-button size="small" :loading="checking" @click="checkRecovery" data-analytics-event="workspace_persistence_notice_check_recovery">检查恢复状态</a-button></template>
  </a-alert>
  <a-modal v-if="failure" :open="expanded" title="工作区故障详情" :width="'min(720px, calc(100vw - 24px))'"
    :footer="null" :body-style="{ maxHeight: 'calc(100dvh - 180px)', overflow: 'auto', overflowWrap: 'anywhere' }" @cancel="expanded = false">
    <div>故障：{{ failure.code }} · {{ failure.faultId }}</div>
    <div>工作区：{{ failure.workspaceId }}</div>
    <div>首次发生：{{ new Date(failure.firstObservedAt).toLocaleString() }}</div>
    <div>受影响请求：</div>
    <div v-for="(request, index) in failure.requests" :key="`${request.operation}:${request.requestId}:${index}`">
      {{ request.operation }} · {{ request.requestId || '后续请求已在本机暂停' }}
    </div>
  </a-modal>
</template>
