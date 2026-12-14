<script setup lang="ts">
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
};

defineProps<Props>();
const emit = defineEmits<{ "update:open": [value: boolean] }>();
</script>

<template>
  <a-drawer
    :open="open"
    placement="right"
    width="min(560px, calc(100vw - 24px))"
    :body-style="{ padding: '12px' }"
    @close="emit('update:open', false)"
  >
    <template #title>{{ focusedRoleName ? "Super Agent · " + focusedRoleName : "Super Agent 运行" }}</template>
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
      @return-to-chat="emit('update:open', false)"
    />
  </a-drawer>
</template>
