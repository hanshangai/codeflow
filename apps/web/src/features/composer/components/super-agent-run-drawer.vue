<script setup lang="ts">
import { shallowRef } from "vue";
import type { ThreadId, WorkspaceId } from "@codeflowai/shared";

import ChatWorkflowPanel from "../../chat/components/chat-workflow-panel.vue";

type Props = {
  open: boolean;
  workspaceId: WorkspaceId;
  threadId: ThreadId;
  readOnly?: boolean;
  replyRunning?: boolean;
  focusedTaskId?: string | null;
  focusedRoleId?: string | null;
  focusedRoleName?: string | null;
  focusedRoleAvatar?: string | null;
};

defineProps<Props>();
const emit = defineEmits<{ "update:open": [value: boolean]; "focus-workflow-todo": [target: { taskId: string; nodeId: string }] }>();

const pendingTodo = shallowRef<{ taskId: string; nodeId: string }>();

/** 保存目标，在抽屉结束退场后再聚焦主会话。 */
function returnToChat(target?: { taskId: string; nodeId: string }) {
  pendingTodo.value = target;
  emit("update:open", false);
}

/** 等待抽屉释放焦点，避免退场时把焦点抢回头像。 */
function afterOpenChange(open: boolean) {
  const target = pendingTodo.value;
  if (open || !target) return;
  pendingTodo.value = undefined;
  emit("focus-workflow-todo", target);
}
</script>

<template>
  <a-drawer
    :open="open"
    placement="right"
    :width="focusedRoleId ? 'min(680px, 100vw)' : 'min(560px, calc(100vw - 24px))'"
    :body-style="focusedRoleId ? { padding: 0, overflow: 'hidden' } : { padding: '12px' }"
    @close="emit('update:open', false)"
    @after-open-change="afterOpenChange"
  >
    <template #title>
      <div class="role-drawer-title">
        <a-avatar :src="focusedRoleName ? focusedRoleAvatar ?? undefined : '/images/role-avatars/super-agent.svg'" :size="36">
          {{ focusedRoleName ? focusedRoleName.slice(0, 1) : "S" }}
        </a-avatar>
        <span>{{ focusedRoleName || "Super Agent 总调度" }}</span>
      </div>
    </template>
    <ChatWorkflowPanel
      v-if="open"
      :key="threadId"
      :workspace-id="workspaceId"
      :thread-id="threadId"
      :read-only="readOnly"
      :reply-running="replyRunning"
      :focused-task-id="focusedTaskId"
      :focused-role-id="focusedRoleId"
      detail-only
      @return-to-chat="returnToChat"
    />
  </a-drawer>
</template>

<style scoped>
.role-drawer-title { display: flex; align-items: center; gap: 12px; }
</style>
