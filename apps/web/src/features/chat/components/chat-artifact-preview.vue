<script setup lang="ts">
import { computed, onScopeDispose, ref, useId, watch } from "vue";
import { FullscreenExitOutlined, FullscreenOutlined } from "@ant-design/icons-vue";
import { X } from "lucide-vue-next";
import type { ArtifactId, ThreadId, WorkspaceId } from "@codeflowai/shared";
import { getOrchArtifact, listOrchArtifactFiles } from "../../../api/orchestration";
import { createApiResultError } from "../../../api/request";
import { useApiContext } from "../../../composables/useApiContext";
import { useConfigStore } from "../../../store/config";
import ArtifactFilePreview from "../../orchestration/components/artifact-file-preview.vue";
import { buildArtifactPresentation, type ArtifactPresentation } from "../../orchestration/components/artifact-preview-utils";

const props = defineProps<{ workspaceId: WorkspaceId; threadId: ThreadId }>();
const { ctx } = useApiContext();
const config = useConfigStore();
const target = ref<{ id: string; title: string } | null>(null);
const artifactPreview = ref<ArtifactPresentation | null>(null);
const selectedFile = ref(0);
const fileSelectId = useId();
const loading = ref(false);
const error = ref<string | null>(null);
const artifactPreviewFullscreen = ref(false);
let request = 0;

const emptyPreview = buildArtifactPresentation(null);
const currentFile = computed(() => artifactPreview.value?.files[selectedFile.value] ?? artifactPreview.value ?? emptyPreview);
const fileOptions = computed(() => artifactPreview.value?.files.map((file, index) => ({ value: index, label: file.filePath })) ?? []);
const artifactPreviewWrapClass = computed(() => [
  "chat-workflow__preview-modal",
  artifactPreviewFullscreen.value && "chat-workflow__preview-modal--fullscreen",
  artifactPreviewFullscreen.value && config.isDesktop && "chat-workflow__preview-modal--desktop-fullscreen",
].filter(Boolean).join(" "));

/** 点击即打开预览；只应用当前请求，避免切换时显示旧成果。 */
async function open(id: string, title: string): Promise<void> {
  const attempt = ++request;
  const { workspaceId, threadId } = props;
  target.value = { id, title };
  artifactPreview.value = null;
  selectedFile.value = 0;
  error.value = null;
  loading.value = true;
  try {
    const apiContext = ctx.value;
    const [artifactResult, filesResult] = await Promise.all([
      getOrchArtifact(apiContext, { workspaceId, artifactId: id as ArtifactId }),
      listOrchArtifactFiles(apiContext, { workspaceId, artifactId: id }),
    ]);
    if (attempt !== request) return;
    if (!artifactResult.ok) throw createApiResultError(artifactResult);
    if (!filesResult.ok) throw createApiResultError(filesResult);
    if (!artifactResult.artifact) throw new Error("产物不存在或已被清理，请刷新后重试");
    artifactPreview.value = buildArtifactPresentation(artifactResult.artifact, filesResult.files);
  } catch (cause) {
    if (attempt !== request) return;
    error.value = cause instanceof Error ? cause.message : String(cause);
    const diagnostic = cause as { code?: string; requestId?: string; details?: { requestId?: string; serverRequestId?: string } } | null;
    console.error("[chat-workflow.artifact.failed]", {
      code: diagnostic?.code ?? "CHAT_WORKFLOW_ARTIFACT_FAILED",
      requestId: diagnostic?.requestId ?? diagnostic?.details?.serverRequestId ?? diagnostic?.details?.requestId ?? null,
      workspaceId, threadId, artifactId: id, rootCause: error.value,
    });
  } finally {
    if (attempt === request) loading.value = false;
  }
}

/** 关闭时复位全屏并使未完成的读取失效。 */
function close(): void {
  request++;
  target.value = null;
  artifactPreviewFullscreen.value = false;
}

watch(() => [props.workspaceId, props.threadId], close, { flush: "sync" });
onScopeDispose(close);
defineExpose({ open });
</script>

<template>
  <a-modal
    :open="target !== null"
    :width="artifactPreviewFullscreen ? '100vw' : '800px'"
    :wrap-class-name="artifactPreviewWrapClass"
    :footer="null"
    :closable="false"
    @cancel="close"
  >
    <template #title>
      <div class="chat-workflow__preview-titlebar">
        <span class="chat-workflow__preview-titletext">{{ target?.title }}</span>
        <div class="chat-workflow__preview-actions">
          <a-tooltip :title="artifactPreviewFullscreen ? '还原' : '全屏查看'">
            <a-button size="small" type="text" :aria-label="artifactPreviewFullscreen ? '还原产物预览弹框' : '全屏查看产物预览弹框'" @click.stop="artifactPreviewFullscreen = !artifactPreviewFullscreen" data-analytics-event="chat_workflow_panel_toggle_artifact_preview_fullscreen">
              <component :is="artifactPreviewFullscreen ? FullscreenExitOutlined : FullscreenOutlined" />
            </a-button>
          </a-tooltip>
          <a-tooltip title="关闭预览">
            <a-button size="small" type="text" aria-label="关闭产物预览弹框" @click.stop="close" data-analytics-event="chat_workflow_panel_close_artifact_preview">
              <X :size="14" />
            </a-button>
          </a-tooltip>
        </div>
      </div>
    </template>
    <div v-if="target" class="chat-workflow__preview" :class="{ 'chat-workflow__preview--fullscreen': artifactPreviewFullscreen }">
      <template v-if="fileOptions.length > 1">
        <label :for="fileSelectId">选择预览文件</label>
        <a-select :id="fileSelectId" v-model:value="selectedFile" :options="fileOptions" />
      </template>
      <div class="chat-workflow__preview-file">
        <ArtifactFilePreview :key="selectedFile" :workspace-id="workspaceId" :preview="currentFile"
          :loading="loading" :error="error" @retry="open(target.id, target.title)" />
      </div>
    </div>
  </a-modal>
</template>

<style scoped>
/* 预览器内部按 height:100% 布局，弹窗内需要一个确定高度的容器。 */
.chat-workflow__preview { display: flex; flex-direction: column; gap: 8px; height: 70vh; overflow: hidden; }
.chat-workflow__preview-file { flex: 1 1 auto; min-height: 0; overflow: hidden; }
/* 全屏时高度由弹窗 flex 布局决定；必须写在上一行之后。 */
.chat-workflow__preview--fullscreen { flex: 1 1 auto; height: auto; min-height: 0; }
/* 标题栏与项目全屏详情弹窗一致：标题左对齐，右上方全屏/关闭按钮成组对齐。 */
.chat-workflow__preview-titlebar { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; width: 100%; box-sizing: border-box; }
.chat-workflow__preview-titletext { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-workflow__preview-actions { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; }
/* 弹框内容被 antd teleport 到 body，scoped 选择器够不到内部元素，只能用整体包裹的 :global(A B)；
   width/top/margin 必须 !important，因为 antd 把宽度写进 .ant-modal 的内联 style。 */
:global(.chat-workflow__preview-modal .ant-modal-header) { display: flex; align-items: center; flex: 0 0 auto; min-height: 56px; padding: 0; margin: 0; border-bottom: 1px solid color-mix(in srgb, var(--app-border, #d9d9d9) 86%, transparent); }
:global(.chat-workflow__preview-modal--fullscreen .ant-modal-header) { padding: 0 24px; }
:global(.chat-workflow__preview-modal .ant-modal-title) { width: 100%; min-width: 0; }
@media (max-width: 640px) {
  :global(.chat-workflow__preview-modal .ant-modal-header) { min-height: 52px; padding: 0; }
  :global(.chat-workflow__preview-modal--fullscreen .ant-modal-header) { padding: 0 16px; }
}
/* 全屏铺满视口；桌面全屏保留 44px 顶栏，用 top/bottom 锚定避免视口单位缝隙。 */
:global(.chat-workflow__preview-modal--fullscreen.ant-modal-wrap) { overflow: hidden !important; }
:global(.chat-workflow__preview-modal--desktop-fullscreen.ant-modal-wrap) { top: 44px !important; bottom: 0 !important; height: auto !important; }
:global(.chat-workflow__preview-modal--fullscreen .ant-modal) { width: 100vw !important; max-width: 100vw !important; height: 100dvh !important; min-height: 100dvh !important; max-height: 100dvh !important; margin: 0 !important; top: 0 !important; padding-bottom: 0 !important; }
:global(.chat-workflow__preview-modal--desktop-fullscreen .ant-modal) { height: 100% !important; min-height: 100% !important; max-height: 100% !important; }
/* 补齐 Ant Design 焦点容器的高度，让百分比高度沿全屏弹框传递，预览内容才有确定高度可滚动。 */
:global(.chat-workflow__preview-modal--desktop-fullscreen .ant-modal > div:first-child) { height: 100%; }
:global(.chat-workflow__preview-modal--fullscreen .ant-modal-content) { display: flex; flex-direction: column; height: 100dvh !important; max-height: 100dvh !important; border-radius: 0; overflow: hidden; }
:global(.chat-workflow__preview-modal--desktop-fullscreen .ant-modal-content) { height: 100% !important; max-height: 100% !important; }
/* 全屏 body 作为纵向 flex 容器，内容区自身滚动，避免裁剪无滚动条。 */
:global(.chat-workflow__preview-modal--fullscreen .ant-modal-body) { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow: hidden !important; }
</style>
