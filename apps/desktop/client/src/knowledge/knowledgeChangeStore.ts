import { knowledgeChangeRecheckHeading, type KnowledgeAssetSource, type KnowledgeChange, type KnowledgeChangeDetail, type KnowledgeChangeSourceRecheck, type KnowledgeChangeSummary, type KnowledgePendingChangeNode } from "@codeflowai/shared";
import { KnowledgeAssetStore } from "./knowledgeAssetStore.js";
import { KnowledgeAssetError, knowledgeFailure, knowledgeHash, knowledgeId, knowledgeJson, knowledgeRecord, knowledgeText } from "./knowledgeAssetFiles.js";
import { assertKnowledgeGeneratedDocumentBudget } from "./knowledgeAssetTools.js";
import { redactClientStartupText } from "../startup/clientStartupStatus.js";

type SourceRecheckResult = { content: string; summary: string; sources: unknown };
type SourceRecheckAttempt = { requestId: string; failure?: { code: string; message: string } };

/** 修改建议独立保存；既不改变正式版本，也不依赖发起会话的结束或存活状态。 */
export class KnowledgeChangeStore {
  constructor(private readonly store: KnowledgeAssetStore) {}
  /** 审批记录跟随 Store 的配置目录。 */
  private get root(): string { return `${this.store.root}/changes`; }
  /** 解析项目内提案文件路径。 */
  private file(id: string): string { return `${this.root}/${knowledgeId(id)}/change.json`; }
  private summary(change: KnowledgeChange): KnowledgeChangeSummary {
    const { baseContent, content, sources, instructions, sourceConfirmation, ...summary } = change;
    return summary;
  }
  /** 在项目知识根保存提案正文与列表摘要。 */
  private write(change: KnowledgeChange): void {
    const body = knowledgeJson(change);
    if (Buffer.byteLength(body, "utf8") > 4 * 1024 * 1024) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_INPUT_INVALID", "修改建议及对比原文过大，请缩小文档范围", 400);
    this.store.files.write(this.file(change.id), body);
    this.store.files.write(`${this.root}/${change.id}/summary.json`, knowledgeJson(this.summary(change)));
  }
  /** 校验提案正文，详情与审批指纹可共用同一次读取。 */
  private read(id: string, snapshot = this.store.files.read(this.file(id))): KnowledgeChange {
    let data: KnowledgeChange;
    try { data = JSON.parse(snapshot.toString("utf8")) as KnowledgeChange; }
    catch (error) { throw Object.assign(new KnowledgeAssetError("KNOWLEDGE_ASSET_FILE_INVALID", `修改建议 JSON 无效或尚有合并冲突：${id}`), { cause: error }); }
    if (data.schemaVersion !== 1 || data.id !== id || !["pending", "approved", "rejected"].includes(data.status)
      || typeof data.content !== "string" || typeof data.baseContent !== "string" || !Array.isArray(data.sources)) {
      throw new KnowledgeAssetError("KNOWLEDGE_ASSET_FILE_INVALID", "知识修改建议文件无效");
    }
    knowledgeId(data.nodeId);
    return data;
  }
  /** 仅从已采用的会话版本确认原提案已被替代，保持历史记录只读。 */
  private withAdoptedReplacements<T extends KnowledgeChangeSummary>(changes: T[]): T[] {
    const pending = new Map<string, T[]>();
    for (const change of changes) if (change.status === "pending") {
      const group = pending.get(change.nodeId) ?? [];
      group.push(change);
      pending.set(change.nodeId, group);
    }
    const replacements = new Map<string, string>();
    for (const [nodeId, group] of pending) {
      const since = group.reduce((oldest, change) => change.updatedAt < oldest ? change.updatedAt : oldest, group[0]!.updatedAt);
      for (const revision of this.store.adoptedRevisions(nodeId, since)) {
        if (revision.origin !== "ai" || !revision.runId || !revision.instructions.includes("；原提案：")) continue;
        const runPath = `${this.store.root}/runs/${knowledgeId(revision.runId)}/plan.json`;
        if (!this.store.files.exists(runPath)) continue;
        const run = this.store.readRun(revision.runId);
        if (run.mode !== "conversation") continue;
        const original = group.find(change => !replacements.has(change.id) && run.createdAt >= change.updatedAt
          && this.matchesRecheck(run.prompt, change));
        if (original) replacements.set(original.id, revision.id);
      }
    }
    return changes.map(change => {
      const revisionId = replacements.get(change.id);
      return revisionId ? { ...change, status: "superseded", revisionId } : change;
    });
  }
  /** 新请求绑定确切提案内容，旧记录沿用原来的标题和时间校验。 */
  private matchesRecheck(prompt: string, change: KnowledgeChangeSummary): boolean {
    const heading = `${knowledgeChangeRecheckHeading(change)}\n\n`;
    if (!prompt.startsWith(heading)) return false;
    const body = prompt.slice(heading.length);
    if (body.startsWith("过期原因：")) return true;
    const fingerprint = /^原提案指纹：([a-f0-9]{64})\n\n过期原因：/u.exec(body)?.[1];
    return Boolean(fingerprint && fingerprint === knowledgeHash(this.store.files.read(this.file(change.id))));
  }
  /** 读取项目提案摘要并按节点范围分页，不加载正文。 */
  list(offset = 0, filter: { nodeId?: string; status?: string } = {}): { items: KnowledgeChangeSummary[]; nextOffset: number | null; pendingNodes: KnowledgePendingChangeNode[] } {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_INPUT_INVALID", "分页位置无效", 400);
    if (filter.status && !["all", "pending", "approved", "rejected", "superseded"].includes(filter.status)) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_INPUT_INVALID", "审批状态无效", 400);
    // 清单读取摘要，只有匹配重新整理记录时才读取原提案核对指纹。
    const all = this.withAdoptedReplacements(this.store.files.directories(this.root).map(id => this.store.files.json<KnowledgeChangeSummary>(`${this.root}/${knowledgeId(id)}/summary.json`)))
      .sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending") || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    // 树索引覆盖全部待审批项，列表仍分页；Web 无须拉齐历史提案或正文来构造目录。
    const pending = new Map<string, KnowledgePendingChangeNode>();
    for (const item of all) if (item.status === "pending") {
      const previous = pending.get(item.nodeId);
      pending.set(item.nodeId, { nodeId: item.nodeId, title: item.title, count: (previous?.count ?? 0) + 1 });
    }
    let scope: Set<string> | null = null;
    if (filter.nodeId) {
      scope = new Set([knowledgeId(filter.nodeId)]);
      const children = new Map<string, string[]>();
      for (const node of this.store.readTree().tree.nodes) if (node.parentId) {
        const siblings = children.get(node.parentId) ?? [];
        siblings.push(node.id); children.set(node.parentId, siblings);
      }
      for (const id of scope) for (const child of children.get(id) ?? []) scope.add(child);
    }
    const items = all.filter(item => (!scope || scope.has(item.nodeId)) && (!filter.status || filter.status === "all" || item.status === filter.status));
    return { items: items.slice(offset, offset + 50),
      nextOffset: offset + 50 < items.length ? offset + 50 : null, pendingNodes: [...pending.values()] };
  }
  /** 核对当前版本、来源和分类；失效建议仍可查看和拒绝。 */
  detail(id: string): KnowledgeChangeDetail {
    const snapshot = this.store.files.read(this.file(id));
    const data = this.withAdoptedReplacements([this.read(id, snapshot)])[0]!;
    const hash = knowledgeHash(snapshot);
    const reasons: string[] = [];
    let currentContent = "";
    let sourceRecheck: KnowledgeChangeSourceRecheck | undefined;
    try {
      const current = this.store.detail(data.nodeId);
      currentContent = current.current?.content ?? "";
      if (data.status === "superseded") return { ...data, hash, currentContent, stale: false, staleReasons: [] };
      if (this.store.category(data.nodeId) === "product") reasons.push("产品文档保留原文，不接受 AI 修改建议");
      if (data.status === "pending" && current.currentHash !== data.baseHash) reasons.push("正式文档已变化");
      if (this.store.ancestry(data.nodeId).some(node => node.archived)) reasons.push("知识已归档");
      if (this.store.effectiveInstructions(data.nodeId) !== data.instructions) reasons.push("项目或目录要求已变化");
      if (data.status === "pending" && !reasons.length) {
        sourceRecheck = this.sourceRecheck(data, hash);
        if (sourceRecheck) reasons.push(...sourceRecheck.sources.map(source => `来源已变化，请重新读取：${source.path}`));
      } else this.store.parseSources(data.sources, true);
    } catch (error) { reasons.push(error instanceof Error ? error.message : "来源核验失败"); }
    return { ...data, hash, currentContent, stale: reasons.length > 0, staleReasons: reasons, ...(sourceRecheck ? { sourceRecheck } : {}) };
  }
  /** 对原提案及全部现行来源指纹绑定一次核对，明确区分可人工复核的内容变化。 */
  private sourceRecheck(change: KnowledgeChange, hash: string): KnowledgeChangeSourceRecheck | undefined {
    const current = new Map<string, string>();
    const changed = new Map<string, KnowledgeChangeSourceRecheck["sources"][number]>();
    for (const source of this.store.parseSources(change.sources, false)) {
      if (source.kind === "requirement" || !source.path || !source.contentHash) continue;
      const currentHash = current.get(source.path) ?? knowledgeHash(this.store.files.read(source.path));
      current.set(source.path, currentHash);
      if (source.contentHash !== currentHash) changed.set(source.path, { path: source.path, previousHash: source.contentHash, currentHash });
    }
    if (!changed.size) return undefined;
    const sources = [...changed.values()];
    const fingerprint = knowledgeHash(knowledgeJson([hash, [...current].sort(([a], [b]) => a.localeCompare(b))]));
    const path = this.sourceAttemptPath(change.id, fingerprint);
    const attempt = this.store.files.exists(path) ? this.store.files.json<SourceRecheckAttempt>(path) : null;
    if (attempt?.failure) return { fingerprint, sources, status: "failed", failure: { ...attempt.failure, requestId: attempt.requestId } };
    if (this.store.isRunExecuting(change.id)) return { fingerprint, sources, status: "running" };
    if (attempt) return { fingerprint, sources, status: "failed", failure: { code: "KNOWLEDGE_ASSET_INTERRUPTED", message: "来源核对已中断，请人工核对最新来源", requestId: attempt.requestId } };
    return { fingerprint, sources, status: "pending" };
  }
  /** 按提案和来源快照保留执行记录，来源回退或任务中断时仍可人工接手。 */
  private sourceAttemptPath(id: string, fingerprint: string): string {
    return `.codeflowai/knowledge-cache/source-rechecks/${knowledgeHash(`${this.store.root}/${knowledgeId(id)}/${fingerprint}`)}.json`;
  }
  /** 同一组来源只启动一次，AI 结果仅更新仍匹配开始时指纹的待办。 */
  startSourceRecheck(id: string, fingerprint: string, requestId: string, execute: (change: KnowledgeChangeDetail) => Promise<SourceRecheckResult>): { detail: KnowledgeChangeDetail; completion?: Promise<void> } {
    let detail = this.detail(id);
    if (detail.sourceRecheck?.fingerprint !== fingerprint) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_SOURCE_CHANGED", "来源已变化，请重新查看变更");
    if (detail.sourceRecheck.status !== "pending") return { detail };
    let release: () => void;
    try { release = this.store.claimRunExecution(id); }
    catch (error) {
      if (!(error instanceof KnowledgeAssetError) || error.code !== "KNOWLEDGE_ASSET_CONFLICT") throw error;
      const current = this.detail(id);
      if (current.sourceRecheck?.fingerprint === fingerprint && current.sourceRecheck.status !== "pending") return { detail: current };
      throw error;
    }
    let alreadyAttempted: boolean;
    try {
      detail = this.detail(id);
      if (detail.sourceRecheck?.fingerprint !== fingerprint) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_SOURCE_CHANGED", "来源已变化，请重新查看变更");
      const path = this.sourceAttemptPath(id, fingerprint);
      alreadyAttempted = this.store.files.exists(path);
      if (!alreadyAttempted) this.store.files.mutate(() => this.store.files.write(path, knowledgeJson({ requestId } satisfies SourceRecheckAttempt)));
    } catch (error) {
      try { release(); } catch (releaseError) { throw new AggregateError([error, releaseError], `来源核对未启动，且执行占用未释放：${id}`, { cause: error }); }
      throw error;
    }
    if (alreadyAttempted) { release(); return { detail: this.detail(id) }; }
    const completion = this.finishSourceRecheck(detail, fingerprint, requestId, execute).then(release, error => {
      try { release(); } catch (releaseError) { throw new AggregateError([error, releaseError], `来源核对失败，且执行占用未释放：${id}`, { cause: error }); }
      throw error;
    });
    return { detail: { ...detail, sourceRecheck: { ...detail.sourceRecheck, status: "running" } }, completion };
  }
  /** 引擎成功后才保存新对比；失败保留原待办和失败原因。 */
  private async finishSourceRecheck(detail: KnowledgeChangeDetail, fingerprint: string, requestId: string, execute: (change: KnowledgeChangeDetail) => Promise<SourceRecheckResult>): Promise<void> {
    try {
      const result = await execute(detail);
      this.store.files.mutate(() => {
        const current = this.detail(detail.id);
        if (current.sourceRecheck?.fingerprint !== fingerprint || current.sourceRecheck.status !== "running") throw new KnowledgeAssetError("KNOWLEDGE_ASSET_SOURCE_CHANGED", "核对期间提案、来源或任务状态已变化，请重新查看变更");
        const sources = this.store.parseSources(result.sources, true);
        if (!sources.length) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_INPUT_INVALID", "核对结果缺少来源", 400);
        const content = knowledgeText(result.content, 1_000_000, true);
        assertKnowledgeGeneratedDocumentBudget(this.store.category(detail.nodeId), content);
        this.write({ ...this.read(detail.id), content, summary: knowledgeText(result.summary, 4000, true), sources, updatedAt: new Date().toISOString() });
      });
    } catch (error) {
      const failure = knowledgeFailure(error);
      try {
        this.store.files.mutate(() => this.store.files.write(this.sourceAttemptPath(detail.id, fingerprint), knowledgeJson({ requestId, failure: { ...failure, message: redactClientStartupText(failure.message) } } satisfies SourceRecheckAttempt)));
      } catch (recordError) {
        throw new AggregateError([error, recordError], `来源核对失败，且失败状态未保存：${detail.id}`, { cause: error });
      }
      throw error;
    }
  }
  /** 人工确认绑定最新文件指纹；变化文件只保留文件级引用，避免旧行号冒充新证据。 */
  private confirmedSources(change: KnowledgeChangeDetail): KnowledgeAssetSource[] {
    const latest = new Map(change.sourceRecheck?.sources.map(source => [source.path, source.currentHash]));
    return change.sources.map(source => {
      const contentHash = source.path && latest.get(source.path);
      return contentHash ? { kind: source.kind, path: source.path, relation: source.relation, contentHash } : source;
    });
  }
  /** 只为允许 AI 修订的资产保存建议，分类检查与提案写入共用项目锁。 */
  submit(raw: unknown, context: { threadId: string; turnId: string; origin: KnowledgeChange["origin"] }): KnowledgeChangeDetail {
    const input = knowledgeRecord(raw);
    const nodeId = knowledgeId(input.nodeId);
    const expectedHash = input.expectedHash === null ? null : knowledgeText(input.expectedHash, 64, true);
    if (expectedHash !== null && !/^[a-f0-9]{64}$/.test(expectedHash)) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_INPUT_INVALID", "缺少当前版本指纹", 400);
    // 同一回合对同一节点补充内容更新同一提案，不制造多条待审批。
    const id = `change_${knowledgeHash(`${context.threadId}:${context.turnId}:${nodeId}`).slice(0, 32)}`;
    this.store.files.mutate(() => {
      const current = this.store.detail(nodeId);
      if (this.store.category(nodeId) === "product") throw new KnowledgeAssetError("KNOWLEDGE_ASSET_PERMISSION_DENIED", "产品文档保留原文，不接受 AI 修改建议", 403);
      if (current.currentHash !== expectedHash) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_CONFLICT", "正式文档已变化，请重新读取后提交修改建议");
      if (this.store.ancestry(nodeId).some(node => node.archived)) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_CONFLICT", "归档知识不能提交修改建议");
      const previous = this.store.files.exists(this.file(id)) ? this.read(id) : null;
      if (previous && previous.status !== "pending") throw new KnowledgeAssetError("KNOWLEDGE_ASSET_CONFLICT", "本轮提案已审核，请在新的回合中提交");
      const sources = this.store.parseSources(input.sources, true);
      if (!sources.length) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_INPUT_INVALID", "修改建议必须包含直接来源", 400);
      const content = knowledgeText(input.content, 1_000_000, true);
      assertKnowledgeGeneratedDocumentBudget(this.store.category(nodeId), content);
      const now = new Date().toISOString();
      const change: KnowledgeChange = {
        schemaVersion: 1, id, nodeId, title: current.node.title, summary: knowledgeText(input.summary, 4000, true),
        createdAt: previous?.createdAt ?? now, updatedAt: now, status: "pending", origin: context.origin,
        baseHash: expectedHash, baseContent: current.current?.content ?? "", content,
        sources, instructions: current.effectiveInstructions, reviewedAt: null, reviewedBy: null, reviewNote: "", revisionId: null,
      };
      this.write(change);
    });
    return this.detail(id);
  }
  /** 人工采用时重验内容、正文基线和已确认的当前来源。 */
  review(input: { id: string; expectedHash: string; decision: "approve" | "reject"; note: string; userId: string; sourceFingerprint?: string }): KnowledgeChangeDetail {
    const reviewNote = knowledgeText(input.note, 4000);
    const initial = this.detail(input.id);
    const assertPending = () => {
      const current = this.detail(input.id);
      if (current.hash !== input.expectedHash || current.status !== "pending") throw new KnowledgeAssetError("KNOWLEDGE_ASSET_CONFLICT", "修改建议已变化或已被审核，请刷新");
      if (input.decision !== "approve") return;
      if (input.sourceFingerprint) {
        if (input.sourceFingerprint !== current.sourceRecheck?.fingerprint || current.sourceRecheck.status === "running") throw new KnowledgeAssetError("KNOWLEDGE_ASSET_SOURCE_CHANGED", "来源已变化或正在核对，请重新查看变更");
      } else if (current.stale) throw new KnowledgeAssetError("KNOWLEDGE_ASSET_CONFLICT", `请重新核对后提交：${current.staleReasons.join("；")}`);
    };
    const confirmed = input.decision === "approve" && input.sourceFingerprint ? initial.sourceRecheck : undefined;
    const sources = confirmed ? this.confirmedSources(initial) : initial.sources;
    const recordDecision = (revisionId: string | null) => this.write({
      ...this.read(input.id),
      status: input.decision === "approve" ? "approved" : "rejected", reviewedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), reviewedBy: input.userId, reviewNote, revisionId,
      ...(confirmed ? { sources, sourceConfirmation: { fingerprint: confirmed.fingerprint, sources: confirmed.sources } } : {}),
    });
    if (input.decision === "reject") {
      this.store.files.mutate(() => { assertPending(); recordDecision(null); });
    } else {
      this.store.saveDocument({
        nodeId: initial.nodeId, content: initial.content, sources, expectedHash: initial.baseHash,
        origin: "ai", summary: initial.summary, instructions: initial.instructions, runId: initial.id, adopt: true,
        beforeSave: assertPending, afterSave: revision => recordDecision(revision.id),
      });
    }
    return this.detail(input.id);
  }
}
