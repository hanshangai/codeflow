<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { message } from "ant-design-vue";
import type { WorkspaceId } from "@codeflowai/shared";

import ChatContextMenu from "../../../shared/components/ChatContextMenu.vue";
import { copyImageToClipboard, loadImageBlob } from "../../../composables/useClipboard";
import { useChatStore } from "../../../store/chat";
import { useComposerStore } from "../../../store/composer";
import { useConfigStore } from "../../../store/config";

// 多根组件不会自动继承外部 class，显式透传到缩略图容器上，调用方才改得动它的间距。
defineOptions({ inheritAttrs: false });

/**
 * 消息图片缩略图 + 全屏预览。
 * 从 message-item 抽出，供消息气泡与「用户消息浮窗」共用同一套渲染与灯箱行为。
 */
defineProps<{
  /** 图片源列表：data URL 或 http(s) 链接；为空时不渲染。 */
  images?: string[];
  /** 无障碍替代文本前缀，消息里按角色传 user / assistant。 */
  altPrefix?: string;
}>();

const lightboxOpen = ref(false);
const lightboxSrc = ref<string | null>(null);
const imageLightboxKeydownOptions = { capture: true } as const;
const config = useConfigStore();
const chat = useChatStore();
const composer = useComposerStore();
const imageMenu = ref<{ x: number; y: number } | null>(null);
const imageMenuEl = ref<HTMLElement | null>(null);

/** 当前会话是否可写入；只读共享会话与已失效会话不提供添加到输入框。 */
const canAddToComposer = computed(() => {
  const thread = chat.selectedThread;
  return Boolean(chat.selectedThreadId && thread && !thread.readOnly && !thread.sharedContext?.readOnly
    && !chat.selectedConversation?.invalidated);
});

/** 图片预览右键菜单：复制图片或添加到当前会话输入框。 */
const imageMenuItems = computed(() => [
  { label: "复制", onClick: copyImage },
  {
    label: "添加到会话",
    title: "把图片添加到会话输入框",
    disabled: !canAddToComposer.value,
    onClick: addImageToComposer,
  },
]);

function openImageMenu(event: MouseEvent): void {
  if (!lightboxOpen.value) return;
  event.preventDefault();
  imageMenu.value = {
    x: Math.max(4, Math.min(event.clientX, window.innerWidth - 172)),
    y: Math.max(4, Math.min(event.clientY, window.innerHeight - 88)),
  };
}

function closeImageMenu(): void {
  imageMenu.value = null;
}

/** 点击菜单外部关闭；点击菜单内部保留当前操作。 */
function onImageMenuDismiss(event: MouseEvent): void {
  if (!imageMenu.value) return;
  const target = event.target;
  if (target instanceof Node && imageMenuEl.value?.contains(target)) return;
  closeImageMenu();
}

/** 图片扩展名优先取真实 MIME，避免 data URL 缺少文件名时出现错误后缀。 */
function imageExtension(mime: string): string {
  const known: Record<string, string> = {
    "image/avif": "avif", "image/bmp": "bmp", "image/gif": "gif", "image/jpeg": "jpg", "image/jpg": "jpg",
    "image/png": "png", "image/svg+xml": "svg", "image/webp": "webp",
  };
  return known[String(mime ?? "").toLowerCase()] ?? "png";
}

function imageFileName(src: string, mime: string): string {
  if (/^https?:\/\//u.test(src)) {
    try {
      const name = decodeURIComponent(new URL(src).pathname.split("/").pop() ?? "").trim();
      if (name && /\.[a-z0-9]+$/iu.test(name)) return name;
    } catch {
      // 非法 URL 回退到 MIME 后缀。
    }
  }
  return `图片.${imageExtension(mime)}`;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}

/** 把消息图片解析成 Composer 可接收的内联附件。 */
async function resolveImageAttachment(src: string): Promise<{ name: string; dataUrl: string; size: number }> {
  const blob = await loadImageBlob(src);
  const dataUrl = src.startsWith("data:image/") ? src : await blobToDataUrl(blob);
  return { name: imageFileName(src, blob.type), dataUrl, size: blob.size };
}

async function copyImage(): Promise<void> {
  const src = lightboxSrc.value;
  closeImageMenu();
  if (!src) return;
  try {
    await copyImageToClipboard(src);
    message.success("已复制图片");
  } catch (error) {
    message.error(error instanceof Error ? error.message : "复制图片失败");
  }
}

async function addImageToComposer(): Promise<void> {
  const src = lightboxSrc.value;
  const threadId = chat.selectedThreadId;
  closeImageMenu();
  if (!src) return;
  if (!config.workspaceId || !threadId || !canAddToComposer.value) {
    message.warning("当前会话不可写，无法添加图片");
    return;
  }
  try {
    const image = await resolveImageAttachment(src);
    composer.enqueueExternalAction({
      workspaceId: config.workspaceId as WorkspaceId,
      threadId,
      kind: "attach-image",
      image,
    });
    closeImageLightbox();
  } catch (error) {
    message.error(error instanceof Error ? error.message : "添加图片失败");
  }
}

/** 只渲染可信的图片源，其余降级为文本，避免把任意字符串塞进 img。 */
function isRenderableImage(src: string): boolean {
  const s = String(src ?? "").trim();
  if (!s) return false;
  if (s.startsWith("data:image/")) return true;
  if (s.startsWith("http://") || s.startsWith("https://")) return true;
  return false;
}

function openImageLightbox(src: string): void {
  lightboxSrc.value = src;
  lightboxOpen.value = true;
}

/** 关闭图片预览并清理当前图片地址。 */
function closeImageLightbox(): void {
  closeImageMenu();
  lightboxOpen.value = false;
  lightboxSrc.value = null;
}

/** 图片预览打开时支持 Esc 关闭，并阻止穿透到下层弹框；菜单打开时先关菜单。 */
function onImageLightboxKeydown(event: KeyboardEvent): void {
  if (!lightboxOpen.value || event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  if (imageMenu.value) {
    closeImageMenu();
    return;
  }
  closeImageLightbox();
}

watch(lightboxOpen, (open) => {
  if (typeof document === "undefined") return;
  if (open) {
    document.addEventListener("keydown", onImageLightboxKeydown, imageLightboxKeydownOptions);
    return;
  }
  document.removeEventListener("keydown", onImageLightboxKeydown, imageLightboxKeydownOptions);
});

watch(imageMenu, (menu) => {
  if (typeof document === "undefined") return;
  if (menu) {
    document.addEventListener("mousedown", onImageMenuDismiss, { capture: true });
    return;
  }
  document.removeEventListener("mousedown", onImageMenuDismiss, { capture: true });
});

onBeforeUnmount(() => {
  if (typeof document === "undefined") return;
  document.removeEventListener("keydown", onImageLightboxKeydown, imageLightboxKeydownOptions);
  document.removeEventListener("mousedown", onImageMenuDismiss, { capture: true });
});
</script>

<template>
  <div v-if="images?.length" class="msg__images" v-bind="$attrs">
    <template v-for="src in images" :key="src">
      <button v-if="isRenderableImage(src)" type="button" class="msg__image-link" @click="openImageLightbox(src)" data-analytics-event="message_image_thumbs_open_image_lightbox">
        <img :src="src" class="msg__image-thumb" :alt="`${altPrefix ?? 'message'} image`" loading="lazy" />
      </button>
      <div v-else class="msg__image">{{ src }}</div>
    </template>
  </div>

  <!-- 传送到 body：浮窗用了 backdrop-filter，会把 position: fixed 的包含块锁在浮窗内部，
       导致灯箱只占浮窗范围。挂到 body 后与消息里的预览保持同一全屏效果。 -->
  <Teleport to="body">
    <div v-if="lightboxOpen && lightboxSrc" class="msg__lightbox" @click.self="closeImageLightbox">
      <div class="msg__lightbox-content">
        <button type="button" class="msg__lightbox-close" @click="closeImageLightbox" data-analytics-event="message_image_thumbs_close_image_lightbox">×</button>
        <img :src="lightboxSrc" alt="image preview" class="msg__lightbox-img" @contextmenu="openImageMenu" />
      </div>
    </div>
    <div v-if="imageMenu" ref="imageMenuEl">
      <ChatContextMenu :x="imageMenu.x" :y="imageMenu.y" :items="imageMenuItems" />
    </div>
  </Teleport>
</template>
