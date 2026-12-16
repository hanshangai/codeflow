<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";

const props = withDefaults(defineProps<{
  contentId: string;
  text: string;
  foldable?: boolean;
}>(), { foldable: true });
const COLLAPSED_HEIGHT = 360;
const expanded = ref(false);
const measureContent = ref<HTMLElement | null>(null);
const isLong = ref(false);
let resizeObserver: ResizeObserver | null = null;

/** 依据未裁切内容的实际高度决定是否显示折叠入口。 */
function updateLongState(): void {
  isLong.value = Boolean(props.foldable && measureContent.value && measureContent.value.scrollHeight > COLLAPSED_HEIGHT);
}

onMounted(() => {
  if (!measureContent.value) return;
  resizeObserver = new ResizeObserver(updateLongState);
  resizeObserver.observe(measureContent.value);
  updateLongState();
});
watch(() => props.foldable, updateLongState);
onBeforeUnmount(() => resizeObserver?.disconnect());

/** 切换长消息正文的折叠状态。 */
function toggleExpanded(): void {
  expanded.value = !expanded.value;
}
</script>

<template>
  <div
    :id="contentId"
    class="message-long-content"
    :class="{ 'message-long-content--collapsed': isLong && !expanded }"
  >
    <div ref="measureContent" class="message-long-content__measure"><slot /></div>
  </div>
  <button
    v-if="isLong"
    type="button"
    class="message-long-toggle"
    :aria-expanded="expanded"
    :aria-controls="contentId"
    @click="toggleExpanded"
  >
    {{ expanded ? '收起内容' : '展开完整内容' }}
  </button>
</template>

<style scoped>
.message-long-content {
  position: relative;
  min-width: 0;
  max-width: 100%;
}

.message-long-content__measure {
  min-width: 0;
  max-width: 100%;
}

.message-long-content :deep(.markdown) {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.message-long-content :deep(.markdown table) {
  display: block;
  max-width: 100%;
  overflow-x: auto;
}

.message-long-content :deep(.markdown pre),
.message-long-content :deep(.code-block) {
  max-width: 100%;
}

.message-long-content--collapsed {
  max-height: 360px;
  overflow: hidden;
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 72px), transparent);
  mask-image: linear-gradient(to bottom, #000 calc(100% - 72px), transparent);
}

.message-long-toggle {
  display: block;
  margin: 4px auto 0;
  padding: 2px 0;
  border: 0;
  color: var(--app-accent);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: 12px;
}

.message-long-toggle:hover {
  text-decoration: underline;
}
</style>
