import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DESKTOP_CRASH_STACK_MAX_FRAMES, DESKTOP_CRASH_STACK_MAX_LENGTH, DESKTOP_CRASH_TIMELINE_LIMIT,
  type DesktopCrashClientRuntime, type DesktopCrashEnvironment, type DesktopCrashEvent, type DesktopCrashProcessType,
  type DesktopCrashReason, type DesktopCrashRecentError, type DesktopCrashReport,
  type DesktopCrashSessionMarker, type DesktopCrashVersions, type DesktopCrashDiagnostics, type DesktopCrashTimelineEntry } from "@codeflowai/shared/desktop-crash-report";
import type { ClientExitFacts } from "./clientRuntime.js";
import { mergeCrashTimeline, readClientCrashTimeline } from "./crashReportTimeline.js";
import { readClientFatalRecord } from "./clientFatalReport.js";
import { createCrashReportJournal, prepareDesktopCrashReport, readCrashCleanMarker, readCrashRetryMarker, readCrashSessionMarker, removeCrashCleanMarker,
  removeCrashRetryMarker, removeCrashSessionMarker, writeCrashCleanMarker, writeCrashRetryMarker, writeCrashSessionMarker,
  type CrashReportJournal } from "./crashReportJournal.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const PHASE = /^[a-z][a-z0-9-]{0,63}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/;
const CHANNEL = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,255}$/;
const METHOD = /^[A-Za-z][A-Za-z0-9._:+-]{0,127}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/;
const RECENT_ERROR_WINDOW_BYTES = 64 * 1024;
const HEARTBEAT_INTERVAL_MS = 30_000;
const TIMELINE_WARNING = "DESKTOP_CRASH_TIMELINE_UNAVAILABLE";
const RUNTIME_STATUSES = new Set(["starting", "running", "ready", "draining", "stopped", "failed"]);
type CrashActivity = NonNullable<DesktopCrashReport["lastActivity"]>;
export type DesktopCrashClientRuntimeFacts = {
  status?: unknown;
  pid?: unknown;
  requestId?: unknown;
  health?: { clientVersion?: unknown; dbSchemaVersion?: unknown } | null;
};
const STARTUP_STAGES: Readonly<Record<string, string>> = {
  "启动初始化": "startup-initialized", "正在读取本地版本信息…": "version-read", "正在校验当前版本…": "version-check",
  "正在校验安装资源…": "resources-check", "正在确认更新兼容性…": "update-compatibility", "正在准备更新…": "update-prepare",
  "正在启动…": "starting", "正在启动本地服务…": "client-start", "正在加载工作台…": "workbench-load", "启动完成": "ready",
};

type CrashAppEvents = {
  on(event: string, listener: (...args: never[]) => void): unknown;
  removeListener(event: string, listener: (...args: never[]) => void): unknown;
};
type RendererGoneDetails = { reason: string; exitCode: number };
type ChildGoneDetails = { type: string; reason: string; exitCode: number };

export type DesktopCrashRuntimeFacts = {
  deviceId?: string | null;
  versions?: Partial<DesktopCrashVersions>;
};

export type DesktopCrashCapture = ReturnType<typeof createDesktopCrashCapture>;

/** 主进程拥有崩溃捕获上下文；持久化和补报失败交给原主进程错误边界记录。 */
export function createDesktopCrashCapture(input: {
  dataDir: string;
  app: CrashAppEvents;
  shellVersion: string | null;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => number;
  recordError?: (error: unknown, context: { errorCode: string; requestId: string }) => void;
  /** 读取当前 Client 运行时快照；只保存白名单字段，异常只影响该诊断项。 */
  readClientRuntime?: () => DesktopCrashClientRuntimeFacts | null | undefined;
}) {
  const dataDir = path.resolve(input.dataDir);
  const now = input.now ?? Date.now;
  const journal: CrashReportJournal = createCrashReportJournal(dataDir);
  const detectedPlatform = readPlatform(input.platform ?? process.platform), detectedArch = readArch(input.arch ?? process.arch);
  // 平台与架构必须成对；任一不可识别时整体保持未知，避免生成必然被合同拒绝的报告。
  const platform = detectedPlatform && detectedArch ? detectedPlatform : null;
  const arch = platform ? detectedArch : null;
  const versions: DesktopCrashVersions = { shellVersion: safeVersion(input.shellVersion), webVersion: null, clientVersion: null, releaseId: null, shellId: null };
  const identity = readDeviceId(dataDir);
  let deviceId = identity.deviceId;
  let session: DesktopCrashSessionMarker | null = null;
  let initialized = false, fatal = false, expectedExit = false;
  let lastEvent = { key: "", at: 0 };
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  const timeline: DesktopCrashTimelineEntry[] = [];
  const clientExitReports = new Map<string, { reportId: string; lastRecoveryRequestId?: string }>();
  let hooks: { uncaught: (error: unknown) => void; rejection: (reason: unknown) => void;
    renderer: (...args: unknown[]) => void; child: (...args: unknown[]) => void; exit: () => void } | null = null;

  /** 内部失败只记录一次结构化上下文，不把任意异常正文写入崩溃报告。 */
  const reportInternal = (errorCode: string, error: unknown, requestId: string): void => {
    try { input.recordError?.(Object.assign(error instanceof Error ? error : new Error(errorCode), { code: errorCode }), { errorCode, requestId }); }
    catch { try { process.stderr.write(`[desktop-crash] ${errorCode}\n`); } catch { /* 退出阶段已无法继续输出 */ } }
  };
  if (identity.invalid) reportInternal("DESKTOP_CRASH_IDENTITY_UNAVAILABLE", identity.invalid, crypto.randomUUID());

  /** 采集当前 Client 运行时快照；读取失败单独记录，不阻断崩溃证据落盘。 */
  const readClientRuntime = (): DesktopCrashClientRuntime | undefined => {
    if (!input.readClientRuntime) return undefined;
    try { return safeClientRuntime(input.readClientRuntime()) ?? undefined; }
    catch (error) {
      reportInternal("DESKTOP_CRASH_CLIENT_RUNTIME_SNAPSHOT_FAILED", error, session?.sessionId ?? crypto.randomUUID());
      return undefined;
    }
  };

  /** 采集运行环境摘要；系统信息读取失败不阻断崩溃证据落盘。 */
  const readEnvironmentSnapshot = (): DesktopCrashEnvironment | undefined => {
    try { return readEnvironment(); }
    catch (error) {
      reportInternal("DESKTOP_CRASH_ENVIRONMENT_SNAPSHOT_FAILED", error, session?.sessionId ?? crypto.randomUUID());
      return undefined;
    }
  };

  /** 合并近期过程信号和 Client 日志。可缺失的诊断失败用报告原因码呈现。 */
  const collectTimeline = (entries: DesktopCrashTimelineEntry[], from: string, until: string, pid?: number | null, clientUptimeMs?: number | null) => {
    try {
      const clientFrom = clientUptimeMs == null ? from : new Date(Math.max(Date.parse(from), Date.parse(until) - clientUptimeMs)).toISOString();
      const clientEntries = readClientCrashTimeline(path.join(dataDir, "logs"), clientFrom, until, pid);
      return { timeline: mergeCrashTimeline(entries, clientEntries.entries, from, until), failed: clientEntries.failed };
    } catch {
      return { timeline: mergeCrashTimeline(entries, [], from, until), failed: true };
    }
  };

  /** 原子更新本次会话最后确认存活时间，供下次启动补报。 */
  const saveHeartbeat = (): void => {
    if (!session || fatal) return;
    const lastAliveAt = new Date(now()).toISOString();
    if (lastAliveAt < session.startedAt || (session.heartbeat && lastAliveAt < session.heartbeat.lastAliveAt)) return;
    try {
      const next = { ...session, heartbeat: { lastAliveAt, shellPeakRssBytes: process.resourceUsage().maxRSS * 1024,
        timeline: mergeCrashTimeline(timeline, [], session.startedAt, lastAliveAt) } };
      writeCrashSessionMarker(dataDir, next);
      session = next;
    } catch (error) { reportInternal("DESKTOP_CRASH_HEARTBEAT_WRITE_FAILED", error, session.sessionId); }
  };

  /** 停止本会话的周期写入。 */
  const stopHeartbeat = (): void => {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  };

  /** 用上次会话事实补一条异常退出报告；旧证据归属上次设备。 */
  const reportAbnormalExit = (marker: DesktopCrashSessionMarker | DesktopCrashReport, detectedAt: string): DesktopCrashReport | null => {
    try {
      const recent = "kind" in marker ? null : readRecentErrors(dataDir, marker.startedAt, detectedAt);
      const observations = "kind" in marker ? null : collectTimeline(marker.heartbeat?.timeline ?? [], marker.startedAt, detectedAt);
      const heartbeat = "kind" in marker ? undefined : marker.heartbeat;
      const environment = "kind" in marker ? undefined : readEnvironmentSnapshot();
      const prepared = "kind" in marker ? marker : prepareDesktopCrashReport({
        reportId: crypto.randomUUID(), deviceId: marker.deviceId ?? deviceId, sessionId: marker.sessionId, sessionStartedAt: marker.startedAt,
        event: "abnormal_exit", processType: "main", reason: "abnormal-exit", exitCode: null,
        occurredAt: detectedAt, detectedAt, phase: null, errorCode: "DESKTOP_CRASH_ABNORMAL_EXIT", requestId: marker.sessionId,
        causeCodes: [...(recent?.failed ? ["DESKTOP_CRASH_RECENT_ERRORS_UNAVAILABLE"] : []), ...(observations?.failed ? [TIMELINE_WARNING] : [])],
        recentErrors: recent?.errors ?? [],
        ...(recent?.activity ? { lastActivity: recent.activity } : {}),
        ...(heartbeat || observations?.timeline.length ? { diagnostics: {
          ...(heartbeat && heartbeat.lastAliveAt <= detectedAt ? { lastAliveAt: heartbeat.lastAliveAt, shellPeakRssBytes: heartbeat.shellPeakRssBytes } : {}),
          ...(observations?.timeline.length ? { timeline: observations.timeline } : {}),
        } } : {}),
        ...(environment ? { environment } : {}),
        versions: marker.versions, platform: marker.platform, arch: marker.arch,
      });
      if (!("kind" in marker)) writeCrashRetryMarker(dataDir, prepared);
      return journal.recordPreparedAbnormal(prepared);
    } catch (error) {
      reportInternal("DESKTOP_CRASH_ABNORMAL_REPORT_FAILED", error, marker.sessionId);
      return null;
    }
  };

  /** 组装并落盘一条脱敏报告；同进程同维度两秒内去重。 */
  const report = (facts: {
    event: DesktopCrashEvent; processType: DesktopCrashProcessType; reason: DesktopCrashReason; exitCode: number | null;
    errorCode: string | null; requestId: string | null; phase: string | null; causeCodes: string[]; occurredAt?: string;
    stack?: string | null;
    diagnostics?: DesktopCrashDiagnostics;
    extraRecentErrors?: DesktopCrashRecentError[];
    clientPid?: number | null;
    clientUptimeMs?: number | null;
  }): DesktopCrashReport | null => {
    const at = Math.max(now(), session ? Date.parse(session.startedAt) : 0);
    // Web 异常没有 requestId，按来源/行号/首帧区分同一秒内的不同错误。
    const webLocation = facts.event === "web_error"
      ? `|${facts.diagnostics?.webError?.source ?? ""}|${facts.diagnostics?.webError?.line ?? ""}|${facts.stack?.split("\n")[0] ?? ""}` : "";
    const key = `${facts.event}|${facts.processType}|${facts.errorCode ?? "none"}|${facts.exitCode ?? "none"}|${facts.requestId ?? "none"}${webLocation}`;
    if (facts.event !== "client_recovery" && lastEvent.key === key && at - lastEvent.at < 2_000) return null;
    lastEvent = { key, at };
    const detectedAt = new Date(at).toISOString(), sessionId = session?.sessionId ?? crypto.randomUUID();
    const isRecovery = facts.event === "client_recovery";
    const from = session?.startedAt ?? detectedAt;
    const recent = isRecovery ? { errors: [] as DesktopCrashRecentError[], failed: false, activity: undefined } : readRecentErrors(dataDir, from, detectedAt);
    const observations = isRecovery ? { timeline: [], failed: false } : collectTimeline(timeline, from, detectedAt, facts.clientPid, facts.clientUptimeMs);
    const clientRuntime = isRecovery ? undefined : readClientRuntime();
    const environment = readEnvironmentSnapshot();
    const mergedErrors = [...recent.errors, ...(facts.extraRecentErrors ?? [])]
      .sort((left, right) => Date.parse(left.at) - Date.parse(right.at)).slice(-20);
    const causeCodes = [...new Set([...facts.causeCodes, ...(recent.failed ? ["DESKTOP_CRASH_RECENT_ERRORS_UNAVAILABLE"] : []),
      ...(observations.failed ? [TIMELINE_WARNING] : [])])].slice(0, 16);
    try {
      return journal.record({
        reportId: crypto.randomUUID(), deviceId, sessionId, sessionStartedAt: session?.startedAt ?? detectedAt,
        event: facts.event, processType: facts.processType, reason: facts.reason, exitCode: facts.exitCode,
        occurredAt: facts.occurredAt && facts.occurredAt <= detectedAt ? facts.occurredAt : detectedAt, detectedAt,
        phase: facts.phase, errorCode: facts.errorCode, requestId: facts.requestId, causeCodes, recentErrors: mergedErrors,
        ...(environment ? { environment } : {}),
        versions: { ...versions }, platform, arch,
        ...(recent.activity ? { lastActivity: recent.activity } : {}),
        ...(facts.stack ? { stack: facts.stack } : {}),
        diagnostics: { ...facts.diagnostics, ...(!isRecovery ? { shellPeakRssBytes: process.resourceUsage().maxRSS * 1024 } : {}),
          ...(clientRuntime ? { clientRuntime } : {}),
          ...(observations.timeline.length ? { timeline: observations.timeline } : {}) },
      });
    } catch (error) {
      reportInternal("DESKTOP_CRASH_REPORT_PERSIST_FAILED", Object.assign(error instanceof Error ? error : new Error("DESKTOP_CRASH_REPORT_PERSIST_FAILED"), {
        requestId: facts.requestId ?? undefined,
      }), facts.requestId ?? sessionId);
      return null;
    }
  };

  /** 正常退出写清洁标记；捕获到未处理异常时保留会话标记供下次补报。 */
  const markClean = (): void => {
    stopHeartbeat();
    if (fatal || !session) return;
    try { writeCrashCleanMarker(dataDir, session.sessionId); }
    catch (error) { reportInternal("DESKTOP_CRASH_CLEAN_MARKER_WRITE_FAILED", error, session.sessionId); }
  };

  return {
    journal,
    /** 读取上次会话、补报异常退出并建立本次会话标记；失败只影响崩溃捕获，不阻断壳启动。 */
    initialize(): { sessionId: string; abnormal: DesktopCrashReport | null } {
      if (initialized) throw new Error("DESKTOP_CRASH_CAPTURE_ALREADY_INITIALIZED");
      initialized = true;
      const detectedAt = new Date(now()).toISOString();
      let previous: DesktopCrashSessionMarker | null = null, clean: { sessionId: string } | null = null;
      let retry: DesktopCrashSessionMarker | DesktopCrashReport | null = null, retryPending = false;
      try { retry = readCrashRetryMarker(dataDir); }
      catch (error) { reportInternal("DESKTOP_CRASH_RETRY_MARKER_INVALID", error, crypto.randomUUID()); }
      if (retry) {
        retryPending = reportAbnormalExit(retry, detectedAt) === null;
        if (!retryPending) {
          try { removeCrashRetryMarker(dataDir); }
          catch (error) { reportInternal("DESKTOP_CRASH_RETRY_MARKER_REMOVE_FAILED", error, retry.sessionId); }
        }
      }
      try { previous = readCrashSessionMarker(dataDir); }
      catch (error) { reportInternal("DESKTOP_CRASH_SESSION_MARKER_INVALID", error, crypto.randomUUID()); }
      try { clean = readCrashCleanMarker(dataDir); }
      catch (error) { reportInternal("DESKTOP_CRASH_CLEAN_MARKER_INVALID", error, previous?.sessionId ?? crypto.randomUUID()); }
      const unclean = previous && clean?.sessionId !== previous.sessionId ? previous : null;
      // 同一会话已被重试标记接管时不再重复补报。
      const abnormal = unclean && !retryPending && unclean.sessionId !== retry?.sessionId ? reportAbnormalExit(unclean, detectedAt) : null;
      if (abnormal) {
        try { removeCrashRetryMarker(dataDir); }
        catch (error) { reportInternal("DESKTOP_CRASH_RETRY_MARKER_REMOVE_FAILED", error, abnormal.sessionId); }
      } else if (unclean && retryPending && unclean.sessionId !== retry?.sessionId) {
        reportInternal("DESKTOP_CRASH_RETRY_CONFLICT", new Error("DESKTOP_CRASH_RETRY_CONFLICT"), unclean.sessionId);
      }
      try { removeCrashSessionMarker(dataDir); removeCrashCleanMarker(dataDir); }
      catch (error) { reportInternal("DESKTOP_CRASH_MARKER_REMOVE_FAILED", error, previous?.sessionId ?? crypto.randomUUID()); }
      session = { schemaVersion: 1, sessionId: crypto.randomUUID(), startedAt: detectedAt, deviceId, versions: { ...versions }, platform, arch };
      saveHeartbeat();
      heartbeatTimer = setInterval(saveHeartbeat, HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref();

      const registered = {
        uncaught: (error: unknown) => {
          fatal = true;
          const facts = safeErrorFacts(error);
          report({ event: "main_uncaught_exception", processType: "main", reason: "exception", exitCode: null, ...facts });
        },
        rejection: (reason: unknown) => {
          const facts = safeErrorFacts(reason);
          report({ event: "main_unhandled_rejection", processType: "main", reason: "rejection", exitCode: null, ...facts });
          // 监听器会抑制 Node 默认终止；下一拍重新抛出以保持原未处理拒绝语义。
          process.nextTick(() => { throw reason; });
        },
        renderer: (...args: unknown[]) => {
          if (expectedExit) return;
          const details = args[2] as RendererGoneDetails | undefined;
          const reason = mapReason(details?.reason);
          if (!reason) return;
          report({ event: "renderer_process_gone", processType: "renderer", reason, exitCode: readExitCode(details?.exitCode),
            errorCode: null, requestId: null, phase: null, causeCodes: [] });
        },
        child: (...args: unknown[]) => {
          if (expectedExit) return;
          const details = args[1] as ChildGoneDetails | undefined;
          const reason = mapReason(details?.reason);
          if (!reason) return;
          report({ event: "child_process_gone", processType: /^GPU$/i.test(details?.type ?? "") ? "gpu" : "utility", reason,
            exitCode: readExitCode(details?.exitCode), errorCode: null, requestId: null, phase: null, causeCodes: [] });
        },
        exit: markClean,
      };
      hooks = registered;
      process.on("uncaughtExceptionMonitor", registered.uncaught);
      process.on("unhandledRejection", registered.rejection);
      input.app.on("render-process-gone", registered.renderer);
      input.app.on("child-process-gone", registered.child);
      process.on("exit", registered.exit);
      return { sessionId: session.sessionId, abnormal };
    },

    /** 运行时版本或安装身份就绪后更新后续报告与本次会话标记。 */
    updateRuntimeFacts(facts: DesktopCrashRuntimeFacts): void {
      if (facts.deviceId !== undefined) deviceId = facts.deviceId && UUID.test(facts.deviceId) ? facts.deviceId : null;
      if (facts.versions) {
        for (const key of ["shellVersion", "webVersion", "clientVersion", "releaseId", "shellId"] as const) {
          const value = facts.versions[key];
          if (value !== undefined) versions[key] = safeVersion(value);
        }
      }
      if (!session) return;
      session = { ...session, deviceId, versions: { ...versions } };
      try { writeCrashSessionMarker(dataDir, session); }
      catch (error) { reportInternal("DESKTOP_CRASH_SESSION_MARKER_WRITE_FAILED", error, session.sessionId); }
    },

    /** Client 子进程非预期退出单独上报；主动停止不进入崩溃证据。 */
    reportClientExit(facts: ClientExitFacts): DesktopCrashReport | null {
      if (facts.expected || expectedExit) return null;
      const requestId = facts.requestId && REQUEST_ID.test(facts.requestId) ? facts.requestId : null;
      const reason = facts.signal !== null ? "killed" : facts.exitCode === 0 ? "abnormal-exit" : facts.exitCode === null ? "unknown" : "crashed";
      const fatal = readClientFatalRecord(dataDir, now(), facts.pid, session?.startedAt);
      const fatalRecord = fatal.record;
      const extraRecentErrors: DesktopCrashRecentError[] = fatalRecord ? [{
        at: fatalRecord.at, errorCode: fatalRecord.errorCode, requestId: fatalRecord.requestId, channel: "client", method: null,
      }] : [];
      const record = report({ event: "client_process_exit", processType: "client", reason, clientPid: facts.pid, clientUptimeMs: facts.uptimeMs,
        exitCode: readExitCode(facts.exitCode),
        errorCode: fatalRecord?.errorCode ?? (reason === "unknown" ? "DESKTOP_CLIENT_EXIT_UNKNOWN" : "DESKTOP_CLIENT_EXIT_ABNORMAL"),
        requestId: requestId ?? fatalRecord?.requestId ?? null, phase: null,
        causeCodes: fatal.failed ? ["DESKTOP_CLIENT_FATAL_EVIDENCE_UNAVAILABLE"] : [],
        ...(fatalRecord?.stack ? { stack: fatalRecord.stack } : {}),
        extraRecentErrors,
        diagnostics: facts.status ? { clientExit: { signal: facts.signal, status: facts.status,
          wasReady: facts.wasReady ?? false, uptimeMs: facts.uptimeMs ?? null } } : undefined });
      if (record && requestId) {
        clientExitReports.set(requestId, { reportId: record.reportId });
        if (clientExitReports.size > 20) clientExitReports.delete(clientExitReports.keys().next().value!);
      }
      return record;
    },

    /** 渲染进程无响应时生成独立事件；恢复仅记入时间线，不重复上报。 */
    reportRendererUnresponsive(requestId?: string | null): DesktopCrashReport | null {
      if (expectedExit) return null;
      return report({ event: "renderer_unresponsive", processType: "renderer", reason: "unresponsive", exitCode: null,
        errorCode: "DESKTOP_WEB_RENDERER_UNRESPONSIVE", phase: null,
        requestId: requestId && REQUEST_ID.test(requestId) ? requestId : null, causeCodes: [] });
    },

    /** 接收 Web 渲染层异常摘要，只保留固定分类、脱敏调用帧与源码位置，不上传消息正文。 */
    reportWebError(input: { kind: "error" | "rejection" | "vue"; stack?: string | null; source?: string | null;
      line?: number | null; column?: number | null }): DesktopCrashReport | null {
      if (expectedExit) return null;
      const errorCode = input.kind === "rejection" ? "WEB_UNHANDLED_REJECTION"
        : input.kind === "vue" ? "WEB_RENDER_ERROR" : "WEB_UNCAUGHT_ERROR";
      const stack = toAtFrames(input.stack ?? null);
      return report({ event: "web_error", processType: "renderer", reason: "web-error", exitCode: null,
        errorCode, requestId: null, phase: null, causeCodes: [], ...(stack ? { stack } : {}),
        diagnostics: { webError: {
          kind: input.kind,
          source: safeWebSource(input.source),
          line: readWebPosition(input.line),
          column: readWebPosition(input.column),
        } } });
    },

    /** 恢复结果以独立记录关联原退出报告，保留原报告和摘要。 */
    reportClientRecovery(facts: { clientRequestId: string | null; requestId: string; phase: "ready" | "failed" | "cancelled";
      attempt: number; error?: unknown }): DesktopCrashReport | null {
      const exit = facts.clientRequestId ? clientExitReports.get(facts.clientRequestId) : undefined;
      if (!exit || exit.lastRecoveryRequestId === facts.requestId) return null;
      const record = report({ event: "client_recovery", processType: "client", reason: "unknown", exitCode: null, requestId: facts.requestId,
        errorCode: errorCodeOf(facts.error) ?? (facts.phase === "failed" ? "DESKTOP_CLIENT_RECOVERY_FAILED" : null), phase: facts.phase, causeCodes: [],
        diagnostics: { clientRecovery: { exitReportId: exit.reportId, outcome: facts.phase, attempt: facts.attempt } } });
      if (record) exit.lastRecoveryRequestId = facts.requestId;
      return record;
    },

    /** 只记录受控阶段和可追踪请求号，按容量淘汰最早记录。 */
    noteActivity(stage: DesktopCrashTimelineEntry["stage"], requestId?: string | null): void {
      timeline.push({ at: new Date(now()).toISOString(), stage, ...(requestId && REQUEST_ID.test(requestId) ? { requestId } : {}) });
      if (timeline.length > DESKTOP_CRASH_TIMELINE_LIMIT) timeline.shift();
    },
    saveHeartbeat,

    /** 主动销毁窗口和子进程前调用；其后的进程退出不再记为崩溃。 */
    expectExit(): void { expectedExit = true; },
    /** 供主进程退出前显式落清洁标记；进程 exit 钩子仍会兜底。 */
    markClean,
    /** 仅测试与宿主销毁使用，避免重复注册全局钩子。 */
    dispose(): void {
      stopHeartbeat();
      if (!hooks) return;
      process.off("uncaughtExceptionMonitor", hooks.uncaught);
      process.off("unhandledRejection", hooks.rejection);
      input.app.removeListener("render-process-gone", hooks.renderer);
      input.app.removeListener("child-process-gone", hooks.child);
      process.off("exit", hooks.exit);
      hooks = null;
    },
  };
}

/** 平台和架构必须成对且属于已支持集合；其他平台不伪造。 */
function readPlatform(value: NodeJS.Platform): "win32" | "darwin" | null {
  return value === "win32" || value === "darwin" ? value : null;
}

function readArch(value: string): "x64" | "arm64" | null {
  return value === "x64" || value === "arm64" ? value : null;
}

function safeVersion(value: unknown): string | null {
  return typeof value === "string" && VERSION.test(value) ? value : null;
}

function safeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** 采集运行环境摘要；不读取路径、主机名或用户名。 */
function readEnvironment(): DesktopCrashEnvironment {
  return {
    osRelease: safeVersion(os.release()),
    electronVersion: safeVersion(process.versions.electron),
    chromiumVersion: safeVersion(process.versions.chrome),
    nodeVersion: safeVersion(process.versions.node),
    totalMemoryBytes: safeCount(os.totalmem()),
    freeMemoryBytes: safeCount(os.freemem()),
    cpuCount: safeCount(typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length),
  };
}

/** 只保留固定运行时字段；缺少可识别状态时不生成快照。 */
function safeClientRuntime(value: unknown): DesktopCrashClientRuntime | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const facts = value as DesktopCrashClientRuntimeFacts;
  if (typeof facts.status !== "string" || !RUNTIME_STATUSES.has(facts.status)) return null;
  const health = facts.health && typeof facts.health === "object" && !Array.isArray(facts.health) ? facts.health : null;
  const clientVersion = health && typeof health.clientVersion === "string" && VERSION.test(health.clientVersion) ? health.clientVersion : null;
  const dbSchemaVersion = health && typeof health.dbSchemaVersion === "number" && Number.isSafeInteger(health.dbSchemaVersion)
    && health.dbSchemaVersion >= 0 ? health.dbSchemaVersion : null;
  return {
    status: facts.status as DesktopCrashClientRuntime["status"],
    pid: typeof facts.pid === "number" && Number.isSafeInteger(facts.pid) && facts.pid > 0 ? facts.pid : null,
    requestId: typeof facts.requestId === "string" && REQUEST_ID.test(facts.requestId) ? facts.requestId : null,
    ready: health !== null && clientVersion !== null && dbSchemaVersion !== null,
    clientVersion,
    dbSchemaVersion,
  };
}

/** 同步读取已有身份文件；缺失是首装常态，损坏显式交给宿主记录。 */
function readDeviceId(dataDir: string): { deviceId: string | null; invalid: Error | null } {
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(dataDir, "device-identity.json")))) as { deviceId?: unknown };
    return typeof parsed.deviceId === "string" && UUID.test(parsed.deviceId)
      ? { deviceId: parsed.deviceId, invalid: null }
      : { deviceId: null, invalid: new Error("DESKTOP_CRASH_IDENTITY_INVALID") };
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT"
      ? { deviceId: null, invalid: null } : { deviceId: null, invalid: error instanceof Error ? error : new Error("DESKTOP_CRASH_IDENTITY_INVALID") };
  }
}

/** 只保留公开错误码、请求 ID、阶段和脱敏调用帧；异常消息与扩展属性不进入证据。 */
function safeErrorFacts(value: unknown): { errorCode: string | null; requestId: string | null; phase: string | null; causeCodes: string[];
  stack: string | null } {
  const chain = collectErrors(value);
  const codes = chain.map(errorCodeOf).filter((code): code is string => code !== null);
  const first = chain[0], requestId = first && typeof first === "object" ? (first as { requestId?: unknown }).requestId : undefined;
  const phase = first && typeof first === "object" ? (first as { phase?: unknown }).phase : undefined;
  return {
    errorCode: codes[0] ?? null,
    requestId: typeof requestId === "string" && REQUEST_ID.test(requestId) ? requestId : null,
    phase: typeof phase === "string" && PHASE.test(phase) ? phase : null,
    causeCodes: [...new Set(codes.slice(1))].slice(0, 16),
    stack: safeStack(first),
  };
}

/** 保留调用位置的文件名和行列，移除本机目录及异常消息。 */
function safeStack(value: unknown): string | null {
  if (!(value instanceof Error) || typeof value.stack !== "string") return null;
  const frames = value.stack.split("\n")
    .map(line => line.trimStart())
    .filter(line => line.startsWith("at "))
    .slice(0, DESKTOP_CRASH_STACK_MAX_FRAMES)
    .map(redactStackLocation);
  const stack = frames.join("\n").slice(0, DESKTOP_CRASH_STACK_MAX_LENGTH);
  return stack || null;
}

/** 对 Windows、UNC、POSIX 和 file URL 的调用位置只保留文件名及行列。 */
function redactStackLocation(frame: string): string {
  const match = /(?:file:\/\/|[A-Za-z]:[/\\]|\\\\|\/)/u.exec(frame);
  if (!match) return frame;
  const location = /([^/\\():\s]+:\d+:\d+)(\)?)\s*$/u.exec(frame);
  return frame.slice(0, match.index) + (location ? `<local>/${location[1]}${location[2]}` : "<local>");
}

function collectErrors(value: unknown, depth = 0): unknown[] {
  if (!value || typeof value !== "object" || depth > 3) return [value];
  const error = value as { cause?: unknown; errors?: unknown };
  const nested = Array.isArray(error.errors) ? error.errors : error.cause !== undefined ? [error.cause] : [];
  return [value, ...nested.flatMap(cause => collectErrors(cause, depth + 1))];
}

function errorCodeOf(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const code = (value as { code?: unknown }).code;
  if (typeof code === "string" && ERROR_CODE.test(code)) return code;
  const match = /^([A-Z][A-Z0-9_]{0,63})(?::|$|\s)/u.exec(value instanceof Error ? value.message : "");
  return match?.[1] ?? null;
}

/** 读取最近的结构化错误摘要；桌面壳错误和 Client 运行时错误合并排序。 */
function readRecentErrors(dataDir: string, from: string, until: string): { errors: DesktopCrashRecentError[]; failed: boolean; activity?: CrashActivity } {
  const results = ["desktop-errors.jsonl", "desktop-errors.jsonl.1", "desktop-runtime-errors.jsonl", "desktop-runtime-errors.jsonl.1"]
    .map(name => readRecentErrorFile(path.join(dataDir, "logs", name), from, until));
  const errors = results.flatMap(result => result.errors)
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
  const activity = results.flatMap(result => result.activity ? [result.activity] : []).sort((a, b) => b.at.localeCompare(a.at))[0];
  return { errors: errors.slice(-12), failed: results.some(result => result.failed), activity };
}

/** 只读单个错误日志尾部窗口；失败不阻断崩溃证据，但以固定原因码显式标记。 */
function readRecentErrorFile(filePath: string, from: string, until: string): { errors: DesktopCrashRecentError[]; failed: boolean; activity?: CrashActivity } {
  let fd: number;
  try { fd = fs.openSync(filePath, "r"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { errors: [], failed: false };
    return { errors: [], failed: true };
  }
  let start = 0, buffer = Buffer.alloc(0), previousByte: number | null = null, closeFailed = false;
  try {
    // 打开后按句柄大小读取，避免轮转发生在 stat 与 open 之间时读到零填充窗口。
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { errors: [], failed: true };
    start = Math.max(0, stat.size - RECENT_ERROR_WINDOW_BYTES);
    buffer = Buffer.alloc(stat.size - start);
    for (let read = 0; read < buffer.length;) {
      const bytes = fs.readSync(fd, buffer, read, buffer.length - read, start + read);
      if (bytes <= 0) return { errors: [], failed: true };
      read += bytes;
    }
    // 窗口从行中间开始时按字节丢弃半行，避免 fatal 解码在多字节字符中间失败。
    if (start > 0) {
      const previous = Buffer.alloc(1);
      if (fs.readSync(fd, previous, 0, 1, start - 1) !== 1) return { errors: [], failed: true };
      previousByte = previous[0]!;
    }
  } catch {
    return { errors: [], failed: true };
  } finally {
    try { fs.closeSync(fd); }
    catch { closeFailed = true; }
  }
  if (closeFailed) return { errors: [], failed: true };
  try {
    let offset = 0;
    if (start > 0 && previousByte !== 0x0a) {
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) return { errors: [], failed: false };
      offset = newline + 1;
    }
    const lines = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(offset)).split("\n");
    const errors: DesktopCrashRecentError[] = [];
    let activity: CrashActivity | undefined;
    let corrupt = false;
    for (const line of lines) {
      if (!line) continue;
      try {
        const value = JSON.parse(line) as Record<string, unknown>;
        if (!value || typeof value !== "object" || Array.isArray(value)) { corrupt = true; continue; }
        const at = typeof value.at === "string" && Number.isFinite(Date.parse(value.at)) && new Date(value.at).toISOString() === value.at ? value.at : null;
        if (!at) { corrupt = true; continue; }
        if (at < from || at > until) continue;
        const stage = recordedActivity(value);
        if (stage && (!activity || at >= activity.at)) activity = { at, stage };
        if (value.errorCode == null && value.level !== "error" && value.level !== "fatal" && value.outcome !== "failure") continue;
        const errorCode = typeof value.errorCode === "string" && ERROR_CODE.test(value.errorCode) ? value.errorCode : null;
        if (!errorCode) { corrupt = true; continue; }
        const causeCode = [value.rootCause, ...(Array.isArray(value.causeCodes) ? value.causeCodes.slice(0, 16) : [])]
          .find((code): code is string => typeof code === "string" && ERROR_CODE.test(code) && code !== errorCode);
        errors.push({ at, errorCode,
          requestId: typeof value.requestId === "string" && REQUEST_ID.test(value.requestId) ? value.requestId : null,
          channel: typeof value.channel === "string" && CHANNEL.test(value.channel) ? value.channel : null,
          method: typeof value.method === "string" && METHOD.test(value.method) ? value.method : null,
          ...(causeCode ? { causeCode } : {}),
          ...(typeof value.phase === "string" && PHASE.test(value.phase) ? { phase: value.phase } : {}) });
      } catch { corrupt = true; }
    }
    return { errors, failed: corrupt, activity };
  } catch {
    return { errors: [], failed: true };
  }
}

/** 仅采集已有固定生命周期事件，避免上传日志文字或路径。 */
function recordedActivity(value: Record<string, unknown>): string | undefined {
  if (value.event === "desktop_startup_stage" && typeof value.stage === "string" && Object.hasOwn(STARTUP_STAGES, value.stage)) return STARTUP_STAGES[value.stage];
  if (value.event === "desktop_power" && (value.phase === "suspend" || value.phase === "resume")) return value.phase;
  if (value.event === "desktop_web_navigation" && value.outcome === "finished") return "web-ready";
  return undefined;
}

/** Web 调用栈转为脱敏帧；仅保留 at 帧并移除远端地址中的主机与目录。 */
function toAtFrames(value: string | null): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const frames = value.split("\n").map(line => line.trim())
    .filter(line => line.startsWith("at ") || /^[^\s@]+@\S+:\d+(?::\d+)?$/u.test(line))
    .slice(0, DESKTOP_CRASH_STACK_MAX_FRAMES)
    .map(line => `at ${redactWebFrame(line.startsWith("at ") ? line.replace(/^at\s+/u, "") : line.replace(/^[^\s@]+@/u, ""))}`);
  const stack = frames.join("\n").slice(0, DESKTOP_CRASH_STACK_MAX_LENGTH);
  return stack || null;
}

/** 移除 URL 协议、主机与目录，只保留文件名和调用位置。 */
function redactWebFrame(body: string): string {
  const withoutUrl = body.replace(/(?:https?:)?\/\/[^\s)]+/giu, raw => {
    const clean = raw.replace(/[?#].*$/u, "");
    const name = clean.split("/").pop()?.replace(/[^A-Za-z0-9._:-]/gu, "") ?? "";
    return /^[A-Za-z0-9._-]+(?::\d+(?::\d+)?)?$/u.test(name) ? `<web>/${name}` : "<web>";
  });
  return withoutUrl.replace(/(^|[\s(])(?:\/|[A-Za-z]:[\\/])[^\s)]+/gu, (_match, prefix: string) => `${prefix}<web>`);
}

/** 源码只保留资源文件名，避免上传 URL 查询串与绝对路径。 */
function safeWebSource(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[?#].*$/u, "").trim();
  const name = clean.split(/[/\\]/u).pop() ?? "";
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name) ? name : null;
}

function readWebPosition(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000 ? value : null;
}

/** Electron 退出原因映射；clean-exit 不产生崩溃证据。 */
function mapReason(reason: unknown): DesktopCrashReason | null {
  return reason === "crashed" ? "crashed" : reason === "oom" ? "oom" : reason === "killed" ? "killed"
    : reason === "launch-failed" ? "launch-failed" : reason === "integrity-failure" || reason === "integrity-failed" ? "integrity-failed"
      : reason === "abnormal-exit" ? "abnormal-exit" : reason === "clean-exit" ? null : "unknown";
}

function readExitCode(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= -2_147_483_648 && value <= 2_147_483_647 ? value : null;
}
