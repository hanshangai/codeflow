<script setup lang="ts">
import { ArrowDownToLine, ArrowRight } from "lucide-vue-next";
import ArchitectureSection from "./ArchitectureSection.vue";

defineOptions({ name: "HeroSection" });

const emit = defineEmits<{
  (e: "primary"): void;
}>();

/** 首页内滚动到功能演示区块，不写入 URL hash。 */
function scrollToDemo(): void {
  document.querySelector(".productivity")?.scrollIntoView({ behavior: "smooth", block: "start" });
}
</script>

<template>
  <section class="hero">
    <div class="hero__copy">
      <p class="hero__eyebrow">AI Native 研发协作平台</p>
      <h1 class="hero__title">让 Super Agent 调度专家团队，推进 AI 研发任务</h1>
      <p class="hero__desc">描述你的需求，Super Agent 按 AI 团队协作流程调度五位内置产研专家，从需求澄清推进到交付。您也可以自定义专家和协作模式，由 Super Agent 调度完成任务。</p>
      <div class="hero__cta"><a-button type="primary" size="large" @click="emit('primary')" data-analytics-event="hero_section_primary"><ArrowDownToLine :size="18" />下载桌面版</a-button><a href="#" @click.prevent="scrollToDemo">查看功能演示 <ArrowRight :size="16" /></a></div>
    </div>
    <div class="hero__visual">
      <ArchitectureSection compact />
    </div>
  </section>
</template>

<style scoped>
.hero {
  display: grid;
  grid-template-columns: minmax(0, .9fr) minmax(0, 1.1fr);
  gap: 32px;
  align-items: center;
  padding: 0 0 36px;
}
.hero__copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.hero__eyebrow {
  margin: 0 0 14px;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: var(--app-accent, #c96442);
}
.hero__title {
  margin: 0 0 16px;
  font-size: clamp(30px, 3.35vw, 48px);
  line-height: 1.24;
  letter-spacing: -0.02em;
  font-weight: 700;
  color: var(--landing-text, #1a140d);
  text-wrap: balance;
  word-break: normal;
}
.hero__trust { margin: 16px 0 0; font-size: 12px; color: var(--landing-muted); }
.hero__cta { align-items: center; }
.hero__cta > a { display: inline-flex; align-items: center; gap: 8px; color: var(--landing-text); font-size: 14px; }
.hero__cta :deep(.ant-btn) { display: inline-flex; align-items: center; gap: 8px; }
.hero__highlight {
  margin: 0 0 18px;
  font-size: clamp(17px, 1.7vw, 20px);
  font-weight: 700;
  line-height: 1.5;
  color: var(--app-accent, #c96442);
}
.hero__desc {
  margin: 0 0 22px;
  max-width: 52ch;
  font-size: clamp(14px, 1.2vw, 16px);
  line-height: 1.9;
  color: var(--landing-muted, rgba(23, 21, 17, 0.7));
}
.hero__cta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin: 0;
}
.hero__visual {
  position: relative;
  display: flex;
  justify-content: center;
  align-items: center;
  min-width: 0;
}

@media (max-width: 1100px) {
  .hero { gap: 28px; padding: 0 0 30px; }
}
@media (max-width: 720px) {
  .hero { grid-template-columns: minmax(0, 1fr); padding: 0 0 12px; }
}
</style>
