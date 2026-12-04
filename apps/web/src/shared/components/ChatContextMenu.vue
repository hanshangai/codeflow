<script setup lang="ts">
defineOptions({ name: "ChatContextMenu" });

type ChatContextMenuItem = {
  label: string;
  title?: string;
  disabled?: boolean;
  onClick: () => void;
};

defineProps<{ x: number; y: number; items: ChatContextMenuItem[] }>();
</script>

<template>
  <div class="chat-context-menu" :style="{ left: `${x}px`, top: `${y}px` }" @mousedown.prevent>
    <button
      v-for="item in items"
      :key="item.label"
      type="button"
      class="chat-context-menu__item"
      :disabled="item.disabled"
      :title="item.title"
      @click="item.onClick"
      data-analytics-event="chat_context_menu_item_click"
    >
      {{ item.label }}
    </button>
  </div>
</template>

<style scoped>
.chat-context-menu {
  position: fixed;
  z-index: 10000;
  min-width: 152px;
  padding: 4px;
  border: 1px solid var(--app-border);
  border-radius: 8px;
  background: var(--app-panel-bg);
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.18);
}

.chat-context-menu__item {
  display: block;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--app-fg);
  text-align: left;
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
  transition: background-color 120ms ease;
}

.chat-context-menu__item:hover:not(:disabled) {
  background: var(--app-hover-bg);
}

.chat-context-menu__item:disabled {
  color: var(--app-muted);
  cursor: not-allowed;
}
</style>
