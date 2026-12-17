<script setup lang="ts">
import { BarChart3, Cpu, FileText } from "lucide-vue-next";

const features = [
  { icon: FileText, title: "可视化规格管理", description: "集中维护需求、项目约束与验收标准，让每次执行都有依据。" },
  { icon: Cpu, title: "引擎与模型切换", description: "按任务选用 Codex 或 Claude 引擎，并在可用渠道中选择适合的模型。" },
  { icon: BarChart3, title: "协作度量", description: "查看任务耗时、模型用量和执行记录，复盘协作过程与交付结果。" },
];
</script>

<template>
  <section id="product-capabilities" class="features" aria-labelledby="product-capabilities-title">
    <header class="section-head"><h2 id="product-capabilities-title">在同一个工作台管理研发协作</h2></header>
    <div class="features__grid">
      <article v-for="feature in features" :key="feature.title" class="feature">
        <component :is="feature.icon" :size="23" aria-hidden="true" />
        <h3>{{ feature.title }}</h3>
        <p>{{ feature.description }}</p>
      </article>
    </div>
  </section>
</template>

<style scoped>
.features__grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; margin-top: 24px; }
.feature { padding: 24px; border: 1px solid var(--landing-border); border-radius: 18px; background: var(--landing-panel-solid); }
.feature svg { color: var(--app-accent); margin-bottom: 12px; }
.feature h3 { margin: 0 0 8px; font-size: 17px; }
.feature p { margin: 0; color: var(--landing-muted); font-size: 14px; line-height: 1.75; }
@media (max-width: 720px) { .features__grid { grid-template-columns: 1fr; } }
</style>
