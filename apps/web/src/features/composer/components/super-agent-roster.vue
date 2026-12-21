<script setup lang="ts">
import type { NodeExecutionStatus } from "@codeflowai/shared";

import SuperAgentAvatar from "./super-agent-avatar.vue";

type RosterItem = {
  roleId: string;
  name: string;
  shortName?: string | null;
  avatar: string;
  status: NodeExecutionStatus;
  statusLabel: string;
  stalled: boolean;
};

defineProps<{ items: RosterItem[] }>();
const emit = defineEmits<{ select: [roleId: string]; "open-run": [] }>();
</script>

<template>
  <div class="sa-roster" role="group" aria-label="Super Agent 角色">
    <SuperAgentAvatar
      role-id="super-agent"
      name="Super Agent 总调度"
      caption="SA"
      avatar="/images/role-avatars/super-agent.svg"
      status-label="运行详情"
      tooltip="Super Agent 总调度"
      analytics-event="chat_composer_super_agent_roles"
      @select="emit('open-run')"
    />
    <SuperAgentAvatar
      v-for="item in items"
      :key="item.roleId"
      :role-id="item.roleId"
      :name="item.name"
      :short-name="item.shortName"
      :avatar="item.avatar"
      :status="item.status"
      :status-label="item.statusLabel"
      :stalled="item.stalled"
      @select="emit('select', $event)"
    />
  </div>
</template>

<style scoped>
.sa-roster {
  display: inline-flex;
  /* 头像顶对齐：无简称的角色不参与垂直居中，避免头像上下错位。 */
  align-items: flex-start;
  gap: 12px;
  flex: 0 0 auto;
  padding: 0 4px;
}
</style>
