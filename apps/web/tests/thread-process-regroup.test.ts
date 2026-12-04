import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationItem, ConversationProcess } from "@codeflowai/shared";
import { createProcessDetailsLoader, type ProcessDetailsPageRequest } from "../src/features/chat/processDetails";
import { effectScope, nextTick, ref } from "vue";
import { useProcessExpansion } from "../src/features/chat/useProcessExpansion";

/** 用轻量条目身份断言读取器换组后的缓存与分页。 */
function reasoning(id: string): ConversationItem {
  return { id, kind: "reasoning", content: id } as ConversationItem;
}

test("展开的过程收到归并结果后丢弃旧缓存，并按当前过程继续分页", async () => {
  const requests: ProcessDetailsPageRequest[] = [];
  const loader = createProcessDetailsLoader(async request => {
    requests.push(request);
    if (requests.length === 1) return { items: [reasoning("old")], version: 5, hasMore: true, nextCursor: "old" };
    if (requests.length === 2) return {
      replacementProcessId: "process:new", items: [reasoning("new")], itemOrder: ["new", "old"],
      version: 8, hasMore: true, nextCursor: "new",
    };
    return { items: [reasoning("old")], itemOrder: ["new", "old"], version: 8, hasMore: false, nextCursor: null };
  });
  await loader.setOpen(true, 5);
  await loader.refresh(6);
  assert.equal(loader.state.error, null);
  assert.equal(loader.state.version, 8);
  assert.deepEqual(loader.state.items.map(item => item.id), ["new"]);
  await loader.loadMore();
  assert.deepEqual(requests, [
    { throughSeq: 5 },
    { afterSeq: 5, throughSeq: 6 },
    { processId: "process:new", cursor: "new", throughSeq: 8 },
  ]);
  assert.deepEqual(loader.state.items.map(item => item.id), ["new", "old"]);
  assert.equal(loader.state.hasMore, false);
});

test("新摘要到达后，已归并的读取器重新解析原过程，普通分页重置重新读取首屏", async () => {
  const requests: ProcessDetailsPageRequest[] = [];
  const loader = createProcessDetailsLoader(async request => {
    requests.push(request);
    if (requests.length === 1) return { replacementProcessId: "process:merged",
      items: [reasoning("merged")], version: 8, hasMore: true, nextCursor: "merged" };
    if (requests.length === 2) return { items: [reasoning("origin")], version: 7, hasMore: true, nextCursor: "origin" };
    return { paginationReset: true, items: [reasoning("origin")], version: 9, hasMore: false, nextCursor: null };
  });
  await loader.setOpen(true, 6);
  await loader.refresh(7);
  assert.equal(loader.state.version, 7);
  assert.deepEqual(loader.state.items.map(item => item.id), ["origin"]);
  await loader.loadMore();
  assert.deepEqual(requests, [{ throughSeq: 6 }, { throughSeq: 7 }, { throughSeq: 7, cursor: "origin" }]);
  assert.equal(loader.state.version, 9);
  assert.equal(loader.state.hasMore, false);
});

/** 构造摘要，验证展开只迁移到服务端确认的当前组。 */
function summary(id: string, version: number): ConversationProcess {
  return { kind: "process", id, version, itemCount: 1, preview: "", statusCounts: { done: 1 } } as ConversationProcess;
}

test("已展开过程被归并时迁移展开状态，切换会话后丢弃迟到结果", async () => {
  const scope = effectScope();
  const scopeId = ref("thread");
  const items = ref([summary("process:before", 4), summary("process:after", 5)]);
  const requests: Array<{ id: string; resolve: (value: string | undefined) => void; signal: AbortSignal }> = [];
  const expansion = scope.run(() => useProcessExpansion(() => scopeId.value, () => items.value,
    (process, signal) => new Promise(resolve => requests.push({ id: process.id, resolve, signal })),
    error => assert.fail(String(error))))!;
  try {
    expansion.setExpanded("process:after", true);
    items.value = [summary("process:before", 6)];
    await nextTick();
    assert.deepEqual(requests.map(item => item.id), ["process:after"]);
    requests[0]!.resolve("process:before");
    await nextTick();
    assert.equal(expansion.isExpanded("process:before"), true);

    items.value = [summary("process:new", 7)];
    await nextTick();
    scopeId.value = "other-thread";
    await nextTick();
    assert.equal(requests[1]!.signal.aborted, true);
    requests[1]!.resolve("process:new");
    await nextTick();
    assert.equal(expansion.isExpanded("process:new"), false);
  } finally {
    scope.stop();
  }
});
