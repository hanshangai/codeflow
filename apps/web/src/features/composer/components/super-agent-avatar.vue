<script setup lang="ts">
import { computed } from "vue";
import type { NodeExecutionStatus } from "@codeflowai/shared";

import { roleAvatarColor, roleAvatarInitial, roleAvatarShortName } from "@/shared/roleAvatar";

type Props = {
  roleId: string;
  name: string;
  /** 角色显式简称或已解析简称；为空时回退内置角色映射。 */
  shortName?: string | null;
  /** 角色卡通头像（本地 SVG 路径）；为空时回退角色名首字。 */
  avatar?: string;
  status?: NodeExecutionStatus;
  caption?: string;
  analyticsEvent?: string;
  /** 自定义悬停提示与无障碍名称；缺省时使用「名称 · 状态」。 */
  tooltip?: string;
  statusLabel: string;
  /** 运行中但长时间无进展时由上层派生，仅影响展示。 */
  stalled?: boolean;
};

const props = defineProps<Props>();
const emit = defineEmits<{ select: [roleId: string] }>();

/** 将细粒度节点状态归并为设计文档的 5 个头像态。 */
const tone = computed<"idle" | "running" | "waiting" | "done" | "failed">(() => {
  switch (props.status) {
    case "running":
    case "result-submitted":
    case "finalizing":
    case "artifact-writing":
    case "gate-checking":
      return "running";
    case "waiting-approval":
    case "waiting-feedback":
      return "waiting";
    case "completed":
    case "skipped":
      return "done";
    case "failed":
    case "cancelled":
      return "failed";
    default:
      return "idle";
  }
});

/** 由 roleId 稳定生成底色，避免依赖后端头像字段（本期不做上传）。 */
const color = computed(() => roleAvatarColor(props.roleId));

/** 停滞态覆盖运行中态的视觉，不改动底层节点状态。 */
const toneClass = computed(() => (props.stalled ? "stalled" : tone.value));

const initial = computed(() => roleAvatarInitial(props.roleId, props.name));

/** 优先显示指定标题，其次显式简称，否则回退内置角色短名。 */
const captionText = computed(() => String(props.caption ?? "").trim()
  || String(props.shortName ?? "").trim()
  || roleAvatarShortName(props.name, props.roleId));

/** 悬停提示优先使用显式 tooltip，否则拼出角色名称与状态。 */
const tooltipText = computed(() => props.tooltip ?? `${props.name} · ${props.statusLabel}`);

/** 无障碍名称优先使用显式 tooltip，否则保留名称与状态说明。 */
const ariaLabel = computed(() => props.tooltip ?? `${props.name}：${props.statusLabel}`);
</script>

<template>
  <div class="sa-avatar-item">
    <button
      type="button"
      class="sa-avatar"
      :class="`sa-avatar--${toneClass}`"
      :style="{ '--sa-color': color }"
      :aria-label="ariaLabel"
      :title="tooltipText"
      :data-analytics-event="analyticsEvent"
      @click="emit('select', roleId)"
    >
      <img v-if="avatar" class="sa-avatar__img" :src="avatar" :alt="name" />
      <span v-else class="sa-avatar__glyph">{{ initial }}</span>
      <span v-if="tone === 'done'" class="sa-avatar__badge sa-avatar__badge--done" aria-hidden="true">✓</span>
      <span v-else-if="tone === 'failed'" class="sa-avatar__badge sa-avatar__badge--failed" aria-hidden="true">!</span>
    </button>
    <span v-if="captionText" class="sa-avatar__name">{{ captionText }}</span>
  </div>
</template>

<style scoped>
.sa-avatar-item {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
}

.sa-avatar__name {
  color: var(--app-muted, #737780);
  font-size: 10px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

.sa-avatar {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 50%;
  padding: 0;
  background: var(--sa-color, #c96442);
  color: #fff;
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  flex: 0 0 auto;
  cursor: pointer;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.06);
}

.sa-avatar__glyph {
  line-height: 1;
}

.sa-avatar__img {
  width: 100%;
  height: 100%;
  border-radius: 50%;
  object-fit: cover;
  display: block;
}

.sa-avatar--idle {
  filter: saturate(0.7);
  opacity: 0.85;
}

.sa-avatar--running::after {
  content: "";
  position: absolute;
  inset: -3px;
  border: 2px solid rgba(201, 100, 66, 0.25);
  border-top-color: #c96442;
  border-radius: 50%;
  pointer-events: none;
  animation: sa-spin 1s linear infinite;
}

.sa-avatar--waiting {
  box-shadow: 0 0 0 2px rgba(230, 162, 60, 0.55);
  animation: sa-breathe 1.8s ease-in-out infinite;
}

.sa-avatar--stalled {
  box-shadow: 0 0 0 2px rgba(230, 162, 60, 0.45);
  animation: sa-breathe 2.2s ease-in-out infinite;
}

.sa-avatar--done {
  box-shadow: 0 0 0 1px rgba(82, 196, 26, 0.4);
}

.sa-avatar--failed {
  box-shadow: 0 0 0 2px rgba(255, 77, 79, 0.55);
  animation: sa-shake 0.35s ease-in-out 2;
}

.sa-avatar__badge {
  position: absolute;
  right: -3px;
  bottom: -3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  font-size: 9px;
  line-height: 1;
  color: #fff;
}

.sa-avatar__badge--done {
  background: #52c41a;
}

.sa-avatar__badge--failed {
  background: #ff4d4f;
}

@keyframes sa-spin {
  to { transform: rotate(1turn); }
}

@keyframes sa-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.7; }
}

@keyframes sa-shake {
  0%, 100% { transform: translateX(0); }
  25% { transform: translateX(-2px); }
  75% { transform: translateX(2px); }
}

@media (prefers-reduced-motion: reduce) {
  .sa-avatar,
  .sa-avatar--running::after { animation: none !important; }
}
</style>
