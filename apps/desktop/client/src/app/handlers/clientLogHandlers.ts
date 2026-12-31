import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

import type {
  ApiErrorCode,
  ClientLogDownloadRequestBody,
  ClientLogDownloadResponseBody,
  ClientLogFileItem,
  ClientLogFileListRequestBody,
  ClientLogFileListResponseBody,
  ClientLogTailEntry,
  ClientLogTailRequestBody,
  ClientLogTailResponseBody,
  ClientLogWorkspaceListResponseBody,
  WorkspaceId,
} from "@codeflowai/shared";

import type { ApiHandlerContext, ApiRequestMessage } from "../handleApiRequest.js";
import { cleanupClientLogRetention, CLIENT_LOG_DEFAULT_FILE, logger, resolveClientLogDir } from "../../logger.js";
import {
  assertWorkspaceCodeflowaiDirectory, assertWorkspaceLogDirectory, inspectExistingWorkspaceCodeflowaiDirectory,
  inspectExistingWorkspaceLogDirectory, inspectWorkspaceCodeflowaiFile, inspectWorkspaceLogFile,
  isWorkspaceCodeflowaiFileDeviceMatch, WorkspaceCodeflowaiDirectoryError, type WorkspaceCodeflowaiDirectoryIdentity,
  type WorkspaceLogDirectoryIdentity,
} from "../../codeflowai/workspaceCodeflowaiDirectory.js";

type WorkspaceLogContext = {
  root: WorkspaceCodeflowaiDirectoryIdentity;
  logs: WorkspaceLogDirectoryIdentity | null;
};

type LogFileCandidate = {
  fileName: string;
  filePath: string;
  sizeBytes: number;
  mtimeMs: number;
  dev: number;
  ino: number;
  directory?: WorkspaceCodeflowaiDirectoryIdentity;
  logDirectory?: WorkspaceLogDirectoryIdentity;
};

const CLIENT_LOG_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
// 与桌面诊断日志的两个固定文件及 .1 到 .5 轮转名对应。
const DESKTOP_LOG_FILE_NAME = /^desktop-(?:runtime-)?errors\.jsonl(?:\.[1-5])?$/u;
const WORKSPACE_LOG_FILE_NAME = /^client-\d{8}\.\d+\.log$/u;
class ClientLogReadError extends Error {
  /** 保留对外状态，并在轮转竞争时提示重新列出文件。 */
  constructor(readonly status: 400 | 404 | 409, readonly code: ApiErrorCode, message: string) {
    super(message);
  }
}

/** 路径内容和 I/O 错误文本留在本机边界，RPC 返回可追踪的状态。 */
async function respondWithClientLogs(
  ctx: ApiHandlerContext, req: ApiRequestMessage, clientId: unknown, operation: () => Promise<object>,
): Promise<void> {
  if (!isRequestForCurrentClient(ctx, clientId)) {
    ctx.send({ t: "api.res", id: req.id, status: 403, body: { ok: false, code: "FORBIDDEN", message: "参数错误：clientId 与当前 Client 不匹配" } });
    return;
  }
  let result: object;
  try {
    result = await operation();
  } catch (error) {
    if (error instanceof ClientLogReadError) {
      ctx.send({ t: "api.res", id: req.id, status: error.status, body: { ok: false, code: error.code, message: error.message } });
      return;
    }
    const cause = error instanceof Error ? error as NodeJS.ErrnoException : undefined;
    logger.error("client-logs", "client log read failed", {
      errorCode: "CLIENT_LOG_READ_FAILED", requestId: req.id, clientId: ctx.clientId, deviceId: ctx.deviceId, method: req.method,
      rootCause: { name: cause?.name, code: cause?.code, syscall: cause?.syscall },
    });
    if (error instanceof WorkspaceCodeflowaiDirectoryError) {
      ctx.send({ t: "api.res", id: req.id, status: 409, body: { ok: false, code: "CONFLICT", message: "工作区日志目录或文件身份不可确认，请刷新后重试" } });
      return;
    }
    ctx.send({ t: "api.res", id: req.id, status: 500, body: { ok: false, code: "INTERNAL_ERROR", message: "读取 Client 日志失败" } });
    return;
  }
  ctx.send({ t: "api.res", id: req.id, status: 200, body: { ok: true, ...result } });
}

/** 只列出持久化记录与本机承载映射一致的工作区，不返回磁盘路径。 */
export async function handleClientLogsWorkspaces(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const body = (req.body ?? {}) as { clientId?: string };
  await respondWithClientLogs(ctx, req, body.clientId, async (): Promise<ClientLogWorkspaceListResponseBody> => {
    const workspaces = await withLogDatabase(ctx, req.id, () => ctx.db.workspaces.list()
      .filter(item => isHostedLogWorkspace(ctx, item.id, item.path))
      .map(item => ({ id: item.id, title: item.title })));
    return { clientId: ctx.clientId, workspaces, readAt: Date.now() };
  });
}

/** 短许可内取得已验证记录，文件系统检查在释放 SQLite 许可之后执行。 */
async function resolveLogWorkspace(ctx: ApiHandlerContext, req: ApiRequestMessage, workspaceId: unknown): Promise<WorkspaceLogContext | undefined> {
  if (workspaceId === undefined) return undefined;
  if (!ctx.desktopCloudAccount || typeof workspaceId !== "string" || !workspaceId.trim()) {
    throw new ClientLogReadError(400, "BAD_REQUEST", "工作区日志请求参数无效");
  }
  const workspacePath = await withLogDatabase(ctx, req.id, () => {
    const workspace = ctx.db.workspaces.get(workspaceId as WorkspaceId);
    if (!workspace || !isHostedLogWorkspace(ctx, workspace.id, workspace.path)) {
      throw new ClientLogReadError(404, "NOT_FOUND", "工作区不存在或未由本机承载");
    }
    return workspace.path;
  });
  const root = inspectExistingWorkspaceCodeflowaiDirectory(workspacePath);
  if (!root) throw new ClientLogReadError(404, "NOT_FOUND", "工作区日志目录不可用");
  return { root, logs: inspectExistingWorkspaceLogDirectory(workspacePath) };
}

/** 复用 Client 的命名空间与运行态映射，拒绝历史别名和跨设备工作区。 */
function isHostedLogWorkspace(ctx: ApiHandlerContext, id: WorkspaceId, workspacePath: string): boolean {
  const prefix = `${ctx.clientId}:`, root = ctx.workspaces.get(id);
  const runtimePath = root ? path.resolve(root) : "";
  const storedPath = path.resolve(workspacePath);
  const samePath = process.platform === "win32"
    ? runtimePath.toLowerCase() === storedPath.toLowerCase()
    : runtimePath === storedPath;
  return id.startsWith(prefix) && id.length > prefix.length && !id.slice(prefix.length).includes(":")
    && Boolean(root) && samePath;
}

/** 日志元数据读取沿用现有数据库协调入口。 */
function withLogDatabase<T>(ctx: ApiHandlerContext, requestId: string, operation: () => T): Promise<T> {
  return ctx.withDatabase ? ctx.withDatabase(requestId, operation) : Promise.resolve(operation());
}

/** 列出当前设备允许读取的日志文件。 */
export async function handleClientLogsFiles(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const body = (req.body ?? {}) as Partial<ClientLogFileListRequestBody>;
  await respondWithClientLogs(ctx, req, body.clientId, async () => readClientLogFileList(
    ctx.clientId,
    Boolean(ctx.desktopCloudAccount),
    await resolveLogWorkspace(ctx, req, body.workspaceId),
    body.workspaceId,
  ));
}

/** 读取当前设备指定日志的尾部。 */
export async function handleClientLogsTail(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const body = (req.body ?? {}) as Partial<ClientLogTailRequestBody>;
  await respondWithClientLogs(ctx, req, body.clientId, async () => readCurrentClientLogTail({
    clientId: ctx.clientId, desktop: Boolean(ctx.desktopCloudAccount), fileName: body.fileName,
    workspaceId: body.workspaceId,
    workspace: await resolveLogWorkspace(ctx, req, body.workspaceId),
    lines: normalizeTailLines(body.lines), maxBytes: normalizeTailBytes(body.maxBytes),
  }));
}

/** 下载当前设备指定日志的有界文件快照。 */
export async function handleClientLogsDownload(ctx: ApiHandlerContext, req: ApiRequestMessage): Promise<void> {
  const body = (req.body ?? {}) as Partial<ClientLogDownloadRequestBody>;
  await respondWithClientLogs(ctx, req, body.clientId, async () => readClientLogDownload({
    clientId: ctx.clientId, desktop: Boolean(ctx.desktopCloudAccount), fileName: String(body.fileName ?? ""),
    workspaceId: body.workspaceId,
    workspace: await resolveLogWorkspace(ctx, req, body.workspaceId),
  }));
}

/** 读取最新 client 日志文件尾部并转换为前端可展示结构。 */
async function readCurrentClientLogTail(input: {
  clientId: string;
  desktop: boolean;
  workspaceId?: WorkspaceId;
  workspace?: WorkspaceLogContext;
  fileName?: string | null;
  lines: number;
  maxBytes: number;
}): Promise<ClientLogTailResponseBody> {
  const workspaceScope = input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {};
  const latest = input.fileName
    ? await resolveClientLogFile(input.fileName, input.desktop, input.workspace)
    : await findLatestClientLogFile(input.desktop, input.workspace);
  if (!latest) {
    return {
      clientId: input.clientId,
      ...workspaceScope,
      logFileName: null,
      lines: [],
      lineCount: 0,
      truncated: false,
      readAt: Date.now(),
    };
  }

  const tail = await readTailLines(latest, input.lines, input.maxBytes);
  return {
    clientId: input.clientId,
    ...workspaceScope,
    logFileName: latest.fileName,
    lines: tail.lines.map(raw => parseLogTailEntry(raw, DESKTOP_LOG_FILE_NAME.test(latest.fileName))),
    lineCount: tail.lines.length,
    truncated: tail.truncated,
    readAt: Date.now(),
  };
}

/** 列出 Client 日志，桌面云账号另可查看壳的诊断文件。 */
async function readClientLogFileList(
  clientId: string,
  desktop: boolean,
  workspace?: WorkspaceLogContext,
  workspaceId?: WorkspaceId,
): Promise<ClientLogFileListResponseBody> {
  return {
    clientId,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    files: (await listClientLogFiles(desktop, workspace)).map(toClientLogFileItem),
    readAt: Date.now(),
  };
}

/** 读取指定日志文件完整内容，限制最大下载体积避免占用过多内存。 */
async function readClientLogDownload(input: {
  clientId: string;
  desktop: boolean;
  workspaceId?: WorkspaceId;
  workspace?: WorkspaceLogContext;
  fileName: string;
}): Promise<ClientLogDownloadResponseBody> {
  const file = await resolveClientLogFile(input.fileName, input.desktop, input.workspace);
  if (!file) throw new ClientLogReadError(400, "BAD_REQUEST", "日志文件不存在或不允许下载");
  const { buffer } = await readLogBytes(file, CLIENT_LOG_DOWNLOAD_LIMIT_BYTES, false);
  return {
    clientId: input.clientId,
    ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
    fileName: file.fileName,
    contentBase64: buffer.toString("base64"),
    sizeBytes: buffer.length,
    contentType: "text/plain; charset=utf-8",
  };
}

/** 桌面默认选最新可读日志，旧 Client 继续使用配置的主日志前缀。 */
async function findLatestClientLogFile(desktop: boolean, workspace?: WorkspaceLogContext): Promise<LogFileCandidate | null> {
  const files = await listClientLogFiles(desktop, workspace);
  if (desktop || workspace) return files[0] ?? null;
  const logFile = readFirstEnv(["CODEFLOWAI_CLIENT_LOG_FILE"], CLIENT_LOG_DEFAULT_FILE);
  const parsed = path.parse(logFile);
  const ext = parsed.ext || ".log";
  const prefix = `${parsed.name || "client"}-`;
  return files.find(item => item.fileName.startsWith(prefix) && item.fileName.endsWith(ext)) ?? null;
}

/** 枚举日志目录内允许读取的普通文件。桌面查询只读，本地保留任务负责清理。 */
async function listClientLogFiles(desktop: boolean, workspace?: WorkspaceLogContext): Promise<LogFileCandidate[]> {
  if (workspace) return listWorkspaceLogFiles(workspace);
  if (!desktop) {
    const cleanup = cleanupClientLogRetention();
    if (cleanup.errors.length) {
      logger.warn("client-logs", "client log retention cleanup had errors before listing", {
        logDir: cleanup.logDir,
        retentionDays: cleanup.retentionDays,
        scanned: cleanup.scanned,
        deleted: cleanup.deleted,
        errors: cleanup.errors,
      });
    }
  }
  const logDir = resolveClientLogDir();
  let entries;
  try {
    if (desktop && !(await fs.lstat(logDir)).isDirectory()) {
      throw new ClientLogReadError(400, "BAD_REQUEST", "桌面日志目录必须是普通目录");
    }
    entries = await fs.readdir(logDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const candidates: LogFileCandidate[] = [];
  for (const entry of entries) {
    if (!isAllowedClientLogFileName(entry.name, desktop, false) || !entry.isFile()) continue;
    const filePath = path.join(logDir, entry.name);
    // 轮转时文件可能已经移走，下一次枚举即可取得新名字。
    let stat;
    try { stat = await fs.lstat(filePath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    if (!stat.isFile()) continue;
    candidates.push({ fileName: entry.name, filePath, sizeBytes: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino });
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** 扫描工作区 logs 与迁移前根目录遗留日志，同名时优先 logs。 */
async function listWorkspaceLogFiles(workspace: WorkspaceLogContext): Promise<LogFileCandidate[]> {
  const candidates = new Map<string, LogFileCandidate>();
  const collect = async (
    directoryPath: string,
    logDirectory: WorkspaceLogDirectoryIdentity | undefined,
    legacyDirectory: WorkspaceCodeflowaiDirectoryIdentity | undefined,
  ): Promise<void> => {
    if (logDirectory) assertWorkspaceLogDirectory(logDirectory);
    else if (legacyDirectory) assertWorkspaceCodeflowaiDirectory(legacyDirectory);
    const entries = await fs.readdir(directoryPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!isAllowedClientLogFileName(entry.name, true, true)) continue;
      if (legacyDirectory && candidates.has(entry.name)) continue;
      const identity = logDirectory
        ? inspectWorkspaceLogFile(logDirectory, entry.name)
        : inspectWorkspaceCodeflowaiFile(legacyDirectory!, entry.name);
      if (!identity) throw changedLogFile();
      const filePath = path.join(directoryPath, entry.name);
      let stat;
      try { stat = await fs.lstat(filePath); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      candidates.set(entry.name, {
        fileName: entry.name, filePath, sizeBytes: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino,
        ...(logDirectory ? { logDirectory } : { directory: legacyDirectory! }),
      });
    }
    if (logDirectory) assertWorkspaceLogDirectory(logDirectory);
    else if (legacyDirectory) assertWorkspaceCodeflowaiDirectory(legacyDirectory);
  };
  assertWorkspaceCodeflowaiDirectory(workspace.root);
  if (workspace.logs) await collect(workspace.logs.directoryPath, workspace.logs, undefined);
  await collect(workspace.root.directoryPath, undefined, workspace.root);
  return [...candidates.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** 找到白名单内的普通文件，旧 Client 的尾读可保留空结果。 */
async function resolveClientLogFile(fileName: string, desktop: boolean, workspace?: WorkspaceLogContext): Promise<LogFileCandidate | null> {
  const normalized = String(fileName ?? "").trim();
  if (!isAllowedClientLogFileName(normalized, desktop, Boolean(workspace))) {
    if (!desktop && !workspace) return null;
    throw new ClientLogReadError(400, "BAD_REQUEST", "日志文件名不在允许范围内");
  }
  const file = (await listClientLogFiles(desktop, workspace)).find(item => item.fileName === normalized);
  if (!file && (desktop || workspace)) throw new ClientLogReadError(404, "NOT_FOUND", "日志文件已不可用，请刷新文件列表");
  return file ?? null;
}

/** 允许 Client 与 daemon 日志，并按桌面上下文开放固定诊断文件。 */
function isAllowedClientLogFileName(fileName: string, desktop: boolean, workspace: boolean): boolean {
  if (workspace) return WORKSPACE_LOG_FILE_NAME.test(fileName);
  return /^(client|client-daemon)(?:[-.][\w.-]+)?\.log$/i.test(fileName)
    || (desktop && DESKTOP_LOG_FILE_NAME.test(fileName));
}

/** 将内部文件候选映射为跨端日志文件 DTO。 */
function toClientLogFileItem(item: LogFileCandidate): ClientLogFileItem {
  return {
    fileName: item.fileName,
    sizeBytes: item.sizeBytes,
    mtimeMs: item.mtimeMs,
  };
}

/** 检查轮转后的文件身份，异步读取同一句柄中的有限快照。 */
async function readLogBytes(file: LogFileCandidate, maxBytes: number, tail: boolean): Promise<{ buffer: Buffer; start: number }> {
  const flags = process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  try {
    if (file.logDirectory) {
      assertWorkspaceLogDirectory(file.logDirectory);
      const expected = inspectWorkspaceLogFile(file.logDirectory, file.fileName);
      if (!expected || expected.dev !== file.dev || expected.ino !== file.ino) throw changedLogFile();
    } else if (file.directory) {
      assertWorkspaceCodeflowaiDirectory(file.directory);
      const expected = inspectWorkspaceCodeflowaiFile(file.directory, file.fileName);
      if (!expected || expected.dev !== file.dev || expected.ino !== file.ino) throw changedLogFile();
    }
    const handle = await fs.open(file.filePath, flags);
    try {
      const stat = await handle.stat();
      const current = await fs.lstat(file.filePath);
      if (!stat.isFile() || !current.isFile() || stat.dev !== file.dev || stat.ino !== file.ino
        || stat.dev !== current.dev || stat.ino !== current.ino) {
        throw changedLogFile();
      }
      if (file.logDirectory) {
        assertWorkspaceLogDirectory(file.logDirectory);
        const expected = inspectWorkspaceLogFile(file.logDirectory, file.fileName);
        if (!expected || expected.ino !== stat.ino || !isWorkspaceCodeflowaiFileDeviceMatch(expected.dev, stat.dev)) throw changedLogFile();
      } else if (file.directory) {
        assertWorkspaceCodeflowaiDirectory(file.directory);
        const expected = inspectWorkspaceCodeflowaiFile(file.directory, file.fileName);
        if (!expected || expected.ino !== stat.ino || !isWorkspaceCodeflowaiFileDeviceMatch(expected.dev, stat.dev)) throw changedLogFile();
      }
      if (!tail && stat.size > maxBytes) {
        throw new ClientLogReadError(400, "BAD_REQUEST", `日志文件超过下载上限：${Math.ceil(maxBytes / 1024 / 1024)}MB`);
      }
      const start = Math.max(0, stat.size - maxBytes);
      const readStart = start > 0 ? start - 1 : start;
      const buffer = Buffer.alloc(stat.size - readStart);
      let read = 0;
      while (read < buffer.length) {
        const { bytesRead } = await handle.read(buffer, read, buffer.length - read, readStart + read);
        if (bytesRead === 0) throw changedLogFile();
        read += bytesRead;
      }
      if (file.logDirectory) {
        assertWorkspaceLogDirectory(file.logDirectory);
        const expected = inspectWorkspaceLogFile(file.logDirectory, file.fileName);
        const finalStat = await handle.stat();
        if (!expected || expected.ino !== finalStat.ino || !isWorkspaceCodeflowaiFileDeviceMatch(expected.dev, finalStat.dev)) throw changedLogFile();
      } else if (file.directory) {
        assertWorkspaceCodeflowaiDirectory(file.directory);
        const expected = inspectWorkspaceCodeflowaiFile(file.directory, file.fileName);
        const finalStat = await handle.stat();
        if (!expected || expected.ino !== finalStat.ino || !isWorkspaceCodeflowaiFileDeviceMatch(expected.dev, finalStat.dev)) throw changedLogFile();
      }
      return { buffer, start };
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") throw changedLogFile();
    throw error;
  }
}

/** 尾读和下载统一报告轮转、替换或截断竞争。 */
function changedLogFile(): ClientLogReadError {
  return new ClientLogReadError(409, "CONFLICT", "日志文件在读取期间发生变化，请刷新文件列表");
}

/** 在解码前找行边界，保留窗口恰好落在行首的完整日志。 */
async function readTailLines(file: LogFileCandidate, lines: number, maxBytes: number): Promise<{ lines: string[]; truncated: boolean }> {
  const { buffer, start } = await readLogBytes(file, maxBytes, true);
  const newline = start > 0 ? buffer.indexOf(0x0a) : -1;
  const text = start > 0 && newline < 0 ? "" : buffer.subarray(newline + 1).toString("utf8");
  const allLines = text.split(/\r?\n/).filter(line => line.trim());
  const selected = allLines.slice(-lines);
  return { lines: selected, truncated: start > 0 || selected.length < allLines.length };
}

/** 解析 Client 和壳日志的展示字段，原始行保留完整诊断上下文。 */
function parseLogTailEntry(raw: string, desktop: boolean): ClientLogTailEntry {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      time: toNullableString(parsed.time ?? parsed.timestamp ?? (desktop ? parsed.at : null)),
      level: toNullableString(parsed.level),
      module: toNullableString(parsed.module),
      message: String(parsed.message ?? parsed.msg ?? (desktop ? parsed.errorCode : null) ?? raw),
      raw,
    };
  } catch {
    return {
      time: null,
      level: null,
      module: null,
      message: raw,
      raw,
    };
  }
}

/** 读取第一个非空环境变量。 */
function readFirstEnv(keys: string[], fallback: string): string {
  for (const key of keys) {
    const value = String(process.env[key] ?? "").trim();
    if (value) return value;
  }
  return fallback;
}

/** 限制 tail 行数，避免响应过大。 */
function normalizeTailLines(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 200;
  return Math.min(500, Math.max(20, Math.floor(numeric)));
}

/** 限制 tail 读取字节数，避免一次读取大日志文件。 */
function normalizeTailBytes(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 512 * 1024;
  return Math.min(1024 * 1024, Math.max(32 * 1024, Math.floor(numeric)));
}

/** 将空字符串归一为空值。 */
function toNullableString(value: unknown): string | null {
  const text = String(value ?? "").trim();
  return text || null;
}

/** 校验请求是否明确指向当前 Client，避免跨 Client 读取日志。 */
function isRequestForCurrentClient(ctx: ApiHandlerContext, clientId: unknown): boolean {
  return String(clientId ?? "").trim() === ctx.clientId;
}
