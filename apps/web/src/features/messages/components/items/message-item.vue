<script setup lang="ts">
import { computed, ref } from "vue";
import { message } from "ant-design-vue";
import { RightOutlined, DownOutlined, CopyOutlined, CodeOutlined, EyeOutlined, RollbackOutlined, DeleteOutlined, LoadingOutlined, FullscreenExitOutlined, FullscreenOutlined, CloseOutlined } from "@ant-design/icons-vue";
import type { ConversationMessage, EngineType, TurnId, TextFileAttachment, WorkspaceId } from "@codeflowai/shared";

import { copyToClipboard } from "@/composables/useClipboard";
import { useApiContext } from "@/composables/useApiContext";
import MarkdownContent from "../../../markdown/MarkdownContent.vue";
import LongMarkdownContent from "../long-markdown-content.vue";
import { formatAssistantMessageText } from "../../assistantMessageText";
import HtmlPreview from "../../../explorer/components/html-preview.vue";
import MarkdownPreview from "../../../explorer/components/markdown-preview.vue";
import { loadWorkspaceFilePreview, type WorkspaceFilePreviewResult } from "../../../explorer/workspaceFilePreview";
import IconAntigravity from "@/shared/icons/IconAntigravity.vue";
import IconClaude from "@/shared/icons/IconClaude.vue";
import IconCodex from "@/shared/icons/IconCodex.vue";
import AccountAvatar from "../../../account/components/account-avatar.vue";
import MessageImageThumbs from "../message-image-thumbs.vue";
import { useConfigStore } from "../../../../store/config";
import { useUiStore, type PreviewWindow } from "../../../../store/ui";
import { useWorkspacesStore } from "../../../../store/workspaces";

defineOptions({ name: "MessageItem" });

type TextAttachmentPreviewKind = "markdown" | "html" | "code";

type Props = {
  item: ConversationMessage;
  engine?: EngineType;
  workspaceId?: WorkspaceId | null;
  /** 使用主会话的正文折叠高度和渐隐。 */
  relaxedAssistantFolding?: boolean;
  /** bare 模式：不渲染外层 .msg-row 和头像（由父级 assistant-group 统一提供）。 */
  bare?: boolean;
  /** 是否允许回滚到该条用户消息（仅 completed turn 可回滚）。 */
  canRollback?: boolean;
  /** 操作中：禁用回滚等写操作按钮。 */
  busy?: boolean;
  /** 删除只取决于当前写入状态，不受正在输出影响。 */
  canDelete?: boolean;
  deleteBusy?: boolean;
};

const props = defineProps<Props>();
const emit = defineEmits<{
  (e: "rollback", turnId: TurnId): void;
  (e: "deleteMessage", itemId: string): void;
}>();
const displayText = computed(() => props.item.role === "assistant"
  ? formatAssistantMessageText(props.item.text, props.item.format === "plain")
  : props.item.text);
const showDelete = false;
const config = useConfigStore();
const workspaces = useWorkspacesStore();
const { ctx } = useApiContext();

  const engineLabel = computed(() => {
    const eng = props.engine ?? "codex";
    return eng === "claude" ? "CC" : eng === "antigravity" ? "AG" : "CX";
  });

  const copying = ref(false);
  const copyingEngineCall = ref(false);
  const engineCallDetailsOpen = ref(false);
  /** 是否显示原文（未渲染的 markdown 源码）。 */
  const showRaw = ref(false);

const ui = useUiStore();

const previewFile = ref<TextFileAttachment | null>(null);
const previewOpen = ref(false);
const previewFullscreen = ref(false);
const previewFileKind = computed<TextAttachmentPreviewKind>(() => detectTextAttachmentPreviewKind(previewFile.value?.name ?? ""));
const previewFullscreenTitle = computed(() => previewFullscreen.value ? "还原附件预览" : "全屏查看附件预览");
const previewModalWidth = computed(() => previewFullscreen.value ? "100vw" : "70%");
const previewModalStyle = computed(() => previewFullscreen.value ? { top: "0", paddingBottom: "0" } : { top: "10%" });
/** 全屏时高度由弹窗 body flex 布局决定，避免按标题高度硬算产生缝隙。 */
const previewBodyStyle = computed(() =>
  previewFullscreen.value
    ? { overflow: "hidden" }
    : { maxHeight: "70vh", overflow: "auto" });
/** 桌面全屏只覆盖内容区，保留 44px 应用顶栏与窗口控制。 */
const previewDesktopFullscreen = computed(() => previewFullscreen.value && config.isDesktop);
const previewWrapClassName = computed(() => [
  "message-attachment-preview-modal",
  previewFullscreen.value ? "message-attachment-preview-modal--fullscreen" : "",
  previewDesktopFullscreen.value ? "message-attachment-preview-modal--desktop-fullscreen" : "",
].filter(Boolean).join(" "));


/** 按当前模式复制原文或清理引用后的正文。 */
async function copyMessageText(): Promise<void> {
  if (copying.value) return;
  copying.value = true;
  try {
    await copyToClipboard(showRaw.value ? props.item.text : displayText.value);
    message.success("已复制");
  } catch (e) {
    message.error(e instanceof Error ? e.message : "复制失败");
  } finally {
    copying.value = false;
  }
}

/** 复制引擎调用追踪 JSON（用于排障）。 */
async function copyEngineCallJson(): Promise<void> {
  const call = props.item.engineCall;
  if (!call || copyingEngineCall.value) return;
  copyingEngineCall.value = true;
  try {
    await copyToClipboard(JSON.stringify(call, null, 2));
    message.success("已复制");
  } catch (e) {
    message.error(e instanceof Error ? e.message : "复制失败");
  } finally {
    copyingEngineCall.value = false;
  }
}

const engineCallTitle = computed(() => {
  const call = props.item.engineCall;
  if (!call) return "";
  if (call.kind === "spawn") return `spawn / ${call.engine}`;
  if (call.kind === "jsonrpc") return `jsonrpc / ${call.transport}`;
  return "unknown";
});

function openTextFilePreview(f: TextFileAttachment): void {
  if (isMobile) {
    const kind = detectTextAttachmentPreviewKind(f.name);
    const previewType: PreviewWindow["previewType"] = kind === "markdown"
      ? "markdown"
      : kind === "html"
        ? "html"
        : "code";
    const win: PreviewWindow = {
      id: `msg-file-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      filePath: f.name,
      type: "file",
      previewType,
      content: f.text,
      base64: null,
      mimeType: null,
      diffOriginal: null,
      diffModified: null,
      diffStaged: false,
      diffVersionOld: null,
      diffVersionNew: null,
      cascadeIndex: 0,
      zIndex: 0,
    };
    ui.pushMobilePage({ type: "explorer-preview", context: { win } });
    return;
  }
  previewFile.value = f;
  previewOpen.value = true;
}

/** 将工作区文件预览结果转换为统一预览窗口字段。 */
function previewFields(result: WorkspaceFilePreviewResult): Pick<PreviewWindow, "previewType" | "content" | "base64" | "mimeType" | "spreadsheet"> {
  return {
    previewType: result.previewType,
    content: result.preview?.content ?? null,
    base64: result.preview?.base64 ?? null,
    mimeType: result.preview?.mimeType ?? result.spreadsheet?.mimeType ?? null,
    spreadsheet: result.spreadsheet ?? null,
  };
}

/** 打开 Markdown 消息中引用的工作区文件，避免相对链接触发浏览器路由跳转。 */
async function openWorkspaceFilePreview(filePath: string): Promise<void> {
  const workspaceId = props.workspaceId ?? null;
  if (!workspaceId) {
    message.warning("请先选择工作区");
    return;
  }

  try {
    const result = await loadWorkspaceFilePreview(ctx.value, workspaceId, filePath);
    const win: PreviewWindow = {
      id: `msg-workspace-file-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      workspaceId,
      filePath,
      type: "file",
      ...previewFields(result),
      diffOriginal: null,
      diffModified: null,
      diffStaged: false,
      diffVersionOld: null,
      diffVersionNew: null,
      cascadeIndex: ui.explorerPreviewWindows.length,
      zIndex: 0,
    };

    if (isMobile) {
      ui.pushMobilePage({ type: "explorer-preview", context: { win } });
      return;
    }
    ui.openPreviewWindow(win);
  } catch (error) {
    message.error(error instanceof Error ? error.message : "读取文件失败");
  }
}

/** 按附件文件名判断预览方式；附件不绑定工作区，只渲染文本本身。 */
function detectTextAttachmentPreviewKind(fileName: string): TextAttachmentPreviewKind {
  const ext = String(fileName ?? "").split(".").pop()?.toLowerCase() ?? "";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "html" || ext === "htm") return "html";
  return "code";
}

const copyingFile = ref(false);

async function copyFileText(): Promise<void> {
  if (copyingFile.value || !previewFile.value) return;
  copyingFile.value = true;
  try {
    await copyToClipboard(previewFile.value.text);
    message.success("已复制");
  } catch (e) {
    message.error(e instanceof Error ? e.message : "复制失败");
  } finally {
    copyingFile.value = false;
  }
}

/** 关闭消息附件预览并清理当前附件引用。 */
function closeTextFilePreview(): void {
  previewFullscreen.value = false;
  previewOpen.value = false;
  previewFile.value = null;
}

/** 切换消息附件预览全屏状态，保留当前附件内容。 */
function togglePreviewFullscreen(): void {
  previewFullscreen.value = !previewFullscreen.value;
}

const isMobile = typeof window !== "undefined" && window.innerWidth <= 767;
const userAvatarSize = isMobile ? 24 : 28;
const workspaceRootPath = computed(() => props.workspaceId ? workspaces.byId.get(props.workspaceId)?.path ?? null : null);
const userDisplayName = computed(() => config.userSummary?.fullName?.trim() || "用户");
const userAvatarUrl = computed(() => config.userSummary?.avatarUrl ?? null);
const showActionBar = computed(() => Boolean(props.item.text && !(props.item.role === "assistant" && props.item.format === "plain")));
const messageTimeLabel = computed(() => formatMessageTime(props.item.createdAt, "short"));
const messageTimeTitle = computed(() => formatMessageTime(props.item.createdAt, "full"));
const showMetadataBar = computed(() => showActionBar.value || Boolean(messageTimeLabel.value));

function requestRollback(): void {
  if (props.busy) return;
  if (!props.canRollback) return;
  if (props.item.role !== "user") return;
  const id = String(props.item.turnId ?? "").trim();
  if (!id) return;
  emit("rollback", id as TurnId);
}

function formatMessageTime(ts: number | null | undefined, mode: "short" | "full"): string {
  const value = Number(ts ?? 0);
  if (!Number.isFinite(value) || value <= 0) return "";
  const date = new Date(value);
  if (mode === "short") {
    return date.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}
</script>

<template>
  <div
    v-if="item.role !== 'assistant' || item.text || item.images?.length || item.files?.length"
    class="msg-row"
    :data-message-id="String(item.id)"
    :class="[item.role === 'user' ? 'msg-row--user' : 'msg-row--assistant', { 'msg-row--bare': bare }]"
  >
    <div v-if="!bare && item.role !== 'user'" class="msg-avatar msg-avatar--assistant" :class="`msg-avatar--${engine ?? 'codex'}`">
      <IconClaude v-if="(engine ?? 'codex') === 'claude'" :size="18" />
      <IconCodex v-else-if="(engine ?? 'codex') === 'codex'" :size="16" />
      <IconAntigravity v-else :size="20" />
    </div>
    <div v-if="!bare && item.role === 'user'" class="msg-avatar msg-avatar--user">
      <AccountAvatar :display-name="userDisplayName" :avatar-url="userAvatarUrl" :size="userAvatarSize" />
    </div>
    <div class="msg msg--message" :class="[item.role === 'user' ? 'msg--user' : 'msg--assistant']">
      <!-- 消息内容区 -->
      <div v-if="item.role === 'assistant' && item.format === 'plain'" class="msg__content msg__content--plain">
        <span>{{ displayText }}</span><span class="msg__cursor">▍</span>
      </div>
      <template v-else-if="item.role === 'assistant'">
        <LongMarkdownContent
          :content-id="`message-content-${String(item.id)}`"
          :text="item.text"
          :collapsed-height="relaxedAssistantFolding ? 640 : undefined"
          :fade-height="relaxedAssistantFolding ? 32 : undefined"
        >
          <div v-if="showRaw" class="msg__content msg__content--raw">{{ item.text }}</div>
          <MarkdownContent
            v-else
            :text="displayText"
            :workspace-id="props.workspaceId ?? null"
            :workspace-root-path="workspaceRootPath"
            @open-workspace-file="openWorkspaceFilePreview"
          />
        </LongMarkdownContent>
      </template>
      <LongMarkdownContent v-else :content-id="`message-content-${String(item.id)}`" :text="item.text">
        <div class="msg__content">{{ item.text }}</div>
      </LongMarkdownContent>

      <MessageImageThumbs :images="item.images" :alt-prefix="item.role" />

      <div v-if="item.files?.length" class="msg__files">
        <a-tag v-for="f in item.files" :key="f.id" class="msg__file-tag" @click="openTextFilePreview(f)">
          {{ f.displayName || f.name }}
        </a-tag>
      </div>

      <!-- 底部操作栏：纯图标按钮 + 完整参数（右侧，移动端换行） -->
      <div v-if="showMetadataBar || showDelete" class="msg__actions">
        <template v-if="showActionBar">
          <a-tooltip title="复制" placement="bottom">
            <button type="button" class="msg__action-btn" :disabled="copying" @click="copyMessageText" data-analytics-event="message_item_copy_message_text">
              <CopyOutlined />
            </button>
          </a-tooltip>
          <a-tooltip v-if="item.role === 'assistant' && item.format !== 'plain'" :title="showRaw ? '渲染' : '原文'" placement="bottom">
            <button
              type="button"
              class="msg__action-btn"
              :class="{ 'msg__action-btn--active': showRaw }"
              @click="showRaw = !showRaw"
             data-analytics-event="message_item_show_raw">
              <CodeOutlined v-if="!showRaw" />
              <EyeOutlined v-else />
            </button>
          </a-tooltip>
          <a-tooltip v-if="item.role === 'user' && item.turnId && props.canRollback" title="回滚" placement="bottom">
            <button type="button" class="msg__action-btn" :disabled="props.busy" @click="requestRollback" data-analytics-event="message_item_request_rollback">
              <RollbackOutlined />
            </button>
          </a-tooltip>
        </template>
        <a-tooltip v-if="showDelete" title="删除消息" placement="bottom">
          <button
            type="button"
            class="msg__action-btn msg__action-btn--danger"
            :disabled="deleteBusy"
            :aria-label="deleteBusy ? '正在删除消息' : '删除消息'"
            @click="emit('deleteMessage', String(item.id))"
           data-analytics-event="message_item_delete_message">
            <LoadingOutlined v-if="deleteBusy" spin />
            <DeleteOutlined v-else />
          </button>
        </a-tooltip>
        <span v-if="messageTimeLabel" class="msg__timestamp" :title="messageTimeTitle">{{ messageTimeLabel }}</span>
        <!-- 完整参数：右侧对齐（仅在调试侧栏开启时显示） -->
        <button
          v-if="item.role === 'user' && item.engineCall && ui.inspectorVisible"
          type="button"
          class="msg__detail-toggle"
          :class="{ 'msg__detail-toggle--align-end': !messageTimeLabel }"
          @click="engineCallDetailsOpen = !engineCallDetailsOpen"
         data-analytics-event="message_item_engine_call_details_open">
          <RightOutlined v-if="!engineCallDetailsOpen" style="font-size: 10px" />
          <DownOutlined v-else style="font-size: 10px" />
          完整参数
          <span class="msg__hint-inline">{{ engineCallTitle }}</span>
        </button>
      </div>

      <!-- 完整参数展开内容（仅在调试侧栏开启时显示） -->
      <div v-if="item.role === 'user' && item.engineCall && engineCallDetailsOpen && ui.inspectorVisible" class="msg__approval-details">
        <div style="display: flex; justify-content: flex-end; margin-bottom: 4px;">
          <button type="button" class="msg__mini-btn" @click.stop="copyEngineCallJson" data-analytics-event="message_item_copy_engine_call_json">
            {{ copyingEngineCall ? "..." : "复制 JSON" }}
          </button>
        </div>
        <pre class="msg__approval-details-body">{{ JSON.stringify(item.engineCall, null, 2) }}</pre>
      </div>
    </div>
  </div>

  <a-modal
    :open="previewOpen"
    :footer="null"
    @cancel="closeTextFilePreview"
    :width="previewModalWidth"
    :style="previewModalStyle"
    :body-style="previewBodyStyle"
    :wrap-class-name="previewWrapClassName"
    :closable="false"
  >
    <template #title>
      <div class="message-attachment-preview__titlebar">
        <span>附件预览</span>
        <div class="message-attachment-preview__title-actions">
          <a-tooltip :title="previewFullscreenTitle">
            <a-button size="small" type="text" :aria-label="previewFullscreenTitle" @click.stop="togglePreviewFullscreen" data-analytics-event="message_item_toggle_preview_fullscreen">
              <component :is="previewFullscreen ? FullscreenExitOutlined : FullscreenOutlined" />
            </a-button>
          </a-tooltip>
          <a-tooltip title="关闭">
            <a-button size="small" type="text" aria-label="关闭附件预览" @click.stop="closeTextFilePreview" data-analytics-event="message_item_close_preview">
              <CloseOutlined />
            </a-button>
          </a-tooltip>
        </div>
      </div>
    </template>
    <div
      v-if="previewFile"
      class="message-attachment-preview"
      :class="{ 'message-attachment-preview--fullscreen': previewFullscreen }"
    >
      <div style="display: flex; justify-content: space-between; gap: 10px; align-items: center">
        <div style="display: grid; gap: 4px">
          <div class="mono">{{ previewFile.displayName || previewFile.name }}</div>
          <div v-if="previewFile.displayName && previewFile.displayName !== previewFile.name" style="font-size: 12px; color: var(--app-muted)">
            {{ previewFile.name }}
          </div>
        </div>
        <a-tooltip title="复制" placement="bottom">
          <a-button size="small" type="text" aria-label="复制" :disabled="copyingFile" @click="copyFileText" data-analytics-event="message_item_copy_file_text"><CopyOutlined /></a-button>
        </a-tooltip>
      </div>
      <div v-if="previewFileKind === 'markdown' || previewFileKind === 'html'" class="message-attachment-preview__rendered">
        <MarkdownPreview
          v-if="previewFileKind === 'markdown'"
          :content="previewFile.text"
          :file-path="previewFile.name"
        />
        <HtmlPreview
          v-else
          :content="previewFile.text"
          :file-path="previewFile.name"
        />
      </div>
      <pre v-else class="msg__pre message-attachment-preview__text">{{ previewFile.text }}</pre>
    </div>
  </a-modal>

</template>

<style scoped>
.msg__action-btn--danger:hover:not(:disabled) {
  color: var(--ant-color-error, #ff4d4f);
  background: color-mix(in srgb, var(--ant-color-error, #ff4d4f) 10%, transparent);
}

.message-attachment-preview__titlebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-width: 0;
}

.message-attachment-preview__titlebar span {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.message-attachment-preview__title-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}

.message-attachment-preview {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
}

.message-attachment-preview__rendered {
  height: 60vh;
  min-height: 320px;
  overflow: hidden;
}

.message-attachment-preview__text {
  max-height: 60vh;
  overflow: auto;
}

:global(.message-attachment-preview-modal .ant-modal-header) {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  min-height: 56px;
  padding: 0;
  margin: 0;
  border-bottom: 1px solid color-mix(in srgb, var(--app-border, #d9d9d9) 86%, transparent);
}

:global(.message-attachment-preview-modal--fullscreen .ant-modal-header) {
  padding: 0 24px;
}

:global(.message-attachment-preview-modal .ant-modal-title) {
  width: 100%;
  min-width: 0;
}

@media (max-width: 640px) {
  :global(.message-attachment-preview-modal .ant-modal-header) {
    min-height: 52px;
    padding: 0;
  }

  :global(.message-attachment-preview-modal--fullscreen .ant-modal-header) {
    padding: 0 16px;
  }
}

:global(.message-attachment-preview-modal--fullscreen.ant-modal-wrap) {
  overflow: hidden !important;
}

/* 桌面全屏从 44px 应用顶栏下方开始并锚定到窗口底部，保留导航与窗口控制可点击。 */
:global(.message-attachment-preview-modal--desktop-fullscreen.ant-modal-wrap) {
  top: 44px !important;
  bottom: 0 !important;
  height: auto !important;
}

:global(.message-attachment-preview-modal--fullscreen .ant-modal) {
  width: 100vw !important;
  max-width: 100vw !important;
  height: 100dvh !important;
  min-height: 100dvh !important;
  max-height: 100dvh !important;
  margin: 0 !important;
  top: 0 !important;
  padding-bottom: 0 !important;
}

:global(.message-attachment-preview-modal--fullscreen .ant-modal-content) {
  display: flex;
  flex-direction: column;
  height: 100dvh !important;
  max-height: 100dvh !important;
  border-radius: 0;
  overflow: hidden;
}

:global(.message-attachment-preview-modal--desktop-fullscreen .ant-modal) {
  height: 100% !important;
  min-height: 100% !important;
  max-height: 100% !important;
}

/* 补齐 Ant Design 焦点容器高度，让百分比高度沿全屏弹框传递，内容区才能滚动。 */
:global(.message-attachment-preview-modal--desktop-fullscreen .ant-modal > div:first-child) {
  height: 100%;
}

:global(.message-attachment-preview-modal--desktop-fullscreen .ant-modal-content) {
  height: 100% !important;
  max-height: 100% !important;
}

:global(.message-attachment-preview-modal--fullscreen .ant-modal-body) {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  padding: 12px 24px !important;
  box-sizing: border-box;
  overflow: hidden !important;
}

:global(.message-attachment-preview-modal--fullscreen) .message-attachment-preview {
  flex: 1 1 auto;
  height: auto;
  min-height: 0;
}

:global(.message-attachment-preview-modal--fullscreen) .message-attachment-preview__rendered,
:global(.message-attachment-preview-modal--fullscreen) .message-attachment-preview__text {
  flex: 1 1 auto;
  height: auto;
  max-height: none;
  min-height: 0;
}

.message-attachment-preview--fullscreen {
  flex: 1 1 auto;
  height: auto;
  min-height: 0;
}

.message-attachment-preview--fullscreen .message-attachment-preview__rendered,
.message-attachment-preview--fullscreen .message-attachment-preview__text {
  flex: 1 1 auto;
  height: auto;
  max-height: none;
  min-height: 0;
}
</style>
