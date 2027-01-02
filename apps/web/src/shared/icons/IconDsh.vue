<script setup lang="ts">
defineOptions({ name: "IconDsh" });
withDefaults(defineProps<{ size?: number }>(), { size: 16 });
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    aria-hidden="true"
    class="icon-dsh"
  >
    <circle cx="12" cy="12" r="11" fill="#4D6BFE" />
    <path
      d="M7.1 8h3.7c3.4 0 5.6 1.5 5.6 4s-2.2 4-5.6 4H7.1V8Zm2 1.8v4.4h1.6c2.1 0 3.5-.8 3.5-2.2s-1.4-2.2-3.5-2.2H9.1Z"
      fill="#ffffff"
    />
  </svg>
</template>

<style scoped>
.icon-dsh {
  display: block;
  flex: none;
  user-select: none;
}
</style>
