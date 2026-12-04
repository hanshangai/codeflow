<script setup lang="ts">
import { trackProductEvent } from "../../analytics/analytics";

defineOptions({ name: "AppWindowControls" });

const props = withDefaults(defineProps<{ maximized?: boolean }>(), { maximized: false });

const emit = defineEmits<{
  (e: "minimize"): void;
  (e: "toggle"): void;
  (e: "close"): void;
}>();

/** 窗口按钮没有独立业务入口，按动作上报，不记录窗口内容。 */
function handleMinimize(): void { trackProductEvent("window_control", { action: "minimize" }); emit("minimize"); }
function handleToggle(): void { trackProductEvent("window_control", { action: props.maximized ? "restore" : "maximize" }); emit("toggle"); }
function handleClose(): void { trackProductEvent("window_control", { action: "close" }); emit("close"); }
</script>

<template>
  <div class="app-titlebar__controls" aria-label="窗口控制">
    <button type="button" class="app-titlebar__control" title="最小化" aria-label="最小化" data-testid="window-minimize" @click="handleMinimize">
      <svg class="app-titlebar__control-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 6h9" /></svg>
    </button>
    <button
      type="button"
      class="app-titlebar__control"
      :title="maximized ? '还原' : '最大化'"
      :aria-label="maximized ? '还原' : '最大化'"
      data-testid="window-maximize"
      @click="handleToggle"
    >
      <svg v-if="!maximized" class="app-titlebar__control-icon" viewBox="0 0 12 12" aria-hidden="true">
        <rect x="1.5" y="1.5" width="9" height="9" rx="1.2" />
      </svg>
      <svg v-else class="app-titlebar__control-icon" viewBox="0 0 12 12" aria-hidden="true">
        <path d="M4.5 1.5h6v6" />
        <rect x="1.5" y="4.5" width="6" height="6" rx="1.2" />
      </svg>
    </button>
    <button type="button" class="app-titlebar__control app-titlebar__control--close" title="关闭" aria-label="关闭" data-testid="window-close" @click="handleClose">
      <svg class="app-titlebar__control-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" /></svg>
    </button>
  </div>
</template>
