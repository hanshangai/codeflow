<script setup lang="ts">
import { Workflow } from "lucide-vue-next";

const props = withDefaults(defineProps<{ compact?: boolean }>(), { compact: false });

const experts = [
  { name: "产品经理", avatar: "pm-owl.svg" },
  { name: "技术专家", avatar: "tech-beaver.svg" },
  { name: "评审专家", avatar: "review-lion.svg" },
  { name: "测试专家", avatar: "test-woodpecker.svg" },
  { name: "交付专员", avatar: "delivery-penguin.svg" },
];
const resources = ["团队协作", "规格", "技能 Skills", "MCP", "工具"];
const engines = ["Codex", "Claude", "Antigravity", "DSH"];
const models = ["GPT", "Claude", "Gemini", "DeepSeek", "GLM", "Qwen", "自定义"];
</script>

<template>
  <section
    :class="['architecture', { 'architecture--compact': props.compact }]"
    :aria-label="props.compact ? 'AI团队协作架构' : 'Super Agent 协作架构'"
  >
    <header class="architecture__heading">
      <span v-if="!props.compact">从需求到交付</span>
      <h2>{{ props.compact ? 'AI团队协作架构' : 'Super Agent 协作架构' }}</h2>
      <p v-if="!props.compact">由 Super Agent 调度专家与研发资源，连接到 Claude、Codex、Antigravity 与 DSH 引擎</p>
    </header>

    <div class="architecture__diagram">
      <article class="tier tier--agent">
        <span class="tier__index">01 · 调度中枢</span>
        <div class="tier__title">
          <Workflow :size="19" aria-hidden="true" />
          <h3>Super Agent</h3>
        </div>
        <p>理解目标 · 按团队协作模式调度专家</p>
      </article>

      <div class="architecture__connector" aria-hidden="true"><span /></div>

      <article class="tier tier--experts">
        <span class="tier__index">02 · 专业协作</span>
        <h3>五位内置产研专家</h3>
        <ul class="experts" aria-label="五位内置产研专家" role="list">
          <li v-for="expert in experts" :key="expert.name">
            <img :src="`/images/role-avatars/${expert.avatar}`" alt="" width="40" height="40" loading="lazy" />
            <span>{{ expert.name }}</span>
          </li>
        </ul>
        <p>也可自定义专家与协作模式</p>
      </article>

      <div class="architecture__connector" aria-hidden="true"><span /></div>

      <article class="tier tier--resources">
        <span class="tier__index">03 · 协作资源</span>
        <h3>团队协作 · 规格 · 技能 · 工具</h3>
        <ul class="chips" aria-label="协作资源" role="list">
          <li v-for="resource in resources" :key="resource">{{ resource }}</li>
        </ul>
      </article>

      <div class="architecture__connector" aria-hidden="true"><span /></div>

      <article class="tier tier--engines">
        <span class="tier__index">04 · AI 执行引擎</span>
        <div class="engine-list" aria-label="AI 执行引擎">
          <span v-for="engine in engines" :key="engine">{{ engine }}</span>
        </div>
        <div class="model-line">
          <span class="model-line__label">适配模型</span>
          <ul class="models" aria-label="适配模型" role="list">
            <li v-for="model in models" :key="model">{{ model }}</li>
          </ul>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.architecture {
  --diagram-accent: var(--app-accent, #c96442);
  width: 100%;
  box-sizing: border-box;
  padding: clamp(22px, 4vw, 42px);
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--diagram-accent) 20%, var(--landing-border));
  border-radius: 28px;
  background:
    radial-gradient(ellipse at 50% 0, color-mix(in srgb, var(--diagram-accent) 12%, transparent), transparent 64%),
    var(--landing-surface-soft);
  box-shadow: 0 22px 48px color-mix(in srgb, var(--app-text) 10%, transparent);
}
.architecture__heading { margin: 0 0 26px; text-align: center; }
.architecture__heading > span { color: var(--diagram-accent); font-size: 11px; font-weight: 700; letter-spacing: .12em; }
.architecture__heading h2 { margin: 6px 0; font-size: clamp(22px, 2.6vw, 30px); letter-spacing: -.03em; }
.architecture__heading p { margin: 0; color: var(--landing-muted); font-size: 13px; line-height: 1.6; }
.architecture__diagram { position: relative; display: grid; justify-items: center; max-width: 920px; margin: 0 auto; }
.architecture__diagram::before { position: absolute; z-index: 0; inset: 0 auto 0 50%; width: 1px; background: linear-gradient(180deg, color-mix(in srgb, var(--diagram-accent) 45%, transparent), color-mix(in srgb, #6a8caa 38%, transparent)); content: ""; }
.tier {
  --bevel: clamp(16px, 2.6vw, 32px);
  position: relative;
  z-index: 1;
  display: grid;
  justify-items: center;
  box-sizing: border-box;
  padding: 15px calc(var(--bevel) + 10px);
  clip-path: polygon(var(--bevel) 0, calc(100% - var(--bevel)) 0, 100% 100%, 0 100%);
  text-align: center;
}
.tier h3 { margin: 3px 0 0; font-size: clamp(15px, 1.45vw, 18px); line-height: 1.35; }
.tier p { margin: 5px 0 0; font-size: 12px; line-height: 1.45; }
.tier__index { color: var(--landing-muted); font-size: 9px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; }
.tier--agent {
  width: 58%;
  padding-block: 15px 17px;
  color: #fff;
  background: linear-gradient(135deg, color-mix(in srgb, var(--diagram-accent) 90%, #ffb28d), color-mix(in srgb, var(--diagram-accent) 72%, #54231e));
  filter: drop-shadow(0 8px 12px color-mix(in srgb, var(--diagram-accent) 23%, transparent));
}
.tier--agent .tier__index { color: color-mix(in srgb, #fff 72%, transparent); }
.tier__title { display: flex; align-items: center; justify-content: center; gap: 8px; margin-top: 2px; }
.tier--agent h3 { font-size: clamp(17px, 1.8vw, 22px); }
.tier--agent p { color: color-mix(in srgb, #fff 90%, transparent); }
.tier--experts { width: 75%; background: linear-gradient(110deg, color-mix(in srgb, var(--diagram-accent) 9%, var(--landing-panel-solid)), var(--landing-panel-solid) 50%, color-mix(in srgb, #e3a581 11%, var(--landing-panel-solid))); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--diagram-accent) 12%, transparent); }
.tier--resources { width: 88%; background: linear-gradient(110deg, color-mix(in srgb, #6578b4 11%, var(--landing-panel-solid)), var(--landing-panel-solid) 52%, color-mix(in srgb, var(--diagram-accent) 7%, var(--landing-panel-solid))); }
.tier--engines { width: 100%; background: linear-gradient(110deg, color-mix(in srgb, #3b8b7c 13%, var(--landing-panel-solid)), var(--landing-panel-solid) 50%, color-mix(in srgb, #6578b4 10%, var(--landing-panel-solid))); }
.experts, .chips, .models { display: flex; flex-wrap: wrap; justify-content: center; margin: 10px 0 0; padding: 0; list-style: none; }
.experts { gap: 8px clamp(10px, 2vw, 24px); }
.experts li { display: grid; justify-items: center; gap: 4px; font-size: 11px; font-weight: 600; white-space: nowrap; }
.experts img { display: block; border: 2px solid color-mix(in srgb, var(--landing-panel-solid) 92%, transparent); border-radius: 50%; background: var(--landing-panel-solid); box-shadow: 0 4px 10px color-mix(in srgb, var(--app-text) 12%, transparent); }
.tier--experts p { color: var(--landing-muted); }
.chips { gap: 7px; }
.chips li { padding: 5px 12px; border: 1px solid color-mix(in srgb, var(--diagram-accent) 18%, var(--landing-border)); border-radius: 999px; background: color-mix(in srgb, var(--landing-panel-solid) 92%, transparent); box-shadow: 0 3px 8px color-mix(in srgb, var(--app-text) 6%, transparent); font-size: 12px; font-weight: 650; }
.architecture__connector { position: relative; z-index: 1; display: grid; place-items: center; height: 12px; }
.architecture__connector span { width: 7px; height: 7px; border: 2px solid color-mix(in srgb, var(--diagram-accent) 65%, #6a8caa); border-radius: 50%; background: var(--landing-panel-solid); box-shadow: 0 0 0 3px color-mix(in srgb, var(--landing-panel-solid) 80%, transparent); }
.engine-list { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 6px; }
.engine-list span { min-width: 82px; padding: 6px 14px; border: 1px solid color-mix(in srgb, #3b8b7c 26%, var(--landing-border)); border-radius: 10px; background: color-mix(in srgb, var(--landing-panel-solid) 94%, transparent); box-shadow: 0 4px 10px color-mix(in srgb, var(--app-text) 6%, transparent); font-size: 13px; font-weight: 700; }
.model-line { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 2px 9px; margin-top: 7px; color: var(--landing-muted); font-size: 10px; line-height: 1.55; }
.model-line__label { font-weight: 650; }
.models { gap: 0 8px; margin: 0; font-size: 10px; }
.models li + li { padding-inline-start: 8px; border-inline-start: 1px solid var(--landing-border); }

.architecture--compact { padding: clamp(15px, 2vw, 22px); border-radius: 24px; }
.architecture--compact .architecture__heading { margin-bottom: 12px; }
.architecture--compact .architecture__heading h2 { margin: 0; font-size: clamp(16px, 1.5vw, 20px); }
.architecture--compact .tier { --bevel: clamp(13px, 1.7vw, 19px); padding: 11px calc(var(--bevel) + 7px); }
.architecture--compact .tier__index { font-size: 8px; }
.architecture--compact .tier h3 { font-size: clamp(13px, 1.15vw, 16px); }
.architecture--compact .tier--agent h3 { font-size: clamp(16px, 1.45vw, 19px); }
.architecture--compact .tier p { font-size: 10px; }
.architecture--compact .experts { gap: 7px clamp(8px, 1.2vw, 15px); margin-top: 7px; }
.architecture--compact .experts li { gap: 3px; font-size: 9px; }
.architecture--compact .experts img { width: 30px; height: 30px; }
.architecture--compact .tier--experts p { margin-top: 4px; }
.architecture--compact .chips { gap: 5px; margin-top: 7px; }
.architecture--compact .chips li { padding: 4px 9px; font-size: 10px; }
.architecture--compact .architecture__connector { height: 9px; }
.architecture--compact .engine-list { gap: 6px; margin-top: 5px; }
.architecture--compact .engine-list span { min-width: 68px; padding: 5px 10px; font-size: 12px; }
.architecture--compact .model-line { gap: 2px 7px; margin-top: 5px; font-size: 9px; }
.architecture--compact .models { gap: 0 6px; font-size: 9px; }
.architecture--compact .models li + li { padding-inline-start: 6px; }

@media (max-width: 900px) {
  .tier--agent { width: 62%; }
  .tier--experts { width: 82%; }
  .tier--resources { width: 92%; }
}
@media (max-width: 720px) {
  .architecture { padding-inline: 12px; border-radius: 22px; }
  .architecture--compact { padding: 12px 8px; }
  .tier { --bevel: 13px; padding-inline: calc(var(--bevel) + 5px); }
  .tier--agent { width: 72%; }
  .tier--experts { width: 96%; }
  .tier--resources { width: 98%; }
  .architecture--compact .tier { --bevel: 11px; padding-inline: calc(var(--bevel) + 3px); }
  .architecture--compact .tier--agent { width: 78%; }
  .architecture--compact .tier--experts { width: 98%; }
  .architecture--compact .tier--resources { width: 100%; }
  .architecture--compact .experts { gap: 5px 8px; }
  .architecture--compact .experts li { font-size: 8px; }
  .architecture--compact .experts img { width: 24px; height: 24px; }
  .architecture--compact .chips li { padding-inline: 6px; font-size: 9px; }
  .architecture--compact .engine-list span { min-width: 58px; padding-inline: 8px; font-size: 11px; }
  .architecture--compact .model-line { font-size: 8px; }
  .architecture--compact .models { gap: 0 4px; font-size: 8px; }
  .architecture--compact .models li + li { padding-inline-start: 4px; }
}
</style>
