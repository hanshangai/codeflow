<script setup lang="ts">
import { ref } from "vue";
import { trackProductEvent } from "../../../../analytics/analytics";
import ProductScreenshot from "../ProductScreenshot.vue";

const steps = [
  { label: "明确规格", title: "先把需求、约束和验收标准写清楚", description: "例如为现有列表增加导出功能：把目标、项目规范、验收标准与代码上下文放进规格，明确范围后再开始。", image: "workbench", alt: "CodeFlow 规格与项目工作区" },
  { label: "发起协作", title: "由 Super Agent 调度专家协作", description: "选择内置或自定义的团队协作模式。专家协作完成需求澄清、实现、评审、测试和交付，关键决策由你确认。", image: "models", alt: "CodeFlow 团队协作与模型选择" },
  { label: "检查结果", title: "用度量、差异与记录确认结果", description: "检查文件变更、Git 状态与任务度量，确认结果符合规格，再提交或继续调整。", image: "changes", alt: "CodeFlow 文件差异与执行记录" },
];
const selected = ref(0);

/** 手动切换静态功能演示，只记录交互，不发起模型或任务请求。 */
function selectStep(index: number): void {
  selected.value = index;
  trackProductEvent("homepage_demo_step", { source: "homepage", action: `step_${index + 1}` });
}
</script>

<template>
  <section class="demo" aria-labelledby="task-demo-title">
    <header class="section-head"><h2 id="task-demo-title">从需求到交付，看看专家如何协作</h2></header>
    <div class="demo__controls" role="group" aria-label="选择功能演示步骤">
      <button v-for="(step, index) in steps" :key="step.label" type="button" :aria-pressed="selected === index"
        aria-controls="demo-panel" @click="selectStep(index)" data-analytics-event="task_demo_section_select_step">{{ step.label }}</button>
    </div>
    <div id="demo-panel" class="demo__panel" aria-live="polite">
      <div class="demo__copy"><h3>{{ steps[selected]!.title }}</h3><p>{{ steps[selected]!.description }}</p></div>
      <ProductScreenshot :key="selected" :src="`/images/landing/efficiency-${steps[selected]!.image}.png`" :alt="steps[selected]!.alt" />
    </div>
  </section>
</template>

<style scoped>
.demo__controls { display: flex; flex-wrap: wrap; gap: 10px; justify-content: center; margin: 24px 0; }
.demo__controls button { padding: 13px 22px; background: transparent; color: var(--landing-muted); border: 1px solid var(--landing-border); border-radius: 10px; cursor: pointer; font: inherit; font-size: 14px; }
.demo__controls button[aria-pressed="true"] { background: var(--landing-accent-wash); color: var(--app-accent); border-color: var(--app-accent); }
.demo__panel { display: grid; grid-template-columns: minmax(0, .65fr) minmax(0, 1.35fr); align-items: center; gap: 40px; padding: 34px; border-radius: 20px; background: var(--landing-panel-solid); border: 1px solid var(--landing-border); }
.demo__copy h3 { margin: 14px 0; font-size: 25px; line-height: 1.45; }
.demo__copy p { color: var(--landing-muted); font-size: 14px; line-height: 1.9; }
@media (max-width: 1000px) { .demo__panel { gap: 24px; padding: 25px; } .demo__copy h3 { font-size: 21px; } }
@media (max-width: 720px) { .demo__panel { grid-template-columns: minmax(0, 1fr); padding: 18px; } }
</style>
