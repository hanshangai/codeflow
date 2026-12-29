<script setup lang="ts">
import { computed } from "vue";
import type { KnowledgeAssetsSnapshot, KnowledgeGenerationRunView, KnowledgePendingChangeNode } from "@codeflowai/shared";
import { knowledgeOverview } from "../knowledgeOverviewModel";

const props = defineProps<{
  snapshot: KnowledgeAssetsSnapshot | null;
  runs: KnowledgeGenerationRunView[];
  changes: KnowledgePendingChangeNode[];
  loading: boolean;
  stateError: string | null;
  runError: string | null;
  canWrite: boolean;
  busy: boolean;
  selectedCount?: number;
}>();
const emit = defineEmits<{ improve: []; discuss: []; updates: []; import: []; policy: []; select: [nodeId: string]; retry: [] }>();
const overview = computed(() => knowledgeOverview(props.snapshot, props.runs, props.changes));
/** 尚无已生效规格且无待处理项时只展示单一建立入口；项目知识库已有资料时提示下一步。 */
const showStart = computed(() => overview.value.specificationCount === 0 && !overview.value.pendingCount && !overview.value.generatingCount && !overview.value.issues.length);
const hasImportedKnowledge = computed(() => overview.value.adoptedCount > overview.value.specificationCount);
const labels = { state_error: "读取失败", generation_failed: "生成失败", review_failed: "复检失败", review_issues: "复检问题", review_stale: "依据待核对", review_pending: "待完成复检", gap: "记录缺口" };
</script>

<template>
  <section class="knowledge-overview" data-testid="knowledge-overview" aria-label="项目概览">
    <header class="overview-intro"><div><span class="eyebrow">项目规格与项目知识库</span><h2>{{ overview.specificationCount ? '项目规格正在生效' : '建立项目的规格与知识库' }}</h2><p>项目规格是 AI 设计、编码和交付时遵守的已确认规则；项目知识库保留原始资料，按需检索引用。</p></div><a-tag v-if="snapshot && !canWrite">只读</a-tag></header>
    <p class="overview-guide">更新项目规格 → 一次确认 → 研发会话自动使用。<a-button type="link" size="small" :disabled="!canWrite || busy" @click="emit('discuss')">通过对话补充</a-button><a-button type="link" size="small" @click="emit('policy')">了解使用原则</a-button></p>
    <a-alert v-if="stateError || runError" type="error" show-icon :message="stateError || runError"><template #description><p>读取失败的部分尚不能判断，请重试后再核对。</p><a-button size="small" @click="emit('retry')">重新读取状态</a-button></template></a-alert>
    <div v-if="loading" class="overview-loading" role="status"><a-spin /><p>正在读取项目规格…</p></div>
    <template v-else>
      <div v-if="overview.pendingCount" class="overview-pending" role="status">
        <div><strong>有 {{ overview.pendingCount }} 项更新等待确认</strong><p>AI 已完成整理与检查，查看差异后可一次应用生效。</p></div>
        <a-button type="primary" :disabled="busy" @click="emit('updates')">查看并应用</a-button>
      </div>
      <section v-if="showStart" class="overview-start">
        <div v-if="selectedCount" class="overview-start-copy">
          <span class="eyebrow">已选范围</span>
          <h3>已选 {{ selectedCount }} 项</h3>
          <p>点击右上角「更新所选（{{ selectedCount }}）」只整理所选范围。</p>
        </div>
        <div v-else class="overview-start-copy">
          <span class="eyebrow">{{ hasImportedKnowledge ? '下一步' : '开始使用' }}</span>
          <h3>{{ hasImportedKnowledge ? '项目知识库已有资料，再建立项目规格' : '一个动作，让 AI 记住项目规矩' }}</h3>
          <p>{{ hasImportedKnowledge ? '从代码、配置和已导入资料中整理精简规格，检查后由你一次确认；也可以先通过对话补充口头要求。' : '从代码、配置和现有规范中自动整理精简规格，检查后由你一次确认；也可以先用对话补充，或导入已有资料。' }}</p>
          <div class="overview-start-actions">
            <a-button type="primary" size="large" :disabled="!canWrite || busy" @click="emit('improve')">从项目建立规格</a-button>
            <a-button size="large" :disabled="!canWrite || busy" @click="emit('import')">导入资料</a-button>
          </div>
        </div>
      </section>
      <div v-else class="overview-stats" aria-label="项目规格状态">
        <article><strong>{{ overview.specificationCount }}</strong><span>已生效规格</span><small>{{ overview.specificationCount ? '研发会话按适用范围读取' : '尚无已确认的项目规格' }}</small></article>
        <article><strong>{{ overview.pendingCount }}</strong><span>待确认更新</span><small>候选不替换现行内容</small></article>
        <article v-if="overview.issues.length"><strong>{{ overview.issues.length }}</strong><span>需要处理</span><small>只列已检查出的具体问题</small></article>
        <article v-if="overview.generatingCount"><strong>{{ overview.generatingCount }}</strong><span>更新中</span><small>正在整理与检查</small></article>
      </div>
      <section v-if="overview.issues.length" class="overview-section"><div class="overview-section-head"><h3>当前需要处理</h3><span>具体问题，不以字数或篇数评分</span></div>
        <div class="overview-issues">
          <article v-for="issue in overview.issues" :key="issue.id"><div><a-tag :color="['gap', 'review_stale', 'review_pending'].includes(issue.kind) ? 'orange' : 'red'">{{ labels[issue.kind] }}</a-tag><strong>{{ issue.title }}</strong><p>{{ issue.detail }}</p></div><a-button size="small" @click="issue.nodeId ? emit('select', issue.nodeId) : emit('updates')">查看详情</a-button></article>
        </div>
      </section>
      <p class="overview-boundary">“已生效”表示已确认采用；“本轮已提供”以研发会话的实际加载记录为准；是否满足要求需看本次验证证据。规格复检不等于代码验收。</p>
    </template>
  </section>
</template>

<style scoped>
.knowledge-overview { flex: 1; min-height: 0; overflow: auto; width: 100%; padding: 24px 28px; box-sizing: border-box; color: var(--app-text); }
.overview-intro { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 18px; }
.eyebrow { color: var(--app-accent); font-size: 11px; letter-spacing: 1px; }
h2 { margin: 8px 0; font-size: 24px; line-height: 1.45; } h3 { margin: 0; font-size: 14px; }
p { margin: 8px 0 0; line-height: 1.7; } .overview-intro p, .overview-section-head span { color: var(--app-muted); font-size: 12px; }
.overview-loading { padding: 50px 16px; text-align: center; color: var(--app-muted); }
.overview-pending { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin: 18px 0 0; padding: 14px 16px; border: 1px solid color-mix(in srgb, var(--app-accent) 38%, var(--app-border)); border-radius: 10px; background: color-mix(in srgb, var(--app-accent) 7%, var(--app-panel-bg)); }
.overview-pending strong { font-size: 13px; }.overview-pending p { margin-top: 4px; font-size: 12px; color: var(--app-muted); }
.overview-start { margin: 22px 0 0; padding: 24px; border: 1px solid var(--app-border); border-radius: 14px; background: linear-gradient(135deg, color-mix(in srgb, var(--app-accent) 8%, var(--app-panel-bg)), var(--app-panel-bg)); }
.overview-start-copy { max-width: 680px; }.overview-start h3 { margin: 8px 0 0; font-size: 20px; line-height: 1.45; }
.overview-start p { color: var(--app-muted); font-size: 13px; }
.overview-start-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
.overview-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin: 22px 0; }
.overview-stats article { display: flex; flex-direction: column; padding: 16px; border: 1px solid var(--app-border); border-radius: 10px; background: var(--app-panel-bg); }
.overview-stats strong { font-size: 27px; line-height: 1.3; font-weight: 500; } .overview-stats span { font-size: 12px; margin-top: 8px; }.overview-stats small { color: var(--app-muted); font-size: 12px; margin-top: 4px; }
.overview-guide { color: var(--app-muted); font-size: 12px; }
.overview-section { margin-top: 28px; }.overview-section-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
.overview-issues { border: 1px solid var(--app-border); border-radius: 10px; overflow: hidden; background: var(--app-panel-bg); }
.overview-issues article { display: flex; align-items: center; justify-content: space-between; gap: 18px; padding: 16px 18px; border-bottom: 1px solid var(--app-divider); }.overview-issues article:last-child { border: 0; }
.overview-issues strong { font-size: 12px; }.overview-issues p { font-size: 12px; color: var(--app-muted); overflow-wrap: anywhere; }.overview-issues .ant-btn { flex-shrink: 0; }
.overview-boundary { font-size: 12px; color: var(--app-muted); margin-top: 26px; padding-top: 16px; border-top: 1px solid var(--app-divider); }
@media (max-width: 900px) { .knowledge-overview { padding: 22px 18px; }.overview-pending { align-items: flex-start; flex-direction: column; }.overview-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }.overview-start { padding: 18px; }.overview-issues article { flex-wrap: wrap; } }
</style>
