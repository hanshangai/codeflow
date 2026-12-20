<script setup lang="ts">
import ArchitectureSection from "./ArchitectureSection.vue";

defineOptions({ name: "HeroSection" });

const coreFeatures = [
  "Super Agent 团队协作调度引擎",
  "规格和知识可视化管理",
  "AI 团队协作效率度量",
  "专家协作可视化配置",
  "开源开放",
];
</script>

<template>
  <section class="hero">
    <div class="hero__copy">
      <p class="hero__eyebrow">AI Native 开发工作台</p>
      <h1 class="hero__title">让 Super Agent 调度专家团队，推进 AI 研发任务</h1>
      <p class="hero__desc">CodeFlow 是一个 AI Native 开发工作台。描述你的需求，Super Agent 按 AI 团队协作流程调度五位内置产研专家，从需求澄清推进到交付。您也可以自定义专家和协作模式，由 Super Agent 调度完成任务。</p>
      <div class="hero__features">
        <p class="hero__features-title">核心特性：</p>
        <ul class="hero__features-list">
          <li v-for="feature in coreFeatures" :key="feature">{{ feature }}</li>
        </ul>
      </div>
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
.hero__features {
  display: grid;
  gap: 10px;
}
.hero__features-title {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: var(--landing-text, #1a140d);
}
.hero__features-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 18px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.hero__features-list li {
  position: relative;
  padding-left: 14px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--landing-muted, rgba(23, 21, 17, 0.7));
}
.hero__features-list li::before {
  position: absolute;
  top: 8px;
  left: 0;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--app-accent, #c96442);
  content: "";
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
  .hero__features-list { grid-template-columns: 1fr; }
}
</style>
