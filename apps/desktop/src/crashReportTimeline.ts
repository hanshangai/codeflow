import fs from "node:fs";
import path from "node:path";
import { DESKTOP_CRASH_TIMELINE_LIMIT, type DesktopCrashTimelineEntry } from "@codeflowai/shared/desktop-crash-report";

const LOG_TAIL_BYTES = 64 * 1024;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/u;

/** 从 Client 当前日志及最近轮转日志提取已知健康事件，只返回白名单字段。 */
export function readClientCrashTimeline(directory: string, from: string, until: string, pid?: number | null):
  { entries: DesktopCrashTimelineEntry[]; failed: boolean } {
  let directoryStat: fs.Stats;
  try { directoryStat = fs.lstatSync(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { entries: [], failed: false };
    throw error;
  }
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error("DESKTOP_CRASH_CLIENT_LOG_DIRECTORY_INVALID");
  const logName = path.parse(path.basename(process.env.CODEFLOWAI_CLIENT_LOG_FILE?.trim() || "client.log"));
  const prefix = (logName.name || "codeflow").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const ext = (logName.ext || ".log").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const activeName = `${logName.name || "codeflow"}${logName.ext || ".log"}`;
  const rotated = new RegExp(`^${prefix}-\\d{8}(?:\\.\\d+)?${ext}(?:\\.\\d+)?$`, "u");
  let failed = false;
  const candidates = fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile()
    && (entry.name === activeName || rotated.test(entry.name)));
  const active = candidates.find(entry => entry.name === activeName);
  const rotatedFiles: Array<{ file: string; mtime: number }> = [];
  for (const entry of candidates) {
    if (entry.name === activeName) continue;
    try { rotatedFiles.push({ file: path.join(directory, entry.name), mtime: fs.statSync(path.join(directory, entry.name)).mtimeMs }); }
    catch { failed = true; }
  }
  rotatedFiles.sort((left, right) => right.mtime - left.mtime);
  const files = [
    ...(active ? [path.join(directory, activeName)] : []),
    ...rotatedFiles.slice(0, active ? 1 : 2).map(entry => entry.file),
  ];
  const entries: DesktopCrashTimelineEntry[] = [];
  for (const file of files) {
    let lines: string[];
    try { lines = readLogTail(file); }
    catch { failed = true; continue; }
    for (const line of lines) {
      let value: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { failed = true; continue; }
        value = parsed as Record<string, unknown>;
      } catch { failed = true; continue; }
      if (pid != null && typeof value.pid === "number" && value.pid !== pid) continue;
      const lag = value.module === "event-loop" && value.message === "lag detected";
      const writer = (value.module === "client-db" && value.phase === "admitted" && value.message === "desktop request writer admission")
        || (value.module === "event-writer" && ["CLIENT_DB_LOCK_WAIT", "CLIENT_DB_LOCK_TIMEOUT", "CLIENT_DB_LOCK_ACQUIRED"].some(code => code === value.errorCode));
      if (!lag && !writer) continue;
      const time = typeof value.time === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/u.test(value.time)
        ? Date.parse(value.time.replace(" ", "T")) : NaN;
      const duration = lag ? value.maxMs : (value.waitingMs ?? value.queueWaitMs);
      if (!Number.isFinite(time) || typeof duration !== "number" || duration < 0 || !Number.isSafeInteger(Math.round(duration))) continue;
      const at = new Date(time).toISOString();
      if (at < from || at > until) continue;
      entries.push({ at, stage: lag ? "client-event-loop-lag" : "sqlite-writer-wait", durationMs: Math.round(duration),
        ...(typeof value.requestId === "string" && REQUEST_ID.test(value.requestId) ? { requestId: value.requestId } : {}) });
    }
  }
  return { entries, failed };
}

/** 合并会话和 Client 观测，只保留最近事件，时间回拨时排除越界记录。 */
export function mergeCrashTimeline(entries: DesktopCrashTimelineEntry[], extra: DesktopCrashTimelineEntry[], from: string, until: string): DesktopCrashTimelineEntry[] {
  return [...entries, ...extra].filter(item => item.at >= from && item.at <= until)
    .sort((left, right) => left.at.localeCompare(right.at)).slice(-DESKTOP_CRASH_TIMELINE_LIMIT);
}

/** 丢弃窗口头尾的半行，按 UTF-8 解码完整 JSONL 记录。 */
function readLogTail(file: string): string[] {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const bytes = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, start));
    const end = bytes.lastIndexOf(0x0a);
    if (end < 0) return [];
    const previous = Buffer.alloc(1);
    if (start > 0) fs.readSync(fd, previous, 0, 1, start - 1);
    const offset = start === 0 || previous[0] === 0x0a ? 0 : bytes.indexOf(0x0a) + 1;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(offset, end)).split("\n").filter(line => line.trim());
  } finally {
    fs.closeSync(fd);
  }
}
