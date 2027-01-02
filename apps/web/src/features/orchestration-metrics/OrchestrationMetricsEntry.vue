<script setup lang="ts">
import { defineAsyncComponent, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useConfigStore } from "../../store/config";
import { pushLoginRoute } from "../account/loginRedirect";
import DesktopOrchestrationMetricsPanel from "./DesktopOrchestrationMetricsPanel.vue";

const OrchestrationMetricsPanel = defineAsyncComponent(() => import("./OrchestrationMetricsPanel.vue"));
const config = useConfigStore();
const route = useRoute();
const router = useRouter();
const scope = ref<"local" | "cloud">("local");

/** 切换度量数据范围；仅接受已知 tab 键，未知值保持本机视图。 */
function selectScope(key: string | number): void {
  scope.value = key === "cloud" ? "cloud" : "local";
}

/** 云端分析沿现有登录入口进入，保留当前页面作为返回位置。 */
function login(): void {
  void pushLoginRoute(router, { currentFullPath: route.fullPath });
}
</script>

<template>
  <OrchestrationMetricsPanel v-if="!config.isDesktop" />
  <section v-else class="metrics-entry">
    <a-tabs class="metrics-entry__tabs" :active-key="scope" aria-label="度量数据范围" @update:active-key="selectScope">
      <a-tab-pane key="local" tab="本机工作区">
        <DesktopOrchestrationMetricsPanel v-if="scope === 'local'" />
      </a-tab-pane>
      <a-tab-pane key="cloud" tab="账号 / 企业云端分析">
        <OrchestrationMetricsPanel v-if="scope === 'cloud' && config.hasActiveSession" />
        <div v-else-if="scope === 'cloud'" class="metrics-entry__login">
          <a-empty description="登录云账号后查看账号或企业汇总分析" />
          <a-button type="primary" @click="login" data-analytics-event="orchestration_metrics_entry_login">登录云账号</a-button>
        </div>
      </a-tab-pane>
    </a-tabs>
  </section>
</template>

<style scoped>
.metrics-entry {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}
.metrics-entry__tabs {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.metrics-entry__tabs :deep(.ant-tabs-nav) { margin-bottom: 12px; }
.metrics-entry__tabs :deep(.ant-tabs-content-holder) { flex: 1; min-height: 0; overflow: hidden; }
.metrics-entry__tabs :deep(.ant-tabs-content) { height: 100%; }
.metrics-entry__tabs :deep(.ant-tabs-tabpane) { height: 100%; }
.metrics-entry__login {
  height: 100%;
  overflow: auto;
  display: grid;
  grid-auto-rows: max-content;
  align-content: center;
  justify-items: center;
  gap: 12px;
}
</style>
