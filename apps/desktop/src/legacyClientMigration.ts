import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { DesktopMigrationAccount, DesktopMigrationProgress, DesktopMigrationState } from "@codeflowai/shared";
import { signDevicePayload, type DeviceIdentity } from "./deviceIdentity.js";
import { createDesktopUpdateTransport } from "./updateTransport.js";
import { appendDesktopDiagnosticRecord } from "./desktopDiagnosticLog.js";

type AccountSource = { sourceClientId: string; apiKey: string; serverWs: string };
export type LegacyMigrationRequest = {
  action: "discover" | "migrate" | "defer"; dataDir: string; targetClientId: string; targetDeviceId: string;
  candidateId?: string; migrationId?: string; requestId?: string;
};
export type LegacyMigrationResult = {
  candidateId: string | null; workspaceCount: number; migrationId?: string;
  completed?: boolean; resume?: boolean; canDefer?: boolean; deferred?: boolean;
  deferredJournalHash?: string;
  canBindDeferredJournal?: true;
  targetInUse?: { reason: string; table?: string; workspaceCount?: number };
  accountSource?: AccountSource;
};
type Progress = {
  stage: string; completed: number; total: number | null; workspaceCount?: number;
  phase?: string; table?: string; workspaceIndex?: number; threadIndex?: number; threadCount?: number;
  processed?: number; elapsedMs?: number;
  candidateIndex?: number; candidateCount?: number; candidateRef?: string; candidateState?: "business" | "initialization" | "unverified";
  accountMatch?: boolean; clientIdMatch?: boolean; reason?: string;
  stageElapsedMs?: number; previousStage?: string; previousStageElapsedMs?: number;
};
export type LegacyMigrationExecutor = (request: LegacyMigrationRequest, progress: (value: Progress) => void) => Promise<LegacyMigrationResult>;
type MigrationReminderPreference = { deviceId: string; deferredJournalHash: string | null };
type AccountRecord = { schemaVersion: 1; targetClientId: string; migrationId: string | null; nonce: string; cancelled: boolean; delivered: boolean;
  reminderPreference?: MigrationReminderPreference };
export type LegacyClientMigration = ReturnType<typeof createLegacyClientMigration>;

/** 旧整组包沿原启动等待整组升级；有迁移记录时禁止用缺能力的旧包绕过屏障。 */
export function resolveLegacyClientMigrationWorker(releaseDir: string, dataDir: string): string | null {
  const entry = path.join(releaseDir, "client", "dist", "legacyClientMigrationWorker.cjs");
  let stat: fs.Stats;
  try { stat = fs.lstatSync(entry); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (fs.existsSync(path.join(dataDir, "legacy-client-migration-journal.json"))) throw new Error("MIGRATION_RELEASE_UNSUPPORTED");
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("MIGRATION_WORKER_ENTRY_INVALID");
  return entry;
}

/** 正常 Client 启动前的唯一迁移 owner；Worker 与认证失败各自保留显式状态。 */
export function createLegacyClientMigration(input: {
  dataDir: string; workerEntry: string; identity: DeviceIdentity;
  execute?: LegacyMigrationExecutor;
  restoreAccount?: (source: AccountSource, record: AccountRecord) => Promise<DesktopMigrationAccount>;
}) {
  const accountPath = path.join(input.dataDir, "legacy-client-migration-account.json");
  let record = readAccountRecord(accountPath, input.dataDir);
  let state: DesktopMigrationState = { status: "checking", migrationId: record.migrationId, candidateId: null, workspaceCount: 0,
    stage: "discover", completed: 0, total: null, errorCode: null, message: null,
    account: { status: record.cancelled ? "cancelled" : "not_requested", errorCode: null, message: null } };
  let child: ChildProcess | null = null;
  let stopped = false;
  let flight: Promise<void> | undefined;
  let accountFlight: Promise<void> | undefined;
  let source: AccountSource | undefined;
  let lastProgressKey: string | undefined;
  let journalCanDefer = false, canBindDeferredJournal = false, journalSeen = false, dataDeferred = false;
  let completedJournalSkipped = false;
  let account: DesktopMigrationAccount | null = null;
  let generation = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let discovered!: () => void;
  const discovery = new Promise<void>(resolve => { discovered = resolve; });
  const listeners = new Set<(state: DesktopMigrationState) => void>();
  let prepared: Promise<void> | undefined;
  const migrationRequestId = crypto.randomUUID();

  /** 磁盘记录存在不代表已发布；有journal时仅采用Worker核实的资格，执行时仍须复验。 */
  const journalPath = path.join(input.dataDir, "legacy-client-migration-journal.json");
  const hasJournal = (): boolean => !!fs.lstatSync(journalPath, { throwIfNoEntry: false });
  /** 偏好只授权跳过已确认的磁盘状态；新增或变更的迁移日志仍交 Worker 核验。 */
  const remindersSuppressed = (): boolean => {
    const preference = record.reminderPreference;
    if (preference?.deviceId !== input.identity.deviceId || record.migrationId) return false;
    if (!hasJournal()) return preference.deferredJournalHash === null;
    if (preference.deferredJournalHash === null) return false;
    const raw = readMigrationJournalBytes(journalPath);
    return raw !== null && crypto.createHash("sha256").update(raw).digest("hex") === preference.deferredJournalHash;
  };
  const canDefer = (journal?: boolean): boolean => !stopped
    && (state.status === "available" || state.status === "failed")
    && ((journal ?? hasJournal()) ? journalCanDefer : !journalSeen);
  /** 状态只广播脱敏副本，不共享宿主可变对象。 */
  const snapshot = (): DesktopMigrationState => {
    const allowed = canDefer();
    return structuredClone({ ...state, canDefer: allowed, canSuppressReminder: allowed && (!hasJournal() || canBindDeferredJournal),
      remindersSuppressed: record.reminderPreference?.deviceId === input.identity.deviceId });
  };
  const publish = (): void => { for (const listener of listeners) listener(snapshot()); };
  /** 只持久保存重试身份和用户选择，不保存 Key、session 或账号正文。 */
  const save = (): void => {
    if (!record.migrationId) record.targetClientId = readTargetClientId(input.dataDir) ?? record.targetClientId;
    writeAccountRecord(accountPath, record);
  };
  /** 在拥有迁移上下文的边界写一次错误；根因先移除所有内存凭据。 */
  const log = (error: unknown, code: string, stage: string): void => {
    const redact = (text: string) => [source?.apiKey, account?.session.sessionToken].reduce<string>((value, secret) => secret ? value.split(secret).join("[REDACTED]") : value, text);
    const logDir = path.join(input.dataDir, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const context = migrationErrorDetails(error);
    appendDesktopDiagnosticRecord(path.join(logDir, "legacy-client-migration.jsonl"), "error", { time: new Date().toISOString(),
      errorCode: code, requestId: stage === "account" && typeof context.requestId === "string" ? context.requestId : migrationRequestId,
      migrationRequestId, migrationId: record.migrationId,
      sourceClientId: source?.sourceClientId ?? null, targetClientId: record.targetClientId, stage: context.stage ?? stage,
      context,
      ...(context.rootCauseCode ? { rootCauseCode: context.rootCauseCode } : {}),
      rootCause: redact(error instanceof Error ? error.message : String(error)).slice(0, 1000) });
  };
  /** 不适用只记录一次判别事实；日志写入失败降级到 stderr，不阻断正常启动。 */
  const logTargetInUse = (evidence: NonNullable<LegacyMigrationResult["targetInUse"]>): void => {
    try {
      const logDir = path.join(input.dataDir, "logs");
      fs.mkdirSync(logDir, { recursive: true });
      appendDesktopDiagnosticRecord(path.join(logDir, "legacy-client-migration.jsonl"), "info", {
        time: new Date().toISOString(), errorCode: "TARGET_IN_USE", requestId: migrationRequestId,
        migrationId: null, sourceClientId: null, targetClientId: record.targetClientId, stage: "discover",
        targetInUse: { reason: evidence.reason, ...(evidence.table ? { table: evidence.table } : {}),
          ...(evidence.workspaceCount === undefined ? {} : { workspaceCount: evidence.workspaceCount }) },
        event: { category: "desktop", action: "legacy_client_migration", outcome: "not_applicable" },
      });
    } catch (error) {
      process.stderr.write(`${JSON.stringify({ errorCode: "TARGET_IN_USE_LOG_WRITE_FAILED",
        rootCause: { type: error instanceof Error ? error.name : typeof error } })}\n`);
    }
  };
  /** 目标已使用统一收口：清理失效编号、记录一次、放行启动；记录写入失败只记录不阻断。 */
  const settleTargetInUse = (evidence: NonNullable<LegacyMigrationResult["targetInUse"]>): void => {
    logTargetInUse(evidence);
    if (record.migrationId) {
      const next = { ...record, migrationId: null };
      try { writeAccountRecord(accountPath, next); }
      catch (error) {
        process.stderr.write(`${JSON.stringify({ errorCode: "TARGET_IN_USE_ACCOUNT_RECORD_WRITE_FAILED",
          rootCause: { type: error instanceof Error ? error.name : typeof error } })}\n`);
      }
      record = next;
    }
    state = { ...state, status: "running", stage: "runtime_starting", migrationId: null, candidateId: null,
      workspaceCount: 0, completed: 0, total: null, errorCode: "TARGET_IN_USE",
      message: "检测到新桌面已有使用数据，旧 Client 数据迁移不适用；新桌面将继续启动。" };
    publish(); release();
  };
  /** Worker 状态来自计数，任何无效计数均拒绝，不能制造完成百分比。 */
  const progress = (value: Progress): void => {
    if (typeof value.stage !== "string" || !Number.isSafeInteger(value.completed) || value.completed < 0
      || value.total !== null && (!Number.isSafeInteger(value.total) || value.total < value.completed)) throw new Error("MIGRATION_PROGRESS_INVALID");
    const diagnosticsOnly = value.phase === "source_candidate" || value.phase === "worker_completed";
    if (!diagnosticsOnly) state = { ...state, stage: value.stage, completed: value.completed, total: value.total,
      ...(value.workspaceCount === undefined ? {} : { workspaceCount: value.workspaceCount }),
      ...(value.phase ? { progress: migrationProgress(value) } : { progress: undefined }) };
    if (value.phase || value.previousStage) {
      const detail = migrationProgress(value);
      const { elapsedMs: _elapsedMs, stageElapsedMs: _stageElapsedMs, previousStageElapsedMs: _previousStageElapsedMs, ...position } = migrationDiagnosticFields(value);
      const progressKey = JSON.stringify([value.stage, value.completed, value.total, position]);
      if (progressKey !== lastProgressKey) {
        const logDir = path.join(input.dataDir, "logs");
        fs.mkdirSync(logDir, { recursive: true });
        appendDesktopDiagnosticRecord(path.join(logDir, "legacy-client-migration.jsonl"), "info", {
          time: new Date().toISOString(), requestId: migrationRequestId, migrationId: record.migrationId,
          sourceClientId: source?.sourceClientId ?? null, targetClientId: record.targetClientId, stage: value.stage,
          completed: value.completed, total: value.total, ...detail, ...migrationDiagnosticFields(value),
          ...(typeof value.accountMatch === "boolean" ? { accountMatch: value.accountMatch } : {}),
          ...(typeof value.clientIdMatch === "boolean" ? { clientIdMatch: value.clientIdMatch } : {}),
          event: { category: "desktop", action: "legacy_client_migration", outcome: "progress" },
        });
        lastProgressKey = progressKey;
      }
    } else lastProgressKey = undefined;
    if (!diagnosticsOnly) publish();
  };
  /** 固定入口只执行一个命令；最终结果必须同时等到子进程正常退出才可信。 */
  const executeWorker: LegacyMigrationExecutor = (request, onProgress) => new Promise((resolve, reject) => {
    if (child || stopped) { reject(new Error(stopped ? "MIGRATION_STOPPED" : "MIGRATION_WORKER_BUSY")); return; }
    const worker = spawn(process.execPath, [input.workerEntry], { cwd: path.dirname(input.workerEntry),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "inherit", "inherit", "ipc"], windowsHide: true });
    child = worker;
    let result: LegacyMigrationResult | undefined;
    let failure: unknown;
    worker.on("message", (message: unknown) => {
      try {
        if (!message || typeof message !== "object") throw new Error("MIGRATION_WORKER_PROTOCOL_INVALID");
        const value = message as { type?: unknown; progress?: Progress; result?: LegacyMigrationResult;
          error?: { code: string; message: string; context?: unknown } };
        if (value.type === "progress" && value.progress) onProgress(value.progress);
        else if (value.type === "result" && value.result && !result) result = value.result;
        else if (value.type === "error" && value.error) failure = Object.assign(new Error(value.error.message), {
          code: value.error.code, context: migrationDiagnosticFields(value.error.context),
        });
        else throw new Error("MIGRATION_WORKER_PROTOCOL_INVALID");
      } catch (error) { failure = error; worker.kill(); }
    });
    worker.on("error", error => { failure = error; });
    worker.once("close", (code, signal) => {
      child = null;
      if (failure) reject(failure);
      else if (stopped || code !== 0 || signal || !result) reject(Object.assign(new Error(stopped ? "MIGRATION_STOPPED" : "MIGRATION_WORKER_EXITED"), { code: "MIGRATION_WORKER_EXITED" }));
      else resolve(result);
    });
    worker.send(request, error => { if (error) { failure = error; worker.kill(); } });
  });
  /** 同一次启动中的发现和迁移使用同一请求编号。 */
  const execute: LegacyMigrationExecutor = (request, onProgress) =>
    (input.execute ?? executeWorker)({ ...request, requestId: migrationRequestId }, onProgress);
  /** 网络只恢复账号，失败按已确认规则开放已完成的本地数据并保留单独重试。 */
  const restore = async (): Promise<void> => {
    if (record.cancelled) throw new Error("MIGRATION_ACCOUNT_CANCELLED");
    if (!source) throw new Error("MIGRATION_ACCOUNT_SOURCE_MISSING");
    const owner = generation;
    account = null;
    state = { ...state, account: { status: "restoring", errorCode: null, message: null } }; publish();
    try {
      const restored = await (input.restoreAccount ?? ((from, pending) => restoreMigrationAccount(input, from, pending)))(source, record);
      if (owner !== generation || record.cancelled || stopped) return;
      account = restored;
      state = { ...state, account: { status: "restored", errorCode: null, message: null } };
    } catch (error) {
      const code = errorCode(error, "MIGRATION_ACCOUNT_RESTORE_FAILED");
      log(error, code, "account");
      if (owner !== generation || record.cancelled || stopped) return;
      state = { ...state, account: { status: "failed", errorCode: code, message: "本地数据迁移完成，账号未登录。可重试恢复或重新登录。" } };
    }
    publish();
  };
  const owner = {
    /** 有候选时等待明确选择，所有放行路径共用停止检查。 */
    prepare(): Promise<void> {
      prepared ??= (async () => {
        try {
          if (stopped) return;
          if (hasCompletedMigrationJournal(input.dataDir, record.targetClientId, input.identity.deviceId, record.migrationId)) {
            completedJournalSkipped = true;
            state = { ...state, status: "running", stage: "runtime_starting" };
            publish();
            release();
            return;
          }
          if (remindersSuppressed()) {
            dataDeferred = true;
            state = { ...state, status: "running", stage: "runtime_starting" };
            publish();
            release();
            return;
          }
          const result = await execute({ action: "discover", dataDir: input.dataDir, targetClientId: record.targetClientId, targetDeviceId: input.identity.deviceId }, progress);
          assertMigrationResult(result);
          dataDeferred = result.deferred === true;
          journalCanDefer = result.canDefer === true;
          canBindDeferredJournal = result.canBindDeferredJournal === true;
          journalSeen = result.resume === true || dataDeferred;
          source = result.accountSource;
          state = { ...state, candidateId: result.candidateId, workspaceCount: result.workspaceCount };
          if (result.migrationId && record.migrationId && result.migrationId !== record.migrationId) throw new Error("MIGRATION_ID_CONFLICT");
          if (dataDeferred && record.migrationId) {
            const next = { ...record, migrationId: null, targetClientId: readTargetClientId(input.dataDir) ?? record.targetClientId };
            writeAccountRecord(accountPath, next); record = next;
            state = { ...state, migrationId: null };
          }
          if (result.migrationId && !record.migrationId && !dataDeferred) {
            record = { ...record, migrationId: result.migrationId }; save();
            state = { ...state, migrationId: record.migrationId };
          }
          if (result.completed || dataDeferred) { state = { ...state, status: "running", stage: "runtime_starting" }; release(); }
          else if (result.resume) {
            state = { ...state, status: "available" };
            await owner.start(result.candidateId!);
          } else if (result.targetInUse) {
            settleTargetInUse(result.targetInUse);
          } else if (!result.candidateId) { state = { ...state, status: "running", stage: "runtime_starting" }; release(); }
          else state = { ...state, status: "available" };
          publish();
        } catch (error) {
          const code = errorCode(error, "MIGRATION_DISCOVERY_FAILED");
          log(error, code, "discover");
          state = { ...state, status: "failed", errorCode: code };
          if (code === "SOURCE_ACCOUNT_UNRESOLVED" && !record.migrationId && state.stage === "discover" && !state.candidateId && canDefer()) {
            state = { ...state, status: "running", stage: "runtime_starting", candidateId: null, workspaceCount: 0,
              completed: 0, total: null, errorCode: code,
              message: "旧 Client 所属 Server 暂不可用，旧数据已保留；未迁移旧数据，新桌面将继续启动。" };
            publish(); release(); return;
          }
          const errorDetails = migrationErrorDetails(error);
          state = { ...state, status: "failed", errorCode: code, errorDetails,
            message: migrationFailureMessage(code, state.stage, errorDetails) };
          publish();
        } finally { discovered(); }
        await gate;
      })().then(() => {
        if (stopped) throw Object.assign(new Error("MIGRATION_STOPPED"), { code: "MIGRATION_STOPPED" });
      });
      return prepared;
    },
    /** 测试及启动协调只等待发现事实，不代表迁移门禁已放行。 */
    whenDiscovered(): Promise<void> { return discovery; },
    snapshot,
    subscribe(listener: (value: DesktopMigrationState) => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /** 候选标识由本次发现生成；重复点击共用同一在途任务。 */
    start(candidateId: string): Promise<void> {
      if (candidateId !== state.candidateId || !candidateId) return Promise.reject(new Error("MIGRATION_CANDIDATE_CHANGED"));
      if (flight) return flight;
      if (!["available", "failed"].includes(state.status) || stopped) return Promise.reject(new Error("MIGRATION_DECISION_INVALID"));
      journalCanDefer = false;
      canBindDeferredJournal = false;
      state = { ...state, status: "running", stage: "quiesce", errorCode: null, message: null, errorDetails: null }; publish();
      flight = (async () => {
        try {
          record = { ...record, migrationId: record.migrationId ?? crypto.randomUUID() }; save();
          state = { ...state, migrationId: record.migrationId };
          const result = await execute({ action: "migrate", dataDir: input.dataDir, candidateId, migrationId: record.migrationId!,
            targetClientId: record.targetClientId, targetDeviceId: input.identity.deviceId }, progress);
          assertMigrationResult(result);
          if (result.completed !== true) throw new Error("MIGRATION_COMMIT_NOT_CONFIRMED");
          if (result.migrationId !== record.migrationId) throw new Error("MIGRATION_ID_CONFLICT");
          source = result.accountSource;
          state = { ...state, stage: "runtime_starting" }; publish(); release();
        } catch (error) {
          const code = errorCode(error, "MIGRATION_DATA_FAILED");
          // 发现后目标才被使用：与正常判定一致放行，不再要求用户手动暂缓。
          if (code === "TARGET_IN_USE") {
            const context = (error as { context?: Record<string, unknown> | null }).context;
            const workspaceCount = context?.workspaceCount;
            settleTargetInUse({
              reason: typeof context?.reason === "string" ? context.reason : "target_in_use",
              ...(typeof context?.table === "string" ? { table: context.table } : {}),
              ...(Number.isSafeInteger(workspaceCount) ? { workspaceCount: workspaceCount as number } : {}),
            });
            return;
          }
          const errorDetails = migrationErrorDetails(error);
          log(error, code, state.stage);
          let failure = error;
          let secondaryErrorCode: string | undefined;
          let secondaryErrorDetails: Record<string, string | number> | undefined;
          try {
            if (!stopped && hasJournal()) {
              journalSeen = true;
              const result = await execute({ action: "discover", dataDir: input.dataDir, migrationId: record.migrationId!,
                targetClientId: record.targetClientId, targetDeviceId: input.identity.deviceId }, () => {});
              assertMigrationResult(result);
              if (result.migrationId !== record.migrationId) throw new Error("MIGRATION_ID_CONFLICT");
              journalCanDefer = result.canDefer === true && result.resume === true;
              canBindDeferredJournal = result.canBindDeferredJournal === true;
            }
          } catch (checkError) {
            const checkCode = errorCode(checkError, "MIGRATION_DEFER_CHECK_FAILED");
            secondaryErrorCode = checkCode;
            secondaryErrorDetails = migrationErrorDetails(checkError);
            log(checkError, checkCode, "defer_check");
            failure = Object.assign(new AggregateError([error, checkError], "MIGRATION_DEFER_CHECK_FAILED", { cause: error }), { code: "MIGRATION_DEFER_CHECK_FAILED" });
          }
          const failureCode = errorCode(failure, "MIGRATION_DATA_FAILED");
          const finalDetails = failure === error ? errorDetails : { ...errorDetails, primaryErrorCode: code,
            secondaryErrorCode: secondaryErrorCode ?? "MIGRATION_DEFER_CHECK_FAILED", ...Object.fromEntries(
              Object.entries(secondaryErrorDetails ?? {}).map(([key, value]) => [`secondary_${key}`, value])) };
          // 没有续迁日志时，已失效的候选必须重新发现，旧编号不能用来重试。
          const rediscover = !journalSeen && ["MIGRATION_CANDIDATE_CHANGED", "SOURCE_ACCOUNT_AMBIGUOUS", "SOURCE_IDENTITY_CHANGED"].includes(failureCode);
          const phase = typeof finalDetails.stage === "string" ? finalDetails.stage : state.stage;
          const message = migrationFailureMessage(failureCode, phase, finalDetails);
          state = { ...state, status: "failed", errorCode: failureCode,
            ...(rediscover ? { candidateId: null } : {}), errorDetails: finalDetails,
            message: rediscover ? `${message}请重新打开桌面检查迁移来源。` : message }; publish();
          throw failure;
        } finally { flight = undefined; }
      })();
      return flight;
    },
    /** 有日志先由 Worker 安全暂缓，再将用户选择随原迁移记录原子保存。 */
    async defer(suppressReminder = false): Promise<void> {
      const journal = hasJournal();
      if (!canDefer(journal) || suppressReminder && journal && !canBindDeferredJournal) throw new Error("MIGRATION_DECISION_INVALID");
      let deferredJournalHash: string | null = null;
      if (journal || suppressReminder) {
        let safeToDefer = !journal;
        state = { ...state, status: "running", stage: "defer", errorCode: null, message: null, errorDetails: null }; publish();
        try {
          if (journal) {
            const result = await execute({ action: "defer", dataDir: input.dataDir, migrationId: record.migrationId!,
              targetClientId: record.targetClientId, targetDeviceId: input.identity.deviceId }, () => {});
            assertMigrationResult(result);
            if (!result.deferred || result.migrationId !== record.migrationId) throw new Error("MIGRATION_DEFER_NOT_CONFIRMED");
            safeToDefer = true;
            if (suppressReminder) {
              const raw = readMigrationJournalBytes(journalPath);
              if (!result.deferredJournalHash || !raw || crypto.createHash("sha256").update(raw).digest("hex") !== result.deferredJournalHash) {
                throw new Error("MIGRATION_DEFER_NOT_CONFIRMED");
              }
              deferredJournalHash = result.deferredJournalHash;
            }
          } else if (hasJournal()) throw new Error("MIGRATION_DEFER_NOT_CONFIRMED");
          if (stopped) throw new Error("MIGRATION_STOPPED");
          const next = { ...record, migrationId: null, ...(suppressReminder
            ? { reminderPreference: { deviceId: input.identity.deviceId, deferredJournalHash } } : {}) };
          writeAccountRecord(accountPath, next); record = next;
          dataDeferred = journal || suppressReminder;
        } catch (error) {
          if (journal) journalCanDefer = suppressReminder && safeToDefer;
          const code = errorCode(error, "MIGRATION_DEFER_FAILED"), errorDetails = migrationErrorDetails(error);
          log(error, code, "defer");
          state = { ...state, status: "failed", errorCode: code, errorDetails,
            message: migrationFailureMessage(code, "defer", errorDetails) }; publish();
          throw error;
        }
      } else if (record.migrationId) {
        const next = { ...record, migrationId: null };
        writeAccountRecord(accountPath, next);
        record = next;
      }
      generation++; source = undefined; account = null;
      state = { ...state, status: "running", stage: "runtime_starting", migrationId: null, candidateId: null, workspaceCount: 0,
        completed: 0, total: null, errorCode: null, message: null }; publish(); release();
    },
    /** 只恢复后续启动检查；本次运行不探测或导入旧数据。 */
    enableMigrationReminder(): void {
      if (state.status !== "ready" || stopped) throw new Error("MIGRATION_NOT_READY");
      if (record.reminderPreference?.deviceId !== input.identity.deviceId) return;
      const next = { ...record };
      delete next.reminderPreference;
      try { writeAccountRecord(accountPath, next); }
      catch (error) { log(error, "MIGRATION_REMINDER_ENABLE_FAILED", "reminder_enable"); throw error; }
      record = next;
      publish();
    },
    /** 正常 Client ready 后才开放页面；账号恢复有独立失败态及有限网络预算。 */
    async runtimeReady(): Promise<void> {
      if (!dataDeferred && !completedJournalSkipped && record.migrationId && !source && !record.cancelled && !record.delivered) {
        state = { ...state, account: { status: "failed", errorCode: "MIGRATION_ACCOUNT_SOURCE_MISSING",
          message: "本地数据迁移完成，旧登录凭据不可用，请重新登录。" } };
        log(new Error("MIGRATION_ACCOUNT_SOURCE_MISSING"), "MIGRATION_ACCOUNT_SOURCE_MISSING", "account");
      }
      if (!dataDeferred && source && !record.cancelled && !record.delivered) { accountFlight = restore(); try { await accountFlight; } finally { accountFlight = undefined; } }
      if (stopped) throw Object.assign(new Error("MIGRATION_STOPPED"), { code: "MIGRATION_STOPPED" });
      state = { ...state, status: "ready", stage: "completed", completed: state.total ?? state.completed }; publish();
    },
    /** 有效待交付结果只重交付；过期或缺失时才重新兑换，不再执行数据导入。 */
    async retryAccount(): Promise<void> {
      if (dataDeferred) throw new Error("MIGRATION_DATA_DEFERRED");
      if (record.cancelled) throw new Error("MIGRATION_ACCOUNT_CANCELLED");
      if (state.status !== "ready") throw new Error("MIGRATION_NOT_READY");
      if (account && account.session.sessionExpiresAt > Date.now() + 5_000) return;
      accountFlight ??= (async () => {
        if (!source) {
          const result = await execute({ action: "discover", dataDir: input.dataDir, targetClientId: record.targetClientId, targetDeviceId: input.identity.deviceId }, () => {});
          assertMigrationResult(result);
          if (!result.completed || result.migrationId !== record.migrationId) throw new Error("MIGRATION_COMMIT_NOT_CONFIRMED");
          source = result.accountSource;
        }
        await restore();
      })();
      try { await accountFlight; } finally { accountFlight = undefined; }
    },
    /** 交付有效内存副本，持久化确认前保留同一结果；过期必须显式重试恢复。 */
    async takeAccount(): Promise<DesktopMigrationAccount | null> {
      if (account && account.session.sessionExpiresAt <= Date.now() + 5_000) throw new Error("MIGRATION_ACCOUNT_EXPIRED");
      return structuredClone(account);
    },
    /** 仅在现有store已保存真实session后确认，重开不再次兑换或覆盖账号。 */
    async acknowledgeAccount(): Promise<void> {
      if (!account || record.cancelled) throw new Error("MIGRATION_ACCOUNT_NOT_PENDING");
      if (account.session.sessionExpiresAt <= Date.now() + 5_000) throw new Error("MIGRATION_ACCOUNT_EXPIRED");
      record = { ...record, delivered: true }; save(); account = null;
    },
    /** 用户登出或改用其他账号时永久终止该来源恢复，包括迟到的网络结果。 */
    async cancelAccount(): Promise<void> {
      generation++; record = { ...record, cancelled: true }; save(); account = null;
      state = { ...state, account: { status: "cancelled", errorCode: null, message: null } }; publish();
    },
    /** 停止失败仍释放启动门禁并上抛；Worker 归属保留到关闭，允许原退出入口重试。 */
    async stop(): Promise<void> {
      stopped = true; generation++;
      try {
        const worker = child;
        if (worker) {
          const closed = new Promise<void>(resolve => worker.once("close", () => resolve()));
          if (!worker.kill()) throw new Error("MIGRATION_WORKER_STOP_FAILED");
          await closed;
        }
      } finally { release(); }
    },
  };
  return owner;
}

/** 卸载在原账号记录持久取消自动恢复；没有迁移事实时不创建记录。 */
export function cancelLegacyMigrationAccountForUninstall(dataDir: string): void {
  const file = path.join(dataDir, "legacy-client-migration-account.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat && !fs.lstatSync(path.join(dataDir, "legacy-client-migration-journal.json"), { throwIfNoEntry: false })) return;
  const directory = fs.lstatSync(dataDir);
  if (!directory.isDirectory() || directory.isSymbolicLink() || path.relative(fs.realpathSync.native(dataDir), path.resolve(dataDir)) !== "") throw new Error("MIGRATION_ACCOUNT_PATH_INVALID");
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw new Error("MIGRATION_ACCOUNT_PATH_INVALID");
  writeAccountRecord(file, { ...readAccountRecord(file, dataDir), cancelled: true });
}

/** 共用同目录原子写；失败回收本次临时文件，保留写入及清理的全部错误。 */
function writeAccountRecord(file: string, record: AccountRecord): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`, fd = fs.openSync(temporary, "wx", 0o600);
  let failure: unknown;
  try {
    try { fs.writeFileSync(fd, JSON.stringify(record), "utf8"); fs.fsyncSync(fd); }
    catch (error) { failure = error; throw error; }
    finally {
      try { fs.closeSync(fd); }
      catch (error) { throw failure === undefined ? error : new AggregateError([failure, error], "MIGRATION_ACCOUNT_CLOSE_FAILED", { cause: failure }); }
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    try { if (fs.lstatSync(temporary, { throwIfNoEntry: false })) fs.unlinkSync(temporary); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "MIGRATION_ACCOUNT_CLEANUP_FAILED", { cause: error }); }
    throw error;
  }
}

/** 严格恢复本安装的重试身份；错误记录不能被重建空值掩盖。 */
function readAccountRecord(file: string, dataDir: string): AccountRecord {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    return { schemaVersion: 1, targetClientId: readTargetClientId(dataDir) ?? `local_${crypto.randomUUID()}`, migrationId: null,
      nonce: crypto.randomUUID(), cancelled: false, delivered: false };
  }
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as AccountRecord;
  const preference = record.reminderPreference;
  if (record.schemaVersion !== 1 || typeof record.targetClientId !== "string" || !record.targetClientId.trim()
    || record.migrationId !== null && !/^[0-9a-f-]{36}$/u.test(record.migrationId)
    || !/^[0-9a-f-]{36}$/u.test(record.nonce) || typeof record.cancelled !== "boolean" || typeof record.delivered !== "boolean"
    || preference !== undefined && (!preference || typeof preference.deviceId !== "string" || !/^[0-9a-f-]{36}$/iu.test(preference.deviceId)
      || preference.deferredJournalHash !== null && (typeof preference.deferredJournalHash !== "string" || !/^[0-9a-f]{64}$/u.test(preference.deferredJournalHash)))) {
    throw new Error("MIGRATION_ACCOUNT_RECORD_INVALID");
  }
  return record.migrationId ? record : { ...record, targetClientId: readTargetClientId(dataDir) ?? record.targetClientId };
}

/** 固定文件读取用于核对已确认的日志，不把旁路文件当作迁移证据。 */
function readMigrationJournalBytes(file: string): Buffer | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("MIGRATION_JOURNAL_INVALID");
  return fs.readFileSync(file);
}

/** 完成日志须匹配当前配置和目标文件，快速判定不打开数据库。 */
function hasCompletedMigrationJournal(dataDir: string, targetClientId: string, deviceId: string, migrationId: string | null): boolean {
  const bytes = readMigrationJournalBytes(path.join(dataDir, "legacy-client-migration-journal.json"));
  if (!bytes) return false;
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch (error) { if (error instanceof SyntaxError) return false; throw error; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const journal = value as Record<string, unknown>;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
  if ((journal.schemaVersion !== 1 && journal.schemaVersion !== 3)
    || journal.stage !== "completed" || journal.completed !== true
    || (journal.deferred !== undefined && journal.deferred !== false)
    || journal.targetClientId !== targetClientId || journal.targetDeviceId !== deviceId
    || typeof journal.migrationId !== "string" || !uuid.test(journal.migrationId)
    || (migrationId !== null && journal.migrationId !== migrationId)
    || journal.snapshotsReady !== true || journal.converted !== true
    || typeof journal.snapshotGeneration !== "string" || !uuid.test(journal.snapshotGeneration)
    || !Array.isArray(journal.snapshotHashes) || journal.snapshotHashes.length === 0
    || !journal.source || typeof journal.source !== "object"
    || !("workspaces" in journal.source) || !Array.isArray(journal.source.workspaces)
    || !Array.isArray(journal.files)) return false;

  const published = new Set<string>();
  for (const file of journal.files) {
    if (!file || typeof file.target !== "string" || !path.isAbsolute(file.target) || file.published !== true) return false;
    published.add(path.relative(dataDir, file.target));
  }
  const targetsPresent = ["config.json", "codeflowai.db.meta.json", "codeflowai.db"].every(name => {
    if (!published.has(name)) return false;
    const file = fs.lstatSync(path.join(dataDir, name), { throwIfNoEntry: false });
    return file?.isFile() && file.nlink === 1 && file.size > 0;
  });
  return targetsPresent && readTargetClientId(dataDir) === targetClientId;
}

/** 未绑定迁移时沿正常 Client 已生成的稳定身份；绑定后由原记录锁定身份。 */
function readTargetClientId(dataDir: string): string | undefined {
  const configPath = path.join(dataDir, "config.json");
  if (!fs.existsSync(configPath)) return undefined;
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as { clientId?: unknown };
  if (config.clientId !== undefined && (typeof config.clientId !== "string" || !config.clientId.trim())) throw new Error("MIGRATION_TARGET_CONFIG_INVALID");
  return config.clientId as string | undefined;
}

/** 只传短错误码，避免远端正文或秘密进入状态。 */
function errorCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/u.test(code) ? code : fallback;
}

/** IPC 与日志只允许固定请求阶段、实体、状态和计数，不接收响应正文或凭据。 */
function migrationDiagnosticFields(value: unknown): Record<string, string | number> {
  const input = value as Record<string, unknown> | null;
  const result: Record<string, string | number> = {};
  for (const key of ["requestId", "stage", "phase", "method", "endpoint", "retryAfter", "remoteCode", "transportCode", "serverRequestId",
    "rootCauseCode", "rootCauseType", "primaryErrorCode", "workspaceId", "threadId",
    "table", "recordId", "blobId", "reason", "candidateRef", "candidateState", "previousStage"]) {
    const field = input?.[key];
    const valid = key === "rootCauseCode" || key === "primaryErrorCode" || key === "remoteCode" || key === "transportCode"
      ? typeof field === "string" && /^[A-Z][A-Z0-9_]{0,79}$/u.test(field)
      : key === "rootCauseType" ? typeof field === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/u.test(field)
        : key === "endpoint" ? typeof field === "string" && /^\/api\/[A-Za-z0-9_./:-]{1,240}$/u.test(field) && !field.includes("..")
          : typeof field === "string" && /^[A-Za-z0-9_:.@-]{1,256}$/.test(field);
    if (valid) result[key] = field as string;
  }
  for (const key of ["status", "expectedSize", "actualSize", "storedSize", "processed", "elapsedMs", "workspaceIndex",
    "threadIndex", "threadCount", "workspaceCount", "candidateIndex", "candidateCount", "stageElapsedMs", "previousStageElapsedMs"]) {
    const field = input?.[key];
    if (typeof field === "number" && Number.isSafeInteger(field)) result[key] = field;
  }
  return result;
}

/** 只把固定错误码和 IPC 白名单上下文放入状态，不传异常正文、凭据或路径。 */
function migrationErrorDetails(error: unknown): Record<string, string | number> {
  const details = migrationDiagnosticFields((error as { context?: unknown } | null)?.context);
  const value = error as { code?: unknown; name?: unknown; rootCauseCode?: unknown; rootCauseType?: unknown;
    cause?: { code?: unknown; name?: unknown } } | null;
  const rootCauseCode = details.rootCauseCode ?? value?.rootCauseCode ?? value?.cause?.code ?? value?.code;
  if (typeof rootCauseCode === "string" && /^[A-Z][A-Z0-9_]{0,79}$/u.test(rootCauseCode)) details.rootCauseCode = rootCauseCode;
  const rootCauseType = value?.rootCauseType ?? value?.cause?.name ?? value?.name;
  if (typeof rootCauseType === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/u.test(rootCauseType)) details.rootCauseType = rootCauseType;
  return details;
}

/** 将常见迁移失败映射为可读原因，其他错误保留阶段和短码供排查。 */
function migrationFailureMessage(code: string, stage: string, details: Record<string, string | number>): string {
  const specific = details.reason === "file_size" || details.reason === "file_hash" || details.reason === "missing_file"
    ? "产物文件缺失或内容校验失败"
    : details.reason === "missing_blob" || details.reason === "blob_length" || details.reason === "blob_hash"
      || details.reason === "attachment_size" || details.reason === "blob_encoding"
      ? "会话附件正文缺失或校验失败"
      : details.reason === "event_envelope" || details.reason === "diff_snapshot_conflict"
        ? "会话事件或差异快照校验失败"
        : code === "SOURCE_ARTIFACT_INVALID" ? "历史产物文件校验失败"
          : code === "SOURCE_BLOB_INVALID" ? "历史附件校验失败"
            : code === "SOURCE_CANONICAL_EVENT_INVALID" ? "会话事件校验失败"
              : code === "SOURCE_RAW_EVENT_INVALID" ? "原始会话事件校验失败"
                : code === "SOURCE_EVENT_SEQUENCE_CONFLICT" ? "不同工作区的事件序号冲突"
                  : code === "SOURCE_INTEGRITY_INVALID" ? "来源数据库完整性校验失败"
                    : code === "SOURCE_ACCOUNT_AMBIGUOUS" ? "找到多个账号数据源，无法确定迁移来源"
                      : code === "SOURCE_OWNER_UNVERIFIED" ? "旧 Client 仍在运行且无法安全确认其归属"
                        : code === "TARGET_CONFLICT" || code === "TARGET_IN_USE" ? "新桌面目标数据已变化或正在使用"
                  : ["ENOENT"].includes(String(details.rootCauseCode ?? code)) ? "所需来源文件或工作区目录不存在"
                    : ["EACCES", "EPERM"].includes(String(details.rootCauseCode ?? code)) ? "无法访问来源数据，请检查文件权限"
                      : ["SQLITE_CORRUPT", "SQLITE_NOTADB"].includes(String(details.rootCauseCode ?? code))
                        ? "来源数据库损坏或格式无法识别"
                        : "迁移遇到未能自动修复的问题";
  const stageLabel: Record<string, string> = { discover: "检查来源", quiesce: "停止旧 Client", snapshot: "创建备份",
    convert: "转换工作区", verify: "校验数据", publish: "发布迁移结果", defer: "暂缓迁移" };
  const rootCause = details.rootCauseCode && details.rootCauseCode !== code ? `，根因码 ${details.rootCauseCode}` : "";
  const secondary = details.secondaryErrorCode ? `；续迁检查错误码：${details.secondaryErrorCode}` : "";
  return `${specific}。原始数据已保留。阶段：${stageLabel[stage] ?? stage}，错误码：${code}${rootCause}${secondary}。`;
}

/** 状态桥只包含当前表、实体序号和工作量，过滤 Worker 的其他附加字段。 */
function migrationProgress(value: Progress): DesktopMigrationProgress {
  const { phase, table, processed, elapsedMs, workspaceIndex, threadIndex, threadCount } = migrationDiagnosticFields(value);
  return { phase: phase ?? value.stage, ...(table === undefined ? {} : { table }),
    ...(processed === undefined ? {} : { processed }), ...(elapsedMs === undefined ? {} : { elapsedMs }),
    ...(workspaceIndex === undefined ? {} : { workspaceIndex }), ...(threadIndex === undefined ? {} : { threadIndex }),
    ...(threadCount === undefined ? {} : { threadCount }) } as DesktopMigrationProgress;
}

/** Worker输出仍须满足宿主合同，缺字段不能被当成没有旧数据放行。 */
function assertMigrationResult(value: LegacyMigrationResult): void {
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.workspaceCount) || value.workspaceCount < 0
    || value.candidateId !== null && (typeof value.candidateId !== "string" || !value.candidateId || value.candidateId.length > 256)
    || value.migrationId !== undefined && (typeof value.migrationId !== "string" || !/^[0-9a-f-]{36}$/u.test(value.migrationId))
    || value.completed !== undefined && typeof value.completed !== "boolean"
    || value.resume !== undefined && typeof value.resume !== "boolean"
    || value.canDefer !== undefined && typeof value.canDefer !== "boolean"
    || value.deferred !== undefined && typeof value.deferred !== "boolean"
    || value.deferredJournalHash !== undefined && (!value.deferred || typeof value.deferredJournalHash !== "string" || !/^[a-f0-9]{64}$/u.test(value.deferredJournalHash))
    || value.canBindDeferredJournal !== undefined && (value.canBindDeferredJournal !== true || !value.resume)
    || value.targetInUse !== undefined && (!value.targetInUse || typeof value.targetInUse !== "object"
      || typeof value.targetInUse.reason !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(value.targetInUse.reason)
      || value.targetInUse.table !== undefined && (typeof value.targetInUse.table !== "string" || !/^[A-Za-z0-9_]{1,128}$/.test(value.targetInUse.table))
      || value.targetInUse.workspaceCount !== undefined && (!Number.isSafeInteger(value.targetInUse.workspaceCount) || value.targetInUse.workspaceCount < 0))
    || value.targetInUse && (value.candidateId !== null || value.migrationId !== undefined
      || value.completed || value.resume || value.deferred || value.accountSource)
    || value.deferred && (!value.migrationId || value.completed || value.resume || value.accountSource || value.candidateId !== null)
    || value.canDefer && (!value.resume || value.completed || value.deferred || !value.migrationId)
    || value.resume && !value.candidateId
    || value.accountSource && (typeof value.accountSource.sourceClientId !== "string" || !value.accountSource.sourceClientId
      || typeof value.accountSource.apiKey !== "string" || !value.accountSource.apiKey
      || typeof value.accountSource.serverWs !== "string" || !value.accountSource.serverWs)) throw new Error("MIGRATION_WORKER_RESULT_INVALID");
}

/** 原 Server、固定路径、禁跳转；先登记既有安装，再用旧 Key 换真实账号会话。 */
async function restoreMigrationAccount(input: { dataDir: string; identity: DeviceIdentity }, source: AccountSource, record: AccountRecord): Promise<DesktopMigrationAccount> {
  const { buildClientMigrationPayload, CLIENT_MIGRATION_PATH } = await import("@codeflowai/shared/client-migration-auth");
  const ws = new URL(source.serverWs);
  if (!["ws:", "wss:"].includes(ws.protocol) || ws.username || ws.password || ws.hash) throw new Error("MIGRATION_ACCOUNT_ORIGIN_INVALID");
  ws.protocol = ws.protocol === "wss:" ? "https:" : "http:";
  const serverOrigin = ws.origin;
  const signal = AbortSignal.timeout(30_000);
  const registrationRequestId = crypto.randomUUID();
  // 迁移发生在运行时就绪前，没有可上报的资源版本；固定 unknown 以满足新登记协议。
  await withMigrationAccountRequest("device_registration", "POST", "/api/software/desktop/devices/register", registrationRequestId, () =>
    createDesktopUpdateTransport({ ...input, configuredServerOrigin: serverOrigin,
      getVersions: () => ({ shellVersion: "unknown", webVersion: "unknown", clientVersion: "unknown", releaseId: "unknown" }) })
      .register({ signal, requestId: registrationRequestId }));
  const unsigned = { schemaVersion: 1 as const, migrationId: record.migrationId!, sourceClientId: source.sourceClientId,
    targetClientId: record.targetClientId, deviceId: input.identity.deviceId, publicKey: input.identity.publicKeyBase64,
    timestamp: Date.now(), nonce: record.nonce };
  const signed = await signDevicePayload(input.dataDir, buildClientMigrationPayload(unsigned, source.apiKey));
  if (signed.deviceId !== unsigned.deviceId || signed.publicKeyBase64 !== unsigned.publicKey) throw new Error("MIGRATION_DEVICE_CHANGED");
  const accountRequestId = crypto.randomUUID();
  const response = await withMigrationAccountRequest("account_auth", "POST", CLIENT_MIGRATION_PATH, accountRequestId, () =>
    fetch(new URL(CLIENT_MIGRATION_PATH, serverOrigin), { method: "POST", redirect: "error", credentials: "omit", signal,
      headers: { "content-type": "application/json", "x-request-id": accountRequestId, authorization: "Bearer " + source.apiKey },
      body: JSON.stringify({ ...unsigned, signature: signed.signature }) }));
  let value: unknown;
  try { value = await response.json(); }
  catch (cause) { throw migrationAccountResponseFailure(accountRequestId, response.status, cause, response.headers.get("x-request-id") ?? undefined); }
  const body = value as DesktopMigrationAccount["session"] & { ok?: boolean; code?: unknown };
  if (!response.ok || body?.ok !== true) {
    const remoteCode = errorCode(body, "MIGRATION_ACCOUNT_RESTORE_FAILED");
    const serverRequestId = response.headers.get("x-request-id");
    throw Object.assign(new Error("MIGRATION_ACCOUNT_RESTORE_FAILED"), { code: remoteCode, context: {
      requestId: accountRequestId, phase: "account_auth", method: "POST", endpoint: CLIENT_MIGRATION_PATH, status: response.status, remoteCode,
      ...(!response.ok ? { transportCode: "DESKTOP_UPDATE_HTTP_FAILED" } : {}),
      ...(serverRequestId ? { serverRequestId } : {}),
    } });
  }
  if (typeof body.sessionToken !== "string" || !body.sessionToken.startsWith("sess_") || !Number.isSafeInteger(body.sessionExpiresAt)
    || body.sessionExpiresAt <= Date.now() || !body.userSummary?.userId || !body.accountRole || !body.accessContext) throw new Error("MIGRATION_ACCOUNT_RESPONSE_INVALID");
  return { serverOrigin, session: body };
}

/** 为网络边界异常补充白名单上下文后原样失败，定位设备登记或账号恢复阶段。 */
async function withMigrationAccountRequest<T>(phase: string, method: string, endpoint: string, requestId: string,
  operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (cause) {
    const error = cause as { code?: unknown; transportCode?: unknown; requestId?: unknown; serverRequestId?: unknown;
      status?: unknown; retryAfter?: unknown };
    const context = {
      phase, method, endpoint,
      requestId: typeof error.requestId === "string" ? error.requestId : requestId,
      ...(Number.isSafeInteger(error.status) ? { status: error.status as number } : {}),
      ...(typeof error.retryAfter === "string" ? { retryAfter: error.retryAfter } : {}),
      ...(typeof error.transportCode === "string" ? { transportCode: error.transportCode } : {}),
      ...(typeof error.serverRequestId === "string" ? { serverRequestId: error.serverRequestId } : {}),
      ...(typeof error.transportCode === "string" && typeof error.code === "string" ? { remoteCode: error.code } : {}),
    };
    throw Object.assign(new Error(cause instanceof Error ? cause.message : "MIGRATION_ACCOUNT_REQUEST_FAILED", { cause }),
      { code: typeof error.code === "string" ? error.code : "DESKTOP_UPDATE_TRANSPORT_FAILED",
        ...(typeof error.transportCode === "string" ? { transportCode: error.transportCode } : {}),
        ...(typeof error.serverRequestId === "string" ? { serverRequestId: error.serverRequestId } : {}), context });
  }
}

/** 响应体无法解析时仍保留 HTTP 状态和固定端点，不携带服务端正文。 */
function migrationAccountResponseFailure(requestId: string, status: number, cause: unknown, serverRequestId?: string): Error & { code: string; context: Record<string, string | number> } {
  return Object.assign(new Error("MIGRATION_ACCOUNT_RESPONSE_INVALID", { cause }), { code: "MIGRATION_ACCOUNT_RESPONSE_INVALID",
    context: { requestId, phase: "account_auth", method: "POST", endpoint: "/api/account/auth/client-migration", status,
      ...(status < 200 || status >= 300 ? { transportCode: "DESKTOP_UPDATE_HTTP_FAILED" } : {}),
      ...(serverRequestId ? { serverRequestId } : {}) } });
}
