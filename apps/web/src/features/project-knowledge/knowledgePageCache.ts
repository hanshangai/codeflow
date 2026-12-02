import type {
  KnowledgeAssetDetail,
  KnowledgeAssetDocument,
  KnowledgeAssetsSnapshot,
  KnowledgeReviewReportView,
} from "@codeflowai/shared";

export type KnowledgeNodeCacheEntry = {
  detail: KnowledgeAssetDetail;
  previewDocument: KnowledgeAssetDocument | null;
  previewRevisionId: string | null;
  reports: KnowledgeReviewReportView[];
};

const SNAPSHOT_CACHE_MAX = 5;
const NODE_CACHE_MAX = 20;
/** 目录与节点状态写入会话存储；正文仍按需读取，不持久化。 */
export const KNOWLEDGE_SNAPSHOT_STORAGE_PREFIX = "codeflowai.knowledge-snapshot:v1:";
/** 单个工作区状态快照的持久化上限，超出时只保留内存缓存。 */
const SNAPSHOT_STORAGE_MAX_CHARS = 512 * 1024;

/** 规格库快照与当前正文缓存；模块级才能跨页面卸载/重新进入复用。 */
const snapshotCache = new Map<string, KnowledgeAssetsSnapshot>();
const nodeCache = new Map<string, KnowledgeNodeCacheEntry>();
/** 已写入会话存储的序列化结果，避免轮询刷新时重复 setItem。 */
const persistedSnapshotJson = new Map<string, string>();

/** 写入并按最近使用淘汰，重复写入会移到队尾。 */
function remember<T>(cache: Map<string, T>, key: string, value: T, max: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > max) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function rememberKnowledgeSnapshot(key: string, snapshot: KnowledgeAssetsSnapshot): void {
  remember(snapshotCache, key, snapshot, SNAPSHOT_CACHE_MAX);
  persistKnowledgeSnapshot(key, snapshot);
}

export function readKnowledgeSnapshot(key: string): KnowledgeAssetsSnapshot | null {
  const snapshot = snapshotCache.get(key);
  if (snapshot) {
    // 命中后移到队尾，保证同一批工作区中最近使用的快照优先保留。
    remember(snapshotCache, key, snapshot, SNAPSHOT_CACHE_MAX);
    return snapshot;
  }
  const restored = restoreKnowledgeSnapshot(key);
  if (!restored) return null;
  remember(snapshotCache, key, restored, SNAPSHOT_CACHE_MAX);
  return restored;
}

export function rememberKnowledgeNode(key: string, entry: KnowledgeNodeCacheEntry): void {
  remember(nodeCache, key, entry, NODE_CACHE_MAX);
}

export function readKnowledgeNode(key: string): KnowledgeNodeCacheEntry | null {
  const entry = nodeCache.get(key);
  if (!entry) return null;
  remember(nodeCache, key, entry, NODE_CACHE_MAX);
  return entry;
}

/** 退出登录、切换账号或权限变化时清空本地缓存，不保留旧账号的目录与正文。 */
export function clearKnowledgePageCache(): void {
  snapshotCache.clear();
  nodeCache.clear();
  persistedSnapshotJson.clear();
  const storage = snapshotStorage();
  if (!storage) return;
  const keys: string[] = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(KNOWLEDGE_SNAPSHOT_STORAGE_PREFIX)) keys.push(key);
    }
  } catch (error) {
    console.warn("[knowledge-page-cache] snapshot keys read failed", { rootCause: describeStorageError(error) });
    return;
  }
  for (const key of keys) {
    try { storage.removeItem(key); }
    catch (error) { console.warn("[knowledge-page-cache] snapshot remove failed", { key, rootCause: describeStorageError(error) }); }
  }
}

/** 只持久化目录与状态；配额或隐私模式限制失败时保留内存缓存，不阻断页面。 */
function persistKnowledgeSnapshot(key: string, snapshot: KnowledgeAssetsSnapshot): void {
  const storage = snapshotStorage();
  if (!storage) return;
  const serialized = JSON.stringify(snapshot);
  if (persistedSnapshotJson.get(key) === serialized) return;
  if (serialized.length > SNAPSHOT_STORAGE_MAX_CHARS) {
    console.warn("[knowledge-page-cache] snapshot exceeds storage limit", { key, chars: serialized.length });
    return;
  }
  try {
    storage.setItem(`${KNOWLEDGE_SNAPSHOT_STORAGE_PREFIX}${key}`, serialized);
    persistedSnapshotJson.set(key, serialized);
  } catch (error) {
    console.warn("[knowledge-page-cache] snapshot persist failed", { key, rootCause: describeStorageError(error) });
  }
}

/** 恢复前校验形状；损坏或不兼容的缓存立即移除，避免每次进入重复解析。 */
function restoreKnowledgeSnapshot(key: string): KnowledgeAssetsSnapshot | null {
  const storage = snapshotStorage();
  if (!storage) return null;
  const storageKey = `${KNOWLEDGE_SNAPSHOT_STORAGE_PREFIX}${key}`;
  let raw: string | null;
  try { raw = storage.getItem(storageKey); }
  catch (error) {
    console.warn("[knowledge-page-cache] snapshot read failed", { key, rootCause: describeStorageError(error) });
    return null;
  }
  if (!raw) return null;
  const snapshot = parseKnowledgeSnapshot(raw);
  if (snapshot) return snapshot;
  try { storage.removeItem(storageKey); }
  catch (error) { console.warn("[knowledge-page-cache] invalid snapshot remove failed", { key, rootCause: describeStorageError(error) }); }
  return null;
}

function parseKnowledgeSnapshot(raw: string): KnowledgeAssetsSnapshot | null {
  try {
    const value = JSON.parse(raw) as unknown;
    if (isKnowledgeSnapshot(value)) return value;
    console.warn("[knowledge-page-cache] cached snapshot rejected", { reason: "shape" });
    return null;
  } catch (error) {
    console.warn("[knowledge-page-cache] cached snapshot rejected", { reason: "json", rootCause: describeStorageError(error) });
    return null;
  }
}

/** 只接受渲染左树和状态点必需的结构，防止旧版本缓存污染页面。 */
function isKnowledgeSnapshot(value: unknown): value is KnowledgeAssetsSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<KnowledgeAssetsSnapshot>;
  return typeof snapshot.root === "string" && typeof snapshot.canWrite === "boolean"
    && Boolean(snapshot.tree) && Array.isArray(snapshot.tree?.nodes) && Array.isArray(snapshot.states);
}

function snapshotStorage(): Storage | null {
  try {
    return typeof globalThis.sessionStorage === "undefined" ? null : globalThis.sessionStorage;
  } catch (error) {
    console.warn("[knowledge-page-cache] sessionStorage unavailable", { rootCause: describeStorageError(error) });
    return null;
  }
}

function describeStorageError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "unknown");
}
