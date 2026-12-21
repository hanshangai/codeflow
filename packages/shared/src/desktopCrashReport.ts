import crypto from "node:crypto";
import {
  DESKTOP_CRASH_EVENTS, DESKTOP_CRASH_PROCESS_TYPES, DESKTOP_CRASH_REASONS, DESKTOP_CRASH_STACK_MAX_FRAMES,
  DESKTOP_CRASH_STACK_MAX_LENGTH, DESKTOP_CRASH_TIMELINE_LIMIT, DESKTOP_CRASH_TIMELINE_STAGES,
  type DesktopCrashCleanMarker, type DesktopCrashEvent, type DesktopCrashProcessType, type DesktopCrashReason,
  type DesktopCrashRecentError, type DesktopCrashReport, type DesktopCrashReportAck, type DesktopCrashSessionMarker,
  type DesktopCrashVersions, type DesktopCrashDiagnostics, type DesktopCrashHeartbeat, type DesktopCrashEnvironment,
  type DesktopCrashClientRuntime,
} from "./types/desktopCrashReport.js";

export type {
  DesktopCrashCleanMarker, DesktopCrashEvent, DesktopCrashProcessType, DesktopCrashReason, DesktopCrashRecentError,
  DesktopCrashReport, DesktopCrashReportAck, DesktopCrashSessionMarker, DesktopCrashVersions, DesktopCrashDiagnostics,
  DesktopCrashHeartbeat, DesktopCrashTimelineEntry, DesktopCrashWebError, DesktopCrashEnvironment, DesktopCrashClientRuntime,
} from "./types/desktopCrashReport.js";
export { DESKTOP_CRASH_STACK_MAX_FRAMES, DESKTOP_CRASH_STACK_MAX_LENGTH, DESKTOP_CRASH_TIMELINE_LIMIT };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const PHASE = /^[a-z][a-z0-9-]{0,63}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/;
const CHANNEL = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,255}$/;
const METHOD = /^[A-Za-z][A-Za-z0-9._:+-]{0,127}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/;
const REPORT_KEYS = ["schemaVersion", "kind", "reportId", "deviceId", "sessionId", "sessionStartedAt", "event", "processType",
  "reason", "exitCode", "occurredAt", "detectedAt", "phase", "errorCode", "requestId", "causeCodes", "recentErrors", "versions",
  "platform", "arch", "payloadSha256"];
const OPTIONAL_REPORT_KEYS = ["stack", "lastActivity", "environment", "diagnostics"] as const;
const ENVIRONMENT_KEYS = ["osRelease", "electronVersion", "chromiumVersion", "nodeVersion",
  "totalMemoryBytes", "freeMemoryBytes", "cpuCount"] as const;
const CLIENT_RUNTIME_KEYS = ["status", "pid", "requestId", "ready", "clientVersion", "dbSchemaVersion"] as const;
const RUNTIME_STATUSES = new Set(["starting", "running", "ready", "draining", "stopped", "failed"]);
const VERSION_KEYS = ["shellVersion", "webVersion", "clientVersion", "releaseId", "shellId"];
const RECENT_ERROR_KEYS = ["at", "errorCode", "requestId", "channel", "method"];
const OPTIONAL_RECENT_ERROR_KEYS = ["causeCode", "phase"] as const;
const SESSION_KEYS = ["schemaVersion", "sessionId", "startedAt", "deviceId", "versions", "platform", "arch"];
const CLEAN_KEYS = ["schemaVersion", "sessionId", "cleanAt"];
const events = new Set<string>(DESKTOP_CRASH_EVENTS);
const reasons = new Set<string>(DESKTOP_CRASH_REASONS);
const processTypes = new Set<string>(DESKTOP_CRASH_PROCESS_TYPES);

/** 写入与重读共用同一严格合同，拒绝未知字段、访问器和任意正文。 */
export function assertDesktopCrashReport(value: unknown): asserts value is DesktopCrashReport {
  assertPlainData(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid crash report");
  const record = value as DesktopCrashReport;
  assertExactKeys(value, [...REPORT_KEYS, ...OPTIONAL_REPORT_KEYS.filter(key => Object.hasOwn(value, key))]);
  if (record.schemaVersion !== 1 || record.kind !== "crash") throw new Error("invalid crash report shape");
  assertUuid(record.reportId, "reportId");
  assertUuid(record.sessionId, "sessionId");
  if (record.deviceId !== null) assertUuid(record.deviceId, "deviceId");
  assertTime(record.sessionStartedAt, "sessionStartedAt");
  assertTime(record.occurredAt, "occurredAt");
  assertTime(record.detectedAt, "detectedAt");
  if (Date.parse(record.sessionStartedAt) > Date.parse(record.occurredAt) || Date.parse(record.occurredAt) > Date.parse(record.detectedAt)) {
    throw new Error("invalid crash report chronology");
  }
  if (!events.has(record.event)) throw new Error("invalid crash event");
  if (!processTypes.has(record.processType)) throw new Error("invalid crash process type");
  if (!reasons.has(record.reason)) throw new Error("invalid crash reason");
  assertEventShape(record.event, record.processType, record.reason);
  if (record.exitCode !== null && (!Number.isSafeInteger(record.exitCode) || record.exitCode < -2_147_483_648 || record.exitCode > 2_147_483_647)) {
    throw new Error("invalid exit code");
  }
  if (record.phase !== null && (typeof record.phase !== "string" || !PHASE.test(record.phase))) throw new Error("invalid phase");
  if (record.errorCode !== null && (typeof record.errorCode !== "string" || !ERROR_CODE.test(record.errorCode))) throw new Error("invalid error code");
  if (record.requestId !== null && (typeof record.requestId !== "string" || !REQUEST_ID.test(record.requestId))) throw new Error("invalid request id");
  if (record.stack !== undefined) assertStack(record.stack);
  if (Object.hasOwn(record, "environment")) assertEnvironment(record.environment);
  assertCodeList(record.causeCodes);
  assertRecentErrors(record.recentErrors);
  if (Object.hasOwn(record, "diagnostics")) assertDiagnostics(record);
  else if (record.event === "client_recovery" || record.event === "web_error") throw new Error("missing crash diagnostics evidence");
  if (Object.hasOwn(record, "lastActivity")) {
    const activity = record.lastActivity;
    if (!activity || typeof activity !== "object" || Array.isArray(activity)) throw new Error("invalid last activity");
    assertExactKeys(activity, ["at", "stage"]);
    assertTime(activity.at, "last activity timestamp");
    if (Date.parse(activity.at) < Date.parse(record.sessionStartedAt) || Date.parse(activity.at) > Date.parse(record.detectedAt)
      || typeof activity.stage !== "string" || !PHASE.test(activity.stage)) throw new Error("invalid last activity");
  }
  assertVersions(record.versions);
  assertPlatform(record.platform, record.arch);
  const { payloadSha256, ...payload } = record;
  if (typeof payloadSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(payloadSha256) || digestDesktopCrashReport(payload) !== payloadSha256) {
    throw new Error("invalid crash report digest");
  }
}

/** 摘要覆盖整条脱敏报告；确认必须绑定同一报告、设备与完整内容。 */
export function digestDesktopCrashReport(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function matchesDesktopCrashReportAck(record: Pick<DesktopCrashReport, "reportId" | "deviceId" | "payloadSha256">, ack: unknown): ack is DesktopCrashReportAck {
  if (!ack || typeof ack !== "object") return false;
  const value = ack as DesktopCrashReportAck;
  return value.reportId === record.reportId && value.deviceId === record.deviceId && value.payloadSha256 === record.payloadSha256;
}

/** 会话标记只保存判定异常退出所需的最小事实。 */
export function assertDesktopCrashSessionMarker(value: unknown): asserts value is DesktopCrashSessionMarker {
  assertPlainData(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid crash session marker");
  const marker = value as DesktopCrashSessionMarker;
  assertExactKeys(value, [...SESSION_KEYS, ...(Object.hasOwn(value, "heartbeat") ? ["heartbeat"] : [])]);
  if (marker.schemaVersion !== 1) throw new Error("invalid crash session marker shape");
  assertUuid(marker.sessionId, "sessionId");
  assertTime(marker.startedAt, "startedAt");
  if (Object.hasOwn(marker, "heartbeat")) {
    const heartbeat = marker.heartbeat;
    if (!heartbeat || typeof heartbeat !== "object" || Array.isArray(heartbeat)) throw new Error("invalid crash heartbeat");
    assertExactKeys(heartbeat, ["lastAliveAt", "shellPeakRssBytes", "timeline"]);
    assertObservations(heartbeat, marker.startedAt, heartbeat.lastAliveAt);
  }
  if (marker.deviceId !== null) assertUuid(marker.deviceId, "deviceId");
  assertVersions(marker.versions);
  assertPlatform(marker.platform, marker.arch);
}

export function assertDesktopCrashCleanMarker(value: unknown): asserts value is DesktopCrashCleanMarker {
  assertPlainData(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid crash clean marker");
  const marker = value as DesktopCrashCleanMarker;
  assertExactKeys(value, CLEAN_KEYS);
  if (marker.schemaVersion !== 1) throw new Error("invalid crash clean marker shape");
  assertUuid(marker.sessionId, "sessionId");
  assertTime(marker.cleanAt, "cleanAt");
}

/** 事件、进程和原因必须相互吻合，避免服务端按错误维度统计。 */
function assertEventShape(event: DesktopCrashEvent, processType: DesktopCrashProcessType, reason: DesktopCrashReason): void {
  const allowed = event === "main_uncaught_exception" ? processType === "main" && reason === "exception"
    : event === "main_unhandled_rejection" ? processType === "main" && reason === "rejection"
      : event === "renderer_process_gone" ? processType === "renderer" && reason !== "exception" && reason !== "rejection"
        : event === "child_process_gone" ? (processType === "gpu" || processType === "utility") && reason !== "exception" && reason !== "rejection"
          : event === "client_process_exit" ? processType === "client" && reason !== "exception" && reason !== "rejection"
            : event === "client_recovery" ? processType === "client" && reason === "unknown"
            : event === "renderer_unresponsive" ? processType === "renderer" && reason === "unresponsive"
            : event === "web_error" ? processType === "renderer" && reason === "web-error"
            : event === "abnormal_exit" ? processType === "main" && reason === "abnormal-exit" : false;
  if (!allowed) throw new Error("invalid crash event shape");
}

/** 新字段只接受固定枚举、时间范围与有界数值，禁止自由日志正文。 */
function assertDiagnostics(record: DesktopCrashReport): void {
  const facts = record.diagnostics;
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) throw new Error("invalid crash diagnostics");
  const keys = ["lastAliveAt", "shellPeakRssBytes", "timeline", "clientExit", "clientRecovery", "webError", "clientRuntime"];
  assertExactKeys(facts, keys.filter(key => Object.hasOwn(facts, key)));
  assertObservations(facts, record.sessionStartedAt, record.detectedAt);
  if (Object.hasOwn(facts, "clientRuntime")) assertClientRuntime(facts.clientRuntime);
  if (Object.hasOwn(facts, "clientExit")) {
    const exit = facts.clientExit;
    if (record.event !== "client_process_exit" || !exit || typeof exit !== "object" || Array.isArray(exit)) throw new Error("invalid client exit evidence");
    assertExactKeys(exit, ["signal", "status", "wasReady", "uptimeMs"]);
    if ((exit.signal !== null && (typeof exit.signal !== "string" || !/^SIG[A-Z0-9]{1,12}$/u.test(exit.signal)))
      || !["starting", "running", "ready", "draining", "stopped", "failed"].includes(exit.status)
      || typeof exit.wasReady !== "boolean" || (exit.uptimeMs !== null && !isNonnegativeInteger(exit.uptimeMs))) throw new Error("invalid client exit evidence");
  }
  if (Object.hasOwn(facts, "webError") || record.event === "web_error") {
    const webError = facts.webError;
    if (record.event !== "web_error" || !webError || typeof webError !== "object" || Array.isArray(webError)) throw new Error("invalid web error evidence");
    assertExactKeys(webError, ["kind", "source", "line", "column"]);
    if (!["error", "rejection", "vue"].includes(webError.kind)
      || (webError.source !== null && (typeof webError.source !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u.test(webError.source)))
      || (webError.line !== null && (!isNonnegativeInteger(webError.line) || webError.line > 100_000_000))
      || (webError.column !== null && (!isNonnegativeInteger(webError.column) || webError.column > 100_000_000))) throw new Error("invalid web error evidence");
  }
  if (Object.hasOwn(facts, "clientRecovery") || record.event === "client_recovery") {
    const recovery = facts.clientRecovery;
    if (record.event !== "client_recovery" || !recovery || typeof recovery !== "object" || Array.isArray(recovery)) throw new Error("invalid client recovery evidence");
    assertExactKeys(recovery, ["exitReportId", "outcome", "attempt"]);
    assertUuid(recovery.exitReportId, "exitReportId");
    if (!["ready", "failed", "cancelled"].includes(recovery.outcome) || !isNonnegativeInteger(recovery.attempt)
      || record.requestId === null || recovery.exitReportId === record.reportId) throw new Error("invalid client recovery evidence");
  }
}

/** 运行环境只接受 nullable 版本号、非负整数容量与计数。 */
function assertEnvironment(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid crash environment");
  assertExactKeys(value, ENVIRONMENT_KEYS);
  const env = value as Record<string, unknown>;
  for (const key of ["osRelease", "electronVersion", "chromiumVersion", "nodeVersion"] as const) {
    assertOptional(env[key] as string | null, VERSION, `invalid environment ${key}`);
  }
  for (const key of ["totalMemoryBytes", "freeMemoryBytes", "cpuCount"] as const) {
    if (env[key] !== null && !isNonnegativeInteger(env[key])) throw new Error(`invalid environment ${key}`);
  }
}

/** Client 运行时快照只接受固定状态、进程号与就绪健康字段。 */
function assertClientRuntime(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid client runtime evidence");
  assertExactKeys(value, CLIENT_RUNTIME_KEYS);
  const runtime = value as Record<string, unknown>;
  if (typeof runtime.status !== "string" || !RUNTIME_STATUSES.has(runtime.status)
    || (runtime.pid !== null && (!isNonnegativeInteger(runtime.pid) || runtime.pid === 0))
    || (runtime.requestId !== null && (typeof runtime.requestId !== "string" || !REQUEST_ID.test(runtime.requestId)))
    || typeof runtime.ready !== "boolean"
    || (runtime.clientVersion !== null && (typeof runtime.clientVersion !== "string" || !VERSION.test(runtime.clientVersion)))
    || (runtime.dbSchemaVersion !== null && !isNonnegativeInteger(runtime.dbSchemaVersion))) {
    throw new Error("invalid client runtime evidence");
  }
}

/** 同一校验适用于会话落盘和完整报告，旧记录可省略全部观测。 */
function assertObservations(facts: Partial<DesktopCrashHeartbeat> | DesktopCrashDiagnostics, from: string, until: string): void {
  if (Object.hasOwn(facts, "lastAliveAt")) {
    assertTime(facts.lastAliveAt, "lastAliveAt");
    if (facts.lastAliveAt! < from || facts.lastAliveAt! > until) throw new Error("invalid last alive timestamp");
  }
  if (Object.hasOwn(facts, "shellPeakRssBytes") && !isNonnegativeInteger(facts.shellPeakRssBytes)) throw new Error("invalid peak RSS");
  if (!Object.hasOwn(facts, "timeline")) return;
  const timeline = facts.timeline;
  if (!Array.isArray(timeline) || timeline.length > DESKTOP_CRASH_TIMELINE_LIMIT) throw new Error("invalid crash timeline");
  let previous = from;
  for (const entry of timeline) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("invalid crash timeline entry");
    assertExactKeys(entry, ["at", "stage", ...["durationMs", "requestId"].filter(key => Object.hasOwn(entry, key))]);
    assertTime(entry.at, "timeline timestamp");
    if (entry.at < previous || entry.at > until || !DESKTOP_CRASH_TIMELINE_STAGES.includes(entry.stage)
      || (Object.hasOwn(entry, "durationMs") && !isNonnegativeInteger(entry.durationMs))
      || (Object.hasOwn(entry, "requestId") && (typeof entry.requestId !== "string" || !REQUEST_ID.test(entry.requestId)))) {
      throw new Error("invalid crash timeline entry");
    }
    previous = entry.at;
  }
}

/** 数值观测限于非负的安全整数。 */
function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function assertCodeList(value: unknown): void {
  if (!Array.isArray(value) || value.length > 16 || new Set(value).size !== value.length) throw new Error("invalid cause codes");
  for (const code of value) if (typeof code !== "string" || !ERROR_CODE.test(code)) throw new Error("invalid cause code");
}

/** 堆栈只接受脱敏调用帧；拒绝异常消息、空行、超长内容和 NUL。 */
function assertStack(value: unknown): void {
  if (value === null) return;
  if (typeof value !== "string" || value.length === 0 || value.length > DESKTOP_CRASH_STACK_MAX_LENGTH || value.includes("\0")) {
    throw new Error("invalid crash stack");
  }
  const lines = value.split("\n");
  if (lines.length > DESKTOP_CRASH_STACK_MAX_FRAMES || lines.some(line => !line.startsWith("at "))) {
    throw new Error("invalid crash stack frame");
  }
}

function assertRecentErrors(value: unknown): void {
  if (!Array.isArray(value) || value.length > 20) throw new Error("invalid recent errors");
  for (const item of value as DesktopCrashRecentError[]) {
    assertPlainData(item);
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid recent error");
    assertExactKeys(item, [...RECENT_ERROR_KEYS, ...OPTIONAL_RECENT_ERROR_KEYS.filter(key => Object.hasOwn(item, key))]);
    assertTime(item.at, "recent error timestamp");
    if (typeof item.errorCode !== "string" || !ERROR_CODE.test(item.errorCode)) throw new Error("invalid recent error code");
    assertOptional(item.requestId, REQUEST_ID, "recent error request id");
    assertOptional(item.channel, CHANNEL, "recent error channel");
    assertOptional(item.method, METHOD, "recent error method");
    if (Object.hasOwn(item, "causeCode") && (typeof item.causeCode !== "string" || !ERROR_CODE.test(item.causeCode))) throw new Error("invalid recent error cause");
    if (Object.hasOwn(item, "phase") && (typeof item.phase !== "string" || !PHASE.test(item.phase))) throw new Error("invalid recent error phase");
  }
}

function assertVersions(value: unknown): void {
  assertPlainData(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid versions");
  assertExactKeys(value, VERSION_KEYS);
  for (const key of VERSION_KEYS) assertOptional((value as Record<string, unknown>)[key], VERSION, `invalid ${key}`);
}

function assertPlatform(platform: unknown, arch: unknown): void {
  const platforms = ["win32", "darwin"], arches = ["x64", "arm64"];
  if (platform === null && arch === null) return;
  if (typeof platform !== "string" || !platforms.includes(platform) || typeof arch !== "string" || !arches.includes(arch)) {
    throw new Error("invalid platform facts");
  }
}

function assertOptional(value: unknown, pattern: RegExp, label: string): void {
  if (value === null) return;
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(label);
}

function assertUuid(value: unknown, label: string): void {
  if (typeof value !== "string" || !UUID.test(value)) throw new Error(`invalid ${label}`);
}

function assertTime(value: unknown, label: string): void {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new Error(`invalid ${label}`);
}

function assertExactKeys(value: object, keys: readonly string[]): void {
  const actual = Object.keys(value);
  if (actual.length !== keys.length || actual.some(key => !keys.includes(key))) throw new Error("invalid record keys");
}

/** 只检查数据描述符；隐藏字段、符号、稀疏数组和循环不能触发用户代码。 */
function assertPlainData(value: unknown, depth = 0): void {
  if (!value || typeof value !== "object") return;
  const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
  if (depth > 8 || (array ? prototype !== Array.prototype : ![Object.prototype, null].includes(prototype))) throw new Error("invalid record data");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (array && Reflect.ownKeys(value).length !== value.length + 1) throw new Error("invalid record data");
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = descriptors[key as keyof typeof descriptors];
    if (typeof key !== "string" || !("value" in descriptor) || (!descriptor.enumerable && !(array && key === "length"))) throw new Error("invalid record data");
    assertPlainData(descriptor.value, depth + 1);
  }
}
