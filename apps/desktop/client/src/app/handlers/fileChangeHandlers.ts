import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { ThreadFileChangeSummary, ThreadId, WorkspaceId } from "@codeflowai/shared";

import type { ApiHandlerContext, ApiRequestMessage } from "../handleApiRequest.js";
import { resolveThreadRunningState } from "../threadRunningState.js";
import { decodeSnapshotText } from "../../fs/textEncoding.js";
import { resolveWorkspaceReadPath } from "../../fs/fsHelpers.js";
import { readSessionGitPaths, type SessionGitFileState } from "../../git/gitService.js";
import type { AggregatedThreadFileChange, TurnFileChangeRecord } from "../../db/repos/turnFileChangeRepo.js";

type ReadDatabase = <T>(operation: () => T) => Promise<T>;

/** Git 确认首尾相同的历史路径仍存在待提交差异时，也纳入面板。 */
function isPendingChange(change: AggregatedThreadFileChange, git: SessionGitFileState | undefined): boolean {
  return !git?.clean && (change.hasNetChange || git?.headBlobId !== undefined);
}

/** 在同步数据库段验证会话与工作区归属。 */
function readFileChangeScope(ctx: ApiHandlerContext, req: ApiRequestMessage) {
  const workspaceId = String((req.body as any)?.workspaceId ?? "").trim() as WorkspaceId;
  const threadId = String((req.body as any)?.threadId ?? "").trim() as ThreadId;
  if (!workspaceId || !threadId) {
    ctx.send({ t: "api.res", id: req.id, status: 400, body: { ok: false, message: "参数错误：workspaceId/threadId" } });
    return;
  }
  const workspacePath = ctx.workspaces.get(workspaceId);
  if (!workspacePath) {
    ctx.send({ t: "api.res", id: req.id, status: 404, body: { ok: false, message: `未知 workspaceId：${workspaceId}` } });
    return;
  }
  const thread = ctx.db.threads.get(threadId);
  if (!thread) {
    ctx.send({ t: "api.res", id: req.id, status: 404, body: { ok: false, message: "thread 不存在" } });
    return;
  }
  if (thread.workspaceId !== workspaceId) {
    ctx.send({ t: "api.res", id: req.id, status: 409, body: { ok: false, message: "workspace 不匹配" } });
    return;
  }

  return { workspaceId, threadId, workspacePath };
}

/** 会话快照用于归属，Git 状态用于显示当前待处理文件。 */
export async function handleThreadsFileChangesList(ctx: ApiHandlerContext, req: ApiRequestMessage, database: ReadDatabase): Promise<void> {
  const snapshot = await database(() => {
    const scope = readFileChangeScope(ctx, req);
    return scope && { ...scope, aggregated: ctx.db.fileChanges.listAggregatedByThread(scope.threadId, true) };
  });
  if (!snapshot) return;
  const gitPaths = await readSessionGitPaths(snapshot.workspacePath, snapshot.aggregated);
  const items: ThreadFileChangeSummary[] = [];
  for (const change of snapshot.aggregated) {
    const git = gitPaths.get(change.path);
    if (!isPendingChange(change, git)) continue;
    const headExists = typeof git?.headBlobId === "string";
    items.push({
      path: change.path,
      status: git?.headBlobId === undefined ? change.status
        : !change.currentAfterExists ? "deleted" : headExists ? "modified" : "created",
      lastTurnId: change.lastTurnId,
      lastChangedAt: change.lastChangedAt,
      canUndo: !git?.undoBlocked && (headExists || !change.baseBeforeExists || Boolean(change.baseBeforeBlobId)),
      stepKey: change.stepKey,
      isAccepted: change.isAccepted,
      acceptedBlobId: change.acceptedBlobId,
    });
  }
  ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, items } });
}

/** 展示最近已提交快照之后的会话差异，Git 读取在数据库许可外完成。 */
export async function handleThreadsFileChangesDiff(ctx: ApiHandlerContext, req: ApiRequestMessage, database: ReadDatabase): Promise<void> {
  const filePath = String((req.body as any)?.path ?? "").trim();
  if (!filePath) {
    ctx.send({ t: "api.res", id: req.id, status: 400, body: { ok: false, message: "参数错误：workspaceId/threadId/path" } });
    return;
  }
  const scope = await database(() => readFileChangeScope(ctx, req));
  if (!scope) return;
  const readRecords = () => ctx.db.fileChanges.listByThreadAndPath(scope.threadId, filePath);
  const records = await database(readRecords);
  const first = records[0], last = records.at(-1);
  if (!first || !last) {
    ctx.send({ t: "api.res", id: req.id, status: 404, body: { ok: false, message: "未找到文件变更记录" } });
    return;
  }
  const maxTextBytes = 200 * 1024;
  const gitPaths = await readSessionGitPaths(scope.workspacePath, [{ path: filePath, currentAfterExists: last.afterExists,
    baseBeforeExists: first.beforeExists, firstChangedAt: first.capturedAt, lastChangedAt: last.capturedAt }]);
  const git = gitPaths.get(filePath);
  await database(() => {
    if (!isDeepStrictEqual(readRecords(), records)) {
      ctx.send({ t: "api.res", id: req.id, status: 409, body: { ok: false, message: "会话文件变更已更新，请刷新后重试" } });
      return;
    }
    if (git?.clean) {
      ctx.send({ t: "api.res", id: req.id, status: 409, body: { ok: false, message: "文件已无待提交变更，请刷新文件列表" } });
      return;
    }
    const baseline = resolveFileChangeBaseline(ctx, scope.threadId, filePath, records, git);
    if (!baseline) {
      ctx.send({ t: "api.res", id: req.id, status: 409, body: { ok: false, message: "Git 提交版本无法与会话快照核对" } });
      return;
    }
    const before = baseline.blobId ? ctx.db.blobs.get(baseline.blobId) : null;
    const after = last.afterBlobId ? ctx.db.blobs.get(last.afterBlobId) : null;
    const beforeText = before ? decodeSnapshotText(before.data, before.encoding, maxTextBytes) : null;
    const afterText = after ? decodeSnapshotText(after.data, after.encoding, maxTextBytes) : null;
    const isBinary = Boolean((before && beforeText == null) || (after && afterText == null));
    const diffText = !baseline.afterRecordId && last.diffText?.trim() ? last.diffText : null;
    ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, path: filePath, isBinary, beforeText, afterText, diffText } });
  });
}

/** 优先保留已提交的快照边界，再应用边界之后用户手动接受的基线。 */
function resolveFileChangeBaseline(ctx: ApiHandlerContext, threadId: ThreadId, filePath: string,
  records: TurnFileChangeRecord[], git: SessionGitFileState | undefined) {
  const first = records[0]!;
  const accepted = ctx.db.fileChanges.getAcceptedBlobId(threadId, filePath);
  const head = git?.headBlobId;
  if (head === undefined) return { exists: accepted !== null || first.beforeExists, blobId: accepted ?? first.beforeBlobId, afterRecordId: 0 };
  const matching = new Map<string, boolean>();
  /** 以 Git blob 字节身份核对快照，保留工作树原始换行。 */
  const matchesHead = (exists: boolean, blobId: string | null): boolean => {
    if (head === null) return !exists;
    if (!exists || !blobId) return false;
    const cached = matching.get(blobId);
    if (cached !== undefined) return cached;
    const blob = ctx.db.blobs.get(blobId);
    /** Git 对象身份包含类型头，同时兼容 SHA-1 和 SHA-256 仓库。 */
    const digest = (data: Buffer) => crypto.createHash(head.length === 64 ? "sha256" : "sha1")
      .update(`blob ${data.length}\0`).update(data).digest("hex");
    const match = Boolean(blob && (digest(blob.data) === head || blob.encoding === "utf8"
      && digest(Buffer.from(blob.data.toString("utf8").replace(/\r\n/g, "\n"))) === head));
    matching.set(blobId, match);
    return match;
  };
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index]!;
    const afterMatches = matchesHead(record.afterExists, record.afterBlobId);
    if (!afterMatches && (head === null && index === 0 || !matchesHead(record.beforeExists, record.beforeBlobId))) continue;
    const afterRecordId = afterMatches ? record.id : records[index - 1]?.id ?? 0;
    const acceptedAfterHead = accepted && (!afterRecordId || records.some(item => item.id > afterRecordId && item.afterBlobId === accepted));
    return { exists: Boolean(acceptedAfterHead) || head !== null,
      blobId: acceptedAfterHead ? accepted : afterMatches ? record.afterBlobId : record.beforeBlobId, afterRecordId };
  }
  return null;
}

/** 撤销前重新核对 Git 和会话快照，批量操作只针对当前待处理文件。 */
export async function handleThreadsFileChangesUndo(ctx: ApiHandlerContext, req: ApiRequestMessage, database: ReadDatabase): Promise<void> {
  const paths = Array.isArray((req.body as any)?.paths) ? ((req.body as any).paths as unknown[]) : null;
  const requested = paths?.length ? new Set(paths.map(p => String(p ?? "").trim()).filter(Boolean)) : null;
  const snapshot = await database(() => {
    const scope = readFileChangeScope(ctx, req);
    if (!scope || rejectUndoWhileRunning(ctx, req, scope)) return;
    return { ...scope, aggregated: ctx.db.fileChanges.listAggregatedByThread(scope.threadId, true) };
  });
  if (!snapshot) return;
  const { workspacePath, threadId, aggregated } = snapshot;
  const aggregatedByPath = new Map(aggregated.map(change => [change.path, change]));
  const selected = requested ? [...requested].flatMap(filePath => {
    const change = aggregatedByPath.get(filePath);
    return change ? [change] : [];
  }) : aggregated;
  if (requested && selected.length !== requested.size) {
    ctx.send({ t: "api.res", id: req.id, status: 400, body: { ok: false, message: "paths 包含未知文件" } });
    return;
  }
  const beforeWriteChecks: Array<() => boolean> = [];
  const gitPaths = await readSessionGitPaths(workspacePath, selected, beforeWriteChecks);
  const pending = selected.filter(change => isPendingChange(change, gitPaths.get(change.path)));
  if (requested && pending.length !== selected.length) {
    ctx.send({ t: "api.res", id: req.id, status: 409, body: { ok: false, message: "所选文件已无待提交变更，请刷新文件列表" } });
    return;
  }
  await database(() => {
    const current = readFileChangeScope(ctx, req);
    if (!current || rejectUndoWhileRunning(ctx, req, current)) return;
    const latest = new Map(ctx.db.fileChanges.listAggregatedByThread(threadId, true).map(change => [change.path, change]));
    if (current.workspacePath !== workspacePath || pending.some(change => !isDeepStrictEqual(latest.get(change.path), change))) {
      ctx.send({ t: "api.res", id: req.id, status: 409, body: { ok: false, message: "会话文件变更已更新，请刷新后重试" } });
      return;
    }
    applySessionFileUndo(ctx, req, workspacePath, threadId, pending, gitPaths, beforeWriteChecks);
  });
}

/** 引擎运行时禁止撤销，避免与写文件并发。 */
function rejectUndoWhileRunning(ctx: ApiHandlerContext, req: ApiRequestMessage, scope: { workspaceId: WorkspaceId; threadId: ThreadId }): boolean {
  if (!resolveThreadRunningState(ctx, scope)) return false;
  ctx.send({ t: "api.res", id: req.id, status: 409, body: { ok: false, message: "thread 运行中，禁止撤销（请先停止/等待完成）" } });
  return true;
}

/** 校验所有磁盘和快照证据后再写入，失败由原补偿逻辑还原。 */
function applySessionFileUndo(ctx: ApiHandlerContext, req: ApiRequestMessage, workspacePath: string, threadId: ThreadId,
  changes: AggregatedThreadFileChange[], gitPaths: Map<string, SessionGitFileState>, beforeWriteChecks: Array<() => boolean>): void {
  const plans: Array<{ path: string; beforeExists: boolean; beforeBlobId: string | null; afterRecordId: number }> = [];
  const preSnapshots = new Map<string, { exists: boolean; data: Buffer | null }>();
  try {
    for (const current of changes) {
      const filePath = current.path;
      const records = ctx.db.fileChanges.listByThreadAndPath(threadId, filePath);
      if (!records.length) throw new Error(`文件变更记录不存在：${filePath}`);
      const git = gitPaths.get(filePath);
      if (git?.undoBlocked) throw new Error(`Git 状态无法与会话快照安全核对，无法撤销：${filePath}`);
      const baseline = resolveFileChangeBaseline(ctx, threadId, filePath, records, git);
      if (!baseline) throw new Error(`Git 提交版本无法与会话快照核对，无法安全撤销：${filePath}`);
      if (baseline.afterRecordId === records.at(-1)?.id) throw new Error(`会话最新快照已提交，无法撤销其他改动：${filePath}`);
      const { exists: baselineExists, blobId: baselineBlobId, afterRecordId } = baseline;
      if (baselineExists && !baselineBlobId) throw new Error(`缺少快照，无法撤销：${filePath}`);
      if (baselineBlobId && !ctx.db.blobs.get(baselineBlobId)) throw new Error(`快照不存在（blobId=${baselineBlobId}）：${filePath}`);

      const snapshot = readCurrentFileSnapshot(resolveWorkspaceAbsPath(workspacePath, filePath));
      assertCurrentFileMatchesSnapshot(ctx, filePath, current.currentAfterExists, current.currentAfterBlobId, snapshot);
      preSnapshots.set(filePath, snapshot);
      plans.push({ path: filePath, beforeExists: baselineExists, beforeBlobId: baselineBlobId, afterRecordId });
    }
    if (beforeWriteChecks.some(isCurrent => !isCurrent())) throw new Error("Git 提交或暂存状态已变化，请刷新后重试");
  } catch (cause) {
    ctx.send({ t: "api.res", id: req.id, status: 409, body: { ok: false, message: formatUndoError(cause, "撤销证据校验失败") } });
    return;
  }

  try {
    for (const plan of plans) {
      applyBaselineSnapshot(ctx, {
        workspacePath,
        relPosixPath: plan.path,
        beforeExists: plan.beforeExists,
        beforeBlobId: plan.beforeBlobId,
      });
    }
    const deleteChanges = ctx.db.db.transaction(() => {
      for (const plan of plans) ctx.db.fileChanges.deleteByThreadAndPath(threadId, plan.path, plan.afterRecordId);
      if (plans.length) ctx.db.threads.touch(threadId);
    });
    deleteChanges();
  } catch (cause) {
    const failure = restoreUndoSnapshotsOrCombine(workspacePath, preSnapshots, cause);
    ctx.send({ t: "api.res", id: req.id, status: 500, body: { ok: false, message: failure.message } });
    return;
  }

  ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, undonePaths: plans.map((plan) => plan.path), skippedPaths: [] } });
}

/** 处理 `threads.fileChanges.accept`：接受指定文件的当前变更（推进 diff 基准）。 */
export function handleThreadsFileChangesAccept(ctx: ApiHandlerContext, req: ApiRequestMessage): void {
  const workspaceId = String((req.body as any)?.workspaceId ?? "").trim() as WorkspaceId;
  const threadId = String((req.body as any)?.threadId ?? "").trim() as ThreadId;
  const paths = Array.isArray((req.body as any)?.paths) ? ((req.body as any).paths as unknown[]) : [];
  const requested = paths.map((p) => String(p ?? "").trim()).filter(Boolean);
  if (!workspaceId || !threadId || !requested.length) {
    ctx.send({ t: "api.res", id: req.id, status: 400, body: { ok: false, message: "参数错误：workspaceId/threadId/paths" } });
    return;
  }
  if (!ctx.workspaces.has(workspaceId)) {
    ctx.send({ t: "api.res", id: req.id, status: 404, body: { ok: false, message: `未知 workspaceId：${workspaceId}` } });
    return;
  }
  const thread = ctx.db.threads.get(threadId);
  if (!thread) {
    ctx.send({ t: "api.res", id: req.id, status: 404, body: { ok: false, message: "thread 不存在" } });
    return;
  }
  if (thread.workspaceId !== workspaceId) {
    ctx.send({ t: "api.res", id: req.id, status: 409, body: { ok: false, message: "workspace 不匹配" } });
    return;
  }

  const acceptedPaths: string[] = [];
  for (const p of requested) {
    const result = ctx.db.fileChanges.acceptFileChange(threadId, p);
    if (result.accepted) acceptedPaths.push(p);
  }
  ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, acceptedPaths } });
}

function applyBaselineSnapshot(
  ctx: Pick<ApiHandlerContext, "db">,
  input: { workspacePath: string; relPosixPath: string; beforeExists: boolean; beforeBlobId: string | null },
): void {
  const abs = resolveWorkspaceAbsPath(input.workspacePath, input.relPosixPath);
  if (!input.beforeExists) {
    removeUndoFileIfExists(abs, input.relPosixPath);
    return;
  }

  if (!input.beforeBlobId) throw new Error(`缺少快照，无法撤销：${input.relPosixPath}`);
  const blob = ctx.db.blobs.get(input.beforeBlobId);
  if (!blob) throw new Error(`快照不存在（blobId=${input.beforeBlobId}）：${input.relPosixPath}`);

  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, blob.data);
}

/** 严格读取撤销前磁盘内容，仅 ENOENT 视为不存在。 */
function readCurrentFileSnapshot(absPath: string): { exists: boolean; data: Buffer | null } {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) throw new Error(`撤销路径不是普通文件：${absPath}`);
    if (stat.size > 2_000_000) throw new Error(`文件过大，无法安全撤销：${absPath}`);
    return { exists: true, data: fs.readFileSync(absPath) };
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return { exists: false, data: null };
    throw cause;
  }
}

/** 验证当前磁盘仍等于最后 after 快照，避免覆盖会话外修改。 */
function assertCurrentFileMatchesSnapshot(
  ctx: Pick<ApiHandlerContext, "db">,
  filePath: string,
  expectedExists: boolean,
  expectedBlobId: string | null,
  current: { exists: boolean; data: Buffer | null },
): void {
  if (!expectedExists) {
    if (current.exists) throw new Error(`文件在会话外被重新创建：${filePath}`);
    return;
  }
  if (!current.exists) throw new Error(`文件在会话外被删除：${filePath}`);
  if (!expectedBlobId) throw new Error(`缺少修改后快照：${filePath}`);
  const expected = ctx.db.blobs.get(expectedBlobId);
  if (!expected) throw new Error(`修改后快照不存在（blobId=${expectedBlobId}）：${filePath}`);
  if (!current.data || hashFileBytes(current.data) !== hashFileBytes(expected.data)) {
    throw new Error(`文件在会话外被修改：${filePath}`);
  }
}

/** 补偿批量撤销涉及的全部文件，补偿失败与原错误一起返回。 */
function restoreUndoSnapshotsOrCombine(
  workspacePath: string,
  snapshots: Map<string, { exists: boolean; data: Buffer | null }>,
  cause: unknown,
): Error {
  const original = cause instanceof Error ? cause : new Error(formatUndoError(cause, "撤销失败"));
  const failures: Error[] = [];
  for (const [filePath, snapshot] of snapshots) {
    try {
      const abs = resolveWorkspaceAbsPath(workspacePath, filePath);
      if (!snapshot.exists) {
        removeUndoFileIfExists(abs, filePath);
      } else {
        if (!snapshot.data) throw new Error(`补偿快照内容缺失：${filePath}`);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, snapshot.data);
      }
    } catch (restoreCause) {
      failures.push(restoreCause instanceof Error ? restoreCause : new Error(String(restoreCause)));
    }
  }
  return failures.length > 0
    ? new Error(`${original.message}；文件补偿失败：${failures.map((failure) => failure.message).join("；")}`, { cause: failures[0] })
    : original;
}

/** 仅删除普通文件；不存在表示目标状态已满足。 */
function removeUndoFileIfExists(absPath: string, relPath: string): void {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) throw new Error(`撤销路径不是普通文件：${relPath}`);
    fs.unlinkSync(absPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw cause;
  }
}

/** 计算文件内容 hash，用于提交前冲突检测。 */
function hashFileBytes(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** 规整撤销错误文本。 */
function formatUndoError(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) return cause.message;
  const text = String(cause ?? "").trim();
  return text || fallback;
}

/** 撤销仅写入工作区原路径，禁止跟随符号链接到其他文件。 */
function resolveWorkspaceAbsPath(workspacePath: string, relPosixPath: string): string {
  const rel = String(relPosixPath ?? "").trim();
  if (!rel) throw new Error("非法路径：空 path");
  const abs = path.resolve(workspacePath, rel.split("/").join(path.sep));
  const safeRel = path.relative(workspacePath, abs);
  if (!safeRel || safeRel === ".." || safeRel.startsWith(`..${path.sep}`) || path.isAbsolute(safeRel)) {
    throw new Error(`非法路径（越界）：${relPosixPath}`);
  }
  const resolved = resolveWorkspaceReadPath(workspacePath, safeRel, true);
  if (path.relative(path.join(fs.realpathSync(workspacePath), safeRel), resolved)) {
    throw new Error(`撤销路径经过符号链接：${relPosixPath}`);
  }
  return resolved;
}

