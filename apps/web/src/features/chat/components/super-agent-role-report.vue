<script setup lang="ts">
import { computed } from "vue";
import type { ChatWorkflowView, ConversationActor, WorkspaceId } from "@codeflowai/shared";
import { isRunningLikeStatus, nodeStatusLabel } from "../../orchestration/node-workbench";
import SuperAgentRoleConversation from "./super-agent-role-conversation.vue";

const props = defineProps<{
  workspaceId: WorkspaceId;
  stage?: ChatWorkflowView["stages"][number];
  report?: ConversationActor["workflowReport"];
  resultReady: boolean;
}>();
const status = computed(() => props.stage ? nodeStatusLabel(props.stage.status) : props.resultReady ? "" : "等待同步执行状态");
const running = computed(() => isRunningLikeStatus(props.stage?.status));
const attemptNo = computed(() => props.stage?.attempt?.number ?? props.report?.attemptNo);
</script>

<template>
  <div v-if="status || attemptNo || stage?.attempt" class="role-report">
    <div v-if="status || attemptNo" class="role-report__status">
      <span v-if="status">{{ status }}</span>
      <span v-if="attemptNo">第 {{ attemptNo }} 轮</span>
    </div>
    <div v-if="stage?.error" class="role-report__error">{{ stage.error }}</div>
    <SuperAgentRoleConversation v-if="stage?.attempt?.threadId" :key="stage.attempt.id" :workspace-id="workspaceId" :attempt="stage.attempt"
      :running="running" :empty-text="running ? '等待角色输出执行过程' : '本轮没有可显示的过程记录'" progress-only />
  </div>
</template>

<style scoped>
.role-report { display: grid; gap: 5px; margin-block: 2px 8px; }
.role-report__status { display: flex; gap: 8px; color: var(--app-muted); font-size: 12px; }
.role-report__error { color: var(--ant-color-error, #c04334); overflow-wrap: anywhere; }
</style>
