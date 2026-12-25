<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import type { ExecutionProcess } from "../executionProcessPresentation";

const props = defineProps<{
  process: ExecutionProcess;
  running: boolean;
  duration: string;
  activityKey: string;
}>();

const expanded = ref(false);
let idleTimer: ReturnType<typeof setTimeout> | null = null;

const statusLabel = computed(() => {
  if (props.process.status === "failed") return "失败";
  if (props.process.status === "waiting") return "等待处理";
  if (props.process.status === "stopped") return "已停止";
  if (props.running) return "运行中";
  return "已完成";
});

/** 优先展示正在执行或等待处理的步骤，否则取最近一步，供摘要条中部显示。 */
const currentStep = computed(() =>
  [...props.process.steps].reverse().find(step => step.status === "running" || step.status === "waiting")
  ?? props.process.steps.at(-1)
  ?? null,
);
const currentStepText = computed(() =>
  currentStep.value ? `${currentStep.value.label} · ${currentStep.value.detail}` : "",
);

/** 按实际执行事件重置空闲计时，计时文案刷新不算执行进展。 */
watch(() => [props.process.status, props.running, props.activityKey] as const, ([status, running]) => {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  if (status === "failed" || status === "waiting") {
    expanded.value = true;
  } else if (running) {
    idleTimer = setTimeout(() => { expanded.value = true; }, 30_000);
  }
}, { immediate: true });

onBeforeUnmount(() => {
  if (idleTimer) clearTimeout(idleTimer);
});
</script>

<template>
  <section class="execution-process" :class="`execution-process--${process.status}`" aria-label="AI 执行过程">
    <button
      type="button"
      class="execution-process__summary"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span class="execution-process__indicator" aria-hidden="true" />
      <span class="execution-process__summary-text">{{ process.summary }}</span>
      <span v-if="currentStepText" class="execution-process__current-step" :title="currentStepText">{{ currentStepText }}</span>
      <span v-if="running" class="execution-process__duration">{{ duration }}</span>
      <span class="execution-process__status">{{ statusLabel }}</span>
      <span class="execution-process__toggle">{{ expanded ? "收起" : "查看过程" }}</span>
    </button>
    <ol v-if="expanded" class="execution-process__steps">
      <li v-for="step in process.steps" :key="step.id" :class="`execution-process__step--${step.status}`">
        <span class="execution-process__step-label">{{ step.label }}</span>
        <span class="execution-process__step-detail">{{ step.detail }}</span>
      </li>
      <li v-if="process.steps.length === 0" class="execution-process__empty">等待执行事件</li>
    </ol>
  </section>
</template>

<style scoped>
/* 摘要条按内容收缩，并为右侧 Super Agent 团队头像浮层预留安全宽度。 */
.execution-process {
  width: fit-content;
  max-width: min(100%, max(240px, calc(100% - 300px)));
  border: 1px solid var(--app-border, #e8eaee);
  border-radius: 10px;
  background: var(--app-panel-bg, #fff);
  color: var(--app-text, #262a32);
  overflow: hidden;
}

.execution-process__summary {
  align-items: center;
  background: transparent;
  border: 0;
  color: inherit;
  cursor: pointer;
  display: flex;
  gap: 9px;
  min-height: 38px;
  padding: 7px 12px;
  text-align: left;
}

.execution-process__indicator {
  background: #579b6c;
  border-radius: 50%;
  flex: 0 0 8px;
  height: 8px;
}

.execution-process--running .execution-process__indicator { animation: execution-pulse 1.4s ease-in-out infinite; }
.execution-process--failed .execution-process__indicator { background: #c64b4b; }
.execution-process--waiting .execution-process__indicator { background: #c58a28; }
.execution-process__summary-text { flex: 0 1 auto; font-size: 12px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.execution-process__current-step { color: var(--app-muted, #737780); flex: 1 1 auto; font-size: 11px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.execution-process__duration, .execution-process__status, .execution-process__toggle { color: var(--app-muted, #737780); flex: 0 0 auto; font-size: 11px; }
.execution-process--failed .execution-process__status { color: #b33c3c; }
.execution-process--waiting .execution-process__status { color: #9a6b1e; }
.execution-process__steps { border-top: 1px solid var(--app-border, #e8eaee); list-style: none; margin: 0; max-height: 220px; overflow: auto; padding: 4px 12px 8px 29px; }
.execution-process__steps li { align-items: baseline; display: flex; gap: 12px; padding: 5px 0; }
.execution-process__step-label { font-size: 12px; min-width: 84px; }
.execution-process__step-detail, .execution-process__empty { color: var(--app-muted, #737780); font-size: 11px; }
.execution-process__step--failed .execution-process__step-detail { color: #b33c3c; }
.execution-process__step--waiting .execution-process__step-detail { color: #9a6b1e; }

@keyframes execution-pulse { 50% { opacity: .35; } }
</style>
