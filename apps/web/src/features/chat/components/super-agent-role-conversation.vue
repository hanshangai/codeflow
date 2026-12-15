<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { ChatWorkflowView, ConversationItem, WorkspaceId } from "@codeflowai/shared";
import { getThreadPresentation } from "../../../api/threads";
import { createApiResultError } from "../../../api/request";
import { useApiContext } from "../../../composables/useApiContext";
import MessagesList from "../../messages/components/messages-list.vue";
import { prepareConversationItemsForDisplay } from "../../messages/prepareConversationItems";
import { selectRoleAttemptMessages } from "../../composer/super-agent-float";

const props = defineProps<{
  workspaceId: WorkspaceId;
  attempt?: ChatWorkflowView["stages"][number]["attempt"];
  running: boolean;
  emptyText: string;
}>();
const { ctx } = useApiContext();
const scroller = ref<HTMLElement | null>(null);
const older = ref<ConversationItem[]>([]);
const recent = ref<ConversationItem[]>([]);
const firstPosition = ref<number | null>(null);
const historicalPosition = ref<number | null>(null);
const loading = ref(false);
const failure = ref<{ before?: number; message: string } | null>(null);
const follow = ref(true);
const messages = computed(() => {
  const items = new Map([...older.value, ...recent.value].map(item => [item.id, item] as const));
  return prepareConversationItemsForDisplay(selectRoleAttemptMessages([...items.values()], props.attempt?.turnIds ?? []));
});
const canReadOlder = computed(() => {
  const firstTurnId = props.attempt?.turnIds[0];
  return Boolean(historicalPosition.value && firstTurnId && ![...older.value, ...recent.value]
    .some(item => item.kind === "message" && item.role === "user" && item.turnId === firstTurnId));
});
const sourceKey = computed(() => JSON.stringify([props.workspaceId, props.attempt?.id, props.attempt?.threadId]));
let readOlder: (() => Promise<void>) | undefined;
let retryRead: (() => Promise<void>) | undefined;

/** 用户离开底部后保持阅读位置，回到底部可继续跟随。 */
function updateFollow() {
  const el = scroller.value;
  if (el) follow.value = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
}

watch(sourceKey, () => {
  older.value = [];
  recent.value = [];
  firstPosition.value = null;
  historicalPosition.value = null;
  follow.value = true;
  failure.value = null;
}, { immediate: true, flush: "sync" });

watch([sourceKey, () => props.attempt?.turnIds.join(" "), () => props.running], (_, __, cleanup) => {
  const threadId = props.attempt?.threadId;
  if (!threadId || !props.attempt?.turnIds.length) {
    loading.value = false;
    failure.value = null;
    return;
  }
  const controller = new AbortController();
  const workspaceId = props.workspaceId;
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    controller.abort();
    clearTimeout(timer);
    readOlder = undefined;
    retryRead = undefined;
  });

  /** 读取可见消息窗口，旧窗口向上补齐时保留当前滚动位置。 */
  async function read(before?: number) {
    if (controller.signal.aborted) return;
    const el = scroller.value;
    const oldHeight = el?.scrollHeight ?? 0;
    const oldTop = el?.scrollTop ?? 0;
    loading.value = true;
    try {
      const response = await getThreadPresentation(ctx.value, {
        workspaceId, threadId: threadId!, presentationLimit: 80, presentationBeforePosition: before,
      }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!response.ok) throw createApiResultError(response);
      if (failure.value?.before === before) failure.value = null;
      const page = response.presentation;
      const cursor = page.hasMoreOlder ? page.oldestPosition ?? null : null;
      if (before) {
        older.value = [...page.items, ...older.value];
        historicalPosition.value = cursor;
      } else {
        if (older.value.length && firstPosition.value !== page.oldestPosition) {
          const ids = new Set(page.items.map(item => item.id));
          const firstOverlap = recent.value.findIndex(item => ids.has(item.id));
          if (firstOverlap >= 0) older.value = [...older.value, ...recent.value.slice(0, firstOverlap)];
          else older.value = [];
        }
        recent.value = page.items;
        firstPosition.value = page.oldestPosition ?? null;
        if (!older.value.length) historicalPosition.value = cursor;
      }
      await nextTick();
      if (controller.signal.aborted || !el) return;
      if (before) el.scrollTop = oldTop + el.scrollHeight - oldHeight;
      else if (follow.value) el.scrollTop = el.scrollHeight;
    } catch (cause) {
      if (!controller.signal.aborted) {
        failure.value = { before, message: cause instanceof Error ? cause.message : String(cause) };
      }
    } finally {
      if (!controller.signal.aborted) {
        loading.value = false;
        if (props.running && !failure.value) timer = setTimeout(() => void read(), 1500);
      }
    }
  }

  /** 重试失败的同一窗口，保留补读时的分页游标。 */
  retryRead = async () => {
    if (!loading.value && failure.value) await read(failure.value.before);
  };
  readOlder = async () => {
    if (loading.value || !historicalPosition.value) return;
    clearTimeout(timer);
    await read(historicalPosition.value);
  };
  void read();
}, { immediate: true });
</script>

<template>
  <div ref="scroller" class="role-conversation" @scroll.passive="updateFollow">
    <a-alert v-if="failure" type="error" show-icon message="执行对话读取失败" :description="failure.message">
      <template #action><a-button size="small" :loading="loading" @click="retryRead?.()">重试</a-button></template>
    </a-alert>
    <div v-if="canReadOlder" class="role-conversation__more">
      <a-button type="link" :loading="loading && !messages.length" :disabled="loading" @click="readOlder?.()">加载较早消息</a-button>
    </div>
    <MessagesList v-if="messages.length" :items="messages" :workspace-id="workspaceId"
      :thread-id="attempt?.threadId ?? undefined" :engine="attempt?.execution?.engine" :api-context="ctx" />
    <div v-else-if="!failure" class="role-conversation__empty" aria-live="polite">
      <a-spin v-if="loading" size="small" />
      <span>{{ loading ? "正在读取执行对话" : emptyText }}</span>
    </div>
  </div>
</template>

<style scoped>
.role-conversation { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 16px 20px; }
.role-conversation__more { display: flex; justify-content: center; }
.role-conversation__empty { min-height: 180px; height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; color: var(--app-muted); }
</style>
