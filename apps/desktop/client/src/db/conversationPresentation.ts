import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  applyEngineEventToConversation, buildThreadPresentation, compressConversationEvents, createConversationItemStub, createConversationState,
  getConversationProcessGroups, restoreConversationState, snapshotConversationState,
} from "@codeflowai/shared";
import type { ConversationEventEnvelope, ConversationItem, ConversationStateSnapshot, ThreadConversationState, ThreadId, ThreadPresentation, ThreadProcessDetails } from "@codeflowai/shared";
import type { SqliteDb } from "./sqliteTypes.js";

const PRESENTATION_SCHEMA_VERSION = 2;
// 表结构保持旧Client可读；行内版本仅标识可重建的归并结果。
const PRESENTATION_REDUCER_VERSION = 3;
const REBUILD_SLICE_MS = 8;
const REBUILD_CHECKPOINT_MS = 100;
const MAX_LIVE_DELTA_GROUP = 64;
const PLACEHOLDER_INDEX = "idx_conversation_presentation_placeholder";
type ProjectionRow = { version: number; ready: number; state_json: string; schema_version: number; build_id: string };
type ItemRow = { item_id: string; position: number; stub_json: string; updated_seq: number; process_id: string | null };
type PresentationAppend = { event: ConversationEventEnvelope; supersededItemIds: readonly string[] };
export type ProcessReadOptions = { afterSeq?: number; cursor?: string; throughSeq?: number; limit?: number };

/** 原子补齐旧索引结构；归并版本由行标记控制按需重建，不阻断旧Client打开库。 */
export function createConversationPresentationTables(db: SqliteDb): void {
  const marker = db.prepare("SELECT value FROM meta WHERE key = 'conversation_presentation_schema_version'").get() as { value: string } | undefined;
  if (marker) {
    if (marker.value !== "1" && marker.value !== String(PRESENTATION_SCHEMA_VERSION)) throw new Error("THREAD_PRESENTATION_SCHEMA_UNSUPPORTED");
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('conversation_presentations', 'conversation_presentation_items')").all();
    if (tables.length !== 2) throw new Error("THREAD_PRESENTATION_SCHEMA_INVALID");
    if (marker.value === "1") db.transaction(() => {
      const columns = db.prepare("PRAGMA table_info(conversation_presentations)").all() as Array<{ name: string }>;
      if (!columns.some(column => column.name === "build_id")) {
        db.exec("ALTER TABLE conversation_presentations ADD COLUMN build_id TEXT NOT NULL DEFAULT ''");
      }
      db.prepare("UPDATE conversation_presentations SET ready = 0, build_id = '', presentation_json = '{}'").run();
      db.prepare("UPDATE meta SET value = ? WHERE key = 'conversation_presentation_schema_version'").run(String(PRESENTATION_SCHEMA_VERSION));
      ensurePlaceholderIndex(db);
    })();
    ensurePlaceholderIndex(db);
    return;
  }
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_presentations (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    version INTEGER NOT NULL, ready INTEGER NOT NULL CHECK(ready IN (0, 1)), schema_version INTEGER NOT NULL, build_id TEXT NOT NULL,
    state_json TEXT NOT NULL, presentation_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS conversation_presentation_items (
    thread_id TEXT NOT NULL REFERENCES conversation_presentations(thread_id) ON DELETE CASCADE,
    item_id TEXT NOT NULL, position INTEGER NOT NULL, created_seq INTEGER NOT NULL, updated_seq INTEGER NOT NULL,
    process_id TEXT NULL, stub_json TEXT NOT NULL, item_json TEXT NOT NULL,
    PRIMARY KEY(thread_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS idx_conversation_presentation_process
    ON conversation_presentation_items(thread_id, process_id, position);`);
    db.prepare("INSERT INTO meta(key, value) VALUES ('conversation_presentation_schema_version', ?)").run(String(PRESENTATION_SCHEMA_VERSION));
    ensurePlaceholderIndex(db);
  })();
}

/** 精确索引占位条目；旧库只补索引，不失效已完成投影或提高归并版本。 */
function ensurePlaceholderIndex(db: SqliteDb): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(PLACEHOLDER_INDEX)) return;
  db.exec(`CREATE INDEX IF NOT EXISTS ${PLACEHOLDER_INDEX} ON conversation_presentation_items(thread_id)
    WHERE process_id IS NOT NULL AND json_extract(stub_json, '$.placeholder') = 1`);
}

/** canonical 的可重建展示投影；正文与摘要始终在所属事件事务内一起更新。 */
export class ConversationPresentationStore {
  /** 复用 canonical 所在的事务连接，不持有额外连接。 */
  constructor(private readonly db: SqliteDb) {}

  /** 只查结构和轻量标记，支持旧库先走明确写入构建。 */
  isReady(threadId: ThreadId): boolean {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_presentations'").get()) return false;
    const row = this.db.prepare("SELECT ready, schema_version FROM conversation_presentations WHERE thread_id = ?").get(threadId) as Pick<ProjectionRow, "ready" | "schema_version"> | undefined;
    return row?.ready === 1 && row.schema_version === PRESENTATION_REDUCER_VERSION;
  }

  /** 新会话立即增量维护；旧归并版本和乱序ACK先失效，交由原始事件分批重建。 */
  append(event: ConversationEventEnvelope, supersededItemIds: readonly string[] = []): void {
    const row = this.getRow(event.threadId);
    if (!row) {
      const previous = this.db.prepare("SELECT 1 FROM conversation_events WHERE thread_id = ? AND seq <> ? LIMIT 1").get(event.threadId, event.seq);
      if (previous) return;
      this.initialize(event.threadId, true);
    } else if (row.schema_version !== PRESENTATION_REDUCER_VERSION) {
      this.invalidate(event.threadId); return;
    } else if (!row.ready) {
      if (event.seq <= row.version) this.invalidate(event.threadId);
      return;
    } else if (event.seq <= row.version) { this.invalidate(event.threadId); return; }
    this.apply(event, supersededItemIds);
  }

  /** 同一事务内按原顺序应用增量，仅合并同一稳定条目的快照写入。 */
  appendBatch(entries: Iterable<PresentationAppend>): void {
    let group: { row: ProjectionRow; events: ConversationEventEnvelope[] } | undefined;
    /** 首条可能改变占位或条目归属。先按原边界应用一次，再尝试合并余下增量。 */
    const flush = (): void => {
      if (!group) return;
      const { events, row } = group;
      group = undefined;
      if (this.applyStableDeltas(events, row)) return;
      const first = events[0]!;
      this.append(first);
      if (events.length === 1) return;
      const remaining = events.slice(1);
      const updated = this.getRow(first.threadId);
      if (updated?.ready && updated.schema_version === PRESENTATION_REDUCER_VERSION && remaining[0]!.seq > updated.version
        && this.applyStableDeltas(remaining, updated)) return;
      for (const event of remaining) this.append(event);
    };
    for (const { event, supersededItemIds } of entries) {
      const delta = !supersededItemIds.length && Number.isSafeInteger(event.seq) && this.isStableDeltaType(event);
      const previous = group?.events.at(-1);
      if (group && previous && delta && group.events.length < MAX_LIVE_DELTA_GROUP
        && event.type === previous.type && event.threadId === previous.threadId && event.workspaceId === previous.workspaceId
        && event.engine === previous.engine && event.seq > previous.seq
        && (event.payload as { itemId?: unknown }).itemId === (previous.payload as { itemId?: unknown }).itemId) {
        group.events.push(event);
        continue;
      }
      flush();
      const row = delta ? this.getRow(event.threadId) : undefined;
      if (row?.ready && row.schema_version === PRESENTATION_REDUCER_VERSION && event.seq > row.version) {
        group = { row, events: [event] };
      } else {
        // 先判断首条事件能否初始化，后续正文尚未插入时才能区分新线程和已有历史。
        this.append(event, supersededItemIds);
      }
    }
    flush();
  }

  /** 顺序归并只读批次，定期原子保存检查点；不再逐事件读写整个投影。 */
  async rebuild(threadId: ThreadId, hydrate: (event: ConversationEventEnvelope) => ConversationEventEnvelope | null,
    supersededItems: (event: ConversationEventEnvelope) => readonly string[],
    opts?: { withDatabase?: <T>(operation: () => T) => Promise<T>; validateEvent?: (event: ConversationEventEnvelope) => void }): Promise<void> {
    /** 每次让出后重新申请同步写入许可，不把整个重建包进数据库锁。 */
    const write = <T>(operation: () => T): Promise<T> => opts?.withDatabase ? opts.withDatabase(operation) : Promise.resolve(operation());
    if (await write(() => this.isReady(threadId))) return;
    const checkpoint = await write(() => this.db.transaction(() => {
      const existing = this.getRow(threadId);
      if (existing?.ready && existing.schema_version === PRESENTATION_REDUCER_VERSION) return { row: existing, stored: [] };
      if (existing && !existing.ready && existing.schema_version === PRESENTATION_REDUCER_VERSION && existing.build_id) {
        this.db.prepare("UPDATE conversation_presentations SET build_id = ? WHERE thread_id = ?").run(randomUUID(), threadId);
      } else this.initialize(threadId, false);
      const stored = this.db.prepare("SELECT item_id, item_json, stub_json, position, process_id, updated_seq FROM conversation_presentation_items WHERE thread_id = ? ORDER BY position")
        .all(threadId) as Array<ItemRow & { item_json: string }>;
      return { row: this.getRow(threadId)!, stored };
    })());
    if (checkpoint.row.ready) return;
    const buildId = checkpoint.row.build_id, stored = checkpoint.stored;
    let cursor = checkpoint.row.version;
    const state = restoreConversationState(JSON.parse(checkpoint.row.state_json) as ConversationStateSnapshot,
      stored.map(row => JSON.parse(row.item_json) as ConversationItem));
    const persisted = new Map(stored.map(row => [row.item_id, row]));
    let lastCheckpointAt = -Infinity;
    let hasPlaceholders = state.items.some(item => item.kind === "reasoning" && item.placeholder);
    while (true) {
      const count = await write(() => this.db.transaction(() => {
        const startedAt = performance.now();
        if (this.getRow(threadId)?.build_id !== buildId) throw new Error("THREAD_PRESENTATION_BUILD_INVALIDATED");
        const thread = this.db.prepare("SELECT workspace_id, engine FROM threads WHERE id = ?").get(threadId) as { workspace_id: string; engine: string } | undefined;
        if (!thread) throw new Error("THREAD_PRESENTATION_THREAD_NOT_FOUND");
        const rows = this.db.prepare("SELECT seq, workspace_id, engine, event_json FROM conversation_events WHERE thread_id = ? AND seq > ? ORDER BY seq LIMIT 256")
          .iterate(threadId, cursor) as IterableIterator<{ seq: number; workspace_id: string; engine: string; event_json: string }>;
        let processed = 0, bodyLength = 0;
        const events: ConversationEventEnvelope[] = [];
        for (const row of rows) {
          const event = JSON.parse(row.event_json) as ConversationEventEnvelope;
          if (!event || event.schema !== 1 || event.threadId !== threadId || event.seq !== row.seq || !Number.isSafeInteger(event.seq)
            || event.seq <= 0 || event.workspaceId !== row.workspace_id || event.workspaceId !== thread.workspace_id
            || event.engine !== row.engine || event.engine !== thread.engine || !Number.isSafeInteger(event.ts) || event.ts < 0
            || typeof event.type !== "string" || !event.type || !event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) {
            throw new Error(`THREAD_PRESENTATION_EVENT_INVALID: threadId=${threadId}, seq=${row.seq}`);
          }
          opts?.validateEvent?.(event);
          const hydrated = hydrate(event);
          if (hydrated) events.push(hydrated);
          cursor = event.seq;
          processed++;
          bodyLength += row.event_json.length;
          // 按正文大小限制 reducer 批次，单条大事件仍可独立推进水位。
          if (bodyLength >= 4 * 1024 * 1024 || performance.now() - startedAt >= REBUILD_SLICE_MS) break;
        }
        for (const event of this.compactRebuildEvents(events)) {
          const superseded = new Set(supersededItems(event));
          if (superseded.size) {
            state.items = state.items.filter(item => item.kind !== "diff" || !superseded.has(String(item.id)));
            for (const id of superseded) state._indexById.delete(id);
          }
          if (hasPlaceholders || !this.applyRebuildDelta(state, event)) {
            applyEngineEventToConversation(state, event);
            hasPlaceholders = state.items.some(item => item.kind === "reasoning" && item.placeholder);
          }
          if (state._indexById.size !== state.items.length) state.items = state.items.filter(item => state._indexById.get(String(item.id)) === item);
        }
        if (!processed || performance.now() - lastCheckpointAt >= REBUILD_CHECKPOINT_MS) {
          this.saveRebuildCheckpoint(threadId, state, cursor, persisted, !processed);
          lastCheckpointAt = performance.now();
        }
        return processed;
      })());
      if (!count) return;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  /** 仅压缩元数据完全相同的相邻增量，保留最早时间戳和shared的replace语义。 */
  private compactRebuildEvents(events: ConversationEventEnvelope[]): ConversationEventEnvelope[] {
    const result: ConversationEventEnvelope[] = [];
    let group: ConversationEventEnvelope[] = [], key = "";
    /** 复用shared压缩，其他事件原样推进，避免跨生命周期或消息身份合并。 */
    const flush = (): void => {
      if (!group.length) return;
      const compressed = compressConversationEvents(group, { subagentChildEvents: false });
      result.push(...compressed.map(event => ({ ...event, ts: group.reduce((minimum, item) => Math.min(minimum, item.ts), event.ts) })));
      group = [];
    };
    for (const event of events) {
      const mergeable = ["item.agentMessage.delta", "item.reasoning.delta", "item.reasoning.summaryDelta", "item.tool.outputDelta"].includes(event.type);
      const metadata = { ...event.payload } as Record<string, unknown>;
      delete metadata.delta;
      if (event.type === "item.tool.outputDelta") delete metadata.mode;
      const nextKey = mergeable ? JSON.stringify([event.type, metadata]) : "";
      if (!mergeable || key !== nextKey) flush();
      if (!mergeable) result.push(event);
      else { key = nextKey; group.push(event); }
    }
    flush();
    return result;
  }

  /** 稳定增量仅作用于已有目标；无全局占位时避免shared reducer逐增量过滤全部历史。 */
  private applyRebuildDelta(state: ThreadConversationState, event: ConversationEventEnvelope): boolean {
    const itemId = String((event.payload as { itemId?: string }).itemId ?? "");
    const target = state._indexById.get(itemId);
    const reasoning = event.type === "item.reasoning.delta" || event.type === "item.reasoning.summaryDelta" || event.type === "item.reasoning.summaryBoundary";
    const tool = event.type === "item.tool.outputDelta";
    const message = event.type === "item.agentMessage.delta";
    if (!target || !(reasoning && target.kind === "reasoning" || tool && target.kind === "tool" && !target.isTodolist
      && !["update_plan", "todowrite"].includes(String((event.payload as { toolName?: string }).toolName ?? target.toolType).toLowerCase())
      || message && target.kind === "message" && target.role === "assistant")) return false;
    const items = state.items;
    state.items = [target];
    try { applyEngineEventToConversation(state, event); }
    finally { state.items = items; }
    return true;
  }

  /** 调用者持有同批事务与构建身份；正文、分组和水位同时提交，异常不留下半份检查点。 */
  private saveRebuildCheckpoint(threadId: ThreadId, state: ThreadConversationState, version: number,
    persisted: Map<string, ItemRow & { item_json: string }>, ready: boolean): void {
    const groups = new Map(getConversationProcessGroups(state.items).flatMap(group => group.items.map(item => [String(item.id), group.processId] as const)));
    const currentIds = new Set(state.items.map(item => String(item.id)));
    for (const id of persisted.keys()) if (!currentIds.has(id)) {
      this.db.prepare("DELETE FROM conversation_presentation_items WHERE thread_id = ? AND item_id = ?").run(threadId, id);
      persisted.delete(id);
    }
    const save = this.db.prepare(`INSERT INTO conversation_presentation_items(thread_id,item_id,position,created_seq,updated_seq,process_id,stub_json,item_json)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(thread_id,item_id) DO UPDATE SET position=excluded.position,updated_seq=excluded.updated_seq,
        process_id=excluded.process_id,stub_json=excluded.stub_json,item_json=excluded.item_json`);
    for (const [position, item] of state.items.entries()) {
      const id = String(item.id), old = persisted.get(id), processId = groups.get(id) ?? null;
      const json = JSON.stringify(item), stubJson = JSON.stringify(this.createStoredStub(item));
      if (!old || old.item_json !== json || old.stub_json !== stubJson || old.position !== position || old.process_id !== processId) {
        save.run(threadId, id, position, version, version, processId, stubJson, json);
        persisted.set(id, { item_id: id, item_json: json, stub_json: stubJson, position, process_id: processId, updated_seq: version });
      }
    }
    this.db.prepare("UPDATE conversation_presentations SET version = ?, state_json = ?, ready = ? WHERE thread_id = ?")
      .run(version, JSON.stringify(snapshotConversationState(state)), ready ? 1 : 0, threadId);
  }

  /** 首屏组合非过程正文与过程 stub，不查询 canonical 或过程正文。 */
  read(threadId: ThreadId): ThreadPresentation {
    const row = this.getRow(threadId);
    if (!row?.ready || row.schema_version !== PRESENTATION_REDUCER_VERSION) throw new Error("THREAD_PRESENTATION_NOT_READY");
    const rows = this.db.prepare("SELECT item_id, stub_json, updated_seq FROM conversation_presentation_items WHERE thread_id = ? ORDER BY position")
      .all(threadId) as Array<Pick<ItemRow, "item_id" | "stub_json" | "updated_seq">>;
    const full = this.db.prepare("SELECT item_id, item_json FROM conversation_presentation_items WHERE thread_id = ? AND process_id IS NULL")
      .all(threadId) as Array<{ item_id: string; item_json: string }>;
    const messages = new Map(full.map(item => [item.item_id, item.item_json]));
    const items = rows.map(item => JSON.parse(messages.get(item.item_id) ?? item.stub_json) as ConversationItem);
    const state = restoreConversationState(JSON.parse(row.state_json) as ConversationStateSnapshot, items);
    return buildThreadPresentation(state, row.version, new Map(rows.map(item => [item.item_id, item.updated_seq])));
  }

  /** 按可见消息窗口读取快照；窗口外消息由 beforePosition 向前增量读取。 */
  readPage(threadId: ThreadId, options: { messageLimit: number; beforePosition?: number | null }): ThreadPresentation {
    const row = this.getRow(threadId);
    if (!row?.ready || row.schema_version !== PRESENTATION_REDUCER_VERSION) throw new Error("THREAD_PRESENTATION_NOT_READY");
    const messageLimit = Math.max(1, Math.min(200, Math.floor(Number(options.messageLimit))));
    const beforePosition = Number(options.beforePosition ?? 0);
    const hasBefore = Number.isFinite(beforePosition) && beforePosition > 0;
    const boundaries = (hasBefore
      ? this.db.prepare(`SELECT position FROM conversation_presentation_items
          WHERE thread_id = ? AND process_id IS NULL AND position < ? ORDER BY position DESC LIMIT ?`)
        .all(threadId, beforePosition, messageLimit)
      : this.db.prepare(`SELECT position FROM conversation_presentation_items
          WHERE thread_id = ? AND process_id IS NULL ORDER BY position DESC LIMIT ?`)
        .all(threadId, messageLimit)) as Array<{ position: number }>;
    let oldestPosition = boundaries.length ? boundaries[boundaries.length - 1]!.position : null;
    const snapshot = JSON.parse(row.state_json) as ConversationStateSnapshot;
    if (oldestPosition === null) {
      // 只有过程条目或消息已全部删除时保持全量投影，避免展示成空会话。
      return { ...this.read(threadId), hasMoreOlder: false, oldestPosition: 0 };
    }
    const hasMoreOlder = Boolean(this.db.prepare(`SELECT 1 AS found FROM conversation_presentation_items
      WHERE thread_id = ? AND process_id IS NULL AND position < ? LIMIT 1`).get(threadId, oldestPosition));
    // 首屏已覆盖最早消息时把窗口扩展到全部条目，避免更早的过程批次不可达。
    if (!hasBefore && !hasMoreOlder) oldestPosition = 0;
    /** 增量窗口必须截止到旧游标，避免上一页重复返回当前已加载的条目。 */
    const upper = hasBefore ? " AND position < ?" : "";
    const windowArgs = hasBefore ? [String(threadId), oldestPosition, beforePosition] : [String(threadId), oldestPosition];
    const rows = this.db.prepare(`SELECT item_id, stub_json, updated_seq FROM conversation_presentation_items
      WHERE thread_id = ? AND position >= ?${upper} ORDER BY position`).all(...windowArgs) as Array<Pick<ItemRow, "item_id" | "stub_json" | "updated_seq">>;
    const full = this.db.prepare(`SELECT item_id, item_json FROM conversation_presentation_items
      WHERE thread_id = ? AND position >= ?${upper} AND process_id IS NULL`).all(...windowArgs) as Array<{ item_id: string; item_json: string }>;
    const messages = new Map(full.map(item => [item.item_id, item.item_json]));
    const items = rows.map(item => JSON.parse(messages.get(item.item_id) ?? item.stub_json) as ConversationItem);
    return { ...buildThreadPresentation(restoreConversationState(snapshot, items), row.version, new Map(rows.map(item => [item.item_id, item.updated_seq]))),
      hasMoreOlder, oldestPosition };
  }

  /** 归并或拆分使分页边界失效时，返回对应分组的新第一页。 */
  readProcess(threadId: ThreadId, processId: string, options: ProcessReadOptions = {}): ThreadProcessDetails {
    const row = this.getRow(threadId);
    if (!row?.ready || row.schema_version !== PRESENTATION_REDUCER_VERSION) throw new Error("THREAD_PRESENTATION_NOT_READY");
    if (!processId.startsWith("process:") || !processId.slice(8)) throw new Error("THREAD_PROCESS_ID_INVALID");
    let afterSeq = options.afterSeq ?? 0, version = options.throughSeq ?? row.version;
    let itemCursor = options.cursor;
    const limit = options.limit ?? 100;
    if ((options.cursor !== undefined && (typeof options.cursor !== "string" || !options.cursor || options.cursor.length > 512)) || !Number.isSafeInteger(afterSeq) || afterSeq < 0
      || !Number.isSafeInteger(version) || version < 0 || version > row.version || afterSeq > version || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error("THREAD_PROCESS_PAGE_INVALID");
    }
    const exists = this.db.prepare("SELECT 1 FROM conversation_presentation_items WHERE thread_id = ? AND process_id = ? LIMIT 1").get(threadId, processId);
    let replacementProcessId: string | undefined;
    let paginationReset = false;
    const findMembership = this.db.prepare("SELECT process_id, created_seq FROM conversation_presentation_items WHERE thread_id = ? AND item_id = ?");
    if (!exists) {
      const anchor = findMembership.get(threadId, processId.slice("process:".length)) as { process_id: string | null; created_seq: number } | undefined;
      if (!anchor?.process_id || anchor.created_seq > version) throw new Error("THREAD_PROCESS_NOT_FOUND");
      replacementProcessId = processId = anchor.process_id;
      // 成员归属已经变化，旧版本的游标和增量水位不能用于新分组。
      afterSeq = 0;
      version = row.version;
      itemCursor = undefined;
    }
    const cursorRow = itemCursor === undefined ? undefined : this.db.prepare(`SELECT position FROM conversation_presentation_items
      WHERE thread_id = ? AND process_id = ? AND item_id = ? AND created_seq <= ?`).get(threadId, processId, itemCursor, version) as { position: number } | undefined;
    if (itemCursor !== undefined && !cursorRow) {
      const member = findMembership.get(threadId, itemCursor) as { process_id: string | null; created_seq: number } | undefined;
      if (!member?.process_id || member.process_id === processId || member.created_seq > version || version >= row.version) {
        throw new Error("THREAD_PROCESS_CURSOR_INVALIDATED");
      }
      paginationReset = true;
      afterSeq = 0;
      version = row.version;
    }
    const cursor = cursorRow?.position ?? -1;
    const rows = this.db.prepare(`SELECT item_json, item_id FROM conversation_presentation_items
      WHERE thread_id = ? AND process_id = ? AND position > ? AND created_seq <= ? AND updated_seq > ?
      ORDER BY position LIMIT ?`).all(threadId, processId, cursor, version, afterSeq, limit + 1) as Array<{ item_json: string; item_id: string }>;
    const hasMore = rows.length > limit, page = rows.slice(0, limit);
    const members = this.db.prepare("SELECT item_id FROM conversation_presentation_items WHERE thread_id = ? AND process_id = ? ORDER BY position")
      .all(threadId, processId) as Array<{ item_id: string }>;
    return { items: page.map(item => JSON.parse(item.item_json) as ConversationItem), version,
      ...(replacementProcessId ? { replacementProcessId } : {}),
      ...(paginationReset ? { paginationReset: true as const } : {}),
      itemOrder: members.map(member => member.item_id), nextCursor: hasMore ? page.at(-1)!.item_id : null, hasMore };
  }

  /** 裁剪事实后保留显式未就绪标记，下一次读取按剩余 canonical 重建。 */
  invalidate(threadId: ThreadId): void {
    this.db.prepare("UPDATE conversation_presentations SET ready = 0, build_id = '' WHERE thread_id = ?").run(threadId);
  }

  /** 清空线程投影，关联条目由本机 FK 一并清理。 */
  delete(threadId: ThreadId): void {
    this.db.prepare("DELETE FROM conversation_presentations WHERE thread_id = ?").run(threadId);
  }

  /** 初始化只含删除事实的空 reducer 状态，旧正文不得因重建恢复。 */
  private initialize(threadId: ThreadId, ready: boolean): void {
    this.delete(threadId);
    const state = createConversationState(threadId);
    const deletions = this.db.prepare("SELECT item_id FROM conversation_message_deletions WHERE thread_id = ?").all(threadId) as Array<{ item_id: string }>;
    state.deletedMessageIds = new Set(deletions.map(row => row.item_id));
    this.db.prepare(`INSERT INTO conversation_presentations(thread_id, version, ready, schema_version, build_id, state_json, presentation_json)
      VALUES (?, 0, ?, ?, ?, ?, ?)`).run(threadId, ready ? 1 : 0, PRESENTATION_REDUCER_VERSION, randomUUID(),
        JSON.stringify(snapshotConversationState(state)), "{}");
  }

  /** 稳定增量只恢复目标，结构变化用历史分组元数据归并，终态恢复运行及待输入条目。 */
  private apply(event: ConversationEventEnvelope, supersededItemIds: readonly string[] = []): void {
    const row = this.getRow(event.threadId);
    if (!row) throw new Error("THREAD_PRESENTATION_ROW_MISSING");
    if (!supersededItemIds.length && this.isStableDeltaType(event) && this.applyStableDeltas([event], row)) return;
    const rows = this.db.prepare(`SELECT item_id, position, stub_json, updated_seq, process_id
      FROM conversation_presentation_items WHERE thread_id = ? ORDER BY position`).all(event.threadId) as ItemRow[];
    const items = rows.map(item => JSON.parse(item.stub_json) as ConversationItem);
    const payload = event.payload as Record<string, any>;
    const targets = new Set<string>([String(payload.itemId ?? ""), `approval_${String(payload.requestId ?? "")}`]);
    if (event.type === "userInput.requested") targets.add(String(payload.request.params.itemId));
    if (event.type.startsWith("userInput.")) for (const item of items) if (item.kind === "userInputRequest") targets.add(String(item.id));
    if (event.type === "turn.completed" || event.type === "turn.error") {
      for (const item of items) if ((item.kind === "tool" && (item.status === "started" || item.status === "unknown"))
        || (item.kind === "subagent" && item.status === "running")
        || (item.kind === "userInputRequest" && item.state === "pending")) targets.add(String(item.id));
    }
    for (let index = 0; index < items.length; index++) if (targets.has(String(items[index]!.id))) {
      const full = this.db.prepare("SELECT item_json FROM conversation_presentation_items WHERE thread_id = ? AND item_id = ?")
        .get(event.threadId, String(items[index]!.id)) as { item_json: string };
      items[index] = JSON.parse(full.item_json) as ConversationItem;
    }
    const state = restoreConversationState(JSON.parse(row.state_json) as ConversationStateSnapshot, items);
    if (supersededItemIds.length) {
      const superseded = new Set(supersededItemIds);
      state.items = state.items.filter(item => item.kind !== "diff" || !superseded.has(String(item.id)));
      for (const id of superseded) state._indexById.delete(id);
    }
    applyEngineEventToConversation(state, event);
    const previous = new Map(rows.map(item => [item.item_id, item]));
    const currentIds = new Set(state.items.map(item => String(item.id)));
    for (const old of rows) if (!currentIds.has(old.item_id)) this.db.prepare("DELETE FROM conversation_presentation_items WHERE thread_id = ? AND item_id = ?").run(event.threadId, old.item_id);
    const processIds = new Map<string, string>();
    for (const group of getConversationProcessGroups(state.items)) for (const item of group.items) processIds.set(String(item.id), group.processId);
    const changedProcesses = new Set<string>();
    for (const old of rows) {
      const next = processIds.get(old.item_id) ?? null;
      if (old.process_id === next && currentIds.has(old.item_id)) continue;
      if (old.process_id) changedProcesses.add(old.process_id);
      if (next) changedProcesses.add(next);
    }
    for (const [position, item] of state.items.entries()) {
      const id = String(item.id), old = previous.get(id), processId = processIds.get(id) ?? null;
      const stub = this.createStoredStub(item), stubJson = JSON.stringify(stub);
      const hydrated = targets.has(id) || !old;
      if (hydrated && (!old || targets.has(id) || stubJson !== old.stub_json)) {
        this.db.prepare(`INSERT INTO conversation_presentation_items(thread_id, item_id, position, created_seq, updated_seq, process_id, stub_json, item_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id, item_id) DO UPDATE SET
          position=excluded.position, updated_seq=excluded.updated_seq, process_id=excluded.process_id, stub_json=excluded.stub_json, item_json=excluded.item_json`)
          .run(event.threadId, id, position, event.seq, event.seq, processId, stubJson, JSON.stringify(item));
      } else if (old && (processId !== old.process_id || position !== old.position
        || (processId && (changedProcesses.has(processId) || event.type === "item.message.deleted")))) {
        this.db.prepare("UPDATE conversation_presentation_items SET position = ?, process_id = ?, updated_seq = ? WHERE thread_id = ? AND item_id = ?")
          .run(position, processId, event.seq, event.threadId, id);
      }
    }
    this.db.prepare("UPDATE conversation_presentations SET version = ?, state_json = ? WHERE thread_id = ?")
      .run(event.seq, JSON.stringify(snapshotConversationState(state)), event.threadId);
  }

  /** 判断可尝试只恢复目标条目的增量类型。 */
  private isStableDeltaType(event: ConversationEventEnvelope): boolean {
    return event.type === "item.agentMessage.delta" || event.type === "item.tool.outputDelta" || event.type === "item.reasoning.delta"
      || event.type === "item.reasoning.summaryDelta" || event.type === "item.reasoning.summaryBoundary";
  }

  /** 同目标原始增量依次进入 reducer，全部保持过程归属时只保存末水位。 */
  private applyStableDeltas(events: readonly ConversationEventEnvelope[], row: ProjectionRow): boolean {
    const event = events[0]!;
    const reasoning = event.type === "item.reasoning.delta" || event.type === "item.reasoning.summaryDelta"
      || event.type === "item.reasoning.summaryBoundary";
    const toolOutput = event.type === "item.tool.outputDelta";
    const itemId = String((event.payload as { itemId?: string }).itemId ?? "");
    const stored = this.db.prepare(`SELECT item_id, position, stub_json, updated_seq, process_id, item_json
      FROM conversation_presentation_items WHERE thread_id = ? AND item_id = ?`).get(event.threadId, itemId) as (ItemRow & { item_json: string }) | undefined;
    if (!stored) return false;
    const item = JSON.parse(stored.item_json) as ConversationItem;
    if ((reasoning && item.kind !== "reasoning") || (toolOutput && item.kind !== "tool")
      || (!reasoning && !toolOutput && (item.kind !== "message" || item.role !== "assistant"))) return false;
    const previousStub = JSON.parse(stored.stub_json) as ConversationItem;
    if (!reasoning) {
      if (toolOutput) {
        if (item.kind !== "tool" || previousStub.kind !== "tool" || stored.process_id === null
          || !getConversationProcessGroups([item]).length) return false;
      } else if (stored.process_id !== null || previousStub.kind !== "message" || !previousStub.text) return false;
      // 固定使用稀疏占位索引，避免规划器误选过程范围索引后逐增量扫描历史。
      if (this.db.prepare(`SELECT 1 FROM conversation_presentation_items INDEXED BY ${PLACEHOLDER_INDEX}
        WHERE thread_id = ? AND process_id IS NOT NULL AND json_extract(stub_json, '$.placeholder') = 1 LIMIT 1`).get(event.threadId)) return false;
    }
    const state = restoreConversationState(JSON.parse(row.state_json) as ConversationStateSnapshot, [item]);
    let stub = previousStub;
    for (const delta of events) {
      if (delta.type === "item.tool.outputDelta" && item.kind === "tool"
        && delta.payload.toolName !== undefined && delta.payload.toolName !== item.toolType) return false;
      const previousTextLength = item.kind === "message" ? item.text.length : 0;
      applyEngineEventToConversation(state, delta);
      if (state.items.length !== 1 || state.items[0] !== item || String(item.id) !== stored.item_id) return false;
      // 可见正文的纯追加不会改变过程分组，只有正文重置等变化才需重新检查。
      if (delta !== events.at(-1) && delta.type === "item.agentMessage.delta" && item.kind === "message"
        && previousTextLength > 0 && typeof delta.payload.delta === "string"
        && item.text.length === previousTextLength + delta.payload.delta.length) continue;
      stub = this.createStoredStub(item);
      if (!reasoning && !toolOutput && (previousStub as { text?: string }).text !== (stub as { text?: string }).text) return false;
      if (toolOutput && (previousStub as { _display?: ConversationItem })._display?.kind !== (stub as { _display?: ConversationItem })._display?.kind) return false;
    }
    const version = events.at(-1)!.seq;
    this.db.prepare(`UPDATE conversation_presentation_items SET updated_seq = ?, stub_json = ?, item_json = ?
      WHERE thread_id = ? AND item_id = ?`).run(version, JSON.stringify(stub), JSON.stringify(item), event.threadId, itemId);
    this.db.prepare("UPDATE conversation_presentations SET version = ?, state_json = ? WHERE thread_id = ?")
      .run(version, JSON.stringify(snapshotConversationState(state)), event.threadId);
    return true;
  }

  /** 消息 stub 只判断可见性和分组；完整正文及附件仅在所属条目读取时恢复。 */
  private createStoredStub(item: ConversationItem): ConversationItem {
    if (item.kind !== "message") return createConversationItemStub(item);
    return { kind: "message", id: item.id, role: item.role, turnId: item.turnId,
      text: item.text.trim() || item.images?.length || item.files?.length ? "…" : "" };
  }

  /** 内部增量只读取归并元数据，不读取聚合历史正文。 */
  private getRow(threadId: ThreadId): ProjectionRow | undefined {
    return this.db.prepare("SELECT version, ready, schema_version, build_id, state_json FROM conversation_presentations WHERE thread_id = ?")
      .get(threadId) as ProjectionRow | undefined;
  }
}
