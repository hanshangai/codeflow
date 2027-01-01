<script setup lang="ts">
import { useRouter } from "vue-router";
import { trackProductEvent } from "../../../analytics/analytics";

defineOptions({ name: "DesktopMigrationBanner" });
const emit = defineEmits<{ (e: "close"): void }>();
const router = useRouter();
/** 各页面复用统一下载入口，不中断当前任务或弹出额外窗口。 */
function download(): void {
  trackProductEvent("desktop_migration_download_clicked", { source: "workspace_banner" });
  void router.push("/download");
}
/** 关闭状态由应用外壳持有，切换视图不重置。 */
function close(): void {
  emit("close");
}
</script>

<template>
  <a-alert class="desktop-migration-banner" type="warning" show-icon closable @close="close">
    <template #message>
      <a-button type="primary" size="small" @click="download" data-analytics-event="desktop_migration_banner_download">下载桌面版</a-button>
    </template>
  </a-alert>
</template>

<style scoped>
.desktop-migration-banner { flex: 0 0 auto; }
</style>
