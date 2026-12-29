<script setup lang="ts">
import antigravityLogo from "./antigravity-logo.png";

defineOptions({ name: "IconAntigravity" });
withDefaults(defineProps<{ size?: number }>(), { size: 16 });
</script>

<template>
  <img
    :src="antigravityLogo"
    :width="size"
    :height="size"
    alt=""
    draggable="false"
    class="icon-antigravity"
  />
</template>

<style scoped>
.icon-antigravity {
  display: block;
  object-fit: contain;
  user-select: none;
}
</style>
