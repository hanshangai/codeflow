import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { setTimeout as delay, setImmediate as yieldLoop } from 'node:timers/promises';
import type { WorkspaceId, ThreadId, OrchestrationId } from '@codeflowai/shared';
import { openSqliteDb, type SqliteDb } from '../db/sqliteDb.js';
import { CLIENT_DB_SCHEMA_VERSION, migrateClientDb, assertWorkspaceDbReadOnlySchema,
  ensureWorkspaceCoreQueueTables, ensureWorkspaceAdditionalTables, WORKSPACE_CORE_TABLES, WORKSPACE_ADDITIONAL_TABLES } from '../db/migrateClientDb.js';
import { WorkspaceRepo, type PersistedWorkspace } from '../db/repos/workspaceRepo.js';
import { ThreadQueueStateRepo } from '../db/repos/threadQueueStateRepo.js';
import { FileBlobRepo } from '../db/repos/fileBlobRepo.js';
import { OrchInstanceRepo, OrchInstanceScopeError, readStrictInstanceScope } from '../db/repos/orchInstanceRepo.js';
import { ChatWorkflowRepo } from '../db/repos/chatWorkflowRepo.js';
import { hashOrchNodeAttemptSubmission } from '../db/repos/orchNodeAttemptRepo.js';
import { serializeCodeAttributionOutboxPayload } from '../db/repos/codeAttributionOutboxRepo.js';
import { OrchIntakeListStateRepo } from '../db/repos/orchIntakeListStateRepo.js';
import { OrchInstanceSummaryProjectionReader } from '../db/orchInstanceSummaryProjection.js';
import { scheduledTaskAccountRuntimeKey } from '../db/repos/scheduledTaskRuntimeStateRepo.js';
import { ConversationEventRepo, RawEngineEventRepo, readWorkspaceEventSeqFloor, recordWorkspaceEventSeqFloor,
  resolveConversationDiffKey } from '../db/repos/eventRepo.js';
import { acquireClientProcessLock, buildClientProcessLockPath, isProcessRunning, isRecordedProcessRunning,
  type ClientProcessLock } from '../startup/clientStartupGuards.js';
import { ensureWorkspaceCodeflowaiDirectory, inspectExistingWorkspaceCodeflowaiDirectory, inspectWorkspaceCodeflowaiFiles,
  assertWorkspaceCodeflowaiDirectory, WORKSPACE_CODEFLOWAI_DIRECTORY, WORKSPACE_RUNTIME_DIRECTORY } from '../codeflowai/workspaceCodeflowaiDirectory.js';
import { resolveWorkspaceReadPath } from '../fs/fsHelpers.js';
import { legacyClientMigrationErrorContext, parseLegacyClientMigrationRequest, type LegacyClientMigrationRequest, type LegacyClientMigrationProgress,
  type LegacyClientMigrationResult, type LegacyClientMigrationContext,
  type LegacyClientMigrationTargetInUse } from './legacyClientMigrationProtocol.js';

type Input = Omit<LegacyClientMigrationRequest, 'action'>;
type Row = Record<string, any>;
type ConversionReport = (phase: string, table?: string, processed?: number, threadId?: string,
  workspaceIndex?: number, threadCount?: number) => void;
type SourceConfig = { apiKey: string; serverWs: string; clientId: string };
type Source = { configPath: string; dbPath: string; accountNamespace: string; sourceClientId: string; serverWs: string;
  workspaces: Array<PersistedWorkspace & { workspaceDbPath: string | null; directoryMissing?: true }>; candidateId: string; candidateSetHash?: string };
type VerifiedSourceAccount = { config: SourceConfig; accountNamespaces: string[] };
type SourceCandidate = { dbPath: string; meta: Row; inspectionFailure?: { error: unknown } };
type PublishedFile = { target: string; staged: string; sha256: string; originalSha256: string | null; published: boolean };
type WorkflowScopeRepairFix = { workspaceId: string; instanceId: string; previousScopeId: string };
type WorkflowScopeRepairBackup = { schemaVersion: 1; migrationId: string; fixes: WorkflowScopeRepairFix[] };
const SKIP_CAUSES = {
  constraint: 'SQLITE_CONSTRAINT_IGNORED',
  parent_record_skipped: 'MIGRATION_PARENT_RECORD_SKIPPED',
  missing_file: 'ENOENT',
  missing_blob: 'MIGRATION_SOURCE_BLOB_MISSING',
  missing_diff_snapshot: 'MIGRATION_SOURCE_DIFF_SNAPSHOT_MISSING',
} as const;
type MigrationSkippedRecord = { workspaceId: string | null; table: string; recordId: string;
  reason: keyof typeof SKIP_CAUSES; rootCauseCode: typeof SKIP_CAUSES[keyof typeof SKIP_CAUSES] };
type RecordSkipped = (entry: MigrationSkippedRecord) => void;
type MigrationSkipReport = { schemaVersion: 1; migrationId: string; skipped: MigrationSkippedRecord[] };
type WorkspaceCopyState = { skippedLocalTaskIds: Set<string>; skippedAccountRuntimeKeys: Set<string> };
type Journal = { schemaVersion: 1 | 2 | 3; migrationId: string; candidateId: string; targetClientId: string; targetDeviceId: string;
  source: Source; stage: string; files: PublishedFile[]; snapshotsReady: boolean; converted: boolean;
  completed: boolean; deferred?: boolean; errorCode: string | null; snapshotGeneration: string | null;
  targetInitialization: { dbSha256: string; metaSha256: string } | null;
  snapshotHashes: Array<{ name: string; sha256: string }>; skippedReportHash?: string };
export type LegacyClientMigrationDependencies = {
  homeDir?: string;
  requestId?: string;
  resolveNamespace?: (config: SourceConfig) => Promise<string>;
  onProgress?: (progress: LegacyClientMigrationProgress) => void;
  signal?: AbortSignal;
  afterPublish?: (file: { target: string }) => void;
};
const JOURNAL = 'legacy-client-migration-journal.json';
const LEGACY_MIGRATION_DIR = 'legacy-client-migration';
const ACCOUNT_NAMESPACE = /^acct_[A-Za-z0-9_-]{8,80}$/u;
const TARGET_IN_USE_MARKER = 'target-in-use.json';
const WORKFLOW_SCOPE_REPAIR = 'workflow-scope-repair.json';
const MIGRATION_SKIPPED_RECORDS = 'migration-skipped-records.json';
type TargetInUseReason = 'business_data' | 'workspaces' | 'workspace_deleted' | 'workspace_path' | 'workspace_database'
  | 'event_seq' | 'meta_key' | 'config_api_key';
const TARGET_IN_USE_REASONS = new Set<string>(['business_data', 'workspaces', 'workspace_deleted', 'workspace_path',
  'workspace_database', 'event_seq', 'meta_key', 'config_api_key']);
type TargetInspection = { state: 'empty'; initialization: Journal['targetInitialization'] }
  | { state: 'in_use'; evidence: LegacyClientMigrationTargetInUse & { reason: TargetInUseReason } };
type TargetInUseMarker = { schemaVersion: 1; targetClientId: string; reason: TargetInUseReason;
  table?: string; workspaceCount?: number; decidedAt: string };
const SIDECARS = ['-wal', '-shm', '-journal'];
const PROFILE_TABLES = ['workspace_execution_profiles', 'workspace_prefs', 'scheduled_task_configs', 'scheduled_task_runs',
  'scheduled_task_account_configs', 'scheduled_task_runtime_states'];
const CACHE_TABLES = ['conversation_presentations', 'conversation_presentation_items', 'orch_list_status_count_cache'];
const WORKSPACE_TABLES = [...new Set([...WORKSPACE_CORE_TABLES, ...WORKSPACE_ADDITIONAL_TABLES, ...PROFILE_TABLES])]
  .filter(table => table !== 'meta' && !CACHE_TABLES.includes(table));
const RETIRED_TABLES = ['notes', 'orch_asset_bundle_sync', 'orch_asset_cache_entries', 'orch_asset_cache_group_assignments',
  'orch_asset_cache_groups', 'orch_asset_cache_skill_files', 'orch_asset_cache_state', 'orch_asset_cache_sync_pages',
  'orch_asset_cache_sync_runs', 'orch_asset_legacy_authority_state', 'orch_asset_migration_lock_state',
  'engine_events', 'conversation_items', 'terminal_configs'];
const REFERENCE_KEYS = new Set(['workspaceId', 'workspace_id', 'workspaceScopeId', 'workspace_scope_id',
  'sourceWorkspaceId', 'targetWorkspaceId', 'localWorkspaceId', 'hostWorkspaceId']);

/** 发现当前配置账号；已完成迁移先校验并修复可确定的团队协作本机范围。 */
export async function discoverLegacyClientMigration(input: Input, dependencies: LegacyClientMigrationDependencies = {}): Promise<LegacyClientMigrationResult> {
  validateInput(input);
  const journal = readJournal(input);
  if (journal) {
    if (journal.deferred) {
      if (!isPrepublication(journal)) fail('MIGRATION_DEFER_UNSAFE');
      return { candidateId: null, workspaceCount: 0, migrationId: journal.migrationId, deferred: true };
    }
    if (journal.completed) { validateCompleted(input, journal, true); return await journalResult(journal, dependencies); }
    return { candidateId: journal.candidateId, workspaceCount: journal.source.workspaces.length, migrationId: journal.migrationId,
      resume: true, canDefer: canDeferJournal(journal), canBindDeferredJournal: true };
  }
  const marker = readTargetInUseMarker(input);
  // 标记命中且目标仍在使用时直接跳过：不再扫描旧数据、不联网、不重复提示。
  if (marker?.targetClientId === input.targetClientId) {
    try {
      if (targetStillInUse(input)) return { candidateId: null, workspaceCount: 0 };
    } catch (error) {
      // 目标结构/版本已变化但仍能读到业务数据时按“已在使用”跳过，不阻断新桌面启动。
      const business = isTargetConflictError(error) ? detectTargetBusinessData(input) : null;
      if (!business) throw error;
      persistTargetInUseMarker(input, business);
      return { candidateId: null, workspaceCount: 0 };
    }
  }
  let inspection: ReturnType<typeof inspectTarget>;
  try {
    inspection = inspectTarget(input);
  } catch (error) {
    // 目标形态或版本不一致时，有业务数据即视为已在使用，跳过迁移而不是报冲突。
    const business = isTargetConflictError(error) ? detectTargetBusinessData(input) : null;
    if (!business) throw error;
    persistTargetInUseMarker(input, business);
    return { candidateId: null, workspaceCount: 0, targetInUse: business };
  }
  if (inspection.state === 'in_use') {
    persistTargetInUseMarker(input, inspection.evidence);
    return { candidateId: null, workspaceCount: 0, targetInUse: inspection.evidence };
  }
  if (marker) removeTargetInUseMarker(input);
  const source = await discoverSource(input, dependencies);
  return { candidateId: source?.source.candidateId ?? null, workspaceCount: source?.source.workspaces.length ?? 0 };
}

/** 仅未进入发布的任务可暂缓；保留journal归属，后续启动不再自动导入或恢复旧账号。 */
export function deferLegacyClientMigration(input: Input): LegacyClientMigrationResult {
  parseLegacyClientMigrationRequest({ ...input, action: 'defer' }); validateInput(input);
  const lock = acquireClientProcessLock({ dbPath: path.join(input.dataDir, 'codeflowai.db'), clientId: input.targetClientId });
  let failure: unknown;
  try {
    const journal = readJournal(input);
    if (!journal || !canDeferJournal(journal)) fail('MIGRATION_DEFER_UNSAFE');
    // 旧Worker只接受版本1；暂缓升级格式，防止忽略新字段后自动续迁。
    journal.deferred = true; journal.schemaVersion = 2;
    const serialized = JSON.stringify(journal, null, 2);
    writeAtomicJson(path.join(input.dataDir, JOURNAL), serialized);
    const deferredJournalHash = sha256(serialized);
    return { candidateId: null, workspaceCount: 0, migrationId: journal.migrationId, deferred: true, deferredJournalHash };
  } catch (error) { failure = error; throw error; }
  finally {
    try { lock.release(); }
    catch (error) { throw failure === undefined ? error : new AggregateError([failure, error], 'MIGRATION_LOCK_RELEASE_FAILED', { cause: failure }); }
  }
}

/** 发布阶段包括rename落地但journal未更新的窗口，任何published计数都不能绕过。 */
function isPrepublication(journal: Journal): boolean {
  return !journal.completed && ['quiesce', 'snapshot', 'convert', 'verify'].includes(journal.stage)
    && journal.files.every(file => !file.published);
}

/** 暂缓前复验暂存仍在、原目标未替换；已暂缓后正常桌面可合法更新原目标。 */
function canDeferJournal(journal: Journal): boolean {
  return isPrepublication(journal) && (journal.deferred === true || journal.files.every(file => exists(file.staged)
    && (file.originalSha256 === null ? !exists(file.target) : exists(file.target) && sha256File(file.target) === file.originalSha256)));
}

/** 卸载清本安装已完成或已暂缓的私有归档凭据，保留历史，原Client及项目不写。 */
export function clearLegacyMigrationCredentials(input: Input): void {
  const root = path.join(input.dataDir, LEGACY_MIGRATION_DIR), journal = readJournal(input);
  if (!journal) {
    if (!exists(root)) return;
    // 临时目录可能经短路径打开，这里只核物理目录类型，不做 realpath 等值比较。
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('SOURCE_PATH_UNSAFE');
    const names = fs.readdirSync(root);
    // 目标已使用但没有迁移归档时，目录内只允许去重标记；空目录仍视为无主归档。
    if (!names.length || names.some(name => name !== TARGET_IN_USE_MARKER)) fail('MIGRATION_ARCHIVE_OWNER_MISSING');
    return;
  }
  validateInput(input);
  if (journal.deferred) { if (!isPrepublication(journal)) fail('MIGRATION_DEFER_UNSAFE'); }
  else { if (!journal.completed) fail('MIGRATION_NOT_COMPLETED'); validateCompleted(input, journal); }
  if (!exists(root)) return;
  assertDirectory(root);
  const archive = archiveDirectory(input, journal);
  if (fs.readdirSync(root).some(name => name !== journal.migrationId && name !== TARGET_IN_USE_MARKER)) fail('MIGRATION_ARCHIVE_UNKNOWN_ENTRY');
  if (!exists(archive)) return;
  const databases: string[] = [], temporary: string[] = [];
  /** 归档只允许已生成的两层目录和固定文件；收齐清单后才打开可写库。 */
  const inspect = (directory: string, generation: boolean): void => {
    assertDirectory(directory);
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      if (!generation && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(name)) { inspect(file, true); continue; }
      assertFile(file);
      const database = generation ? /^(?:source-application|(?:original|source)-workspace-[0-9]+)\.db$/ : /^(?:original-empty-application|target-application|converted-workspace-[0-9]+)\.db$/;
      const base = name.replace(/-(?:wal|shm|journal)$|\.meta\.json$|\.snapshot$/u, '');
      if (database.test(name)) databases.push(file);
      else if (database.test(base) && name !== base) {
        if (name.endsWith('.snapshot')) temporary.push(file);
        else if (!exists(path.join(directory, base))) fail('MIGRATION_ARCHIVE_ORPHAN_SIDECAR');
      } else if (!generation && name === WORKFLOW_SCOPE_REPAIR) {
        validateWorkflowScopeRepairBackup(readObject(file), journal);
      } else if (!generation && name === MIGRATION_SKIPPED_RECORDS) {
        validateMigrationSkipReport(readObject(file), journal);
      } else if (generation && name === 'source-application.meta.json') {
        readObject(file);
      } else if (!generation && ['target-config.json', 'target-meta.json'].includes(name)) {
        if (name === 'target-config.json' && readObject(file).apiKey !== '') fail('MIGRATION_ARCHIVE_CONFIG_INVALID');
      } else fail('MIGRATION_ARCHIVE_UNKNOWN_ENTRY');
    }
  };
  inspect(archive, false);
  for (const file of databases) clearArchivedDatabaseCredentials(file);
  for (const file of temporary) { assertFile(file); fs.unlinkSync(file); }
  if (journal.snapshotGeneration && exists(snapshotDirectory(input, journal))) {
    const directory = snapshotDirectory(input, journal);
    journal.snapshotHashes = fs.readdirSync(directory).map(name => ({ name, sha256: sha256File(path.join(directory, name)) }));
    writeJournal(input, journal);
  }
}

/** 历史SQLite只更新凭据列，不迁schema；安全删除及收口后重开核验，失败阻断卸载。 */
function clearArchivedDatabaseCredentials(filename: string): void {
  withDatabase(filename, false, db => {
    integrity(db, true);
    if (db.pragma('secure_delete = ON', { simple: true }) !== 1) fail('MIGRATION_ARCHIVE_SECURE_DELETE_FAILED');
    if (hasTable(db, 'engine_keys')) {
      const names = columns(db, 'engine_keys');
      if (!names.includes('api_key') || !names.includes('is_active')) fail('MIGRATION_ARCHIVE_SCHEMA_INVALID');
      db.prepare(`UPDATE engine_keys SET api_key='',is_active=0${names.includes('secret_ref') ? ',secret_ref=NULL' : ''}`).run();
    }
    db.exec('VACUUM');
    const checkpoint = db.pragma('wal_checkpoint(TRUNCATE)') as Row[];
    if (checkpoint.length !== 1 || checkpoint[0]!.busy !== 0 || checkpoint[0]!.log !== checkpoint[0]!.checkpointed
      || db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') fail('MIGRATION_ARCHIVE_CHECKPOINT_FAILED');
    integrity(db, true);
  });
  syncFile(filename);
  withDatabase(filename, true, db => {
    integrity(db, true);
    if (hasTable(db, 'engine_keys') && db.prepare(`SELECT 1 FROM engine_keys WHERE api_key<>'' OR is_active<>0${columns(db, 'engine_keys').includes('secret_ref') ? ' OR secret_ref IS NOT NULL' : ''} LIMIT 1`).get()) {
      fail('MIGRATION_ARCHIVE_CREDENTIALS_NOT_CLEARED');
    }
  });
}

/** 重装按明确旧/新身份清归档并接续完成或暂缓事实；不把暂缓伪造成完成。 */
export function rebindLegacyMigrationForReinstall(input: { dataDir: string; clientId: string; oldDeviceId: string; nextDeviceId: string }): void {
  const filename = path.join(input.dataDir, JOURNAL);
  if (!exists(filename)) return;
  const value = readObject(filename);
  if (![input.oldDeviceId, input.nextDeviceId].includes(value.targetDeviceId)) fail('MIGRATION_JOURNAL_CONFLICT');
  const target = { dataDir: input.dataDir, targetClientId: input.clientId, targetDeviceId: value.targetDeviceId as string };
  validateInput(target);
  const journal = readJournal(target)!;
  if (journal.deferred) { if (!isPrepublication(journal)) fail('MIGRATION_DEFER_UNSAFE'); }
  else { if (!journal.completed) fail('MIGRATION_NOT_COMPLETED'); validateCompleted(target, journal); }
  clearLegacyMigrationCredentials(target);
  if (journal.targetDeviceId !== input.nextDeviceId) writeJournal(target, { ...readJournal(target)!, targetDeviceId: input.nextDeviceId });
}

/** 用户确认后独占来源、快照转换并逐项提交；任何失败都保持业务屏障与归档。 */
export async function migrateLegacyClientMigration(input: Input, dependencies: LegacyClientMigrationDependencies = {}): Promise<LegacyClientMigrationResult> {
  parseLegacyClientMigrationRequest({ ...input, action: 'migrate' }); validateInput(input);
  const observed = readJournal(input);
  if (observed?.deferred) fail('MIGRATION_DATA_DEFERRED');
  if (observed && (observed.candidateId !== input.candidateId || observed.migrationId !== input.migrationId)) fail('MIGRATION_ID_CONFLICT');
  if (observed?.completed) { validateCompleted(input, observed, true); return await journalResult(observed, dependencies); }
  const discovered = observed ? null : await discoverSource(input, dependencies);
  const authorizedSource = observed?.source ?? discovered?.source;
  if (!authorizedSource || authorizedSource.candidateId !== input.candidateId) fail('MIGRATION_CANDIDATE_CHANGED');
  checkpoint(dependencies);
  const verified = discovered ?? await verifyJournalAccount(authorizedSource, dependencies);
  /** 记录只保存库归属，执行期间用内存中的同一份已认证配置防止换账号。 */
  const assertCurrentSource = () => {
    checkpoint(dependencies);
    assertSourceConfigUnchanged(authorizedSource.configPath, verified.config);
  };
  const locks: ClientProcessLock[] = [];
  let ownedJournal: Journal | null = null;
  let failure: unknown;
  try {
    checkpoint(dependencies);
    locks.push(acquireClientProcessLock({ dbPath: path.join(input.dataDir, 'codeflowai.db'), clientId: input.targetClientId }));
    // 认证期间可能暂缓或由另一个迁移进程发布，只有持锁后读到的记录可以写回。
    let journal = readJournal(input);
    const freezeBeforeJournal = !journal && Boolean(authorizedSource.candidateSetHash);
    if (journal?.deferred) fail('MIGRATION_DATA_DEFERRED');
    if (journal) {
      if (journal.candidateId !== input.candidateId || journal.migrationId !== input.migrationId
        || journal.source.accountNamespace !== authorizedSource.accountNamespace || !samePath(journal.source.dbPath, authorizedSource.dbPath)
        || journal.source.sourceClientId !== authorizedSource.sourceClientId || journal.source.serverWs !== authorizedSource.serverWs
        || !samePath(journal.source.configPath, authorizedSource.configPath)) fail('MIGRATION_ID_CONFLICT');
      if (journal.completed) { validateCompleted(input, journal, true, true); return await journalResult(journal, dependencies); }
    } else {
      if (!discovered) fail('MIGRATION_ID_CONFLICT');
      const targetInitialization = assertEmptyTarget(input);
      journal = { schemaVersion: authorizedSource.workspaces.some(work => work.directoryMissing) ? 3 : 1,
        migrationId: input.migrationId!, candidateId: authorizedSource.candidateId,
        targetClientId: input.targetClientId, targetDeviceId: input.targetDeviceId, source: authorizedSource, stage: 'quiesce', files: [],
        snapshotsReady: false, converted: false, completed: false, errorCode: null, snapshotGeneration: null, targetInitialization, snapshotHashes: [] };
      if (!freezeBeforeJournal) writeJournal(input, journal);
    }
    // 多候选先冻结来源再创建日志，候选变化后可重新发现。
    if (!freezeBeforeJournal) ownedJournal = journal;
    progress(dependencies, 'quiesce', 0, null, journal);
    assertCurrentSource();
    const initializationPaths = journal.source.candidateSetHash && !journal.snapshotsReady
      ? recheckSourceSelection(journal.source, verified.accountNamespaces, dependencies).initializationPaths ?? [] : [];
    await stopLegacyOwner(journal.source, dependencies, initializationPaths);
    assertCurrentSource();
    locks.push(acquireClientProcessLock({ dbPath: journal.source.dbPath, clientId: journal.source.sourceClientId }));
    if (!journal.snapshotsReady) {
      refreshFrozenSource(journal.source, verified.accountNamespaces, dependencies, locks);
      if (journal.source.workspaces.some(work => work.directoryMissing)) journal.schemaVersion = 3;
    }
    for (const dbPath of journal.source.workspaces.flatMap(work => work.workspaceDbPath ? [work.workspaceDbPath] : [])) {
      locks.push(acquireClientProcessLock({ dbPath, clientId: journal.source.sourceClientId }));
    }
    /** 旁文件锁不能阻止外部替换；快照生成期间仍复核冻结身份。 */
    const verifySource = !journal.snapshotsReady && journal.source.candidateSetHash
      ? () => { recheckSourceSelection(journal.source, verified.accountNamespaces, { ...dependencies, onProgress: undefined }); }
      : undefined;
    if (!ownedJournal) {
      progress(dependencies, 'snapshot', 0, journal.source.workspaces.length, journal);
      verifySource?.();
      writeJournal(input, journal); ownedJournal = journal;
    }
    const archive = archiveDirectory(input, journal); fs.mkdirSync(archive, { recursive: true });
    archiveEmptyInitialization(input, journal);
    if (!journal.snapshotsReady) {
      journal.stage = 'snapshot'; journal.snapshotGeneration = crypto.randomUUID(); writeJournal(input, journal);
      if (!freezeBeforeJournal) progress(dependencies, 'snapshot', 0, journal.source.workspaces.length, journal);
      const generation = snapshotDirectory(input, journal); fs.mkdirSync(generation);
      snapshot(journal.source.dbPath, path.join(generation, 'source-application.db'), true, verifySource);
      fs.copyFileSync(`${journal.source.dbPath}.meta.json`, path.join(generation, 'source-application.meta.json'), fs.constants.COPYFILE_EXCL);
      syncFile(path.join(generation, 'source-application.meta.json'));
      verifySource?.();
      for (let index = 0; index < journal.source.workspaces.length; index++) {
        assertCurrentSource();
        const work = journal.source.workspaces[index]!;
        if (work.workspaceDbPath) {
          for (const suffix of ['', ...SIDECARS]) {
            const original = `${work.workspaceDbPath}${suffix}`, archived = path.join(generation, `original-workspace-${index}.db${suffix}`);
            if (exists(original) && !exists(archived)) { assertFile(original); fs.copyFileSync(original, archived, fs.constants.COPYFILE_EXCL); syncFile(archived); }
          }
          snapshot(work.workspaceDbPath, path.join(generation, `source-workspace-${index}.db`), true);
        }
        progress(dependencies, 'snapshot', index + 1, journal.source.workspaces.length, journal);
        await yieldLoop();
      }
      verifySource?.();
      journal.snapshotHashes = fs.readdirSync(generation).map(name => ({ name, sha256: sha256File(path.join(generation, name)) }));
      journal.snapshotsReady = true; writeJournal(input, journal);
    }
    if (!journal.converted) {
      for (const archived of journal.snapshotHashes) {
        if (path.basename(archived.name) !== archived.name || sha256File(path.join(snapshotDirectory(input, journal), archived.name)) !== archived.sha256) fail('MIGRATION_ARCHIVE_CHANGED');
      }
      journal.stage = 'convert'; writeJournal(input, journal);
      journal.files = await convertSnapshots(input, journal, dependencies);
      assertCurrentSource();
      const skipReport = path.join(archiveDirectory(input, journal), MIGRATION_SKIPPED_RECORDS);
      if (exists(skipReport)) journal.skippedReportHash = sha256File(skipReport);
      journal.converted = true; journal.stage = 'verify'; writeJournal(input, journal);
    }
    progress(dependencies, 'verify', 0, journal.files.length, journal);
    for (const [index, file] of journal.files.entries()) {
      checkpoint(dependencies);
      assertWorkspacePublishLocation(journal, file);
      if (!file.published && (exists(file.staged) ? sha256File(file.staged) !== file.sha256
        : !exists(file.target) || sha256File(file.target) !== file.sha256)) fail('MIGRATION_STAGING_CHANGED');
      progress(dependencies, 'verify', index + 1, journal.files.length, journal);
    }
    assertCurrentSource();
    if (journal.skippedReportHash) {
      const skipReport = path.join(archiveDirectory(input, journal), MIGRATION_SKIPPED_RECORDS);
      if (!exists(skipReport) || sha256File(skipReport) !== journal.skippedReportHash) fail('MIGRATION_SKIP_REPORT_INVALID');
    }
    journal.stage = 'publish'; writeJournal(input, journal);
    progress(dependencies, 'publish', 0, journal.files.length, journal);
    for (const [index, file] of journal.files.entries()) {
      assertCurrentSource(); publishFile(input, journal, file);
      progress(dependencies, 'publish', index + 1, journal.files.length, journal);
      dependencies.afterPublish?.({ target: file.target });
      await yieldLoop();
    }
    assertCurrentSource();
    withDatabase(path.join(input.dataDir, 'codeflowai.db'), true, db => {
      for (const source of journal.source.workspaces) if (!new WorkspaceRepo(db).getIncludingDeleted(mappedWorkspaceId(source.id, journal.source.sourceClientId, input.targetClientId) as WorkspaceId)) fail('MIGRATION_REGISTRATION_INCOMPLETE');
    });
    validateCompleted(input, journal);
    journal.completed = true; journal.stage = 'completed'; journal.errorCode = null; writeJournal(input, journal);
    return await journalResult(journal, dependencies);
  } catch (error) {
    failure = error;
    if (ownedJournal) {
      ownedJournal.errorCode = errorCode(error);
      try { writeJournal(input, ownedJournal); }
      catch (cause) { failure = new AggregateError([error, cause], 'MIGRATION_JOURNAL_WRITE_FAILED', { cause: error }); }
    }
    throw failure;
  } finally {
    const errors: unknown[] = [];
    for (const lock of locks.reverse()) { try { lock.release(); } catch (error) { errors.push(error); } }
    if (errors.length) throw new AggregateError([...(failure === undefined ? [] : [failure]), ...errors], 'MIGRATION_LOCK_RELEASE_FAILED', { cause: failure });
  }
}

/** 扫描仅限当前用户的已知目录；先排除明确加密，再向原 Server 只读确认账号。 */
async function discoverSource(input: Input, dependencies: LegacyClientMigrationDependencies): Promise<(VerifiedSourceAccount & { source: Source }) | null> {
  checkpoint(dependencies);
  const home = path.resolve(dependencies.homeDir ?? os.homedir()), sourceDir = path.join(home, '.codeflowai');
  const configPath = path.join(sourceDir, 'config.json');
  if (!exists(configPath)) return null;
  const config = readSourceConfig(configPath);
  const initial = readSourceCandidates(sourceDir);
  if (!initial.plain.length && !initial.unclassified.length) return null;
  if (!config.clientId) fail('SOURCE_CLIENT_ID_MISSING');
  let accountNamespaces: string[];
  try { accountNamespaces = await resolveMigrationNamespaces(config, dependencies); }
  catch (error) {
    checkpoint(dependencies);
    if (errorCode(error) === 'SOURCE_ACCOUNT_UNRESOLVED' && initial.unclassified.length) throw initial.unclassified[0];
    if (!initial.encrypted || errorCode(error) !== 'SOURCE_ACCOUNT_UNRESOLVED') throw error;
    // 混合目录的账号认证不可用时仅暂缓本次发现，下次启动重新核验。
    process.stderr.write(`${JSON.stringify({ event: 'LEGACY_MIGRATION_DISCOVERY_DEFERRED', errorCode: 'SOURCE_ACCOUNT_UNRESOLVED',
      requestId: dependencies.requestId ?? 'legacy-discovery', sourceClientId: config.clientId, targetClientId: input.targetClientId, stage: 'discover',
      context: legacyClientMigrationErrorContext(error),
      rootCause: { code: errorCode(error), type: error instanceof Error ? 'Error' : typeof error } })}\n`);
    return null;
  }
  checkpoint(dependencies);
  assertSourceConfigUnchanged(configPath, config);
  const source = selectSource(input, config, configPath, accountNamespaces, readSourceCandidates(sourceDir, accountNamespaces).plain, dependencies);
  return source ? { source, config, accountNamespaces } : null;
}

/** 枚举数据库、元数据和残留事务文件，认证返回后重新取得候选清单。 */
function readSourceCandidates(sourceDir: string, accountNamespaces?: string[]): { plain: SourceCandidate[]; encrypted: boolean; unclassified: unknown[] } {
  const defaultDbPath = path.join(sourceDir, 'codeflowai.db');
  const paths = [{ dbPath: defaultDbPath, mustInspect: true }];
  const plain: SourceCandidate[] = [];
  const unclassified: unknown[] = [];
  const accounts = path.join(sourceDir, 'client-dbs');
  if (exists(accounts)) {
    assertDirectory(accounts);
    for (const entry of fs.readdirSync(accounts, { withFileTypes: true })) {
      if (!isAccountDirectoryName(entry.name)) continue;
      const mustInspect = accountNamespaces?.some(namespace => matchesNamespaceSpelling(entry.name, namespace)) ?? false;
      const dbPath = path.join(accounts, entry.name, 'codeflowai.db');
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        if (mustInspect) plain.push({ dbPath, meta: {}, inspectionFailure: { error: migrationError('SOURCE_PATH_UNSAFE') } });
        if (!accountNamespaces) unclassified.push(migrationError('SOURCE_PATH_UNSAFE'));
        continue;
      }
      paths.push({ dbPath, mustInspect });
    }
  }
  let encrypted = false;
  for (const { dbPath, mustInspect } of paths) {
    let meta: Row;
    try {
      const metaPath = `${dbPath}.meta.json`;
      if (exists(metaPath)) {
        meta = readObject(metaPath);
        // 目录名可能被人工改动，仍须识别元数据精确属于当前账号的库。
        if (accountNamespaces && !mustInspect && !accountNamespaces.includes(meta.accountNamespace)) continue;
      } else {
        if (accountNamespaces && !mustInspect) continue;
        if (!exists(dbPath) && !SIDECARS.some(suffix => exists(dbPath + suffix))) continue;
        meta = {};
      }
    }
    catch (error) {
      if (mustInspect && dbPath !== defaultDbPath) {
        // 已认证目录的元数据失败也保留为候选，选库时显式阻断并记录。
        plain.push({ dbPath, meta: {}, inspectionFailure: { error } });
        continue;
      }
      if (mustInspect || !['MIGRATION_JSON_INVALID', 'SOURCE_PATH_UNSAFE', 'EACCES', 'EPERM'].includes(errorCode(error))) throw error;
      // 无可信归属的异常分区不参与已认证账号选库；认证不可用时交付原错误。
      if (!accountNamespaces) unclassified.push(error);
      continue;
    }
    if (meta.encryptionMode === 'server_managed_sqlcipher' && meta.cipher === 'sqlcipher'
      && typeof meta.dbId === 'string' && Number.isSafeInteger(meta.keyVersion) && meta.keyVersion > 0) {
      encrypted = true;
      if (accountNamespaces && (accountNamespaces.includes(meta.accountNamespace)
        || accountNamespaces.some(namespace => matchesNamespaceSpelling(path.basename(path.dirname(dbPath)), namespace)))) {
        plain.push({ dbPath, meta, inspectionFailure: { error: migrationError('SOURCE_FORMAT_UNKNOWN') } });
      }
      continue;
    }
    plain.push({ dbPath, meta });
  }
  return { plain, encrypted, unclassified };
}

/** 多候选只在唯一业务库且其他库均为已验证初始化库时选中。 */
function findAccountSource(plain: SourceCandidate[], accountNamespaces: string[], clientId: string,
  dependencies: LegacyClientMigrationDependencies, stage: 'discover' | 'quiesce'
): { entry: SourceCandidate; candidateSetHash?: string; initializationPaths?: string[] } | null {
  const matching = plain.filter(entry => accountNamespaces.includes(entry.meta.accountNamespace)
    || accountNamespaces.some(namespace => matchesNamespaceSpelling(path.basename(path.dirname(entry.dbPath)), namespace)))
    .sort((left, right) => left.dbPath.localeCompare(right.dbPath));
  if (!matching.length) {
    if (plain.some(entry => entry.meta.accountNamespace === undefined)) fail('SOURCE_OWNERSHIP_UNKNOWN');
    return null;
  }
  if (matching.length === 1) return { entry: matching[0]! };
  const business: SourceCandidate[] = [], initializationPaths: string[] = [], identities: string[] = [];
  let unverified = false;
  for (const [index, entry] of matching.entries()) {
    checkpoint(dependencies);
    const diagnostic: LegacyClientMigrationProgress = { stage, phase: 'source_candidate', completed: index + 1,
      total: matching.length, candidateIndex: index + 1, candidateCount: matching.length,
      candidateRef: sha256(pathKey(entry.dbPath)).slice(0, 16), candidateState: 'unverified',
      accountMatch: false, clientIdMatch: false };
    try {
      assertAccountSource(entry, accountNamespaces);
      diagnostic.accountMatch = true;
      const identity = sourceCandidateIdentity(entry);
      const hasData = withDatabase(entry.dbPath, true, db => db.transaction(() => {
        assertApplicationSource(db);
        if (metaValue(db, 'client_id') !== clientId) fail('SOURCE_CLIENT_ID_MISMATCH');
        diagnostic.clientIdMatch = true;
        const workspaceCount = Number((db.prepare('SELECT COUNT(*) AS count FROM workspaces').get() as Row).count);
        diagnostic.workspaceCount = workspaceCount;
        if (workspaceCount) {
          diagnostic.reason = 'workspaces';
          return true;
        }
        const evidence = findApplicationBusinessData(db);
        if (evidence) {
          diagnostic.reason = evidence.reason;
          if (evidence.table) diagnostic.table = evidence.table;
          return true;
        }
        // 只能用完整已知结构证明为空，缺少对应版本基线时保留歧义。
        if (db.pragma('user_version', { simple: true }) !== CLIENT_DB_SCHEMA_VERSION) fail('SOURCE_SCHEMA_UNSUPPORTED', { reason: 'initialization_schema_unverified' });
        assertKnownTables(db, 'SOURCE_SCHEMA_UNSUPPORTED');
        integrity(db);
        return false;
      })());
      if (sourceCandidateIdentity(entry) !== identity) fail('SOURCE_IDENTITY_CHANGED');
      identities.push(identity);
      if (hasData) {
        diagnostic.candidateState = 'business';
        business.push(entry);
      } else {
        diagnostic.candidateState = 'initialization';
        diagnostic.reason = 'verified_initialization';
        initializationPaths.push(entry.dbPath);
      }
    } catch (error) {
      // 无法验证的候选必须参与歧义判定，不能用其他候选绕过。
      unverified = true;
      diagnostic.reason = errorCode(error);
    }
    dependencies.onProgress?.(diagnostic);
  }
  if (unverified || business.length > 1) fail('SOURCE_ACCOUNT_AMBIGUOUS', {
    candidateCount: matching.length, reason: unverified ? 'candidate_unverified' : 'multiple_business_sources',
  });
  return business.length ? { entry: business[0]!, candidateSetHash: sha256(JSON.stringify(identities)), initializationPaths } : null;
}

/** 绑定主文件和元数据的物理身份，文件被替换时即使内容相同也重新发现。 */
function sourceCandidateIdentity(entry: SourceCandidate): string {
  const files = [entry.dbPath, `${entry.dbPath}.meta.json`].map(file => {
    assertFile(file);
    const stat = fs.statSync(file, { bigint: true });
    return [String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
  });
  const currentMeta = readObject(`${entry.dbPath}.meta.json`);
  if (JSON.stringify(currentMeta) !== JSON.stringify(entry.meta)) fail('SOURCE_IDENTITY_CHANGED', { reason: 'source_metadata_changed' });
  return sha256(JSON.stringify([pathKey(entry.dbPath), files, currentMeta]));
}

/** 目录拼写只用于定位候选，Windows 下还需核对实际物理目录。 */
function matchesNamespaceSpelling(directoryName: string, namespace: string): boolean {
  return directoryName === namespace || (process.platform === 'win32' && directoryName.toLowerCase() === namespace.toLowerCase());
}

/** 仅目录枚举接受 Windows 大小写别名，服务端和元数据的标识格式不变。 */
function isAccountDirectoryName(name: string): boolean {
  return ACCOUNT_NAMESPACE.test(process.platform === 'win32' ? name.toLowerCase() : name);
}

/** 校验来源文件和元数据，只允许 Windows 上指向同一物理目录的大小写差异。 */
function assertAccountSource(entry: SourceCandidate, accountNamespaces: string[]): void {
  if (entry.inspectionFailure) throw entry.inspectionFailure.error;
  const { dbPath, meta } = entry;
  if (!exists(dbPath)) fail('SOURCE_FILE_MISSING');
  assertSourceDbFiles(dbPath);
  if (!plainHeader(dbPath)) fail('SOURCE_FORMAT_UNKNOWN');
  if (meta.schemaVersion !== 2 || meta.storageMode !== 'plain_sqlite' || meta.initializationState !== 'ready'
    || !['ed25519', 'runtime'].includes(meta.deviceAuthMode)) fail('SOURCE_META_UNSUPPORTED');
  const namespace = meta.accountNamespace;
  if (!accountNamespaces.includes(namespace)) fail('SOURCE_IDENTITY_CHANGED', { reason: 'source_metadata_account_mismatch' });
  const directory = path.dirname(dbPath), name = path.basename(directory);
  if (!isAccountDirectoryName(name) || name === namespace) return;
  const expected = path.join(path.dirname(directory), namespace);
  if (!matchesNamespaceSpelling(name, namespace) || !exists(expected)
    || fs.realpathSync.native(directory) !== fs.realpathSync.native(expected)) fail('SOURCE_IDENTITY_CHANGED', { reason: 'source_directory_account_mismatch' });
}

/** 只有唯一且物理归属一致的来源，才读取其工作区与候选身份。 */
function selectSource(input: Input, config: SourceConfig, configPath: string, accountNamespaces: string[], plain: SourceCandidate[],
  dependencies: LegacyClientMigrationDependencies): Source | null {
  const selection = findAccountSource(plain, accountNamespaces, config.clientId, dependencies, 'discover');
  if (!selection) return null;
  const { entry, candidateSetHash } = selection;
  assertAccountSource(entry, accountNamespaces);
  const accountNamespace = entry.meta.accountNamespace;
  if (samePath(entry.dbPath, path.join(input.dataDir, 'codeflowai.db'))) fail('SOURCE_TARGET_OVERLAP');
  const source = withDatabase(entry.dbPath, true, db => {
    assertApplicationSource(db); integrity(db, true);
    if (metaValue(db, 'client_id') !== config.clientId) fail('SOURCE_CLIENT_ID_MISMATCH');
    const workspaces = new WorkspaceRepo(db).list({ includeDeleted: true }).map(inspectSourceWorkspace);
    if (!workspaces.length && !findApplicationBusinessData(db)) return null;
    const identity = workspaces.map(work => ({ id: work.id,
      path: work.directoryMissing ? pathKey(work.path) : fs.realpathSync.native(work.path), workspaceDbPath: work.workspaceDbPath,
      ...(work.directoryMissing ? { directoryMissing: true } : {}) }));
    const candidateId = sha256(JSON.stringify({ dbPath: fs.realpathSync.native(entry.dbPath), accountNamespace, clientId: config.clientId,
      serverOrigin: new URL(config.serverWs).origin, identity, candidateSetHash }));
    return { dbPath: entry.dbPath, configPath, accountNamespace, sourceClientId: config.clientId, serverWs: config.serverWs, workspaces, candidateId, candidateSetHash };
  });
  return source;
}

/** 封存前不能改选来源或遗漏已经变化的候选库。 */
function recheckSourceSelection(source: Source, accountNamespaces: string[], dependencies: LegacyClientMigrationDependencies) {
  const candidates = readSourceCandidates(path.dirname(source.configPath), accountNamespaces).plain;
  const selection = findAccountSource(candidates, accountNamespaces, source.sourceClientId, dependencies, 'quiesce');
  if (!selection || !samePath(selection.entry.dbPath, source.dbPath) || selection.entry.meta.accountNamespace !== source.accountNamespace
    || selection.candidateSetHash !== source.candidateSetHash) fail('SOURCE_IDENTITY_CHANGED', { reason: 'source_candidate_changed' });
  return selection;
}

/** 独占应用库后刷新最终注册清单，关闭期间新增的已提交工作区也进入同一闭包。 */
function refreshFrozenSource(source: Source, accountNamespaces: string[], dependencies: LegacyClientMigrationDependencies, locks: ClientProcessLock[]): void {
  let selection = recheckSourceSelection(source, accountNamespaces, dependencies);
  if (selection.initializationPaths?.length) {
    for (const dbPath of selection.initializationPaths) locks.push(acquireClientProcessLock({ dbPath, clientId: source.sourceClientId }));
    selection = recheckSourceSelection(source, accountNamespaces, { ...dependencies, onProgress: undefined });
  }
  const { entry } = selection;
  assertAccountSource(entry, accountNamespaces);
  source.workspaces = withDatabase(source.dbPath, true, db => {
    assertApplicationSource(db);
    if (metaValue(db, 'client_id') !== source.sourceClientId) fail('SOURCE_CLIENT_ID_MISMATCH');
    return new WorkspaceRepo(db).list({ includeDeleted: true }).map(inspectSourceWorkspace);
  });
  const paths = source.workspaces.filter(work => !work.directoryMissing).map(work => pathKey(fs.realpathSync.native(work.path)));
  if (new Set(paths).size !== paths.length) fail('SOURCE_WORKSPACE_PATH_AMBIGUOUS');
}

/** 来源主库的事务文件也必须属于原物理路径，避免快照读取外部文件。 */
function assertSourceDbFiles(dbPath: string): void {
  assertFile(dbPath);
  for (const suffix of SIDECARS) if (exists(dbPath + suffix)) assertFile(dbPath + suffix);
}

/** 保留已删除且缺目录的注册；其余工作区和分库必须证明物理归属。 */
function inspectSourceWorkspace(work: PersistedWorkspace): Source['workspaces'][number] {
  if (work.isDeleted && path.isAbsolute(work.path) && !exists(work.path)) {
    return { ...work, workspaceDbPath: null, directoryMissing: true };
  }
  assertDirectory(work.path);
  const candidates = ([WORKSPACE_CODEFLOWAI_DIRECTORY, WORKSPACE_RUNTIME_DIRECTORY] as const).flatMap(name => {
    const directory = inspectExistingWorkspaceCodeflowaiDirectory(work.path, name);
    if (!directory) return [];
    const [file, ...sidecars] = inspectWorkspaceCodeflowaiFiles(directory, ['workspace.db', ...SIDECARS.map(suffix => `workspace.db${suffix}`)]);
    if (!file && sidecars.some(Boolean)) fail('SOURCE_ORPHAN_SIDECAR', { workspaceId: work.id });
    return file ? [file.path] : [];
  });
  if (candidates.length > 1) fail('SOURCE_WORKSPACE_DATABASE_CONFLICT', { workspaceId: work.id });
  const workspaceDbPath = candidates[0] ?? null;
  if (workspaceDbPath) withDatabase(workspaceDbPath, true, workspace => { assertWorkspaceDbReadOnlySchema(workspace); assertWorkspaceOwnership(workspace, work.id); integrity(workspace, true); });
  return { ...work, workspaceDbPath };
}

/** 从冻结来源推导发布位置。无来源分库的历史日志沿用旧目录。 */
function workspaceMigrationDestination(work: Source['workspaces'][number]) {
  if (!work || typeof work.path !== 'string' || !path.isAbsolute(work.path)) fail('MIGRATION_JOURNAL_INVALID');
  // 旧 journal 可能没有该字段；按无来源分库兼容，非字符串仍显式失败。
  const workspaceDbPath = work.workspaceDbPath ?? null;
  for (const directoryName of [WORKSPACE_RUNTIME_DIRECTORY, WORKSPACE_CODEFLOWAI_DIRECTORY] as const) {
    const target = path.join(work.path, directoryName, 'workspace.db');
    if ((workspaceDbPath === null && directoryName === WORKSPACE_RUNTIME_DIRECTORY)
      || (typeof workspaceDbPath === 'string' && samePath(workspaceDbPath, target))) return { directoryName, target };
  }
  fail('MIGRATION_JOURNAL_INVALID');
}

/** 只接受原 Server 认证后返回的当前及已知历史命名空间。 */
async function resolveMigrationNamespaces(config: SourceConfig, dependencies: LegacyClientMigrationDependencies): Promise<string[]> {
  if (dependencies.resolveNamespace) {
    const namespace = await dependencies.resolveNamespace(config);
    if (!ACCOUNT_NAMESPACE.test(namespace)) fail('SOURCE_ACCOUNT_UNRESOLVED');
    return [namespace];
  }
  const url = new URL(config.serverWs);
  if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol) || url.username || url.password) fail('SOURCE_SERVER_INVALID');
  url.protocol = url.protocol.replace('ws', 'http'); url.pathname = '/api/client-db/startup-context'; url.search = '?legacyMigration=1'; url.hash = '';
  let response: Response;
  try { response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json',
    ...(dependencies.requestId ? { 'X-Request-Id': dependencies.requestId } : {}) },
    body: JSON.stringify({ platform: process.platform, arch: process.arch }), signal: AbortSignal.timeout(10_000), redirect: 'error' }); }
  catch (error) { throw migrationError('SOURCE_ACCOUNT_UNRESOLVED', error, { phase: 'account_context' }); }
  const responseContext = { phase: 'account_context', status: response.status, serverRequestId: response.headers.get('x-request-id') ?? undefined };
  if (!response.ok) fail('SOURCE_ACCOUNT_UNRESOLVED', responseContext);
  let body: Row;
  try { body = await response.json() as Row; } catch (error) { throw migrationError('SOURCE_ACCOUNT_UNRESOLVED', error, responseContext); }
  if (body?.ok !== true || typeof body.accountNamespace !== 'string' || !ACCOUNT_NAMESPACE.test(body.accountNamespace)) fail('SOURCE_ACCOUNT_UNRESOLVED', responseContext);
  if (!Object.hasOwn(body, 'legacyAccountNamespace')) return [body.accountNamespace];
  if (typeof body.legacyAccountNamespace !== 'string' || !ACCOUNT_NAMESPACE.test(body.legacyAccountNamespace)) fail('SOURCE_ACCOUNT_CONTEXT_INVALID');
  return [body.accountNamespace, body.legacyAccountNamespace];
}

/** 只停止来源 DB 锁与 daemon owner 能互证的实例，排除复用的 PID。 */
async function stopLegacyOwner(source: Source, dependencies: LegacyClientMigrationDependencies, initializationPaths: string[] = []): Promise<void> {
  const sourceDir = path.dirname(source.configPath), daemonPath = path.join(sourceDir, 'client-daemon.json');
  /** 记录归属探测失败的 PID，由迁移边界记录请求和阶段。 */
  const runningOwner = (pid: unknown, startedAt: unknown): boolean => {
    try { return isRecordedProcessRunning(pid, startedAt); }
    catch (error) {
      throw migrationError('SOURCE_OWNER_UNVERIFIED', error, { recordId: String(pid), reason: 'process_identity_probe_failed' });
    }
  };
  const liveLocks = [source.dbPath, ...initializationPaths, ...source.workspaces.flatMap(work => work.workspaceDbPath ? [work.workspaceDbPath] : [])]
    .map(dbPath => ({ dbPath, lockPath: buildClientProcessLockPath(dbPath) }))
    .filter(entry => exists(entry.lockPath)).map(entry => ({ ...entry, lock: readObject(entry.lockPath) }))
    .filter(entry => runningOwner(entry.lock.pid, entry.lock.startedAt));
  const state = exists(daemonPath) ? readObject(daemonPath) : null;
  if (!state) { if (liveLocks.length) fail('SOURCE_OWNER_UNVERIFIED'); return; }
  const supervisorRunning = runningOwner(state.supervisorPid, state.startedAt);
  const clientPid = state.schemaVersion === 2 ? state.clientPid : state.clientPid ?? state.pid;
  const clientStartedAt = state.clientStartedAt ?? (state.schemaVersion === 2 ? undefined : state.startedAt);
  if (!supervisorRunning && !runningOwner(clientPid, clientStartedAt)) {
    if (liveLocks.length) fail('SOURCE_OWNER_UNVERIFIED'); return;
  }
  if (!supervisorRunning || state.schemaVersion !== 2 || typeof state.supervisorToken !== 'string' || !Number.isInteger(state.supervisorPid)
    || !liveLocks.length || liveLocks.some(entry => entry.lock.pid !== state.clientPid || entry.lock.clientId !== source.sourceClientId
      || !samePath(entry.lock.dbPath, entry.dbPath))) fail('SOURCE_OWNER_UNVERIFIED');
  const supervisorLock = path.join(sourceDir, 'client-daemon-supervisor.lock');
  const owner = readObject(supervisorLock);
  if (owner.token !== state.supervisorToken || owner.pid !== state.supervisorPid
      || !runningOwner(owner.pid, owner.startedAt)) fail('SOURCE_OWNER_UNVERIFIED');
  const { requestVerifiedDaemonSupervisorStop } = await import('../clientDaemon.js');
  await requestVerifiedDaemonSupervisorStop(supervisorLock, state.supervisorToken, state.supervisorPid);
  const deadline = Date.now() + 15_000;
  while (isProcessRunning(state.supervisorPid) || isProcessRunning(state.clientPid)) {
    checkpoint(dependencies);
    if (Date.now() >= deadline) {
      if (runningOwner(state.supervisorPid, owner.startedAt) || runningOwner(state.clientPid, clientStartedAt)) fail('SOURCE_STOP_TIMEOUT');
      return;
    }
    await delay(50);
  }
}

/** SQLite 自身生成含 WAL 已提交内容的一致性副本；已存在归档只接受完整有效库。 */
/** 归档 SQLite 原库；仅工作区源快照允许可识别的孤儿行等待转换副本清理。 */
function snapshot(source: string, target: string, allowMissingParents = false, verifySource?: () => void): void {
  assertFile(source);
  if (exists(target)) { withDatabase(target, true, db => integrity(db, allowMissingParents)); return; }
  const temporary = `${target}.snapshot`;
  if (exists(temporary)) fs.unlinkSync(temporary);
  withDatabase(source, true, db => {
    verifySource?.();
    integrity(db, allowMissingParents);
    db.prepare('VACUUM INTO ?').run(temporary);
    verifySource?.();
  });
  withDatabase(temporary, true, db => integrity(db, allowMissingParents)); syncFile(temporary); fs.renameSync(temporary, target); syncDirectory(path.dirname(target));
}

/** 使用现有 schema 转换快照；覆盖基线固定取原始归档，不接纳中断后的来源写入。 */
async function convertSnapshots(input: Input, journal: Journal, dependencies: LegacyClientMigrationDependencies): Promise<PublishedFile[]> {
  const startedAt = Date.now();
  let workspaceIndex: number | undefined;
  /** 记录 SQLite 大步骤开始及完成时间，工作区/查询状态随 Worker 进度发送。 */
  const report: ConversionReport = (phase, table, processed = 0, threadId, threadPosition, threadCount) => {
    checkpoint(dependencies);
    progress(dependencies, 'convert', 0, journal.source.workspaces.length, journal,
      { phase, table, processed, elapsedMs: Date.now() - startedAt,
        ...(threadId ? { threadId } : {}), ...(threadPosition === undefined ? {} : { threadIndex: threadPosition }),
        ...(threadCount === undefined ? {} : { threadCount }),
        ...(workspaceIndex === undefined ? {} : { workspaceIndex: workspaceIndex + 1 }) });
  };
  report('application_snapshot');
  const archive = archiveDirectory(input, journal), appPath = path.join(archive, 'target-application.db');
  const skipReportPath = path.join(archive, MIGRATION_SKIPPED_RECORDS);
  removeOwnedTemporary(skipReportPath);
  const skipped = new Map<string, MigrationSkippedRecord>();
  /** 同一跳过事实只记录一次，避免历史缺失数量大时逐项扫描清单。 */
  const recordSkipped: RecordSkipped = entry => { skipped.set(JSON.stringify(entry), entry); };
  /** 持久化脱敏的跳过清单，写入失败会阻断发布。 */
  const persistSkipped = (): void => {
    if (skipped.size) writeAtomic(skipReportPath, { schemaVersion: 1, migrationId: journal.migrationId, skipped: [...skipped.values()] });
  };
  removeOwnedTemporary(appPath);
  fs.copyFileSync(path.join(snapshotDirectory(input, journal), 'source-application.db'), appPath, fs.constants.COPYFILE_EXCL);
  const files: PublishedFile[] = [];
  const eventSequences = new Set<number>();
  const app = openSqliteDb(appPath, { fileMustExist: true });
  let failure: unknown;
  try {
    report('schema');
    assertApplicationSource(app); migrateClientDb(app); dropRetiredTables(app);
    assertKnownTables(app);
    if ((app.prepare("SELECT operation_id FROM workspace_directory_migrations WHERE state NOT IN ('completed','cancelled','failed') LIMIT 1").get())) fail('SOURCE_WORKSPACE_MOVE_ACTIVE');
    const mapping = new Map(journal.source.workspaces.map(work => [String(work.id), mappedWorkspaceId(work.id, journal.source.sourceClientId, input.targetClientId)]));
    const targetWorkspaceIds = new Set(mapping.values());
    let highWater = Math.max(validCounter(metaValue(app, 'event_seq')), referenceHighWater(app));
    for (const table of CACHE_TABLES) app.prepare(`DELETE FROM ${quote(table)}`).run();
    app.pragma('foreign_keys = OFF');
    try {
      for (const [oldId, newId] of mapping) new WorkspaceRepo(app).migrateWorkspaceId(oldId as WorkspaceId, newId as WorkspaceId);
    }
    finally { app.pragma('foreign_keys = ON'); }
    await rewriteBusinessReferences(app, mapping, targetWorkspaceIds, report, dependencies);
    app.exec('CREATE TEMP TABLE migration_peer_rows(table_name TEXT, source_row INTEGER, workspace_id TEXT, PRIMARY KEY(table_name,source_row,workspace_id))');
    const retainedWorkspaceIds = journal.source.workspaces.filter(work => work.directoryMissing).map(work => mapping.get(work.id)!);
    for (let index = 0; index < journal.source.workspaces.length; index++) {
      checkpoint(dependencies);
      const source = journal.source.workspaces[index]!, id = mapping.get(source.id)!;
      workspaceIndex = index;
      if (source.directoryMissing) {
        progress(dependencies, 'convert', index + 1, journal.source.workspaces.length, journal,
          { phase: 'workspace_completed', workspaceIndex: index + 1, elapsedMs: Date.now() - startedAt });
        await yieldLoop();
        continue;
      }
      report('workspace_schema', undefined, 0, undefined, undefined, journal.source.workspaces.length);
      const { directoryName, target } = workspaceMigrationDestination(source);
      const directory = ensureWorkspaceCodeflowaiDirectory(source.path, directoryName);
      const staged = path.join(directory.directoryPath, `legacy-migration-${journal.migrationId}.db`);
      removeOwnedTemporary(staged);
      const workspace = openSqliteDb(staged);
      const copyState: WorkspaceCopyState = { skippedLocalTaskIds: new Set(), skippedAccountRuntimeKeys: new Set() };
      let workFailure: unknown;
      try {
        migrateClientDb(workspace, { scope: 'workspace' }); ensureWorkspaceCoreQueueTables(workspace); ensureWorkspaceAdditionalTables(workspace);
        if (source.workspaceDbPath) {
          const converted = path.join(archive, `converted-workspace-${index}.db`); removeOwnedTemporary(converted);
          fs.copyFileSync(path.join(snapshotDirectory(input, journal), `source-workspace-${index}.db`), converted, fs.constants.COPYFILE_EXCL);
          await withDatabaseAsync(converted, false, async previous => {
            assertKnownTables(previous); assertWorkspaceOwnership(previous, source.id);
            dropRetiredTables(previous);
            migrateClientDb(previous, { scope: 'workspace' }); ensureWorkspaceCoreQueueTables(previous); ensureWorkspaceAdditionalTables(previous);
            await rewriteBusinessReferences(previous, mapping, targetWorkspaceIds, report, dependencies);
            for (const table of listTables(previous)) {
              const cols = columns(previous, table);
              if (cols.includes('workspace_id')) previous.prepare(`UPDATE ${quote(table)} SET workspace_id=? WHERE workspace_id=?`).run(id, source.id);
              if (cols.includes('workspace_scope_id')) previous.prepare(`UPDATE ${quote(table)} SET workspace_scope_id=? WHERE workspace_scope_id=?`).run(id, source.id);
            }
            const oldFloor = readWorkspaceEventSeqFloor(previous);
            if (oldFloor > 0) recordWorkspaceEventSeqFloor(workspace, oldFloor);
          });
          app.prepare('ATTACH DATABASE ? AS migration_peer').run(converted);
          try { copyWorkspaceRows(app, workspace, id, false, report, copyState, recordSkipped, true); }
          finally { app.exec('DETACH DATABASE migration_peer'); }
          withDatabase(converted, true, previous => copyWorkspaceRows(previous, workspace, id, true, report, copyState, recordSkipped));
        } else copyWorkspaceRows(app, workspace, id, false, report, copyState, recordSkipped);
        highWater = Math.max(highWater, referenceHighWater(workspace));
        skipMissingWorkspaceRecords(workspace, id, recordSkipped);
        report('pause', undefined, 0, undefined, undefined, journal.source.workspaces.length);
        pauseExecution(workspace, input, id);
        await verifyWorkspace(workspace, id, source.path, report, dependencies, recordSkipped);
        persistSkipped();
        collectMigrationEventSequences(workspace, eventSequences, report);
        const floor = referenceHighWater(workspace); if (floor > 0) recordWorkspaceEventSeqFloor(workspace, floor);
        highWater = Math.max(highWater, floor);
        integrity(workspace);
      } catch (error) { workFailure = error; throw error; }
      finally { closeDatabase(workspace, workFailure); }
      syncFile(staged); assertWorkspaceCodeflowaiDirectory(directory);
      files.push({ target, staged, sha256: sha256File(staged), originalSha256: source.workspaceDbPath
        ? sha256File(path.join(snapshotDirectory(input, journal), `original-workspace-${index}.db`)) : null, published: false });
      progress(dependencies, 'convert', index + 1, journal.source.workspaces.length, journal,
        { phase: 'workspace_completed', workspaceIndex: index + 1, elapsedMs: Date.now() - startedAt });
      await yieldLoop();
    }
    workspaceIndex = undefined;
    cleanApplicationWorkspaceRows(app, journal.source.workspaces.filter(work => !work.directoryMissing).map(work => mapping.get(work.id)!),
      retainedWorkspaceIds, report);
    if (retainedWorkspaceIds.length) {
      highWater = Math.max(highWater, referenceHighWater(app), collectMigrationEventSequences(app, eventSequences, report, retainedWorkspaceIds));
    }
    skipMissingWorkspaceRecords(app, null, recordSkipped, targetWorkspaceIds);
    persistSkipped();
    report('application_finalize');
    pauseExecution(app, input, null);
    app.prepare("UPDATE meta SET value=? WHERE key='client_id'").run(input.targetClientId);
    app.prepare("UPDATE meta SET value=? WHERE key='event_seq'").run(String(highWater));
    app.prepare("UPDATE engine_keys SET is_active=0, api_key='', secret_ref=NULL WHERE source='builtin'").run();
    integrity(app);
    app.pragma('wal_checkpoint(TRUNCATE)'); app.pragma('journal_mode = DELETE');
  } catch (error) { failure = error; throw error; }
  finally { closeDatabase(app, failure); }
  syncFile(appPath);
  const targetConfig = path.join(input.dataDir, 'config.json');
  if (exists(targetConfig) && readObject(targetConfig).clientId !== input.targetClientId) fail('TARGET_IDENTITY_CONFLICT');
  const configStaged = path.join(archive, 'target-config.json');
  writeAtomic(configStaged, { ...(exists(targetConfig) ? readObject(targetConfig) : {}), clientId: input.targetClientId, apiKey: '', serverWs: journal.source.serverWs });
  files.push({ target: targetConfig, staged: configStaged, sha256: sha256File(configStaged), originalSha256: exists(targetConfig) ? sha256File(targetConfig) : null, published: false });
  const metaStaged = path.join(archive, 'target-meta.json');
  writeAtomic(metaStaged, { schemaVersion: 3, storageMode: 'plain_sqlite', ownership: 'local_os_user', initializationState: 'ready' });
  files.push({ target: path.join(input.dataDir, 'codeflowai.db.meta.json'), staged: metaStaged, sha256: sha256File(metaStaged), originalSha256: journal.targetInitialization?.metaSha256 ?? null, published: false });
  files.push({ target: path.join(input.dataDir, 'codeflowai.db'), staged: appPath, sha256: sha256File(appPath), originalSha256: journal.targetInitialization?.dbSha256 ?? null, published: false });
  if (skipped.size) process.stderr.write(JSON.stringify({ level: 'warn', errorCode: 'MIGRATION_SOURCE_RECORDS_SKIPPED',
    requestId: journal.migrationId, stage: 'convert', skippedCount: skipped.size, report: MIGRATION_SKIPPED_RECORDS }) + '\n');
  return files;
}

/** 跳过已确认缺失正文的子记录，保留父会话和其余历史，原件仍在冻结快照中。 */
function skipMissingWorkspaceRecords(db: SqliteDb, workspaceId: string | null, recordSkipped: RecordSkipped,
  knownWorkspaceIds?: ReadonlySet<string>): void {
  db.pragma('foreign_keys = OFF');
  try { db.transaction(() => {
    const missing = [
      ['chat_workflow_actions', 'NOT EXISTS (SELECT 1 FROM chat_workflow_tasks t WHERE t.id=chat_workflow_actions.task_id)', 'parent_record_skipped'],
      ...['thread_draft_attachments', 'thread_message_queue_attachments'].map(table =>
        [table, `NOT EXISTS (SELECT 1 FROM file_blobs b WHERE b.blob_id=${table}.blob_id)`, 'missing_blob'] as const),
      ['turn_file_changes', ['before_blob_id', 'after_blob_id', 'accepted_blob_id'].map(column =>
        `${column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM file_blobs b WHERE b.blob_id=turn_file_changes.${column})`).map(sql => `(${sql})`).join(' OR '), 'missing_blob'],
    ] as const;
    /** 先记录业务键，再从同一转换事务删除已确认无法恢复的行。 */
    const remove = (table: string, row: Row, reason: keyof typeof SKIP_CAUSES): void => {
      recordSkipped({ workspaceId: workspaceId ?? (knownWorkspaceIds?.has(row.workspace_id) ? row.workspace_id : null), table,
        recordId: migrationRecordId(db, table, row, row.migration_rowid), reason, rootCauseCode: SKIP_CAUSES[reason] });
      db.prepare(`DELETE FROM ${quote(table)} WHERE rowid=?`).run(row.migration_rowid);
    };
    const failQueuedSend = db.prepare(`UPDATE thread_message_queue SET status='failed',
      failure_code='LEGACY_MIGRATION_ATTACHMENT_MISSING',failure_reason='历史待发送消息的附件正文缺失',updated_at=?
      WHERE id=? AND status IN ('pending','sending')`);
    for (const [table, predicate, reason] of missing) {
      const rows = db.prepare(`SELECT rowid AS migration_rowid,* FROM ${quote(table)} WHERE ${predicate}`).all() as Row[];
      for (const row of rows) {
        if (table === 'thread_message_queue_attachments') failQueuedSend.run(Date.now(), row.queue_item_id);
        remove(table, row, reason);
      }
    }
    const snapshots = db.prepare('SELECT event_seq FROM conversation_diff_snapshots WHERE thread_id=? AND diff_key=?');
    const missingDiffs: Row[] = [];
    const diffs = db.prepare(`SELECT e.seq AS migration_rowid,e.seq,e.thread_id,e.workspace_id,e.engine,e.event_json,
      t.id AS parent_id,t.workspace_id AS parent_workspace_id,t.engine AS parent_engine
      FROM conversation_events e LEFT JOIN threads t ON t.id=e.thread_id WHERE e.type='item.diff.created'`).iterate() as IterableIterator<Row>;
    for (const row of diffs) {
      const event = JSON.parse(row.event_json);
      if (event?.payload?.diffRef?.kind !== 'client_latest_snapshot') continue;
      if (!row.parent_id) continue; // 交给外键清理，记录真实缺失的父项。
      const ref = event.payload.diffRef;
      if (event.schema !== 1 || event.type !== 'item.diff.created' || event.seq !== row.seq || !Number.isSafeInteger(event.seq) || event.seq <= 0
        || event.threadId !== row.thread_id || event.workspaceId !== row.workspace_id || event.workspaceId !== row.parent_workspace_id
        || !['codex', 'claude'].includes(event.engine) || event.engine !== row.engine || event.engine !== row.parent_engine
        || !Number.isSafeInteger(event.ts) || event.ts < 0 || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0
        || typeof ref.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(ref.sha256)) {
        fail('SOURCE_CANONICAL_EVENT_INVALID', { phase: 'presentation', table: 'conversation_events',
          workspaceId: row.workspace_id, threadId: row.thread_id, recordId: String(row.seq), reason: 'event_envelope' });
      }
      const key = resolveConversationDiffKey(event.payload);
      if (!key) continue;
      const snapshot = snapshots.get(row.thread_id, key) as { event_seq: number } | undefined;
      if (!snapshot || snapshot.event_seq < row.seq) {
        const { event_json: _body, ...identity } = row;
        missingDiffs.push(identity);
      }
    }
    for (const row of missingDiffs) remove('conversation_events', row, 'missing_diff_snapshot');
    skipRowsWithMissingParents(db, workspaceId, recordSkipped, knownWorkspaceIds);
  })(); } finally { db.pragma('foreign_keys = ON'); }
}

/** 跨分库及仍保留在主库的工作区核对已提交事件序号，返回本次扫描的上限。 */
function collectMigrationEventSequences(db: SqliteDb, seen: Set<number>, report: ConversionReport, workspaceIds?: string[]): number {
  const where = workspaceIds ? ` WHERE workspace_id IN (${workspaceIds.map(() => '?').join(',')})` : '';
  const ids = workspaceIds ?? [];
  const events = db.prepare(`SELECT seq,workspace_id FROM conversation_events${where}
    UNION ALL SELECT seq,workspace_id FROM raw_engine_events${where}`).iterate(...ids, ...ids) as IterableIterator<Row>;
  report('event_sequences', 'conversation_events');
  let maximum = 0, count = 0;
  for (const row of events) {
    const seq = validCounter(String(row.seq));
    if (seen.has(seq)) fail('SOURCE_EVENT_SEQUENCE_CONFLICT', { workspaceId: row.workspace_id });
    seen.add(seq);
    maximum = Math.max(maximum, seq);
    if (++count % 1_024 === 0) report('event_sequences', 'conversation_events', count);
  }
  return maximum;
}

/** 按行复制；SQLite 约束拒绝时记账跳过该行，数据库和 I/O 故障仍终止迁移。 */
function copyWorkspaceRows(source: SqliteDb, target: SqliteDb, id: string, whole: boolean, report: ConversionReport,
  state: WorkspaceCopyState, recordSkipped: RecordSkipped, withPeer = false): void {
  target.pragma('foreign_keys = OFF');
  try {
    target.transaction(() => {
      for (const table of WORKSPACE_TABLES) {
        if (!hasTable(source, table)) continue;
        const local = whole ? '1' : workspacePredicate(source, table, id);
        const predicate = withPeer ? workspacePredicate(source, table, id, true) : local;
        if (!predicate) fail('SOURCE_TABLE_OWNERSHIP_UNSUPPORTED');
        if (withPeer && predicate !== local) {
          const shared = table === 'file_blobs';
          if (!shared && source.prepare(`SELECT 1 FROM main.${quote(table)}
            WHERE (${predicate}) AND (${local}) IS NOT TRUE AND rowid IN
            (SELECT source_row FROM temp.migration_peer_rows WHERE table_name=? AND workspace_id<>?) LIMIT 1`).get(table, id)) {
            fail('SOURCE_WORKSPACE_OWNERSHIP_CONFLICT', { workspaceId: id, table });
          }
          source.prepare(`INSERT INTO temp.migration_peer_rows SELECT ?,rowid,? FROM main.${quote(table)}
            WHERE (${predicate}) AND (${local}) IS NOT TRUE`).run(table, id);
        }
        report('copy', table);
        const rows = source.prepare("SELECT * FROM main." + quote(table) + " WHERE " + predicate).iterate() as IterableIterator<Row>;
        const names = columns(source, table), targetNames = columns(target, table);
        if (names.some(name => !targetNames.includes(name))) fail('SOURCE_SCHEMA_UNSUPPORTED');
        const before = tableCount(target, table);
        const insert = target.prepare(`INSERT OR IGNORE INTO ${quote(table)} (${names.map(quote).join(',')}) VALUES (${names.map(() => '?').join(',')})`);
        const existingDiff = table === 'conversation_diff_snapshots'
          ? target.prepare('SELECT * FROM conversation_diff_snapshots WHERE thread_id=? AND diff_key=?') : undefined;
        const replaceDiff = existingDiff ? target.prepare(`UPDATE conversation_diff_snapshots
          SET event_seq=?,diff_text=?,diff_sha256=?,diff_bytes=?,updated_at=? WHERE thread_id=? AND diff_key=?`) : undefined;
        let copied = 0;
        let scanned = 0;
        for (const row of rows) {
          scanned++;
          const previous = existingDiff?.get(row.thread_id, row.diff_key) as Row | undefined;
          if (previous) {
            if (row.event_seq > previous.event_seq) {
              replaceDiff!.run(row.event_seq, row.diff_text, row.diff_sha256, row.diff_bytes, row.updated_at, row.thread_id, row.diff_key);
            } else if (row.event_seq === previous.event_seq && (row.diff_text !== previous.diff_text
              || row.diff_sha256 !== previous.diff_sha256 || row.diff_bytes !== previous.diff_bytes)) {
              fail('SOURCE_CANONICAL_EVENT_INVALID', { workspaceId: id, table, threadId: row.thread_id, reason: 'diff_snapshot_conflict' });
            }
            continue;
          }
          if (table === 'scheduled_task_runtime_states' && skippedScheduledTaskParent(target, row.task_id, state)) {
            recordSkipped({ workspaceId: id, table, recordId: migrationRecordId(source, table, row, scanned),
              reason: 'parent_record_skipped', rootCauseCode: 'MIGRATION_PARENT_RECORD_SKIPPED' });
            continue;
          }
          const result = insert.run(...names.map(name => row[name]));
          if (Number(result.changes ?? 0) === 0) {
            recordSkipped({ workspaceId: id, table, recordId: migrationRecordId(source, table, row, scanned),
              reason: 'constraint', rootCauseCode: 'SQLITE_CONSTRAINT_IGNORED' });
            if (table === 'scheduled_task_configs' && typeof row.id === 'string') state.skippedLocalTaskIds.add(row.id);
            if (table === 'scheduled_task_account_configs' && typeof row.task_id === 'string'
              && [row.server_origin, row.owner_user_id, row.client_id, row.device_id].every(value => typeof value === 'string' && value)) {
              state.skippedAccountRuntimeKeys.add(scheduledTaskAccountRuntimeKey(row.task_id,
                { serverOrigin: row.server_origin, ownerUserId: row.owner_user_id, clientId: row.client_id, deviceId: row.device_id }));
            }
          } else copied++;
          if (scanned % 1_024 === 0) report('copy', table, scanned);
        }
        const count = Number((target.prepare(`SELECT COUNT(*) AS count FROM ${quote(table)}`).get() as Row).count);
        if (count - before !== copied) fail('MIGRATION_ROW_COUNT_MISMATCH');
        report('copy', table, scanned);
      }
      if (whole && hasTable(source, 'meta')) {
        for (const row of source.prepare('SELECT key,value FROM meta').all() as Array<{ key: string; value: string }>) {
          if (!row.key.startsWith('engine_native_fallback_block:')) continue;
          target.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(row.key, row.value);
        }
      }
    })();
  } finally { target.pragma('foreign_keys = ON'); }
}

/** 只在转换副本中递归移除无法关联父记录的历史行。 */
function skipRowsWithMissingParents(target: SqliteDb, workspaceId: string | null, recordSkipped: RecordSkipped,
  knownWorkspaceIds?: ReadonlySet<string>): void {
  while (true) {
    const violations = target.prepare('PRAGMA foreign_key_check').all() as Array<{ table: string; rowid: number | null }>;
    if (!violations.length) return;
    let removed = 0;
    const visited = new Map<string, Set<number>>();
    for (const violation of violations) {
      if (!WORKSPACE_TABLES.includes(violation.table) || !Number.isSafeInteger(violation.rowid)) fail('MIGRATION_FOREIGN_KEY_ROW_UNIDENTIFIABLE');
      let seen = visited.get(violation.table);
      if (!seen) { seen = new Set(); visited.set(violation.table, seen); }
      if (seen.has(violation.rowid!)) continue;
      seen.add(violation.rowid!);
      const row = target.prepare(`SELECT * FROM ${quote(violation.table)} WHERE rowid=?`).get(violation.rowid!) as Row | undefined;
      if (!row) fail('MIGRATION_FOREIGN_KEY_ROW_UNIDENTIFIABLE');
      const result = target.prepare(`DELETE FROM ${quote(violation.table)} WHERE rowid=?`).run(violation.rowid!);
      if (Number(result.changes ?? 0) !== 1) fail('MIGRATION_FOREIGN_KEY_ROW_UNIDENTIFIABLE');
      recordSkipped({ workspaceId: workspaceId ?? (knownWorkspaceIds?.has(row.workspace_id) ? row.workspace_id : null),
        table: violation.table, recordId: migrationRecordId(target, violation.table, row, Number(violation.rowid)),
        reason: 'parent_record_skipped', rootCauseCode: 'MIGRATION_PARENT_RECORD_SKIPPED' });
      removed++;
    }
    if (!removed) fail('MIGRATION_FOREIGN_KEY_ROW_UNIDENTIFIABLE');
  }
}

/** 集中库按已有实体键关联；无 FK 的业务表在这里明确归属，禁止扫表后默认丢弃。 */
function workspacePredicate(db: SqliteDb, table: string, id: string, withPeer = false): string | null {
  const literal = sqlString(id), cols = columns(db, table);
  /** 已有主库记录确定归属时优先采用它；历史分库补齐主库缺少的父记录。 */
  const owned = (name: string, key: string, predicate: string): string =>
    `SELECT ${key} FROM main.${name} WHERE ${predicate}` + (withPeer
      ? ` UNION ALL SELECT ${key} FROM migration_peer.${name} p WHERE ${predicate}
        AND NOT EXISTS (SELECT 1 FROM main.${name} m WHERE m.${key}=p.${key})`
      : '');
  if (table === 'scheduled_task_runtime_states') {
    const accountKeys = (db.prepare('SELECT * FROM scheduled_task_account_configs WHERE workspace_id=?').all(id) as Row[])
      .map(row => sqlString(scheduledTaskAccountRuntimeKey(row.task_id, { serverOrigin: row.server_origin, ownerUserId: row.owner_user_id, clientId: row.client_id, deviceId: row.device_id })));
    return `task_id IN (SELECT '__local_scheduled_task__:' || id FROM scheduled_task_configs WHERE workspace_scope_id=${literal})${accountKeys.length ? ` OR task_id IN (${accountKeys.join(',')})` : ''}`;
  }
  if (table === 'workspace_execution_profiles') return `(scope_type='local_workspace' AND scope_id=${literal})
    OR (scope_type='shared_workspace' AND scope_id IN (SELECT shared_workspace_id FROM threads WHERE workspace_id=${literal}
      UNION SELECT shared_workspace_id FROM thread_groups WHERE workspace_id=${literal}))`;
  if (table === 'scheduled_task_configs') return `workspace_scope_type='local_workspace' AND workspace_scope_id=${literal}`;
  if (cols.includes('workspace_id')) return `workspace_id=${literal}`;
  const threads = owned('threads', 'id', `workspace_id=${literal}`);
  if (table === 'file_blobs') return `blob_id IN (
    SELECT before_blob_id FROM turn_file_changes WHERE thread_id IN (${threads}) UNION
    SELECT after_blob_id FROM turn_file_changes WHERE thread_id IN (${threads}) UNION
    SELECT accepted_blob_id FROM turn_file_changes WHERE thread_id IN (${threads}) UNION
    SELECT blob_id FROM thread_draft_attachments WHERE thread_id IN (${threads}) UNION
     SELECT blob_id FROM thread_message_queue_attachments WHERE queue_item_id IN
       (${owned('thread_message_queue', 'id', `workspace_id=${literal}`)}))`;
  if (table === 'thread_message_queue_attachments') return `queue_item_id IN (${owned('thread_message_queue', 'id', `workspace_id=${literal}`)})`;
  if (table === 'chat_workflow_actions') return `task_id IN (${owned('chat_workflow_tasks', 'id', `workspace_id=${literal}`)})`;
  if (cols.includes('instance_id')) return `instance_id IN (${owned('orch_instances', 'id', `workspace_id=${literal}`)})`;
  if (cols.includes('artifact_id')) {
    const instances = owned('orch_instances', 'id', `workspace_id=${literal}`);
    return `artifact_id IN (${owned('orch_artifacts', 'id', `instance_id IN (${instances})`)})`;
  }
  if (cols.includes('session_id')) return `session_id IN (${owned('orch_requirement_analysis_sessions', 'id', `workspace_id=${literal}`)})`;
  if (cols.includes('job_id')) return `job_id IN (${owned('orch_asset_generation_jobs', 'id', `workspace_id=${literal}`)})`;
  if (cols.includes('skill_id')) return `skill_id IN (${owned('orch_skills', 'id', `workspace_id=${literal}`)})`;
  if (cols.includes('snapshot_id')) return `snapshot_id IN (${owned('controlled_experiment_snapshots', 'id', `workspace_id=${literal}`)})`;
  if (cols.includes('thread_id')) return `thread_id IN (${threads})`;
  return null;
}

/** 已跳过配置的调度状态没有可验证的父配置，随父记录一起跳过。 */
function skippedScheduledTaskParent(target: SqliteDb, taskId: unknown, state: WorkspaceCopyState): boolean {
  if (typeof taskId !== 'string') return false;
  const localPrefix = '__local_scheduled_task__:', accountPrefix = '__account_scheduled_task__:';
  if (taskId.startsWith(localPrefix) && state.skippedLocalTaskIds.has(taskId.slice(localPrefix.length))) {
    return !target.prepare('SELECT 1 FROM scheduled_task_configs WHERE id=?').get(taskId.slice(localPrefix.length));
  }
  if (taskId.startsWith(accountPrefix) && state.skippedAccountRuntimeKeys.has(taskId)) {
    const ownerAndTask = JSON.parse(taskId.slice(accountPrefix.length)) as unknown[];
    if (ownerAndTask.length !== 5 || ownerAndTask.some(value => typeof value !== 'string')) return false;
    const exists = target.prepare(`SELECT 1 FROM scheduled_task_account_configs WHERE
      server_origin=? AND owner_user_id=? AND client_id=? AND device_id=? AND task_id=?`).get(...ownerAndTask);
    return !exists;
  }
  return false;
}

/** 诊断只保留稳定主键；自由文本主键改用表内扫描序号避免泄漏正文。 */
function migrationRecordId(db: SqliteDb, table: string, row: Row, rowIndex: number): string {
  const keys = (db.prepare(`PRAGMA table_info(${quote(table)})`).all() as Array<{ name: string; pk: number }>)
    .filter(column => column.pk > 0).sort((left, right) => left.pk - right.pk);
  const values = keys.map(column => row[column.name]);
  const value = values.length === 1 ? String(values[0]) : JSON.stringify(values);
  return value && value.length <= 256 && /^[A-Za-z0-9_:.\/-]+$/.test(value) ? value : `row:${rowIndex}`;
}

/** 只移除已复制到分库的数据；仍由主库历史引用的共享行继续保留。 */
function cleanApplicationWorkspaceRows(db: SqliteDb, movedIds: string[], retainedIds: string[], report: ConversionReport): void {
  const selected = new Map<string, Row[]>();
  for (const table of WORKSPACE_TABLES) {
    if (!hasTable(db, table)) continue;
    const conditions = movedIds.map(id => workspacePredicate(db, table, id)).filter(Boolean);
    if (!conditions.length) continue;
    const shared = table === 'file_blobs' || table === 'workspace_execution_profiles';
    const retained = shared ? retainedIds.map(id => workspacePredicate(db, table, id)).filter(Boolean) : [];
    const guard = retained.length ? ` AND (${retained.map(value => `(${value})`).join(' OR ')}) IS NOT TRUE` : '';
    selected.set(table, db.prepare(`SELECT rowid AS migration_rowid FROM ${quote(table)}
      WHERE ((${conditions.map(value => `(${value})`).join(' OR ')}) OR rowid IN
        (SELECT source_row FROM temp.migration_peer_rows WHERE table_name=?))${guard}`).all(table) as Row[]);
  }
  db.pragma('foreign_keys = OFF');
  try { db.transaction(() => {
    for (const [table, rows] of selected) {
      report('application_cleanup', table);
      const statement = db.prepare(`DELETE FROM ${quote(table)} WHERE rowid=?`);
      for (const row of rows) statement.run(row.migration_rowid);
    }
    for (const table of CACHE_TABLES) db.prepare("DELETE FROM " + quote(table)).run();
  })(); } finally { db.pragma('foreign_keys = ON'); }
}

/** 汇总同需求实例的冻结范围；没有实例证据的旧需求保持未知，不能据此认领本机。 */
function collectIntakeScopeEvidence(db: SqliteDb): Map<string, { local: boolean; shared: boolean }> {
  const evidence = new Map<string, { local: boolean; shared: boolean }>();
  if (!hasTable(db, 'orch_instances')) return evidence;
  const classify = (scope: any): 'local' | 'shared' | null => scope?.scopeType === 'local_workspace' ? 'local'
    : scope?.scopeType === 'shared_workspace' ? 'shared' : null;
  const parse = (raw: unknown): any => {
    if (typeof raw !== 'string' || !raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  };
  for (const row of db.prepare('SELECT intake_snapshot_json,runtime_config_json FROM orch_instances').iterate() as IterableIterator<Row>) {
    const snapshot = parse(row.intake_snapshot_json);
    const id = String(snapshot?.id ?? '').trim();
    if (!id || typeof snapshot !== 'object' || Array.isArray(snapshot)) continue;
    const runtimeScope = parse(row.runtime_config_json)?.executionProfileScope;
    const current = evidence.get(id) ?? { local: false, shared: false };
    if (snapshot.sharedContext?.sharedWorkspaceId
      || classify(snapshot.workspaceScope) === 'shared' || classify(runtimeScope) === 'shared') current.shared = true;
    if (classify(snapshot.workspaceScope) === 'local' || classify(runtimeScope) === 'local') current.local = true;
    evidence.set(id, current);
  }
  return evidence;
}

/** 结构化 ID 字段才改写；原始 trace、提示词和自由正文保留原字节语义。 */
async function rewriteBusinessReferences(db: SqliteDb, mapping: Map<string, string>, targetWorkspaceIds: ReadonlySet<string>, report: ConversionReport,
  dependencies: LegacyClientMigrationDependencies): Promise<void> {
  // 旧 intake/proposal 不持久化 sharedContext；用同需求实例的冻结范围作为本机/共享证据。
  const intakeScopeEvidence = collectIntakeScopeEvidence(db);
  for (const table of listTables(db)) {
    if (CACHE_TABLES.includes(table) || table.endsWith('_fts') || table.includes('_fts_')) continue;
    const jsonColumns = columns(db, table).filter(column => column.endsWith('_json'));
    if (!jsonColumns.length) continue;
    report('rewrite_references', table);
    const digestColumn = table === 'orch_node_attempts' ? 'submission_hash' : table === 'code_attribution_outbox' ? 'content_sha256' : null;
    const from = " FROM " + quote(table);
    const first = db.prepare("SELECT rowid AS migration_rowid" + from + " ORDER BY rowid LIMIT 64");
    const next = db.prepare("SELECT rowid AS migration_rowid" + from + " WHERE rowid > ? ORDER BY rowid LIMIT 64");
    const select = db.prepare("SELECT " + [...jsonColumns, ...(digestColumn ? [digestColumn] : [])].map(quote).join(',')
      + from + " WHERE rowid = ?");
    let cursor: number | undefined, processed = 0;
    while (true) {
      checkpoint(dependencies);
      const rows = (cursor === undefined ? first.all() : next.all(cursor)) as Array<{ migration_rowid: number }>;
      if (!rows.length) break;
      for (const { migration_rowid } of rows) {
        const row = select.get(migration_rowid) as Row | undefined;
        if (!row) fail('SOURCE_IDENTITY_CHANGED', { table, recordId: String(migration_rowid), reason: 'rewrite_row_missing' });
        for (const column of jsonColumns) {
          const raw = row[column]; if (raw === null || raw === undefined || raw === '') continue;
          let value: any; try { value = JSON.parse(raw); } catch (error) {
            throw migrationError('SOURCE_JSON_INVALID', error, { phase: 'rewrite_references', table,
              recordId: String(row.migration_rowid), reason: 'invalid_json' });
          }
          if (table === 'orch_node_attempts' && column === 'submission_json'
            && hashOrchNodeAttemptSubmission(value).submissionHash !== row.submission_hash) fail('SOURCE_SUBMISSION_HASH_INVALID');
          if (table === 'code_attribution_outbox' && column === 'payload_json') {
            serializeCodeAttributionOutboxPayload(value);
            if (sha256(raw) !== row.content_sha256) fail('SOURCE_ATTRIBUTION_HASH_INVALID');
          }
          if (table === 'raw_engine_events' && (!value || !mapping.has(value.workspaceId))) continue;
          const original = JSON.stringify(value);
          if (table === 'raw_engine_events') {
            value.workspaceId = mapping.get(value.workspaceId);
          } else {
            rewriteJson(value, mapping);
            rewriteLocalOrchestrationScope(table, column, value, mapping, targetWorkspaceIds, row, intakeScopeEvidence);
          }
          const changed = JSON.stringify(value);
          if (changed !== original) {
            if (table === 'controlled_experiment_snapshots') fail('SOURCE_HASHED_REFERENCE_UNSUPPORTED');
            if (table === 'orch_node_attempts' && column === 'submission_json') {
              const hashed = hashOrchNodeAttemptSubmission(value);
              db.prepare('UPDATE orch_node_attempts SET submission_json=?,submission_hash=? WHERE rowid=?').run(hashed.submissionJson, hashed.submissionHash, migration_rowid);
            } else if (table === 'code_attribution_outbox' && column === 'payload_json') {
              const serialized = serializeCodeAttributionOutboxPayload(value);
              db.prepare('UPDATE code_attribution_outbox SET payload_json=?,content_sha256=? WHERE rowid=?').run(serialized, sha256(serialized), migration_rowid);
            } else db.prepare(`UPDATE ${quote(table)} SET ${quote(column)}=? WHERE rowid=?`).run(changed, migration_rowid);
          }
        }
        cursor = migration_rowid;
        processed++;
      }
      report('rewrite_references', table, processed);
      await yieldLoop();
    }
    report('rewrite_references', table, processed);
  }
  for (const [oldId, newId] of mapping) {
    if (hasTable(db, 'scheduled_task_configs')) db.prepare('UPDATE scheduled_task_configs SET workspace_scope_id=? WHERE workspace_scope_id=?').run(newId, oldId);
    if (hasTable(db, 'workspace_execution_profiles')) db.prepare("UPDATE workspace_execution_profiles SET scope_id=? WHERE scope_type='local_workspace' AND scope_id=?").run(newId, oldId);
  }
  backfillRequirementAnalysisScopes(db, mapping, targetWorkspaceIds);
}

/** 旧需求分析会话的 scope 列可能为空；按对应线程共享标记补齐本机/共享范围。 */
function backfillRequirementAnalysisScopes(db: SqliteDb, mapping: Map<string, string>, targetWorkspaceIds: ReadonlySet<string>): void {
  if (!hasTable(db, 'orch_requirement_analysis_sessions') || !hasTable(db, 'threads')) return;
  const rows = db.prepare(`SELECT s.id,s.workspace_id,s.workspace_scope_json,s.runtime_thread_id,t.id AS thread_id,t.shared_workspace_id
    FROM orch_requirement_analysis_sessions s
    LEFT JOIN threads t ON t.id=COALESCE(NULLIF(TRIM(s.runtime_thread_id),''),s.id) AND t.workspace_id=s.workspace_id`).all() as Row[];
  const update = db.prepare("UPDATE orch_requirement_analysis_sessions SET workspace_scope_json=? WHERE id=?");
  for (const row of rows) {
    const raw = row.workspace_scope_json;
    if (typeof raw === 'string' && raw) {
      try { if (JSON.parse(raw) !== null) continue; } catch { continue; }
    }
    const targetId = mapping.get(String(row.workspace_id)) ?? (targetWorkspaceIds.has(String(row.workspace_id)) ? String(row.workspace_id) : null);
    if (!targetId) continue;
    const sharedWorkspaceId = String(row.shared_workspace_id ?? '').trim();
    if (!sharedWorkspaceId && row.thread_id == null) continue;
    update.run(JSON.stringify(sharedWorkspaceId
      ? { scopeType: 'shared_workspace', scopeId: sharedWorkspaceId }
      : { scopeType: 'local_workspace', scopeId: targetId }), row.id);
  }
}

/** 只按编排持久化字段改写本机范围；共享范围和自由业务 JSON 中的 scopeId 保持原值。 */
function rewriteLocalOrchestrationScope(table: string, column: string, value: any, mapping: Map<string, string>,
  targetWorkspaceIds: ReadonlySet<string>, row: Row | undefined, intakeScopeEvidence: ReadonlyMap<string, { local: boolean; shared: boolean }>): void {
  let scope;
  if (table === 'orch_instances' && column === 'runtime_config_json') scope = value?.executionProfileScope;
  else if (table === 'orch_instances' && column === 'intake_snapshot_json' || table === 'orch_intakes' && column === 'intake_json') scope = value?.workspaceScope;
  else if (table === 'orch_proposals' && column === 'proposal_json') scope = value?.intakeSnapshot?.workspaceScope;
  else if (table === 'orch_requirement_analysis_sessions' && column === 'workspace_scope_json') scope = value;
  if (scope?.scopeType === 'local_workspace' && mapping.has(scope.scopeId)) { scope.scopeId = mapping.get(scope.scopeId); return; }
  if (scope != null) return;
  // 旧 Web 新建需求可能从未写入 workspaceScope；只对已迁入本机工作区、且无共享证据的快照补齐。
  const intakeSnapshot = table === 'orch_instances' && column === 'intake_snapshot_json'
      || table === 'orch_intakes' && column === 'intake_json'
    ? value
    : table === 'orch_proposals' && column === 'proposal_json' ? value?.intakeSnapshot : null;
  if (!intakeSnapshot || typeof intakeSnapshot !== 'object' || Array.isArray(intakeSnapshot)
    || intakeSnapshot.sharedContext?.sharedWorkspaceId) return;
  const workspaceId = String(intakeSnapshot.workspaceId ?? '').trim();
  if (!workspaceId || !targetWorkspaceIds.has(workspaceId)) return;
  const evidence = intakeScopeEvidence.get(String(intakeSnapshot.id ?? '').trim());
  if (evidence?.shared) return;
  if (table === 'orch_instances') {
    let runtime: any = null;
    try { runtime = typeof row?.runtime_config_json === 'string' ? JSON.parse(row.runtime_config_json) : null; }
    catch { return; }
    const runtimeScope = runtime?.executionProfileScope;
    if (runtimeScope?.scopeType === 'shared_workspace') return;
    // 没有 runtime 本机范围时，必须由同需求实例的冻结范围提供正向本机证据。
    if (runtimeScope?.scopeType !== 'local_workspace' && !evidence?.local) return;
  } else if (!evidence?.local) return;
  intakeSnapshot.workspaceScope = { scopeType: 'local_workspace', scopeId: workspaceId };
}

/** 仅递归已声明的业务 ID 键及 ID 数组，不替换文本内容或原始协议载荷。 */
function rewriteJson(value: any, mapping: Map<string, string>): void {
  if (!value || typeof value !== 'object') return;
  for (const [key, current] of Object.entries(value)) {
    if (REFERENCE_KEYS.has(key) && typeof current === 'string') {
      if (mapping.has(current)) value[key] = mapping.get(current);
      else if ([...mapping.keys()].some(id => id.includes(':') && current.startsWith(id.slice(0, id.indexOf(':') + 1)))) fail('SOURCE_REFERENCE_INVALID');
    }
    else if (key === 'workspaceIds' && Array.isArray(current)) value[key] = current.map(id => typeof id === 'string' ? mapping.get(id) ?? id : id);
    else if (!['raw', 'rawEvent', 'prompt', 'text', 'content'].includes(key)) rewriteJson(current, mapping);
  }
}

/** 执行入口暂停并沿原仓储收口未完成启动；卡片状态与 JSON 保持一致，不重跑成功事实。 */
function pauseExecution(db: SqliteDb, input: Input, workspaceId: string | null): void {
  removeRemoteMetadata(db, workspaceId !== null);
  const now = Date.now();
  const queue = new ThreadQueueStateRepo(db);
  for (const row of db.prepare('SELECT id,workspace_id FROM threads').all() as Row[]) queue.pause(row.id as ThreadId, row.workspace_id as WorkspaceId, 'user_pause');
  db.prepare("UPDATE thread_turns SET status='error', ended_at=? WHERE status='started' AND ended_at IS NULL").run(now);
  db.prepare("UPDATE thread_message_queue SET status='failed',failure_code='LEGACY_MIGRATION_SEND_INTERRUPTED',failure_reason='迁移前发送结果未确认，请核对历史后处理',updated_at=? WHERE status='sending'").run(now);
  const summaries = new OrchInstanceSummaryProjectionReader(db);
  const instances = new OrchInstanceRepo(db, new OrchIntakeListStateRepo(db, summaries), summaries);
  for (const row of db.prepare("SELECT id FROM orch_instances WHERE status IN ('pending','running','waiting-start','waiting-approval','waiting-feedback')").all() as Row[]) instances.updateStatus(row.id as OrchestrationId, 'paused');
  db.prepare("UPDATE orch_asset_generation_jobs SET status='failed',failure_json=?,updated_at=? WHERE status IN ('queued','planning','collecting_context','generating','validating')")
    .run(JSON.stringify({ code: 'LEGACY_MIGRATION_PAUSED', message: '迁移后需人工恢复' }), now);
  new ChatWorkflowRepo(db).recoverStarts();
  db.prepare("UPDATE chat_workflow_actions SET state='interrupted',updated_at=? WHERE state='processing'").run(now);
  db.prepare("UPDATE scheduled_task_configs SET enabled=0,client_id=?,device_id=?").run(input.targetClientId, input.targetDeviceId);
  db.prepare("UPDATE scheduled_task_runs SET client_id=?,device_id=? WHERE source='local'").run(input.targetClientId, input.targetDeviceId);
  db.prepare("UPDATE scheduled_task_runs SET status='failed',finished_at=?,duration_ms=CASE WHEN started_at IS NULL THEN NULL ELSE MAX(0,?-started_at) END,error_message='LEGACY_MIGRATION_PAUSED' WHERE status='running'").run(now, now);
  db.prepare("UPDATE scheduled_task_runtime_states SET running_run_id=NULL,queued_scheduled_at=NULL,queued_reason=NULL,queued_operation_id=NULL,client_id=?,device_id=? WHERE task_id LIKE '__local_scheduled_task__:%'").run(input.targetClientId, input.targetDeviceId);
  for (const table of ['code_attribution_outbox', 'code_attribution_retention_tasks']) {
    db.prepare(`UPDATE ${quote(table)} SET status='failed',available_at=?,lease_owner=NULL,lease_expires_at=NULL,last_error_code='LEGACY_MIGRATION_PAUSED'`).run(Number.MAX_SAFE_INTEGER);
  }
  db.prepare('UPDATE code_attribution_outbox SET association_expires_at=0').run();
  db.prepare("UPDATE controlled_experiment_runs SET status='cancelled',completed_at=?,error_code='LEGACY_MIGRATION_PAUSED',status_version=status_version+1 WHERE status IN ('dispatched','running','cancel_requested')").run(now);
}

/** 核对信封及正文引用；产物沿工作区真实路径解析，越界或摘要损坏均阻断发布。 */
async function verifyWorkspace(db: SqliteDb, id: string, workspacePath: string, report: ConversionReport,
  dependencies: LegacyClientMigrationDependencies, recordSkipped: RecordSkipped): Promise<void> {
  assertWorkspaceOwnership(db, id);
  report('workflow_instances', 'orch_instances');
  let instanceCount = 0;
  for (const row of db.prepare(`SELECT id,workspace_id,intake_snapshot_json,runtime_config_json,node_states_json
    FROM orch_instances WHERE workspace_id=? ORDER BY id`).iterate(id) as IterableIterator<Row>) {
    checkpoint(dependencies);
    readStrictInstanceScope(row);
    if (++instanceCount % 256 === 0) { report('workflow_instances', 'orch_instances', instanceCount); await yieldLoop(); }
  }
  report('workflow_instances', 'orch_instances', instanceCount);
  const counts = db.prepare("SELECT (SELECT COUNT(*) FROM conversation_events) AS canonical, (SELECT COUNT(*) FROM raw_engine_events) AS raw").get() as
    { canonical: number; raw: number };
  const blobs = new FileBlobRepo(db);
  const threads = (db.prepare('SELECT id FROM threads').all() as Row[]).map(row => row.id as ThreadId);
  const canonical = new ConversationEventRepo(db);
  const raw = new RawEngineEventRepo(db);
  let projectedTotal = 0, checkedRawCount = 0;
  for (const [threadIndex, threadId] of threads.entries()) {
    let projected = 0;
    try { await canonical.ensurePresentation(threadId, {
      /** 同一次 reducer 事件读取中校验列与父会话，避免再全表解析 canonical JSON。 */
      validateEvent(event) {
        if (event.schema !== 1 || event.workspaceId !== id || event.threadId !== threadId || event.seq <= 0
          || !['codex', 'claude'].includes(event.engine) || !Number.isSafeInteger(event.ts) || event.ts < 0
          || typeof event.type !== 'string' || !event.type.trim() || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
          throw migrationError('SOURCE_CANONICAL_EVENT_INVALID', undefined, { phase: 'presentation', table: 'conversation_events',
            workspaceId: id, threadId, reason: 'event_envelope' });
        }
        projected++;
        if (projected % 1_024 === 0) report('presentation', 'conversation_events', projected, threadId, threadIndex + 1, threads.length);
      },
      /** 沿仓储原有 256 条事务边界汇报进度，异常仍保留统一 canonical 错误码。 */
      async withDatabase<T>(operation: () => T): Promise<T> {
        checkpoint(dependencies);
        let result: T;
        try { result = operation(); }
        catch (error) { throw migrationError('SOURCE_CANONICAL_EVENT_INVALID', error); }
        if (projected === 0 || projected % 1_024 === 0) report('presentation', 'conversation_events', projected, threadId, threadIndex + 1, threads.length);
        return result;
      },
    }); }
    catch (error) { if ((error as { code?: unknown })?.code === 'SOURCE_CANONICAL_EVENT_INVALID') throw error; throw migrationError('SOURCE_CANONICAL_EVENT_INVALID', error); }
    report('presentation', 'conversation_events', projected, threadId, threadIndex + 1, threads.length);
    projectedTotal += projected;
    if (projectedTotal > counts.canonical) fail('SOURCE_EVENT_COUNT_CHANGED');
    let processed = 0;
    report('raw_events', 'raw_engine_events', processed, threadId, threadIndex + 1, threads.length);
    const rawEvents = raw.iterateValidatedByThread(threadId);
    try {
      while (true) {
        let done: boolean | undefined;
        try { ({ done } = rawEvents.next()); }
        catch (error) { throw migrationError('SOURCE_RAW_EVENT_INVALID', error, { workspaceId: id, threadId, table: 'raw_engine_events' }); }
        if (done) break;
        processed++;
        if (processed % 64 === 0) {
          report('raw_events', 'raw_engine_events', processed, threadId, threadIndex + 1, threads.length);
          await yieldLoop();
        }
      }
    } finally { rawEvents.return?.(); }
    checkedRawCount += processed;
    report('raw_events', 'raw_engine_events', processed, threadId, threadIndex + 1, threads.length);
  }
  if (projectedTotal !== counts.canonical || checkedRawCount !== counts.raw) fail('SOURCE_EVENT_COUNT_CHANGED');
  const verifiedBlobs = await verifyAttachments(db, id, report);
  let blobProcessed = 0;
  for (const reference of blobs.collectReferencedByThreadIds(threads)) {
    if (!verifiedBlobs.has(reference.blobId)) {
      const blob = blobs.get(reference.blobId);
      if (!blob || blob.data.length !== blob.byteLen || sha256(blob.data) !== blob.blobId) {
        throw migrationError('SOURCE_BLOB_INVALID', undefined, { phase: 'blobs', workspaceId: id, table: 'file_blobs',
          blobId: reference.blobId, expectedSize: reference.byteLen,
          reason: !blob ? 'missing_blob' : blob.data.length !== blob.byteLen ? 'blob_length' : 'blob_hash',
          ...(blob ? { actualSize: blob.data.length } : {}) });
      }
      verifiedBlobs.add(reference.blobId);
    }
    if (++blobProcessed % 1_024 === 0) { report('blobs', 'file_blobs', blobProcessed); await yieldLoop(); }
  }
  report('blobs', 'file_blobs', blobProcessed);
  verifyArtifactFiles(db, id, workspacePath, recordSkipped);
}

/** 同一物理路径按落盘时间取最新记录。同毫秒的同节点版本按业务版本排序，冲突时显式失败。 */
function verifyArtifactFiles(db: SqliteDb, workspaceId: string, workspacePath: string, recordSkipped: RecordSkipped): void {
  const paths = new Map<string, { createdAt: number; lineages: Map<string, Row> }>();
  const missing: Array<{ row: Row; published: boolean; staging: boolean }> = [];
  const artifacts = db.prepare(`SELECT f.rowid AS migration_rowid,f.id,f.artifact_id,f.staging_path,f.published_path,f.content_hash,f.size_bytes,f.created_at,
    a.instance_id,a.node_id,a.version FROM orch_artifact_files f JOIN orch_artifacts a ON a.id=f.artifact_id
    ORDER BY f.created_at DESC, a.version DESC`).iterate() as IterableIterator<Row>;
  /** 错误上下文保留记录主键和大小，排除路径及文件正文。 */
  const invalid = (row: Row, reason: string, actualSize?: number): never => {
    throw migrationError('SOURCE_ARTIFACT_INVALID', undefined, { phase: 'artifacts', workspaceId,
      table: 'orch_artifact_files', recordId: row.id, expectedSize: row.size_bytes ?? undefined, actualSize, reason });
  };
  /** 检查路径真实性后才允许把不存在归类为历史文件缺失。 */
  const resolveExisting = (stored: string | null): string | null => {
    if (!stored) return null;
    const file = resolveWorkspaceReadPath(workspacePath, stored, true);
    if (!exists(file)) return null;
    return file;
  };
  for (const row of artifacts) {
    const publishedFile = resolveExisting(row.published_path);
    const stagedFile = resolveExisting(row.staging_path);
    const published = Boolean(row.published_path && !publishedFile);
    const staging = Boolean(row.staging_path && !stagedFile);
    if (published || staging) missing.push({ row, published, staging });
    const file = publishedFile || stagedFile;
    if (!file) continue;
    assertFile(file);
    const physicalPath = fs.realpathSync.native(file);
    let current = paths.get(physicalPath);
    if (!current) {
      current = { createdAt: row.created_at, lineages: new Map() };
      paths.set(physicalPath, current);
    }
    if (row.created_at !== current.createdAt) continue;
    const lineage = JSON.stringify([row.instance_id, row.node_id]);
    const latest = current.lineages.get(lineage);
    if (!latest) current.lineages.set(lineage, row);
    else if (latest.version === row.version && (latest.size_bytes !== row.size_bytes || latest.content_hash !== row.content_hash)) {
      invalid(row, 'ambiguous_current_version');
    }
  }
  for (const [file, { lineages }] of paths) {
    const actualSize = fs.statSync(file).size;
    let hash: string | undefined;
    for (const row of lineages.values()) {
      if (row.size_bytes !== null && actualSize !== row.size_bytes) invalid(row, lineages.size > 1 ? 'ambiguous_current_version' : 'file_size', actualSize);
      if (row.content_hash && (hash ??= sha256File(file)) !== row.content_hash) {
        invalid(row, lineages.size > 1 ? 'ambiguous_current_version' : 'file_hash', actualSize);
      }
    }
  }
  db.transaction(() => {
    const remove = db.prepare('DELETE FROM orch_artifact_files WHERE id=?');
    const updateFile = db.prepare(`UPDATE orch_artifact_files SET
      published_path=CASE WHEN ? THEN NULL ELSE published_path END,
      staging_path=CASE WHEN ? THEN NULL ELSE staging_path END,
      status=CASE WHEN ? AND staging_path IS NOT NULL AND NOT ? AND status='published' THEN 'staging' ELSE status END WHERE id=?`);
    for (const { row, published, staging } of missing) {
      if ((!row.published_path || published) && (!row.staging_path || staging)) remove.run(row.id);
      else updateFile.run(Number(published), Number(staging), Number(published), Number(staging), row.id);
      recordSkipped({ workspaceId, table: 'orch_artifact_files', recordId: migrationRecordId(db, 'orch_artifact_files', row, row.migration_rowid),
        reason: 'missing_file', rootCauseCode: SKIP_CAUSES.missing_file });
    }
    /** 旧库中无文件索引的产物仍可能只在主记录保存工作区路径。 */
    const partial: Array<{ row: Row; published: boolean; staging: boolean; publishedFile: string | null; stagedFile: string | null }> = [];
    for (const row of db.prepare(`SELECT rowid AS migration_rowid,id,staging_path,published_path FROM orch_artifacts
      WHERE staging_path IS NOT NULL OR published_path IS NOT NULL`).iterate() as IterableIterator<Row>) {
      const publishedFile = resolveExisting(row.published_path), stagedFile = resolveExisting(row.staging_path);
      const published = Boolean(row.published_path && !publishedFile), staging = Boolean(row.staging_path && !stagedFile);
      if (published || staging) partial.push({ row, published, staging, publishedFile, stagedFile });
    }
    const updateArtifact = db.prepare(`UPDATE orch_artifacts SET
      published_path=CASE WHEN ? THEN NULL ELSE published_path END,
      staging_path=CASE WHEN ? THEN NULL ELSE staging_path END,
      workspace_status=CASE WHEN ? THEN 'none' WHEN ? THEN 'staging' ELSE workspace_status END WHERE id=?`);
    for (const item of partial) {
      const { row, published, staging } = item;
      updateArtifact.run(Number(published), Number(staging), !item.publishedFile && !item.stagedFile ? 1 : 0,
        published && Boolean(item.stagedFile) ? 1 : 0, row.id);
      recordSkipped({ workspaceId, table: 'orch_artifacts', recordId: migrationRecordId(db, 'orch_artifacts', row, row.migration_rowid),
        reason: 'missing_file', rootCauseCode: SKIP_CAUSES.missing_file });
    }
  })();
}

/** 对两个附件表使用同一编码规则，保留图片原始大小并拦截内容、引用和存储长度损坏。 */
async function verifyAttachments(db: SqliteDb, workspaceId: string, report: ConversionReport): Promise<Set<string>> {
  const verified = new Set<string>();
  for (const table of ['thread_draft_attachments', 'thread_message_queue_attachments']) {
    report('attachments', table);
    const recordId = table === 'thread_draft_attachments' ? 'a.attachment_id' : 'a.id';
    const threadId = table === 'thread_draft_attachments' ? 'a.thread_id' : 'q.thread_id';
    const parent = table === 'thread_draft_attachments' ? '' : 'LEFT JOIN thread_message_queue q ON q.id=a.queue_item_id';
    const sql = 'SELECT ' + recordId + ' AS record_id,' + threadId
      + ' AS thread_id,a.kind,a.size,a.blob_id,b.byte_len,b.encoding,b.data FROM ' + table + ' a ' + parent
      + ' LEFT JOIN file_blobs b ON b.blob_id=a.blob_id';
    const rows = db.prepare(sql).iterate() as IterableIterator<Row>;
    let processed = 0, lastProgressAt = Date.now();
    for (const row of rows) {
      const context: LegacyClientMigrationContext = { phase: 'attachments', workspaceId, table,
        ...(row.record_id ? { recordId: String(row.record_id) } : {}), ...(row.thread_id ? { threadId: String(row.thread_id) } : {}),
        blobId: String(row.blob_id ?? ''), expectedSize: Number(row.size),
        ...(row.byte_len === null ? {} : { storedSize: Number(row.byte_len) }) };
      /** 每种附件损坏均保留记录键和大小上下文，不输出 blob 正文。 */
      const invalid = (reason: string, actualSize?: number): never => {
        throw migrationError('SOURCE_BLOB_INVALID', undefined, { ...context, reason,
          ...(actualSize === undefined ? {} : { actualSize }) });
      };
      if (!row.thread_id) invalid('attachment_parent_missing');
      if (row.data === null) invalid(row.blob_id === null ? 'missing_reference' : 'missing_blob');
      const data = Buffer.from(row.data);
      if (data.length !== row.byte_len) invalid('blob_length', data.length);
      if (!verified.has(row.blob_id) && sha256(data) !== row.blob_id) invalid('blob_hash', data.length);
      if (!['binary', 'utf8', 'gb18030'].includes(row.encoding)) invalid('blob_encoding', data.length);
      if (row.encoding === 'utf8' && !isUtf8(data)) invalid('invalid_utf8', data.length);
      let actualSize = data.length;
      if (row.kind === 'image' && row.encoding === 'utf8') {
        const dataUrl = data.toString('utf8'), comma = dataUrl.indexOf(',');
        const header = dataUrl.slice(5, comma);
        if (!dataUrl.startsWith('data:') || comma < 0 || !(header === ';base64' || /.+;base64$/i.test(header))) invalid('invalid_data_url');
        const encoded = dataUrl.slice(comma + 1).trim();
        if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) invalid('invalid_base64');
        const decoded = Buffer.from(encoded, 'base64'), canonical = decoded.toString('base64');
        if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) invalid('invalid_base64');
        actualSize = decoded.length;
      }
      const size = Number(row.size);
      const legacyTextFile = row.encoding === 'utf8' && ['file', 'text-file'].includes(String(row.kind));
      // Text extraction keeps source-file size, which may exceed UTF-8 extracted text bytes.
      const imageDataUrl = row.kind === 'image' && row.encoding === 'utf8';
      const matches = Number.isSafeInteger(size) && size >= 0 && (imageDataUrl ? size === actualSize
        : size === data.length || legacyTextFile && size >= data.length);
      if (!matches) invalid('attachment_size', actualSize);
      verified.add(row.blob_id);
      processed++;
      if (processed % 1_024 === 0 || Date.now() - lastProgressAt >= 1_000) {
        report('attachments', table, processed);
        lastProgressAt = Date.now();
        await yieldLoop();
      }
    }
    report('attachments', table, processed);
  }
  return verified;
}

/** 远端投递/权限缓存不授予新身份；工作区仅保留已知本地 schema 与提交下界。 */
function removeRemoteMetadata(db: SqliteDb, workspace: boolean): void {
  db.prepare(`UPDATE orch_instances SET asset_runtime_snapshot_json=json_remove(asset_runtime_snapshot_json,'$.executionAuthorization')
    WHERE asset_runtime_snapshot_json IS NOT NULL AND json_type(asset_runtime_snapshot_json,'$.executionAuthorization') IS NOT NULL`).run();
  for (const row of db.prepare('SELECT key FROM meta').all() as Array<{ key: string }>) {
    if (row.key.startsWith('conversation_relay:') || /^(?:last_acked_|last_ack_|raw_event_ack|conversation_event_ack|shared_lease:|shared_auth:|asset_cache:)/.test(row.key)
      || workspace && ['client_id', 'event_seq'].includes(row.key)) db.prepare('DELETE FROM meta WHERE key=?').run(row.key);
  }
}

/** 冻结快照后分库搬迁或出现另一套库时中止，避免发布到 Client 不会使用的位置。 */
function assertWorkspacePublishLocation(journal: Journal, file: PublishedFile): void {
  if (path.basename(file.target) !== 'workspace.db') return;
  const directory = path.dirname(file.target);
  const workspacePath = path.dirname(directory);
  const alternate = path.basename(directory) === WORKSPACE_CODEFLOWAI_DIRECTORY ? WORKSPACE_RUNTIME_DIRECTORY : WORKSPACE_CODEFLOWAI_DIRECTORY;
  const alternateDb = path.join(workspacePath, alternate, 'workspace.db');
  if (['', ...SIDECARS].some(suffix => exists(`${alternateDb}${suffix}`))
    || file.originalSha256 !== null && !exists(file.target)) {
    const workspaceId = journal.source.workspaces.find(work => samePath(work.path, workspacePath))?.id;
    fail('TARGET_CONFLICT', { workspaceId, reason: 'workspace_database_location_changed' });
  }
}

/** 发布前复核归档与原目标；rename 后崩溃可由相同摘要认领，其他目标永不覆盖。 */
function publishFile(input: Input, journal: Journal, file: PublishedFile): void {
  assertWorkspacePublishLocation(journal, file);
  if (file.published) { if (!exists(file.target) || sha256File(file.target) !== file.sha256) fail('MIGRATION_PUBLISHED_FILE_CHANGED'); return; }
  if (!exists(file.staged) && exists(file.target) && sha256File(file.target) === file.sha256) { file.published = true; writeJournal(input, journal); return; }
  if (exists(file.target)) {
    if (file.originalSha256 === null || sha256File(file.target) !== file.originalSha256) fail('TARGET_CONFLICT');
    if (path.basename(file.target) === 'codeflowai.db' && journal.targetInitialization) {
      for (const suffix of SIDECARS) {
        const sidecar = `${file.target}${suffix}`, archived = path.join(archiveDirectory(input, journal), `original-empty-application.db${suffix}`);
        if (!exists(sidecar)) continue;
        if (!exists(archived) || sha256File(sidecar) !== sha256File(archived)) fail('TARGET_CONFLICT');
        fs.unlinkSync(sidecar);
      }
    } else if (path.basename(file.target) === 'workspace.db') {
      const index = journal.source.workspaces.findIndex(work => samePath(workspaceMigrationDestination(work).target, file.target));
      const archived = path.join(snapshotDirectory(input, journal), `source-workspace-${index}.db`);
      if (index < 0 || !exists(archived)) fail('MIGRATION_ARCHIVE_MISSING');
      withDatabase(archived, true, db => integrity(db, true));
      for (const suffix of SIDECARS) {
        const sidecar = `${file.target}${suffix}`;
        if (!exists(sidecar)) continue;
        assertFile(sidecar);
        const archivedSidecar = path.join(snapshotDirectory(input, journal), `original-workspace-${index}.db${suffix}`);
        if (!exists(archivedSidecar) || sha256File(sidecar) !== sha256File(archivedSidecar)) fail('SOURCE_SIDECAR_CHANGED');
        fs.unlinkSync(sidecar);
      }
    }
  }
  fs.renameSync(file.staged, file.target); syncFile(file.target); syncDirectory(path.dirname(file.target));
  file.published = true; writeJournal(input, journal);
}

/** 核验完成库的稳定事实；正常启动允许修复旧团队协作引用，维护入口仍只读核验。 */
function validateCompleted(input: Input, journal: Journal, repairWorkflowScopes = false, holdsTargetLock = false): void {
  const config = readObject(path.join(input.dataDir, 'config.json'));
  if (config.clientId !== input.targetClientId) fail('TARGET_IDENTITY_CONFLICT');
  const meta = readObject(path.join(input.dataDir, 'codeflowai.db.meta.json'));
  if (meta.schemaVersion !== 3 || meta.ownership !== 'local_os_user' || meta.initializationState !== 'ready') fail('TARGET_META_CONFLICT');
  withDatabase(path.join(input.dataDir, 'codeflowai.db'), true, db => {
    if (metaValue(db, 'client_id') !== input.targetClientId) fail('TARGET_IDENTITY_CONFLICT');
    const version = Number(db.pragma('user_version', { simple: true }));
    if (db.pragma('application_id', { simple: true }) !== 0 || !Number.isInteger(version) || version < 83 || version > CLIENT_DB_SCHEMA_VERSION) fail('TARGET_SCHEMA_UNSUPPORTED');
    integrity(db);
  });
  if (repairWorkflowScopes) repairCompletedWorkflowScopes(input, journal, holdsTargetLock);
}

/** 完成库只修复能从原workspace映射唯一确定的本机Profile引用，并先保存可回放备份。 */
function repairCompletedWorkflowScopes(input: Input, journal: Journal, holdsTargetLock: boolean): void {
  const mapping = new Map(journal.source.workspaces.map(work => [work.id, mappedWorkspaceId(work.id, journal.source.sourceClientId, input.targetClientId)]));
  const applicationDb = path.join(input.dataDir, 'codeflowai.db');
  const migratedIds = new Set(journal.source.workspaces.filter(work => !work.directoryMissing).map(work => mapping.get(work.id)!));
  /** 用当前注册定位迁移库，优先选 Client 实际读取的目录，兼容首次启动前的旧位置。 */
  const findTargets = () => withDatabase(applicationDb, true, db => new WorkspaceRepo(db).list({ includeDeleted: true }).flatMap(work => {
    if (!migratedIds.has(work.id)) return [];
    for (const directory of [WORKSPACE_CODEFLOWAI_DIRECTORY, WORKSPACE_RUNTIME_DIRECTORY]) {
      const dbPath = path.join(work.path, directory, 'workspace.db');
      if (!exists(dbPath)) continue;
      assertFile(dbPath);
      return [{ workspaceId: work.id, dbPath }];
    }
    return [];
  }));
  if (!collectWorkflowScopeRepairs(findTargets(), mapping).length) return;

  const locks: ClientProcessLock[] = [];
  let failure: unknown;
  try {
    if (!holdsTargetLock) locks.push(acquireClientProcessLock({ dbPath: applicationDb, clientId: input.targetClientId }));
    const targets = findTargets();
    for (const target of targets) locks.push(acquireClientProcessLock({ dbPath: target.dbPath, clientId: input.targetClientId }));
    const current = collectWorkflowScopeRepairs(targets, mapping);
    if (!current.length) return;
    const archive = archiveDirectory(input, journal), archiveRoot = path.dirname(archive);
    if (exists(archiveRoot)) assertDirectory(archiveRoot); else { fs.mkdirSync(archiveRoot); assertDirectory(archiveRoot); }
    if (exists(archive)) assertDirectory(archive); else { fs.mkdirSync(archive); assertDirectory(archive); }
    const backupPath = path.join(archive, WORKFLOW_SCOPE_REPAIR);
    const backup = exists(backupPath) ? validateWorkflowScopeRepairBackup(readObject(backupPath), journal, mapping).fixes : [];
    const saved = new Set(backup.map(repairFixKey));
    const additions = current.filter(fix => !saved.has(repairFixKey(fix)));
    if (additions.length) writeAtomic(backupPath, { schemaVersion: 1, migrationId: journal.migrationId, fixes: [...backup, ...additions] });

    for (const target of targets) {
      const fixes = current.filter(fix => fix.workspaceId === target.workspaceId);
      if (!fixes.length) continue;
      withDatabase(target.dbPath, false, db => {
        db.transaction(() => {
          const select = db.prepare('SELECT id,workspace_id,intake_snapshot_json,runtime_config_json,node_states_json FROM orch_instances WHERE id=?');
          const update = db.prepare('UPDATE orch_instances SET runtime_config_json=? WHERE id=? AND workspace_id=? AND runtime_config_json=?');
          for (const fix of fixes) {
            const row = select.get(fix.instanceId) as Row | undefined;
            if (!row) fail('MIGRATION_WORKFLOW_SCOPE_REPAIR_CONFLICT');
            if (row.workspace_id !== fix.workspaceId || typeof row.runtime_config_json !== 'string') fail('MIGRATION_WORKFLOW_SCOPE_REPAIR_CONFLICT');
            let runtimeConfig: any;
            try { runtimeConfig = JSON.parse(row.runtime_config_json); } catch (error) { throw migrationError('MIGRATION_WORKFLOW_SCOPE_REPAIR_CONFLICT', error); }
            const scope = runtimeConfig?.executionProfileScope;
            if (!scope || scope.scopeType !== 'local_workspace') fail('MIGRATION_WORKFLOW_SCOPE_REPAIR_CONFLICT');
            if (scope.scopeId !== fix.previousScopeId || mapping.get(fix.previousScopeId) !== fix.workspaceId) fail('MIGRATION_WORKFLOW_SCOPE_REPAIR_CONFLICT');
            scope.scopeId = fix.workspaceId;
            const changed = JSON.stringify(runtimeConfig);
            readStrictInstanceScope({ ...row, runtime_config_json: changed });
            if (update.run(changed, fix.instanceId, fix.workspaceId, row.runtime_config_json).changes !== 1) fail('MIGRATION_WORKFLOW_SCOPE_REPAIR_CONFLICT');
          }
          integrity(db);
        })();
      });
      syncFile(target.dbPath);
    }
  } catch (error) { failure = error; throw error; }
  finally {
    const releaseErrors: unknown[] = [];
    for (const lock of locks.reverse()) { try { lock.release(); } catch (error) { releaseErrors.push(error); } }
    if (releaseErrors.length) throw new AggregateError([...(failure === undefined ? [] : [failure]), ...releaseErrors],
      'MIGRATION_WORKFLOW_SCOPE_REPAIR_LOCK_RELEASE_FAILED', { cause: failure });
  }
}

/** 只预检旧迁移涉及的本机范围不一致，其他团队协作归正常读取边界校验。 */
function collectWorkflowScopeRepairs(targets: Array<{ workspaceId: string; dbPath: string }>, mapping: Map<string, string>): WorkflowScopeRepairFix[] {
  const fixes: WorkflowScopeRepairFix[] = [];
  for (const target of targets) withDatabase(target.dbPath, true, db => {
    if (!hasTable(db, 'orch_instances')) return;
    for (const row of db.prepare(`SELECT id,workspace_id,intake_snapshot_json,runtime_config_json,node_states_json
      FROM orch_instances WHERE workspace_id=? AND CASE WHEN json_valid(runtime_config_json) THEN
        json_extract(runtime_config_json,'$.executionProfileScope.scopeType')='local_workspace'
        AND json_extract(runtime_config_json,'$.executionProfileScope.scopeId')<>workspace_id END ORDER BY id`)
      .iterate(target.workspaceId) as IterableIterator<Row>) {
      try { readStrictInstanceScope(row); }
      catch (error) {
        if (!(error instanceof OrchInstanceScopeError) || error.details.field !== 'runtime_config_json.executionProfileScope'
          || error.details.reason !== 'local_profile_workspace_mismatch') throw error;
        let runtimeConfig: any;
        try { runtimeConfig = JSON.parse(row.runtime_config_json); } catch (parseError) { throw migrationError('MIGRATION_WORKFLOW_SCOPE_REPAIR_CONFLICT', parseError); }
        const profileScope = runtimeConfig.executionProfileScope, previousScopeId = profileScope.scopeId;
        if (mapping.get(previousScopeId) !== target.workspaceId) throw error;
        profileScope.scopeId = target.workspaceId;
        readStrictInstanceScope({ ...row, runtime_config_json: JSON.stringify(runtimeConfig) });
        fixes.push({ workspaceId: target.workspaceId, instanceId: String(row.id), previousScopeId });
      }
    }
  });
  return fixes.sort((left, right) => repairFixKey(left).localeCompare(repairFixKey(right)));
}

/** 已存在的修复备份只接受本迁移生成的固定、无正文记录。 */
function validateWorkflowScopeRepairBackup(value: unknown, journal: Journal,
  mapping?: Map<string, string>): WorkflowScopeRepairBackup {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('MIGRATION_WORKFLOW_SCOPE_BACKUP_INVALID');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join('|') !== 'fixes|migrationId|schemaVersion' || record.schemaVersion !== 1
    || record.migrationId !== journal.migrationId || !Array.isArray(record.fixes)) fail('MIGRATION_WORKFLOW_SCOPE_BACKUP_INVALID');
  const workspaceMapping = mapping ?? new Map(journal.source.workspaces.map(work =>
    [work.id, mappedWorkspaceId(work.id, journal.source.sourceClientId, journal.targetClientId)]));
  const seen = new Set<string>();
  const fixes = record.fixes.map((value): WorkflowScopeRepairFix => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('MIGRATION_WORKFLOW_SCOPE_BACKUP_INVALID');
    const fix = value as Record<string, unknown>;
    if (Object.keys(fix).sort().join('|') !== 'instanceId|previousScopeId|workspaceId' || typeof fix.workspaceId !== 'string'
      || typeof fix.instanceId !== 'string' || !fix.instanceId || typeof fix.previousScopeId !== 'string'
      || workspaceMapping.get(fix.previousScopeId) !== fix.workspaceId) fail('MIGRATION_WORKFLOW_SCOPE_BACKUP_INVALID');
    const result = { workspaceId: fix.workspaceId, instanceId: fix.instanceId, previousScopeId: fix.previousScopeId };
    const key = repairFixKey(result);
    if (seen.has(key)) fail('MIGRATION_WORKFLOW_SCOPE_BACKUP_INVALID');
    seen.add(key);
    return result;
  });
  return { schemaVersion: 1, migrationId: journal.migrationId, fixes };
}

/** 固定组合键用于备份幂等比对，不依赖不可信分隔符。 */
function repairFixKey(fix: WorkflowScopeRepairFix): string { return JSON.stringify([fix.workspaceId, fix.instanceId, fix.previousScopeId]); }

/** 跳过清单只允许固定业务键和原因码，不保存异常正文或记录内容。 */
function validateMigrationSkipReport(value: unknown, journal: Journal): MigrationSkipReport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('MIGRATION_SKIP_REPORT_INVALID');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join('|') !== 'migrationId|schemaVersion|skipped' || record.schemaVersion !== 1
    || record.migrationId !== journal.migrationId || !Array.isArray(record.skipped)) fail('MIGRATION_SKIP_REPORT_INVALID');
  const workspaces = new Set(journal.source.workspaces.map(work =>
    mappedWorkspaceId(work.id, journal.source.sourceClientId, journal.targetClientId)));
  const seen = new Set<string>();
  const skipped = record.skipped.map((value): MigrationSkippedRecord => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('MIGRATION_SKIP_REPORT_INVALID');
    const entry = value as Record<string, unknown>;
    if (entry.workspaceId !== null && (typeof entry.workspaceId !== 'string' || !workspaces.has(entry.workspaceId))
      || typeof entry.table !== 'string' || !WORKSPACE_TABLES.includes(entry.table)
      || typeof entry.recordId !== 'string' || !entry.recordId || entry.recordId.length > 256
      || typeof entry.reason !== 'string' || !Object.hasOwn(SKIP_CAUSES, entry.reason)
      || entry.rootCauseCode !== SKIP_CAUSES[entry.reason as keyof typeof SKIP_CAUSES]
      || Object.keys(entry).sort().join('|') !== 'reason|recordId|rootCauseCode|table|workspaceId') fail('MIGRATION_SKIP_REPORT_INVALID');
    const result = entry as MigrationSkippedRecord, key = JSON.stringify(result);
    if (seen.has(key)) fail('MIGRATION_SKIP_REPORT_INVALID');
    seen.add(key);
    return result;
  });
  return { schemaVersion: 1, migrationId: journal.migrationId, skipped };
}

/** 恢复操作前向原 Server 确认冻结的账号归属，凭据只从原配置即时读取。 */
async function verifyJournalAccount(source: Source, dependencies: LegacyClientMigrationDependencies): Promise<VerifiedSourceAccount> {
  const config = readSourceConfig(source.configPath);
  if (config.clientId !== source.sourceClientId || config.serverWs !== source.serverWs) fail('SOURCE_ACCOUNT_CHANGED');
  const accountNamespaces = await resolveMigrationNamespaces(config, dependencies);
  if (!accountNamespaces.includes(source.accountNamespace)) fail('SOURCE_ACCOUNT_CHANGED');
  assertSourceConfigUnchanged(source.configPath, config);
  return { config, accountNamespaces };
}

/** 认证返回后核对仍在使用同一份原配置，避免迟到结果被新凭据复用。 */
function assertSourceConfigUnchanged(configPath: string, verified: SourceConfig): void {
  const current = readSourceConfig(configPath);
  if (current.clientId !== verified.clientId || current.serverWs !== verified.serverWs || current.apiKey !== verified.apiKey) {
    fail('SOURCE_IDENTITY_CHANGED', { reason: 'source_configuration_changed' });
  }
}

/** 完成响应的凭据只从原配置即时读取，绝不进入迁移记录。 */
async function journalResult(journal: Journal, dependencies: LegacyClientMigrationDependencies): Promise<LegacyClientMigrationResult> {
  const result: LegacyClientMigrationResult = { candidateId: journal.candidateId, workspaceCount: journal.source.workspaces.length,
    migrationId: journal.migrationId, completed: true };
  try {
    const { config } = await verifyJournalAccount(journal.source, dependencies);
    result.accountSource = { sourceClientId: config.clientId, apiKey: config.apiKey, serverWs: config.serverWs };
  } catch (error) {
    // 已确认仅账号恢复允许失败；本地完成仍放行，由宿主显示失败并提供账号重试/正常登录。
    process.stderr.write(`${JSON.stringify({ errorCode: 'SOURCE_ACCOUNT_SOURCE_UNAVAILABLE', requestId: journal.migrationId,
      migrationId: journal.migrationId, sourceClientId: journal.source.sourceClientId, stage: 'account_source',
      rootCause: { code: errorCode(error), type: error instanceof Error ? error.name : typeof error } })}\n`);
  }
  return result;
}

/** 普通库从已验证的历史 v83 起；未知表、列和高版本绝不借正常修复猜测。 */
function assertApplicationSource(db: SqliteDb): void {
  const version = Number(db.pragma('user_version', { simple: true }));
  if (db.pragma('application_id', { simple: true }) !== 0 || !Number.isInteger(version) || version < 83 || version > CLIENT_DB_SCHEMA_VERSION) fail('SOURCE_SCHEMA_UNSUPPORTED');
  assertKnownTables(db);
}

/** 退役表只保留在来源快照；FTS shadow 只接受已声明虚表对应的 SQLite 内部表。 */
function assertKnownTables(db: SqliteDb, incompleteSchemaCode?: 'SOURCE_SCHEMA_UNSUPPORTED' | 'TARGET_CONFLICT'): void {
  const reference = openSqliteDb(':memory:');
  try {
    migrateClientDb(reference);
    const known = new Set(listTables(reference));
    const actual = new Set(listTables(db));
    if (incompleteSchemaCode && [...known].some(table => !actual.has(table))) fail(incompleteSchemaCode);
    for (const table of actual) {
      if (RETIRED_TABLES.includes(table)) continue;
      if (!known.has(table)) fail('SOURCE_TABLE_UNSUPPORTED');
      const expected = columns(reference, table);
      if (columns(db, table).some(column => !expected.includes(column))) fail('SOURCE_SCHEMA_UNSUPPORTED');
      if (incompleteSchemaCode && columns(db, table).length !== expected.length) fail(incompleteSchemaCode);
    }
  } finally { reference.close(); }
}

/** 只从目标临时副本移除已确认退役的表，来源数据库及其只读归档保持完整。 */
function dropRetiredTables(db: SqliteDb): void {
  db.pragma('foreign_keys = OFF');
  try {
    for (const table of RETIRED_TABLES) db.exec(`DROP TABLE IF EXISTS ${quote(table)}`);
  } finally { db.pragma('foreign_keys = ON'); }
}

/** 工作区库的所有直接归属必须与注册表一致，阻止认领同路径的其他 Client 数据。 */
function assertWorkspaceOwnership(db: SqliteDb, id: string): void {
  for (const table of listTables(db)) {
    if (table.includes('_fts_')) continue;
    const names = columns(db, table);
    for (const column of ['workspace_id', 'workspace_scope_id']) {
      if (names.includes(column) && db.prepare(`SELECT 1 FROM ${quote(table)} WHERE ${quote(column)} IS NOT NULL AND ${quote(column)}<>? LIMIT 1`).get(id)) fail('SOURCE_WORKSPACE_OWNERSHIP_CONFLICT');
    }
  }
}

/** 已提交事件及回滚/turn 引用保持同一序号空间，不使用远端 ACK 作为高水位。 */
function referenceHighWater(db: SqliteDb): number {
  let maximum = readWorkspaceEventSeqFloor(db);
  for (const [table, column] of [['thread_turns', 'start_event_seq'], ['thread_turns', 'end_event_seq'], ['thread_rollbacks', 'dropped_event_seq_gt']]) {
    const row = db.prepare(`SELECT MAX(${column}) AS maximum FROM ${table}`).get() as Row;
    if (row.maximum !== null) maximum = Math.max(maximum, validCounter(String(row.maximum)));
  }
  return maximum;
}

/**
 * 用户可产生的业务表；系统内置资产、默认模板与实验配置不阻止迁移。
 * 终端模块已移除，terminal_configs 不计入用户数据：仅含终端配置的旧工作区按空库迁移且不复制该表。
 */
const WORKSPACE_USER_DATA_TABLES = new Set([
  'threads', 'thread_turns', 'turn_file_changes', 'conversation_events', 'raw_engine_events',
  'conversation_diff_snapshots', 'conversation_message_deletions', 'knowledge_conversations', 'thread_drafts',
  'thread_draft_attachments', 'thread_message_queue', 'thread_message_queue_attachments', 'thread_queue_states',
  'thread_reminder_states', 'thread_rollbacks', 'thread_state_bindings', 'file_blobs', 'thread_groups',
  'reminder_receipts', 'reminder_ignores', 'dingtalk_reminder_notifications', 'wecom_reminder_notifications',
  'code_attribution_outbox', 'code_attribution_retention_tasks', 'workspace_execution_profiles',
  'workspace_prefs', 'scheduled_task_configs', 'scheduled_task_runs', 'scheduled_task_account_configs',
  'scheduled_task_runtime_states', 'chat_workflow_tasks', 'chat_workflow_actions', 'chat_workflow_settings',
  'orch_requirement_analysis_sessions', 'orch_requirement_analysis_messages', 'orch_requirement_candidate_drafts',
  'orch_intakes', 'orch_proposals', 'orch_intake_list_states', 'orch_instances', 'orch_instance_summaries',
  'orch_artifacts', 'orch_artifact_files', 'orch_artifact_fields', 'orch_events', 'orch_feedback_records',
  'orch_gate_evaluation_runs', 'orch_prompt_snapshots', 'orch_node_context_resolutions', 'orch_node_attempts',
  'orch_node_work_item_boards', 'orch_node_work_items', 'orch_node_work_item_events', 'orch_asset_drafts',
  'orch_asset_generation_jobs', 'orch_asset_job_events',
]);
const WORKSPACE_ASSET_DEFINITION_TABLES = ['orch_roles', 'orch_workflows', 'orch_knowledge_bundles', 'orch_skills', 'orch_toolsets'];

/** 默认工作区有用户业务或已提交事件时保护目标；系统内置资产和空分库仍允许迁移。 */
function hasDefaultWorkspaceData(input: Input): boolean {
  return [WORKSPACE_CODEFLOWAI_DIRECTORY, WORKSPACE_RUNTIME_DIRECTORY].some(directory => {
    const filename = path.join(input.dataDir, 'workspace', directory, 'workspace.db');
    if (!exists(filename)) return false;
    try {
      return withDatabase(filename, true, db => {
        assertWorkspaceDbReadOnlySchema(db);
        const floor = hasTable(db, 'meta')
          ? db.prepare("SELECT value FROM meta WHERE key='event_seq_floor'").get() as { value: string } | undefined : undefined;
        if (validCounter(floor?.value ?? '0') > 0) return true;
        for (const table of WORKSPACE_USER_DATA_TABLES) {
          if (hasTable(db, table) && db.prepare(`SELECT 1 FROM ${quote(table)} LIMIT 1`).get()) return true;
        }
        for (const table of WORKSPACE_ASSET_DEFINITION_TABLES) {
          if (hasTable(db, table) && columns(db, table).includes('kind')
            && db.prepare(`SELECT 1 FROM ${quote(table)} WHERE kind<>'builtin' LIMIT 1`).get()) return true;
        }
        return false;
      });
    } catch (error) {
      // 默认分库损坏或结构不支持属于目标异常，统一为可检索的迁移冲突。
      throw migrationError('TARGET_CONFLICT', error, { reason: 'workspace_database_unreadable' });
    }
  });
}

/** 仅识别迁移冲突，其他磁盘/身份错误继续显式失败。 */
function isTargetConflictError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'TARGET_CONFLICT';
}

/** 目标形态或版本不一致时仍只读探测业务数据；有数据说明新桌面已在用，迁移可跳过。 */
function detectTargetBusinessData(input: Input): NonNullable<LegacyClientMigrationResult["targetInUse"]> | null {
  const target = path.join(input.dataDir, 'codeflowai.db');
  if (exists(target)) {
    try {
      const table = withDatabase(target, true, db => {
        for (const name of listTables(db)) {
          if (['meta', 'workspaces'].includes(name) || name.includes('_fts_')) continue;
          if (name === 'local_quick_phrase_collection') {
            // 初始化为 revision=0；用户改过集合即视为已使用。
            const revision = (db.prepare('SELECT revision FROM local_quick_phrase_collection WHERE id=1').get() as Row | undefined)?.revision;
            if (Number(revision) > 0) return name;
            continue;
          }
          if (db.prepare(`SELECT 1 FROM ${quote(name)} LIMIT 1`).get()) return name;
        }
        return null;
      });
      if (table) return { reason: 'business_data', table };
    } catch { /* 结构不兼容时继续检查工作区分库 */ }
  }
  try {
    if (hasDefaultWorkspaceData(input)) return { reason: 'workspace_database' };
  } catch { /* 工作区不可读时没有可确认的业务数据 */ }
  return null;
}

/** 标记命中时核对目标身份和结构；应用库消失时检查仍在磁盘上的业务证据。 */
function targetStillInUse(input: Input): boolean {
  const configPath = path.join(input.dataDir, 'config.json');
  const config = exists(configPath) ? readObject(configPath) : null;
  if (config && config.clientId !== input.targetClientId) fail('TARGET_IDENTITY_CONFLICT');
  const target = path.join(input.dataDir, 'codeflowai.db'), metaPath = `${target}.meta.json`;
  if (!exists(target)) {
    for (const suffix of [...SIDECARS, '.meta.json']) if (exists(`${target}${suffix}`)) fail('TARGET_CONFLICT');
    return Boolean(config?.apiKey) || hasDefaultWorkspaceData(input);
  }
  assertFile(target);
  if (!exists(metaPath) || !plainHeader(target)) fail('TARGET_CONFLICT');
  const meta = readObject(metaPath);
  if (meta.schemaVersion !== 3 || meta.ownership !== 'local_os_user' || meta.storageMode !== 'plain_sqlite' || meta.initializationState !== 'ready') fail('TARGET_CONFLICT');
  withDatabase(target, true, db => {
    if (metaValue(db, 'client_id') !== input.targetClientId || db.pragma('user_version', { simple: true }) !== CLIENT_DB_SCHEMA_VERSION) fail('TARGET_CONFLICT');
  });
  return true;
}

/** 只认可已知初始化记录，任何其他持久数据都阻止按空库排除。 */
function findApplicationBusinessData(db: SqliteDb): { reason: TargetInUseReason; table?: string } | null {
  if (!['threads', 'conversation_events', 'engine_keys'].every(table => hasTable(db, table))) fail('SOURCE_SCHEMA_UNSUPPORTED');
  const eventSeq = metaValue(db, 'event_seq');
  if (!/^\d+$/u.test(eventSeq)) fail('SOURCE_SCHEMA_UNSUPPORTED');
  for (const table of listTables(db)) {
    if (['meta', 'workspaces'].includes(table) || table.includes('_fts_')) continue;
    if (table === 'local_quick_phrase_collection') {
      if (db.prepare('SELECT 1 FROM local_quick_phrase_collection WHERE id IS NOT 1 OR revision IS NOT 0 LIMIT 1').get()) {
        return { reason: 'business_data', table };
      }
    } else if (db.prepare(`SELECT 1 FROM ${quote(table)} LIMIT 1`).get()) return { reason: 'business_data', table };
  }
  for (const row of db.prepare('SELECT key,value FROM meta').all() as Row[]) {
    if (!['client_id', 'event_seq', 'conversation_presentation_schema_version'].includes(row.key)) return { reason: 'meta_key' };
    if (row.key === 'event_seq' && row.value !== '0') return { reason: 'event_seq' };
  }
  return null;
}

/** 只读分类目标库：真实损坏/身份不符仍失败，已被正常使用则返回可脱敏证据。 */
function inspectTarget(input: Input): TargetInspection {
  const configPath = path.join(input.dataDir, 'config.json');
  const config = exists(configPath) ? readObject(configPath) : null;
  if (config && config.clientId !== input.targetClientId) fail('TARGET_IDENTITY_CONFLICT');
  const target = path.join(input.dataDir, 'codeflowai.db'), metaPath = `${target}.meta.json`;
  if (!exists(target)) {
    for (const suffix of [...SIDECARS, '.meta.json']) if (exists(`${target}${suffix}`)) fail('TARGET_CONFLICT');
    if (config?.apiKey) return { state: 'in_use', evidence: { reason: 'config_api_key' } };
    if (hasDefaultWorkspaceData(input)) return { state: 'in_use', evidence: { reason: 'workspace_database' } };
    return { state: 'empty', initialization: null };
  }
  if (!exists(metaPath) || !plainHeader(target)) fail('TARGET_CONFLICT');
  const meta = readObject(metaPath);
  if (meta.schemaVersion !== 3 || meta.ownership !== 'local_os_user' || meta.storageMode !== 'plain_sqlite' || meta.initializationState !== 'ready') fail('TARGET_CONFLICT');
  const evidence = withDatabase(target, true, db => {
    if (metaValue(db, 'client_id') !== input.targetClientId || db.pragma('user_version', { simple: true }) !== CLIENT_DB_SCHEMA_VERSION) fail('TARGET_CONFLICT');
    integrity(db); assertKnownTables(db, 'TARGET_CONFLICT');
    for (const table of listTables(db)) {
      if (['meta', 'workspaces'].includes(table) || table.includes('_fts_')) continue;
      if (table === 'local_quick_phrase_collection') {
        // 初始化为 revision=0；用户改过集合即视为已使用，即使已删空词条。
        const revision = (db.prepare('SELECT revision FROM local_quick_phrase_collection WHERE id=1').get() as Row | undefined)?.revision;
        if (Number(revision) > 0) return { reason: 'business_data' as const, table };
        continue;
      }
      if (tableCount(db, table)) return { reason: 'business_data' as const, table };
    }
    const workspaces = new WorkspaceRepo(db).list({ includeDeleted: true });
    if (workspaces.length > 1) return { reason: 'workspaces' as const, workspaceCount: workspaces.length };
    if (workspaces.some(work => work.isDeleted)) return { reason: 'workspace_deleted' as const, workspaceCount: workspaces.length };
    if (workspaces.some(work => !samePath(work.path, path.join(input.dataDir, 'workspace')))) return { reason: 'workspace_path' as const };
    if (hasDefaultWorkspaceData(input)) return { reason: 'workspace_database' as const };
    for (const row of db.prepare('SELECT key,value FROM meta').all() as Row[]) {
      if (!['client_id', 'event_seq', 'conversation_presentation_schema_version'].includes(row.key)) return { reason: 'meta_key' as const };
      if (row.key === 'event_seq' && row.value !== '0') return { reason: 'event_seq' as const };
    }
    return config?.apiKey ? { reason: 'config_api_key' as const } : null;
  });
  return evidence ? { state: 'in_use', evidence }
    : { state: 'empty', initialization: { dbSha256: sha256File(target), metaSha256: sha256File(metaPath) } };
}

/** 迁移入口仍要求空目标；目标已被正常使用时返回可追踪的显式错误。 */
function assertEmptyTarget(input: Input): Journal['targetInitialization'] {
  const inspection = inspectTarget(input);
  if (inspection.state === 'in_use') {
    // 迁移竞态同样落标记，下一次启动不再重复探测。
    persistTargetInUseMarker(input, inspection.evidence);
    fail('TARGET_IN_USE', {
      reason: inspection.evidence.reason,
      ...(inspection.evidence.table ? { table: inspection.evidence.table } : {}),
      ...(inspection.evidence.workspaceCount === undefined ? {} : { workspaceCount: inspection.evidence.workspaceCount }),
    });
  }
  return inspection.initialization;
}

function targetInUseMarkerPath(input: Input): string {
  return path.join(input.dataDir, LEGACY_MIGRATION_DIR, TARGET_IN_USE_MARKER);
}

/** 标记只用于去重提示，不承载迁移正确性；损坏时记录并重新判定。 */
function readTargetInUseMarker(input: Input): TargetInUseMarker | null {
  const filename = targetInUseMarkerPath(input);
  try {
    if (!exists(filename)) return null;
    const value = readObject(filename);
    if (value.schemaVersion !== 1 || typeof value.targetClientId !== 'string' || !/^local_[0-9a-f-]{36}$/i.test(value.targetClientId)
      || !TARGET_IN_USE_REASONS.has(String(value.reason)) || typeof value.decidedAt !== 'string'
      || value.table !== undefined && (typeof value.table !== 'string' || !/^[A-Za-z0-9_]{1,128}$/.test(value.table))
      || value.workspaceCount !== undefined && (!Number.isSafeInteger(value.workspaceCount) || value.workspaceCount < 0)) {
      logTargetInUseDiagnostic('LEGACY_MIGRATION_TARGET_IN_USE_MARKER_INVALID');
      removeTargetInUseMarker(input);
      return null;
    }
    return value as TargetInUseMarker;
  } catch (error) {
    logTargetInUseDiagnostic('LEGACY_MIGRATION_TARGET_IN_USE_MARKER_INVALID', error);
    removeTargetInUseMarker(input);
    return null;
  }
}

/** 原子写入不适用事实；失败只会导致下次重复提示，记录后继续启动。 */
function persistTargetInUseMarker(input: Input, evidence: LegacyClientMigrationTargetInUse): void {
  try {
    writeAtomic(targetInUseMarkerPath(input), {
      schemaVersion: 1, targetClientId: input.targetClientId, reason: evidence.reason,
      ...(evidence.table ? { table: evidence.table } : {}),
      ...(evidence.workspaceCount === undefined ? {} : { workspaceCount: evidence.workspaceCount }),
      decidedAt: new Date().toISOString(),
    });
  } catch (error) {
    logTargetInUseDiagnostic('LEGACY_MIGRATION_TARGET_IN_USE_MARKER_WRITE_FAILED', error);
  }
}

/** 目标重置或身份变化时移除失效标记；失败下次启动重试。 */
function removeTargetInUseMarker(input: Input): void {
  const filename = targetInUseMarkerPath(input);
  try {
    if (!exists(filename)) return;
    assertFile(filename); fs.unlinkSync(filename); syncDirectory(path.dirname(filename));
  } catch (error) {
    logTargetInUseDiagnostic('LEGACY_MIGRATION_TARGET_IN_USE_MARKER_REMOVE_FAILED', error);
  }
}

/** 标记异常只影响提示去重；保留可检索事件且不输出路径、文件内容或凭据。 */
function logTargetInUseDiagnostic(event: string, error?: unknown): void {
  process.stderr.write(`${JSON.stringify({ event, errorCode: event,
    rootCause: { type: error instanceof Error ? error.name : typeof error } })}\n`);
}

/** 接管仅限已证明没有业务的默认初始化库，原字节和sidecar先归档。 */
function archiveEmptyInitialization(input: Input, journal: Journal): void {
  if (!journal.targetInitialization || journal.files.some(file => file.published && path.basename(file.target) === 'codeflowai.db')) return;
  const root = archiveDirectory(input, journal), target = path.join(input.dataDir, 'codeflowai.db');
  if (!exists(path.join(root, 'original-empty-application.db'))) {
    if (sha256File(target) !== journal.targetInitialization.dbSha256) fail('TARGET_CONFLICT');
    for (const suffix of ['', ...SIDECARS, '.meta.json']) {
      if (!exists(`${target}${suffix}`)) continue;
      fs.copyFileSync(`${target}${suffix}`, path.join(root, `original-empty-application.db${suffix}`), fs.constants.COPYFILE_EXCL);
      syncFile(path.join(root, `original-empty-application.db${suffix}`));
    }
  }
}

/** 活跃迁移严格绑定目标；暂缓归档只绑定原任务和设备，允许正常Client生成独立身份。 */
function readJournal(input: Input): Journal | null {
  const filename = path.join(input.dataDir, JOURNAL); if (!exists(filename)) return null;
  const journal = readObject(filename) as Journal;
  if (![1, 2, 3].includes(journal.schemaVersion) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(journal.migrationId)
    || journal.snapshotGeneration !== null && !/^[0-9a-f-]{36}$/i.test(journal.snapshotGeneration)
    || !journal.source || !Array.isArray(journal.source.workspaces) || !Array.isArray(journal.files) || !Array.isArray(journal.snapshotHashes)
    || journal.targetClientId !== input.targetClientId && journal.deferred !== true || journal.targetDeviceId !== input.targetDeviceId
    || input.migrationId && input.migrationId !== journal.migrationId) fail('MIGRATION_JOURNAL_CONFLICT');
  if (!['quiesce', 'snapshot', 'convert', 'verify', 'publish', 'completed'].includes(journal.stage)
    || journal.source.candidateSetHash !== undefined && (typeof journal.source.candidateSetHash !== 'string' || !/^[a-f0-9]{64}$/u.test(journal.source.candidateSetHash))
    || typeof journal.completed !== 'boolean' || typeof journal.converted !== 'boolean' || typeof journal.snapshotsReady !== 'boolean'
    || journal.skippedReportHash !== undefined && (typeof journal.skippedReportHash !== 'string' || !/^[a-f0-9]{64}$/u.test(journal.skippedReportHash))
    || journal.deferred !== undefined && typeof journal.deferred !== 'boolean'
    || (journal.schemaVersion === 2) !== (journal.deferred === true)) fail('MIGRATION_JOURNAL_INVALID');
  parseLegacyClientMigrationRequest({ action: 'discover', dataDir: input.dataDir, targetClientId: journal.targetClientId, targetDeviceId: journal.targetDeviceId });
  for (const work of journal.source.workspaces) {
    if (work?.directoryMissing !== undefined && (journal.schemaVersion === 1 || work.directoryMissing !== true || work.isDeleted !== true
      || typeof work.path !== 'string' || !path.isAbsolute(work.path) || work.workspaceDbPath !== null)) fail('MIGRATION_JOURNAL_INVALID');
  }
  const workspaceTargets = journal.source.workspaces.filter(work => !work?.directoryMissing).map(work => workspaceMigrationDestination(work).target);
  const targets = [path.join(input.dataDir, 'codeflowai.db'), path.join(input.dataDir, 'config.json'), path.join(input.dataDir, 'codeflowai.db.meta.json'),
    ...workspaceTargets];
  for (const file of journal.files) {
    const workspaceTarget = workspaceTargets.find(target => samePath(target, file.target));
    const staged = workspaceTarget ? path.join(path.dirname(workspaceTarget), `legacy-migration-${journal.migrationId}.db`)
      : path.join(archiveDirectory(input, journal), path.basename(file.target) === 'config.json' ? 'target-config.json'
        : path.basename(file.target) === 'codeflowai.db.meta.json' ? 'target-meta.json' : 'target-application.db');
    if (!targets.some(target => samePath(target, file.target)) || !samePath(staged, file.staged)
      || !/^[0-9a-f]{64}$/.test(file.sha256) || typeof file.published !== 'boolean'
      || file.originalSha256 !== null && !/^[0-9a-f]{64}$/.test(file.originalSha256)) fail('MIGRATION_JOURNAL_INVALID');
  }
  return journal;
}

/** 所有迁移事实使用同目录临时文件 + fsync + rename 持久化。 */
function writeJournal(input: Input, journal: Journal): void { writeAtomic(path.join(input.dataDir, JOURNAL), journal); }
/** 临时归档只由固定迁移编号派生，不能接受页面路径。 */
function archiveDirectory(input: Input, journal: Journal): string { return path.join(input.dataDir, LEGACY_MIGRATION_DIR, journal.migrationId); }
/** 每次未封存快照重试创建新代，保留前次原始归档且绝不拼接不同时刻的库。 */
function snapshotDirectory(input: Input, journal: Journal): string { if (!journal.snapshotGeneration) fail('MIGRATION_SNAPSHOT_MISSING'); return path.join(archiveDirectory(input, journal), journal.snapshotGeneration); }
/** 原 Client 命名空间替换为稳定桌面身份，未知第三方前缀显式失败。 */
function mappedWorkspaceId(id: string, sourceClientId: string, targetClientId: string): string {
  if (id.startsWith(`${sourceClientId}:`)) return `${targetClientId}:${id.slice(sourceClientId.length + 1)}`;
  if (!id.includes(':')) return `${targetClientId}:${id}`;
  fail('SOURCE_WORKSPACE_ID_UNSUPPORTED');
}
/** 校验宿主隔离目录与稳定身份，防止退回普通 Client 默认库。 */
function validateInput(input: Input): void {
  parseLegacyClientMigrationRequest({ ...input, action: 'discover' });
  if (!path.isAbsolute(input.dataDir)) fail('MIGRATION_REQUEST_INVALID');
  if (exists(input.dataDir)) assertDirectory(input.dataDir);
}
/** 原配置只读且保留秘密在内存；格式错误不能生成替代身份。 */
function readSourceConfig(filename: string): SourceConfig {
  const config = readObject(filename);
  if (typeof config.apiKey !== 'string' || typeof config.serverWs !== 'string' || typeof config.clientId !== 'string') fail('SOURCE_CONFIG_INVALID');
  const url = new URL(config.serverWs);
  if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail('SOURCE_SERVER_INVALID');
  return { apiKey: config.apiKey, serverWs: config.serverWs, clientId: config.clientId };
}
/** 每次短连接都显式收口，关闭失败保留业务根因。 */
function withDatabase<T>(filename: string, readonly: boolean, operation: (db: SqliteDb) => T): T {
  assertFile(filename); const db = openSqliteDb(filename, { readonly, fileMustExist: true }); let failure: unknown;
  try { return operation(db); } catch (error) { failure = error; throw error; } finally { closeDatabase(db, failure); }
}
/** 异步转换旧 workspace 副本时仍在原边界等待连接关闭并保留双错。 */
async function withDatabaseAsync<T>(filename: string, readonly: boolean, operation: (db: SqliteDb) => Promise<T>): Promise<T> {
  assertFile(filename); const db = openSqliteDb(filename, { readonly, fileMustExist: true }); let failure: unknown;
  try { return await operation(db); } catch (error) { failure = error; throw error; } finally { closeDatabase(db, failure); }
}
/** SQLite 关闭失败不得覆盖原错误或伪造安全释放。 */
function closeDatabase(db: SqliteDb, failure: unknown): void {
  try { db.close(); } catch (error) { throw failure === undefined ? error : new AggregateError([failure, error], 'MIGRATION_DB_CLOSE_FAILED', { cause: failure }); }
}
/** 物理损坏一律失败；只有来源/归档允许已知子表的孤儿行，目标仍严格检查外键。 */
function integrity(db: SqliteDb, allowMissingParents = false): void {
  const result = db.pragma('integrity_check', { simple: true }), foreignKeys = db.prepare('PRAGMA foreign_key_check').all() as Row[];
  if (result !== 'ok' || foreignKeys.some(row => !allowMissingParents
    || ![...WORKSPACE_TABLES, ...CACHE_TABLES].includes(row.table) || !Number.isSafeInteger(row.rowid))) {
    const first = foreignKeys[0];
    const context: LegacyClientMigrationContext = result !== 'ok'
      ? { phase: 'integrity', reason: 'sqlite_integrity_check' }
      : { phase: 'integrity', reason: 'foreign_key_check', table: String(first?.table ?? 'unknown'),
        ...(Number.isSafeInteger(first?.rowid) ? { recordId: String(first.rowid) } : {}) };
    process.stderr.write(JSON.stringify({ diagnostic: 'MIGRATION_INTEGRITY_FIXTURE', check: result, foreignKeys: foreignKeys.slice(0, 10) }) + '\n');
    throw Object.assign(migrationError('SOURCE_INTEGRITY_INVALID', undefined, context), { check: result, foreignKeys: foreignKeys.slice(0, 10) });
  }
}
/** 返回实际表清单，SQLite 自有 sequence 不属于迁移业务。 */
function listTables(db: SqliteDb): string[] { return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Row[]).map(row => row.name); }
/** 列名来自受核验 schema，后续 SQL 统一转义。 */
function columns(db: SqliteDb, table: string): string[] { return (db.prepare(`PRAGMA table_info(${quote(table)})`).all() as Row[]).map(row => row.name); }
/** 仅检查真实表，不触发建表修复。 */
function hasTable(db: SqliteDb, table: string): boolean { return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined; }
/** 统计阶段读取真实记录数量。 */
function tableCount(db: SqliteDb, table: string): number { return hasTable(db, table) ? Number((db.prepare(`SELECT COUNT(*) AS count FROM ${quote(table)}`).get() as Row).count) : 0; }
/** 标量元数据缺失显式保留为空，调用边界决定是否允许。 */
function metaValue(db: SqliteDb, key: string): string { return String((db.prepare('SELECT value FROM meta WHERE key=?').get(key) as Row | undefined)?.value ?? ''); }
/** 序号只接受非负安全整数，不把损坏计数降成零。 */
function validCounter(value: string): number { if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) fail('SOURCE_EVENT_SEQUENCE_INVALID'); return Number(value); }
/** SQL 标识符只来自固定清单或 SQLite 结构。 */
function quote(value: string): string { return `"${value.replaceAll('"', '""')}"`; }
/** 仅用于已校验的内部 ID 常量条件，绝不接受页面 SQL。 */
function sqlString(value: string): string { return `'${value.replaceAll("'", "''")}'`; }
/** 摘要不包含源凭据，仅用于文件或业务字节完整性。 */
function sha256(value: string | Buffer): string { return crypto.createHash('sha256').update(value).digest('hex'); }
/** 文件摘要采用分块读取，避免大 SQLite 全部进内存。 */
function sha256File(filename: string): string {
  assertFile(filename); const hash = crypto.createHash('sha256'), fd = fs.openSync(filename, 'r'), buffer = Buffer.alloc(1024 * 1024);
  try { let size: number; while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, size)); return hash.digest('hex'); }
  finally { fs.closeSync(fd); }
}
/** 缺失与权限失败严格区分，不将读取失败当成无数据。 */
function exists(filename: string): boolean { try { fs.lstatSync(filename); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
/** 普通文件必须无符号链接及硬链接，避免替换或越界读写。 */
function assertFile(filename: string): void { const stat = fs.lstatSync(filename); if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !samePath(fs.realpathSync.native(filename), filename)) fail('SOURCE_PATH_UNSAFE'); }
/** 受管目录必须是物理目录，父链链接也不得把操作导向别处。 */
function assertDirectory(filename: string): void { const stat = fs.lstatSync(filename); if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(fs.realpathSync.native(filename), filename)) fail('SOURCE_PATH_UNSAFE'); }
/** 读取元数据只接受对象，解析根因不上抛含秘密正文的 message。 */
function readObject(filename: string): Row { assertFile(filename); let value: unknown; try { value = JSON.parse(fs.readFileSync(filename, 'utf8')); } catch (error) { throw migrationError('MIGRATION_JSON_INVALID', error); } if (!value || typeof value !== 'object' || Array.isArray(value)) fail('MIGRATION_JSON_INVALID'); return value as Row; }
/** 比较路径沿当前 OS 大小写口径。 */
function samePath(left: string, right: string): boolean { return pathKey(left) === pathKey(right); }
/** Windows 路径比较保持与现有来源锁相同的大小写口径。 */
function pathKey(value: string): string { const resolved = path.resolve(value); return process.platform === 'win32' ? resolved.toLowerCase() : resolved; }
/** SQLite 文件头只是普通格式证据，未知头不等同于加密。 */
function plainHeader(filename: string): boolean { const fd = fs.openSync(filename, 'r'), header = Buffer.alloc(16); try { return fs.readSync(fd, header, 0, 16, 0) === 16 && header.toString('ascii') === 'SQLite format 3\0'; } finally { fs.closeSync(fd); } }
/** 只删除本迁移固定临时文件，sidecar 同时清理避免副本重试污染。 */
function removeOwnedTemporary(filename: string): void { for (const suffix of ['', ...SIDECARS]) { const target = `${filename}${suffix}`; if (exists(target)) { assertFile(target); fs.unlinkSync(target); } } }
/** 原子持久化JSON；失败回收本次临时文件，保留写入及清理的全部错误。 */
function writeAtomic(filename: string, value: unknown): void {
  writeAtomicJson(filename, JSON.stringify(value, null, 2));
}

/** 写入确切的 JSON 字节，暂缓回执可绑定同一份持久文件。 */
function writeAtomicJson(filename: string, serialized: string): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true }); assertDirectory(path.dirname(filename));
  const temporary = `${filename}.${crypto.randomUUID()}.tmp`, fd = fs.openSync(temporary, 'wx', 0o600);
  let failure: unknown;
  try {
    try { fs.writeFileSync(fd, serialized, 'utf8'); fs.fsyncSync(fd); }
    catch (error) { failure = error; throw error; }
    finally {
      try { fs.closeSync(fd); }
      catch (error) { throw failure === undefined ? error : new AggregateError([failure, error], 'MIGRATION_JSON_CLOSE_FAILED', { cause: failure }); }
    }
    if (exists(filename)) assertFile(filename);
    fs.renameSync(temporary, filename); syncDirectory(path.dirname(filename));
  } catch (error) {
    try { if (exists(temporary)) { assertFile(temporary); fs.unlinkSync(temporary); } }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'MIGRATION_JSON_CLEANUP_FAILED', { cause: error }); }
    throw error;
  }
}
/** 文件持久提交后才更新 journal 的可见事实。 */
function syncFile(filename: string): void { const fd = fs.openSync(filename, 'r+'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
/** POSIX 持久化 rename 的目录项；Windows 的目录句柄不支持 fsync。 */
function syncDirectory(filename: string): void { if (process.platform === 'win32') return; const fd = fs.openSync(filename, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
/** 只用 PID 探活，不把它当作发送停止信号的授权证据。 */
/** 取消会保留 journal，下一次继续原任务而非重复导入。 */
function checkpoint(dependencies: LegacyClientMigrationDependencies): void { dependencies.signal?.throwIfAborted(); }
/** 进度仅来自已完成的工作单元，不使用时间插值。 */
function progress(dependencies: LegacyClientMigrationDependencies, stage: string, completed: number, total: number | null, journal: Journal,
  detail: Partial<LegacyClientMigrationProgress> = {}): void {
  dependencies.onProgress?.({ ...detail, stage, completed, total, workspaceCount: journal.source.workspaces.length });
}
/** 对外错误只携带固定码，原异常由受管 Worker 边界安全记录。 */
function migrationError(code: string, cause?: unknown, context?: LegacyClientMigrationContext): Error & { code: string; context?: LegacyClientMigrationContext } {
  return Object.assign(new Error(code, cause === undefined ? undefined : { cause }), { code, ...(context ? { context } : {}) });
}
/** 无法验证的事实必须立即失败。 */
function fail(code: string, context?: LegacyClientMigrationContext): never { throw migrationError(code, undefined, context); }
/** journal 只保存稳定错误码，不保存可能含凭据的异常原文。 */
function errorCode(error: unknown): string { const code = (error as { code?: unknown })?.code; return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'LEGACY_MIGRATION_FAILED'; }
