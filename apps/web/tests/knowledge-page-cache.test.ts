import assert from "node:assert/strict";
import test from "node:test";

import type { KnowledgeAssetsSnapshot } from "@codeflowai/shared";
import {
  KNOWLEDGE_SNAPSHOT_STORAGE_PREFIX,
  clearKnowledgePageCache,
  readKnowledgeSnapshot,
  rememberKnowledgeNode,
  rememberKnowledgeSnapshot,
} from "../src/features/project-knowledge/knowledgePageCache.ts";

const KEY = JSON.stringify(["origin", "actor", "workspace"]);

/** 内存版 sessionStorage，验证持久化与损坏清理时不受浏览器环境影响。 */
function createSessionStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    key(index: number) { return [...data.keys()][index] ?? null; },
    getItem(key: string) { return data.get(key) ?? null; },
    setItem(key: string, value: string) { data.set(key, String(value)); },
    removeItem(key: string) { data.delete(key); },
    clear() { data.clear(); },
  } as Storage;
}

function snapshot(root: string): KnowledgeAssetsSnapshot {
  return {
    initialized: true,
    knowledgeId: "knowledge-1",
    root,
    tree: { nodes: [{ id: "node-1", title: "项目约定" }] },
    treeHash: "hash-1",
    states: [{ nodeId: "node-1", revisionId: null, draftCount: 0, error: null }],
    canWrite: true,
  } as unknown as KnowledgeAssetsSnapshot;
}

test("规格状态快照写入会话存储，正文不持久化", () => {
  clearKnowledgePageCache();
  const storage = createSessionStorage();
  Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true });
  try {
    rememberKnowledgeSnapshot(KEY, snapshot("codeflow-docs/规格知识库"));
    const raw = storage.getItem(`${KNOWLEDGE_SNAPSHOT_STORAGE_PREFIX}${KEY}`);
    assert.ok(raw);
    assert.equal(JSON.parse(raw).root, "codeflow-docs/规格知识库");

    rememberKnowledgeNode(JSON.stringify([KEY, "node-1"]), {
      detail: { node: { id: "node-1" }, content: "正文" },
      previewDocument: null,
      previewRevisionId: null,
      reports: [],
    } as never);
    assert.equal(storage.length, 1);
  } finally {
    clearKnowledgePageCache();
    Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

test("内存缓存未命中时从会话存储恢复状态快照", () => {
  clearKnowledgePageCache();
  const storage = createSessionStorage();
  Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true });
  try {
    storage.setItem(`${KNOWLEDGE_SNAPSHOT_STORAGE_PREFIX}${KEY}`, JSON.stringify(snapshot("codeflow-docs/规格知识库")));
    const restored = readKnowledgeSnapshot(KEY);
    assert.equal(restored?.root, "codeflow-docs/规格知识库");
    assert.equal(restored?.states.length, 1);
  } finally {
    clearKnowledgePageCache();
    Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

test("损坏或不兼容的状态缓存会被丢弃并移除", () => {
  clearKnowledgePageCache();
  const storage = createSessionStorage();
  Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true });
  try {
    const storageKey = `${KNOWLEDGE_SNAPSHOT_STORAGE_PREFIX}${KEY}`;
    storage.setItem(storageKey, "{");
    assert.equal(readKnowledgeSnapshot(KEY), null);
    assert.equal(storage.getItem(storageKey), null);

    storage.setItem(storageKey, JSON.stringify({ root: "missing-state" }));
    assert.equal(readKnowledgeSnapshot(KEY), null);
    assert.equal(storage.getItem(storageKey), null);
  } finally {
    clearKnowledgePageCache();
    Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

test("清空缓存会同时删除会话存储中的状态快照", () => {
  clearKnowledgePageCache();
  const storage = createSessionStorage();
  Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true });
  try {
    rememberKnowledgeSnapshot(KEY, snapshot("codeflow-docs/规格知识库"));
    assert.equal(storage.length, 1);
    clearKnowledgePageCache();
    assert.equal(storage.length, 0);
  } finally {
    Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});
