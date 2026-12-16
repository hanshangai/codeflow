import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import test from 'node:test';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalizeOrchAssetJson, type ChatWorkflowTask, type NodeFinalAnswerPayload, type OrchestrationId, type WorkspaceId } from '@codeflowai/shared';
import { CLIENT_DB_SCHEMA_VERSION, migrateClientDb, ensureWorkspaceCoreQueueTables, ensureWorkspaceAdditionalTables } from '../src/db/migrateClientDb.js';
import { openSqliteDb, type SqliteDb } from '../src/db/sqliteDb.js';
import { acquireClientProcessLock, buildClientProcessLockPath } from '../src/startup/clientStartupGuards.js';
import { ConversationEventRepo } from '../src/db/repos/eventRepo.js';
import { hashOrchNodeAttemptSubmission } from '../src/db/repos/orchNodeAttemptRepo.js';
import { serializeCodeAttributionOutboxPayload, hashCodeAttributionOutboxPayload } from '../src/db/repos/codeAttributionOutboxRepo.js';
import { OrchInstanceSummaryProjectionReader, parseOrchInstanceSummarySourceRow, upsertOrchInstanceSummaryProjection } from '../src/db/orchInstanceSummaryProjection.js';
import { isLocalOrchestrationExecutionFacts, OrchInstanceRepo } from '../src/db/repos/orchInstanceRepo.js';
import { OrchIntakeListStateRepo } from '../src/db/repos/orchIntakeListStateRepo.js';
import { OrchIntakeRepo } from '../src/db/repos/orchIntakeRepo.js';
import { OrchProposalRepo } from '../src/db/repos/orchProposalRepo.js';
import { OrchRequirementAnalysisSessionRepo } from '../src/db/repos/orchRequirementAnalysisSessionRepo.js';
import { ChatWorkflowRepo } from '../src/db/repos/chatWorkflowRepo.js';
import { OrchArtifactRepo } from '../src/db/repos/orchArtifactRepo.js';
import { OrchArtifactFileRepo } from '../src/db/repos/orchArtifactFileRepo.js';
import { createLegacyClientMigration, type LegacyMigrationExecutor, type LegacyMigrationResult } from '../../src/legacyClientMigration.js';
import { runDesktopUninstallCleanup, runDesktopReinstallLocalTasks } from '../src/desktopUninstallWorker.js';
import { migrateLegacyWorkspaceRuntimeDirectory } from '../src/workspace-migration/workspaceRuntimeDirectoryMigration.js';

const clientId = 'old-client';
const targetClientId = 'local_11111111-1111-4111-8111-111111111111';
const targetDeviceId = '22222222-2222-4222-8222-222222222222';
const namespace = 'acct_currentaccount';
const apiKey = 'codeflowai_123456789012345678901234';

test('Windows 历史账号库目录只改大小写时可迁移并保留账号归属', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t), api = await service();
  history(f.db);
  const mixed = 'acct_currentAccount';
  assert.notEqual(path.basename(path.dirname(f.dbPath)), mixed);
  const metaPath = `${f.dbPath}.meta.json`;
  fs.writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaPath, 'utf8')), accountNamespace: mixed }));
  const deps = { ...f.dependencies, resolveNamespace: async () => mixed };
  const found = await api.discoverLegacyClientMigration(f.input, deps);
  assert.equal(found.workspaceCount, 1);
  const result = await api.migrateLegacyClientMigration({ ...f.input, candidateId: found.candidateId!, migrationId: crypto.randomUUID() }, deps);
  assert.equal(result.completed, true);
  assert.equal(result.accountSource?.sourceClientId, clientId);
  const migrated = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  assert.equal(migrated.prepare('SELECT count(*) AS count FROM threads').get()!.count, 1);
});

for (const kind of ['directory-entry', 'invalid-metadata', 'directory-link'] as const) test(`无关账号的 ${kind} 不阻断已认证历史库`, async t => {
  const f = fixture(t), api = await service();
  const unrelated = path.join(f.sourceDir, 'client-dbs', 'acct_otherAccount');
  if (kind === 'directory-entry') fs.writeFileSync(unrelated, 'unrelated fixture');
  else if (kind === 'directory-link') fs.symlinkSync(f.workspacePath, unrelated, process.platform === 'win32' ? 'junction' : 'dir');
  else {
    fs.mkdirSync(unrelated);
    fs.writeFileSync(path.join(unrelated, 'codeflowai.db.meta.json'), '{broken');
  }
  assert.equal((await api.discoverLegacyClientMigration(f.input, f.dependencies)).workspaceCount, 1);
});

for (const duplicate of [false, true]) test(`改名但仍归属当前账号的历史库必须参与校验，另有候选=${duplicate}`, async t => {
  const f = fixture(t), api = await service();
  f.db.close();
  const original = path.dirname(f.dbPath), renamed = path.join(path.dirname(original), 'acct_renamedHistory');
  fs.renameSync(original, renamed);
  if (duplicate) {
    fs.mkdirSync(original);
    fs.copyFileSync(path.join(renamed, 'codeflowai.db'), f.dbPath);
    fs.copyFileSync(path.join(renamed, 'codeflowai.db.meta.json'), `${f.dbPath}.meta.json`);
  }
  await assert.rejects(api.discoverLegacyClientMigration(f.input, f.dependencies), duplicate
    ? { code: 'SOURCE_ACCOUNT_AMBIGUOUS' }
    : { code: 'SOURCE_IDENTITY_CHANGED', context: { reason: 'source_directory_account_mismatch' } });
  assert.deepEqual(fs.readdirSync(f.dataDir), []);
});

for (const change of ['duplicate', 'metadata'] as const) test(`停旧 Client 后重新验证未封存来源 ${change}`, async t => {
  const f = fixture(t), api = await service();
  const found = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  const metaPath = `${f.dbPath}.meta.json`;
  await assert.rejects(api.migrateLegacyClientMigration({ ...f.input, candidateId: found.candidateId!, migrationId: crypto.randomUUID() }, {
    ...f.dependencies, onProgress: progress => {
      if (progress.stage !== 'quiesce') return;
      if (change === 'duplicate') fs.copyFileSync(metaPath, path.join(f.sourceDir, 'codeflowai.db.meta.json'));
      else fs.writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaPath, 'utf8')), initializationState: 'pending' }));
    },
  }), { code: change === 'duplicate' ? 'SOURCE_ACCOUNT_AMBIGUOUS' : 'SOURCE_META_UNSUPPORTED' });
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
});

for (const stage of ['quiesce', 'verify'] as const) test(`迁移 ${stage} 时更换旧账号凭据不会发布数据`, async t => {
  const f = fixture(t), api = await service();
  const candidate = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  await assert.rejects(api.migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, {
    ...f.dependencies,
    onProgress: progress => {
      if (progress.stage !== stage) return;
      const file = path.join(f.sourceDir, 'config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...config, apiKey: 'codeflowai_replacementAccountKey' }));
    },
  }), { code: 'SOURCE_IDENTITY_CHANGED' });
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
});

test('认证等待时新增同账号旧库，发现拒绝按过期清单选库', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  await assert.rejects(discoverLegacyClientMigration(f.input, { homeDir: f.homeDir, resolveNamespace: async () => {
    fs.copyFileSync(`${f.dbPath}.meta.json`, path.join(f.sourceDir, 'codeflowai.db.meta.json'));
    return namespace;
  } }), { code: 'SOURCE_ACCOUNT_AMBIGUOUS' });
});

test('迁移发现拒绝来源库的硬链接事务文件', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  const external = path.join(f.root, 'external-journal');
  fs.writeFileSync(external, 'external fixture');
  fs.linkSync(external, `${f.dbPath}-journal`);
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'SOURCE_PATH_UNSAFE' });
  assert.equal(fs.readFileSync(external, 'utf8'), 'external fixture');
});

test('Worker重复发现和迁移维护仍验证已完成数据库完整性', async t => {
  const f = fixture(t), api = await service();
  const candidate = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  await api.migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  const target = f.open(path.join(f.dataDir, 'codeflowai.db'));
  target.pragma('foreign_keys = OFF');
  target.prepare('INSERT INTO workspace_prefs(workspace_id,engine,updated_at) VALUES(?,?,?)').run('missing-workspace', 'codex', 1);

  await assert.rejects(api.discoverLegacyClientMigration(f.input, f.dependencies), { code: 'SOURCE_INTEGRITY_INVALID' });
  assert.throws(() => api.clearLegacyMigrationCredentials(f.input), { code: 'SOURCE_INTEGRITY_INVALID' });
});

test('续迁等待认证期间暂缓，迟到的续迁不覆盖日志', async t => {
  const f = fixture(t), api = await service();
  const candidate = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  const request = { ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() };
  await assert.rejects(api.migrateLegacyClientMigration(request, { ...f.dependencies, onProgress: () => { throw new Error('fixture interrupted'); } }), /fixture interrupted/u);
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const retry = api.migrateLegacyClientMigration(request, { homeDir: f.homeDir, resolveNamespace: async () => {
    entered(); await gate; return namespace;
  } });
  try {
    await waiting;
    assert.equal(api.deferLegacyClientMigration(request).deferred, true);
  } finally { release(); }
  await assert.rejects(retry, { code: 'MIGRATION_DATA_DEFERRED' });
  assert.equal((await api.discoverLegacyClientMigration(f.input, f.dependencies)).deferred, true);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
});

test('目标库被占用时启动迁移不创建日志或开始停止旧进程', async t => {
  const f = fixture(t), api = await service();
  const candidate = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  const lock = acquireClientProcessLock({ dbPath: path.join(f.dataDir, 'codeflowai.db'), clientId: targetClientId });
  try {
    await assert.rejects(api.migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, {
      ...f.dependencies, onProgress: () => assert.fail('未持有目标库锁不能开始迁移'),
    }), /已有 CodeFlow client/u);
    assert.equal(fs.existsSync(path.join(f.dataDir, 'legacy-client-migration-journal.json')), false);
  } finally { lock.release(); }
});

for (const scenario of ['historical', 'with-default', 'resume', 'ambiguous', 'conflicting-metadata', 'case-similar-metadata', 'malformed-alias'] as const) {
  test(`历史账号命名空间迁移 ${scenario}`, async t => {
    const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
    const current = 'acct_newproduction';
    const alias = scenario === 'malformed-alias' ? '../outside' : namespace;
    const requests: string[] = [];
    let wrongAccount = false;
    const server = createServer((request, response) => {
      requests.push(request.url!);
      request.resume();
      if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${apiKey}`) {
        response.writeHead(403).end(); return;
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true,
        ...(wrongAccount ? { accountNamespace: 'acct_differentuser' } : { accountNamespace: current, legacyAccountNamespace: alias }) }));
    });
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const port = (server.address() as { port: number }).port;
    fs.writeFileSync(path.join(f.sourceDir, 'config.json'), JSON.stringify({ apiKey, serverWs: `ws://127.0.0.1:${port}/ws/client`, clientId }));
    if (scenario === 'with-default' || scenario === 'ambiguous') {
      fs.writeFileSync(path.join(f.sourceDir, 'codeflowai.db'), 'unowned default fixture');
    }
    if (scenario === 'ambiguous') {
      const next = path.join(f.sourceDir, 'client-dbs', current, 'codeflowai.db');
      fs.mkdirSync(path.dirname(next));
      fs.writeFileSync(`${next}.meta.json`, JSON.stringify({ accountNamespace: current }));
      fs.writeFileSync(next, 'second source fixture');
    }
    if (scenario === 'conflicting-metadata' || scenario === 'case-similar-metadata') {
      const meta = JSON.parse(fs.readFileSync(`${f.dbPath}.meta.json`, 'utf8'));
      fs.writeFileSync(`${f.dbPath}.meta.json`, JSON.stringify({ ...meta, accountNamespace: scenario === 'case-similar-metadata' ? 'acct_currentAccount' : 'acct_anotheraccount' }));
    }
    const deps = { homeDir: f.homeDir };
    if (scenario === 'ambiguous' || scenario === 'conflicting-metadata' || scenario === 'case-similar-metadata' || scenario === 'malformed-alias') {
      const code = scenario === 'ambiguous' ? 'SOURCE_ACCOUNT_AMBIGUOUS'
        : scenario === 'malformed-alias' ? 'SOURCE_ACCOUNT_CONTEXT_INVALID' : 'SOURCE_IDENTITY_CHANGED';
      await assert.rejects(discoverLegacyClientMigration(f.input, deps), { code });
      assert.deepEqual(fs.readdirSync(f.dataDir), []);
      return;
    }
    history(f.db);
    const found = await discoverLegacyClientMigration(f.input, deps);
    assert.ok(found.candidateId);
    assert.equal(found.workspaceCount, 1);
    const request = { ...f.input, candidateId: found.candidateId, migrationId: crypto.randomUUID() };
    if (scenario === 'resume') {
      await assert.rejects(migrateLegacyClientMigration(request, { ...deps, onProgress: progress => {
        if (progress.stage === 'convert') throw new Error('fixture interrupted');
      } }), /fixture interrupted/u);
      wrongAccount = true;
      assert.equal((await discoverLegacyClientMigration(f.input, deps)).resume, true);
      await assert.rejects(migrateLegacyClientMigration(request, deps), { code: 'SOURCE_ACCOUNT_CHANGED' });
      assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
      wrongAccount = false;
    }
    const result = await migrateLegacyClientMigration(request, deps);
    assert.equal(result.completed, true);
    assert.equal(result.accountSource?.sourceClientId, clientId);
    const migrated = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
    const event = migrated.prepare('SELECT event_json FROM conversation_events WHERE seq=700').get() as { event_json: string };
    assert.equal(JSON.parse(event.event_json).payload.text, '原文 old-client:one 不得替换');
    assert.equal(f.db.prepare('SELECT count(*) AS count FROM threads').get()!.count, 1);
    if (scenario === 'with-default') assert.equal(fs.readFileSync(path.join(f.sourceDir, 'codeflowai.db'), 'utf8'), 'unowned default fixture');
    assert.deepEqual(requests, Array(scenario === 'resume' ? 5 : 3).fill('/api/client-db/startup-context?legacyMigration=1'));
  });
}

for (const variant of ['empty', 'settings', 'unreadable', 'metadata', 'encrypted', 'historical-missing-table', 'missing-table', 'changed', 'replaced', 'snapshot-replaced', 'server-changed'] as const) {
  test(`同一 Client 的两个已认证旧库按业务数据选库：${variant}`, async t => {
    const f = fixture(t), api = await service();
    const current = 'acct_alternateaccount';
    const second = path.join(f.sourceDir, 'client-dbs', current, 'codeflowai.db');
    fs.mkdirSync(path.dirname(second));
    const empty = openSqliteDb(second);
    try {
      if (variant === 'historical-missing-table') initializeLegacy83(empty);
      else migrateClientDb(empty);
      empty.prepare("INSERT INTO meta(key,value) VALUES('client_id',?)").run(clientId);
      if (variant === 'settings') empty.exec('UPDATE local_quick_phrase_collection SET revision=1');
      if (variant === 'missing-table') empty.exec('DROP TABLE engine_keys');
      if (variant === 'historical-missing-table') empty.exec('DROP TABLE raw_engine_events');
    } finally { empty.close(); }
    fs.writeFileSync(`${second}.meta.json`, JSON.stringify({ ...JSON.parse(fs.readFileSync(`${f.dbPath}.meta.json`, 'utf8')), accountNamespace: current }));
    if (variant === 'unreadable') fs.writeFileSync(second, 'invalid database');
    if (variant === 'metadata') fs.writeFileSync(`${second}.meta.json`, '{invalid document');
    if (variant === 'encrypted') {
      fs.writeFileSync(second, 'encrypted database');
      fs.writeFileSync(`${second}.meta.json`, JSON.stringify({ accountNamespace: current, encryptionMode: 'server_managed_sqlcipher',
        cipher: 'sqlcipher', dbId: crypto.randomUUID(), keyVersion: 1 }));
    }
    const requestId = crypto.randomUUID(), authRequestIds: Array<string | string[] | undefined> = [];
    const server = createServer((request, response) => {
      authRequestIds.push(request.headers['x-request-id']);
      request.resume();
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, accountNamespace: current, legacyAccountNamespace: namespace }));
    });
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    fs.writeFileSync(path.join(f.sourceDir, 'config.json'), JSON.stringify({ apiKey, serverWs: `ws://127.0.0.1:${port}/ws/client`, clientId }));
    const diagnostics: Array<{ candidateState?: string; candidateCount?: number }> = [];
    const deps = { homeDir: f.homeDir, requestId, onProgress: (progress: { candidateState?: string; candidateCount?: number }) => diagnostics.push(progress) };
    if (['settings', 'unreadable', 'metadata', 'encrypted', 'historical-missing-table', 'missing-table'].includes(variant)) {
      const reason = variant === 'settings' ? 'multiple_business_sources' : 'candidate_unverified';
      await assert.rejects(api.discoverLegacyClientMigration(f.input, deps), { code: 'SOURCE_ACCOUNT_AMBIGUOUS', context: { candidateCount: 2, reason } });
      assert.ok(diagnostics.some(row => row.candidateState === (variant === 'settings' ? 'business' : 'unverified')));
      assert.deepEqual(fs.readdirSync(f.dataDir), []);
      return;
    }
    history(f.db);
    const found = await api.discoverLegacyClientMigration(f.input, deps);
    assert.equal(found.workspaceCount, 1);
    assert.deepEqual(diagnostics.filter(row => row.candidateCount === 2).map(row => row.candidateState).sort(), ['business', 'initialization']);
    const request = { ...f.input, candidateId: found.candidateId!, migrationId: crypto.randomUUID() };
    if (variant === 'replaced') {
      fs.renameSync(second, `${second}.replaced`);
      fs.copyFileSync(`${second}.replaced`, second);
      await assert.rejects(api.migrateLegacyClientMigration(request, deps), { code: 'MIGRATION_CANDIDATE_CHANGED' });
    } else if (variant === 'changed') {
      await assert.rejects(api.migrateLegacyClientMigration(request, { ...deps, onProgress(progress) {
        if (progress.stage !== 'quiesce') return;
        const changed = openSqliteDb(second, { fileMustExist: true });
        try { changed.exec('UPDATE local_quick_phrase_collection SET revision=1'); } finally { changed.close(); }
      } }), { code: 'SOURCE_ACCOUNT_AMBIGUOUS' });
      assert.equal(fs.existsSync(path.join(f.dataDir, 'legacy-client-migration-journal.json')), false);
    } else if (variant === 'snapshot-replaced') {
      f.db.prepare('VACUUM INTO ?').run(`${f.dbPath}.replacement`);
      f.db.close();
      await assert.rejects(api.migrateLegacyClientMigration(request, { ...deps, onProgress(progress) {
        if (progress.stage !== 'snapshot') return;
        fs.renameSync(f.dbPath, `${f.dbPath}.replaced`);
        fs.renameSync(`${f.dbPath}.replacement`, f.dbPath);
      } }), { code: 'SOURCE_IDENTITY_CHANGED' });
      assert.equal(fs.existsSync(path.join(f.dataDir, 'legacy-client-migration-journal.json')), false);
      assert.notEqual((await api.discoverLegacyClientMigration(f.input, deps)).candidateId, found.candidateId);
    } else if (variant === 'server-changed') {
      const redirect = createServer((req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, accountNamespace: current, legacyAccountNamespace: namespace }));
      });
      t.after(() => new Promise<void>((resolve, reject) => redirect.close(error => error ? reject(error) : resolve())));
      await new Promise<void>(resolve => redirect.listen(0, '127.0.0.1', resolve));
      const otherPort = (redirect.address() as { port: number }).port;
      fs.writeFileSync(path.join(f.sourceDir, 'config.json'), JSON.stringify({ apiKey, serverWs: `ws://127.0.0.1:${otherPort}/ws/client`, clientId }));
      await assert.rejects(api.migrateLegacyClientMigration(request, deps), { code: 'MIGRATION_CANDIDATE_CHANGED' });
    } else {
      const before = fs.readFileSync(second);
      assert.equal((await api.migrateLegacyClientMigration(request, deps)).completed, true);
      assert.deepEqual(fs.readFileSync(second), before);
      assert.deepEqual(authRequestIds, [requestId, requestId, requestId]);
      return;
    }
    assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
  });
}

test('唯一旧库没有工作区但有用户设置时仍提供迁移', async t => {
  const f = fixture(t), api = await service();
  f.db.exec('DELETE FROM workspaces; UPDATE local_quick_phrase_collection SET revision=1');
  const source = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  assert.ok(source.candidateId);
  assert.equal(source.workspaceCount, 0);
  assert.equal((await api.migrateLegacyClientMigration({ ...f.input, candidateId: source.candidateId, migrationId: crypto.randomUUID() },
    f.dependencies)).completed, true);
  const target = f.open(path.join(f.dataDir, 'codeflowai.db'));
  assert.equal(target.prepare('SELECT revision FROM local_quick_phrase_collection WHERE id=1').get()!.revision, 1);
});

/** 使用物理临时路径，避免 macOS 路径别名影响真实磁盘迁移校验。 */
function fixture(t: test.TestContext, initialize: (db: SqliteDb) => void = migrateClientDb) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-client-migration-')));
  const homeDir = path.join(root, 'home'), dataDir = path.join(root, 'desktop');
  const sourceDir = path.join(homeDir, '.codeflowai'), workspacePath = path.join(root, 'project');
  fs.mkdirSync(sourceDir, { recursive: true }); fs.mkdirSync(workspacePath); fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(sourceDir, 'config.json'), JSON.stringify({ apiKey, serverWs: 'ws://localhost:39280/ws/client', clientId }));
  const dbPath = path.join(sourceDir, 'client-dbs', namespace, 'codeflowai.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const connections: SqliteDb[] = [];
  t.after(() => { for (const db of connections) db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const db = openSqliteDb(dbPath); connections.push(db); initialize(db);
  db.prepare("INSERT INTO meta(key,value) VALUES('client_id',?)").run(clientId);
  db.prepare("INSERT INTO workspaces(id,title,path,is_deleted,created_at,updated_at) VALUES('old-client:one','中文项目',?,0,1,2)").run(workspacePath);
  fs.writeFileSync(`${dbPath}.meta.json`, JSON.stringify({ schemaVersion: 2, storageMode: 'plain_sqlite', accountNamespace: namespace,
    initializationState: 'ready', deviceAuthMode: 'runtime', deviceId: 'runtime_old' }));
  const input = { dataDir, targetClientId, targetDeviceId };
  const dependencies = { homeDir, resolveNamespace: async () => namespace };
  return { root, homeDir, dataDir, sourceDir, dbPath, db, workspacePath, input, dependencies,
    open(file: string) { const opened = openSqliteDb(file, { fileMustExist: true }); connections.push(opened); return opened; } };
}

test('旧库转换和校验逐条读取事件正文且保留全部序号', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  history(f.db);
  const raw = f.db.prepare('SELECT event_json FROM raw_engine_events WHERE seq=701').get()!;
  const insert = f.db.prepare('INSERT INTO raw_engine_events VALUES(?,?,?,?,?,?,?)');
  for (let seq = 702; seq <= 831; seq++) {
    insert.run(seq, 'thread', 'old-client:one', 'codex', 'app-server', JSON.stringify({ ...JSON.parse(String(raw.event_json)), seq }), 2);
  }
  const prototype = Object.getPrototypeOf(f.db) as SqliteDb, prepare = prototype.prepare;
  t.mock.method(prototype, 'prepare', function (this: SqliteDb, sql: string) {
    const statement = prepare.call(this, sql);
    if (/^SELECT\b[^]*event_json[^]*\bFROM\s+"?(conversation_events|raw_engine_events)"?/iu.test(sql)) {
      t.mock.method(statement, 'all', () => { throw new Error('禁止批量载入事件正文'); });
    }
    return statement;
  });
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.equal((await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() },
    f.dependencies)).completed, true);
  const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  assert.deepEqual(work.prepare('SELECT COUNT(*) AS n,MIN(seq) AS first,MAX(seq) AS last FROM raw_engine_events').get(),
    { n: 131, first: 701, last: 831 });
});

for (const directoryReturns of [false, true]) test(`迁移保留缺目录的已删除工作区及主库历史（续迁前目录出现：${directoryReturns}）`, async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const missing = path.join(f.root, 'removed-project');
  f.db.prepare("INSERT INTO workspaces(id,title,path,is_deleted,created_at,updated_at) VALUES('old-client:removed','已删除项目',?,1,1,3)").run(missing);
  f.db.exec(`INSERT INTO threads(id,workspace_id,engine,title,created_at,updated_at)
    VALUES('removed-history','old-client:removed','codex','已删除项目的会话',1,2),
          ('active-history','old-client:one','codex','正常工作区的会话',1,2)`);
  const data = Buffer.from('两个工作区引用同一附件'), blobId = crypto.createHash('sha256').update(data).digest('hex');
  f.db.prepare("INSERT INTO file_blobs VALUES(?,?,'utf8',?,1)").run(blobId, data.length, data);
  for (const [threadId, workspaceId] of [['removed-history', 'old-client:removed'], ['active-history', 'old-client:one']]) {
    f.db.prepare("INSERT INTO thread_drafts(thread_id,workspace_id,text,updated_at) VALUES(?,?,'草稿',1)").run(threadId, workspaceId);
    f.db.prepare("INSERT INTO thread_draft_attachments(thread_id,attachment_id,kind,order_index,name,size,blob_id) VALUES(?,'attachment','file',0,'note.txt',?,?)")
      .run(threadId, data.length, blobId);
  }
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.equal(candidate.workspaceCount, 2);
  assert.ok(candidate.candidateId);
  const request = { ...f.input, candidateId: candidate.candidateId, migrationId: crypto.randomUUID() };
  await assert.rejects(migrateLegacyClientMigration(request, { ...f.dependencies, onProgress: value => {
    if (value.stage === 'convert') throw new Error('test-interrupt-deleted-workspace');
  } }), /test-interrupt-deleted-workspace/u);
  const journal = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-journal.json'), 'utf8'));
  assert.equal(journal.schemaVersion, 3);
  assert.equal(journal.source.workspaces.find((work: { id: string }) => work.id === 'old-client:removed')?.directoryMissing, true);
  const foreignDb = path.join(missing, '.codeflowai', 'workspace.db');
  if (directoryReturns) {
    fs.mkdirSync(path.dirname(foreignDb), { recursive: true });
    fs.writeFileSync(foreignDb, '不属于该迁移的文件');
  }
  const resumed = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.equal(resumed.resume, true);
  assert.equal((await migrateLegacyClientMigration(request, f.dependencies)).completed, true);
  assert.equal((await discoverLegacyClientMigration(f.input, f.dependencies)).completed, true);
  const app = f.open(path.join(f.dataDir, 'codeflowai.db'));
  const tombstone = app.prepare('SELECT path,is_deleted FROM workspaces WHERE id=?').get(`${targetClientId}:removed`);
  assert.equal(tombstone?.path, missing);
  assert.equal(tombstone?.is_deleted, 1);
  assert.equal(app.prepare("SELECT workspace_id FROM threads WHERE id='removed-history'").get()?.workspace_id, `${targetClientId}:removed`);
  assert.equal(app.prepare("SELECT blob_id FROM thread_draft_attachments WHERE thread_id='removed-history'").get()?.blob_id, blobId);
  assert.deepEqual(app.prepare("SELECT data FROM file_blobs WHERE blob_id=?").get(blobId)?.data, data);
  assert.equal(app.prepare("SELECT 1 FROM threads WHERE id='active-history'").get(), undefined);
  const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  assert.equal(work.prepare("SELECT workspace_id FROM threads WHERE id='active-history'").get()?.workspace_id, `${targetClientId}:one`);
  assert.deepEqual(work.prepare("SELECT data FROM file_blobs WHERE blob_id=?").get(blobId)?.data, data);
  if (directoryReturns) {
    assert.equal(fs.readFileSync(foreignDb, 'utf8'), '不属于该迁移的文件');
    assert.deepEqual(fs.readdirSync(missing), ['.codeflowai']);
  } else assert.equal(fs.existsSync(missing), false);
});

test('迁移发现仍拒绝缺目录的活跃工作区', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  const missing = path.join(f.root, 'missing-active');
  f.db.prepare("UPDATE workspaces SET path=? WHERE id='old-client:one'").run(missing);
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'ENOENT' });
  assert.equal(fs.existsSync(missing), false);
});

/** 在目标目录构造已被正常使用的应用库，用于验证迁移不适用判定。 */
function usedTarget(f: ReturnType<typeof fixture>, mutate?: (db: SqliteDb) => void): void {
  const filename = path.join(f.dataDir, 'codeflowai.db');
  fs.writeFileSync(filename, '');
  const target = f.open(filename);
  migrateClientDb(target);
  target.prepare("INSERT INTO meta(key,value) VALUES('client_id',?)").run(targetClientId);
  target.prepare("INSERT INTO workspaces(id,title,path,is_deleted,created_at,updated_at) VALUES(?,'默认工作区',?,0,1,1)")
    .run(`${targetClientId}:default`, path.join(f.dataDir, 'workspace'));
  if (mutate) mutate(target);
  target.close();
  fs.writeFileSync(path.join(f.dataDir, 'config.json'), JSON.stringify({ clientId: targetClientId, apiKey: '', serverWs: 'ws://localhost:39280/ws/client' }));
  fs.writeFileSync(path.join(f.dataDir, 'codeflowai.db.meta.json'), JSON.stringify({ schemaVersion: 3, storageMode: 'plain_sqlite', ownership: 'local_os_user', initializationState: 'ready' }));
}

/** 固定引擎配置即代表目标已被正常使用，证据可脱敏回传。 */
function useEngine(target: SqliteDb): void {
  target.prepare("INSERT INTO engine_keys(id,label,engine,api_key,is_active,created_at,updated_at) VALUES('k','引擎','codex','',0,1,1)").run();
}

function targetInUseMarker(f: ReturnType<typeof fixture>): string {
  return path.join(f.dataDir, 'legacy-client-migration', 'target-in-use.json');
}

/** 冻结真实 v83 DDL，让浅克隆 CI 也能验证历史库而不依赖 Git 旧对象。 */
function initializeLegacy83(db: SqliteDb): void {
  db.exec(fs.readFileSync(new URL('./fixtures/legacy-client-schema-83.sql', import.meta.url), 'utf8'));
}

/** 缺少迁移入口必须先产生断言失败，后续用例直接消费真实导出。 */
async function service() {
  assert.ok(fs.existsSync(fileURLToPath(new URL('../src/legacy-migration/legacyClientMigration.ts', import.meta.url))), '迁移服务尚未实现');
  return await import('../src/legacy-migration/legacyClientMigration.js');
}

for (const stage of ['quiesce', 'snapshot', 'convert', 'verify']) test(`发布前${stage}失败有journal仍可暂缓，重开不续迁或切换账号`, async t => {
  const f = fixture(t), api = await service(); history(f.db);
  let restores = 0;
  /** 真实磁盘迁移只在指定阶段中断；账号恢复不应进入。 */
  const execute: LegacyMigrationExecutor = async (request, onProgress) => {
    if (request.action === 'discover') return await api.discoverLegacyClientMigration(request, f.dependencies);
    if (request.action === 'defer') return api.deferLegacyClientMigration(request);
    return await api.migrateLegacyClientMigration(request, { ...f.dependencies, onProgress: value => {
      onProgress(value); if (value.stage === stage) throw Object.assign(new Error('fixture interruption'), { code: 'FIXTURE_INTERRUPTED' });
    } });
  };
  const options = { dataDir: f.dataDir, workerEntry: 'unused', execute,
    identity: { deviceId: targetDeviceId, createdAt: new Date().toISOString(), publicKeyBase64: 'fixture' },
    restoreAccount: async () => { restores++; throw new Error('unexpected account restore'); } };
  // 宿主绑定与真实Worker共用既有目标身份，不修改来源账号配置。
  fs.writeFileSync(path.join(f.dataDir, 'config.json'), JSON.stringify({ clientId: targetClientId, apiKey: '' }));
  const configBefore = fs.readFileSync(path.join(f.dataDir, 'config.json'));
  const owner = createLegacyClientMigration(options), waiting = owner.prepare();
  t.after(async () => { await owner.stop(); await waiting; });
  await owner.whenDiscovered();
  await assert.rejects(owner.start(owner.snapshot().candidateId!), { code: 'FIXTURE_INTERRUPTED' });
  const journalPath = path.join(f.dataDir, 'legacy-client-migration-journal.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.equal(journal.completed, false); assert.equal(owner.snapshot().canDefer, true);
  const sourceBefore = sourceSnapshot(f.sourceDir);
  await owner.defer(); await waiting; await owner.runtimeReady();
  assert.equal(owner.snapshot().status, 'ready'); assert.equal(owner.snapshot().account.status, 'not_requested');
  assert.equal(restores, 0); assert.equal(await owner.takeAccount(), null);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
  assert.deepEqual(fs.readFileSync(path.join(f.dataDir, 'config.json')), configBefore);
  assert.deepEqual(sourceSnapshot(f.sourceDir), sourceBefore);
  assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).deferred, true);
  assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).schemaVersion, 2, '旧Worker必须拒绝新暂缓记录，不能忽略字段自动续迁');
  assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).completed, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-account.json'), 'utf8')).migrationId, null);
  // 新桌面已有账号/数据后仍读取暂缓事实，不再触发旧账号认证或导入。
  fs.writeFileSync(path.join(f.dataDir, 'config.json'), JSON.stringify({ clientId: targetClientId, apiKey: 'desktop-account-B' }));
  const reopened = createLegacyClientMigration(options); await reopened.prepare(); await reopened.runtimeReady();
  assert.equal(reopened.snapshot().status, 'ready'); assert.equal(restores, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, 'config.json'), 'utf8')).apiKey, 'desktop-account-B');
  await assert.rejects(reopened.retryAccount(), /MIGRATION_DATA_DEFERRED/u);
  await reopened.stop();
});

test('暂缓必须复验发布事实，rename与journal更新之间的中断不能绕过', async t => {
  const f = fixture(t), api = await service(); history(f.db);
  const found = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  const request = { ...f.input, candidateId: found.candidateId!, migrationId: crypto.randomUUID() };
  await assert.rejects(api.migrateLegacyClientMigration(request, { ...f.dependencies,
    afterPublish: () => { throw new Error('interrupted'); } }), /interrupted/u);
  const filename = path.join(f.dataDir, 'legacy-client-migration-journal.json'), journal = JSON.parse(fs.readFileSync(filename, 'utf8'));
  journal.files[0].published = false; fs.writeFileSync(filename, JSON.stringify(journal));
  assert.equal((await api.discoverLegacyClientMigration(f.input, f.dependencies)).canDefer, false);
  assert.throws(() => api.deferLegacyClientMigration(request), { code: 'MIGRATION_DEFER_UNSAFE' });
  // 即使阶段字段被写成verify，也不能忽略已消失的暂存文件。
  journal.stage = 'verify'; fs.writeFileSync(filename, JSON.stringify(journal));
  assert.equal((await api.discoverLegacyClientMigration(f.input, f.dependencies)).canDefer, false);
  assert.throws(() => api.deferLegacyClientMigration(request), { code: 'MIGRATION_DEFER_UNSAFE' });
});

test('暂缓持久化失败保持原journal，成功后凭据清理和重装仍可接续', async t => {
  const f = fixture(t), api = await service(); history(f.db);
  const found = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  const request = { ...f.input, candidateId: found.candidateId!, migrationId: crypto.randomUUID() };
  await assert.rejects(api.migrateLegacyClientMigration(request, { ...f.dependencies, onProgress: value => {
    if (value.stage === 'verify') throw new Error('interrupted');
  } }), /interrupted/u);
  const filename = path.join(f.dataDir, 'legacy-client-migration-journal.json'), before = fs.readFileSync(filename);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (args[1] === filename) throw new Error('fixture journal write failure');
    return rename(...args);
  });
  assert.throws(() => api.deferLegacyClientMigration(request), /fixture journal write failure/u);
  assert.deepEqual(fs.readFileSync(filename), before); mock.mock.restore();
  const deferred = api.deferLegacyClientMigration(request);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.deferredJournalHash, crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex'));
  api.clearLegacyMigrationCredentials(f.input);
  // 没有旧桌面配置时，正常Client会生成自己的身份；已暂缓归档不再绑定运行时身份。
  const nextClientId = `local_${crypto.randomUUID()}`, current = { ...f.input, targetClientId: nextClientId };
  assert.equal((await api.discoverLegacyClientMigration(current, f.dependencies)).deferred, true);
  api.clearLegacyMigrationCredentials(current);
  const nextDeviceId = crypto.randomUUID();
  api.rebindLegacyMigrationForReinstall({ dataDir: f.dataDir, clientId: nextClientId, oldDeviceId: targetDeviceId, nextDeviceId });
  const restored = await api.discoverLegacyClientMigration({ ...current, targetDeviceId: nextDeviceId }, f.dependencies);
  assert.equal(restored.deferred, true); assert.notEqual(restored.resume, true); assert.notEqual(restored.completed, true);
  await assert.rejects(api.migrateLegacyClientMigration({ ...request, targetDeviceId: nextDeviceId }, f.dependencies), { code: 'MIGRATION_DATA_DEFERRED' });
});

test('损坏的阶段和布尔字段不得被当作可暂缓，检查后进入发布也必须拒绝', async t => {
  const f = fixture(t), api = await service();
  const found = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  const request = { ...f.input, candidateId: found.candidateId!, migrationId: crypto.randomUUID() };
  await assert.rejects(api.migrateLegacyClientMigration(request, { ...f.dependencies, onProgress: () => { throw new Error('interrupted'); } }), /interrupted/u);
  const filename = path.join(f.dataDir, 'legacy-client-migration-journal.json'), before = JSON.parse(fs.readFileSync(filename, 'utf8'));
  for (const defect of [{ stage: 'unknown' }, { completed: 'false' }, { snapshotsReady: 0 }, { converted: null }, { deferred: 'true' }, { deferred: true }, { schemaVersion: 2 }]) {
    fs.writeFileSync(filename, JSON.stringify({ ...before, ...defect }));
    await assert.rejects(api.discoverLegacyClientMigration(f.input, f.dependencies), { code: 'MIGRATION_JOURNAL_INVALID' });
    assert.throws(() => api.deferLegacyClientMigration(request), { code: 'MIGRATION_JOURNAL_INVALID' });
  }
  fs.writeFileSync(filename, JSON.stringify(before));
  assert.equal((await api.discoverLegacyClientMigration(f.input, f.dependencies)).canDefer, true);
  fs.writeFileSync(filename, JSON.stringify({ ...before, stage: 'publish' }));
  assert.throws(() => api.deferLegacyClientMigration(request), { code: 'MIGRATION_DEFER_UNSAFE' });
  fs.writeFileSync(filename, JSON.stringify({ ...before, schemaVersion: 2, stage: 'publish', deferred: true }));
  await assert.rejects(api.discoverLegacyClientMigration(f.input, f.dependencies), { code: 'MIGRATION_DEFER_UNSAFE' });
  assert.throws(() => api.clearLegacyMigrationCredentials(f.input), { code: 'MIGRATION_DEFER_UNSAFE' });
});

test('真实Worker可检查并持久暂缓发布前journal，正常退出且日志无凭据', async t => {
  const f = fixture(t), api = await service();
  const found = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  const migrationId = crypto.randomUUID();
  await assert.rejects(api.migrateLegacyClientMigration({ ...f.input, candidateId: found.candidateId!, migrationId },
    { ...f.dependencies, onProgress: () => { throw new Error('interrupted'); } }), /interrupted/u);
  const entry = fileURLToPath(new URL('../src/legacy-migration/legacyClientMigrationWorker.ts', import.meta.url));
  for (const action of ['discover', 'defer', 'bundled-discover'] as const) {
    const output = await new Promise<{ code: number | null; messages: any[]; stderr: string }>((resolve, reject) => {
      const bundled = action === 'bundled-discover';
      const child = fork(bundled ? fileURLToPath(new URL('../dist/legacyClientMigrationWorker.cjs', import.meta.url)) : entry, [], {
        execArgv: bundled ? [] : ['--conditions=development', '--import', 'tsx'], silent: true,
        env: { ...process.env, USERPROFILE: f.homeDir, HOME: f.homeDir } });
      const messages: any[] = []; let stderr = '';
      child.stdout!.resume(); child.stderr!.on('data', chunk => { stderr += chunk; }); child.on('message', value => messages.push(value));
      child.once('error', reject); child.once('close', code => resolve({ code, messages, stderr }));
      child.send({ ...f.input, action: action === 'bundled-discover' ? 'discover' : action, migrationId });
    });
    assert.equal(output.messages.length, 1, `${action}: ${output.stderr}`);
    if (action === 'bundled-discover') {
      // 已有dist可能来自修复前：旧版本须显式拒绝，新版本只能返回已暂缓，均不得自动续迁。
      if (output.code === 0) assert.equal(output.messages[0].result.deferred, true);
      else assert.equal(output.messages[0].error.code, 'MIGRATION_JOURNAL_CONFLICT');
      continue;
    }
    assert.equal(output.code, 0, output.stderr);
    assert.equal(output.messages[0].result[action === 'discover' ? 'canDefer' : 'deferred'], true);
    if (action === 'discover') assert.equal(output.messages[0].result.canBindDeferredJournal, true);
    else assert.equal(output.messages[0].result.deferredJournalHash, crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-journal.json'))).digest('hex'));
    assert.equal(output.stderr.includes(apiKey), false);
    if (action === 'defer') assert.ok(output.stderr.includes('LEGACY_MIGRATION_DEFERRED'));
  }
  assert.equal((await api.discoverLegacyClientMigration(f.input, f.dependencies)).deferred, true);
});

/** 写入一组可独立核验的 canonical/raw、草稿附件和排队消息。 */
function history(db: SqliteDb, workspaceId = 'old-client:one') {
  db.prepare("INSERT INTO threads(id,workspace_id,engine,title,created_at,updated_at) VALUES('thread',?,'codex','保留会话',1,2)").run(workspaceId);
  const envelope = { schema: 1, seq: 700, workspaceId, threadId: 'thread', engine: 'codex', type: 'message.user', ts: 1,
    payload: { itemId: 'user', text: '原文 old-client:one 不得替换' } };
  db.prepare('INSERT INTO conversation_events VALUES(?,?,?,?,?,?,?)').run(700, 'thread', workspaceId, 'codex', 'message.user', JSON.stringify(envelope), 1);
  db.prepare('INSERT INTO raw_engine_events VALUES(?,?,?,?,?,?,?)').run(701, 'thread', workspaceId, 'codex', 'app-server', JSON.stringify({ ...envelope, seq: 701,
    source: 'app-server', handled: true, action: 'mapped', emittedTypes: ['message.user'], data: { text: 'old-client:one' } }), 2);
  const data = Buffer.from('附件正文'), blobId = crypto.createHash('sha256').update(data).digest('hex');
  db.prepare("INSERT INTO file_blobs VALUES(?,?,'utf8',?,1)").run(blobId, data.length, data);
  db.prepare("INSERT INTO thread_drafts(thread_id,workspace_id,text,updated_at) VALUES('thread',?,'草稿',1)").run(workspaceId);
  db.prepare("INSERT INTO thread_draft_attachments(thread_id,attachment_id,kind,order_index,name,size,blob_id) VALUES('thread','attachment','file',0,'note.txt',?,?)").run(data.length, blobId);
  db.prepare("INSERT INTO thread_message_queue(id,thread_id,workspace_id,position,status,text,attachments_json,path_references_json,skill_mentions_json,send_options_json,enqueued_at,updated_at,attempt_count) VALUES('queue','thread',?,1,'pending','禁止自动发送','[]','[]','[]','{}',1,1,0)").run(workspaceId);
  db.prepare("UPDATE meta SET value='900' WHERE key='event_seq'").run();
  db.prepare("INSERT INTO meta(key,value) VALUES('conversation_relay:scope:old','{\"cursor\":999}')").run();
  return { blobId, data };
}

/** 构造含结构化工作区引用的真实 Attempt 和已冻结外部投递证据。 */
function orchestrationHistory(db: SqliteDb) {
  const submission: NodeFinalAnswerPayload = { answer: { mode: 'structured', data: { workspaceId: 'old-client:one', text: 'old-client:one' } },
    control: { nextAction: 'continue' }, review: { verdict: 'pass', summary: '历史结果' } };
  const hashed = hashOrchNodeAttemptSubmission(submission);
  db.prepare(`INSERT INTO orch_instances(id,workspace_id,workflow_id,workflow_snapshot_json,intake_snapshot_json,status,created_at,updated_at)
    VALUES('instance','old-client:one','workflow',?,?,'completed',1,2)`)
    .run(JSON.stringify({ id: 'workflow', nodes: [], edges: [] }), JSON.stringify({ id: 'intake', title: '历史任务', workspaceId: 'old-client:one' }));
  upsertOrchInstanceSummaryProjection(db, parseOrchInstanceSummarySourceRow(db.prepare("SELECT * FROM orch_instances WHERE id='instance'").get() as Record<string, unknown>));
  db.prepare(`INSERT INTO orch_node_attempts(id,instance_id,node_id,attempt_no,status,submission_json,submission_hash,created_at,updated_at)
    VALUES('attempt','instance','node',1,'completed',?,?,1,2)`).run(hashed.submissionJson, hashed.submissionHash);
  const payload: Parameters<typeof serializeCodeAttributionOutboxPayload>[0] = { commit: { sourceWorkspaceId: 'old-client:one', sourceInstanceId: 'instance',
    repository: 'repository', commitSha: 'a'.repeat(40), disposition: 'matched', qualityStatus: 'complete', qualityReasons: [], commitEvidenceSha256: 'b'.repeat(64), observedAt: 1 }, facts: [] };
  db.prepare(`INSERT INTO code_attribution_outbox(id,source_batch_id,workspace_id,instance_id,repository,commit_sha,content_sha256,payload_json,association_id,association_expires_at,status,available_at,created_at,updated_at)
    VALUES('outbox','batch','old-client:one','instance','repository',?,?,?,'previous-authorization',9999999999999,'pending',1,1,2)`)
    .run(payload.commit.commitSha, hashCodeAttributionOutboxPayload(payload), serializeCodeAttributionOutboxPayload(payload));
  return { submission, payload };
}

test('发现只读、只选当前账号，并且不改配置或创建桌面库', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  const beforeConfig = fs.readFileSync(path.join(f.sourceDir, 'config.json'));
  const other = path.join(f.sourceDir, 'client-dbs', 'acct_otheraccount'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'codeflowai.db'), '其他账号不应打开');
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.equal(result.workspaceCount, 1); assert.match(result.candidateId!, /^[a-f0-9]{64}$/);
  assert.deepEqual(fs.readFileSync(path.join(f.sourceDir, 'config.json')), beforeConfig);
  assert.deepEqual(fs.readdirSync(f.dataDir), []);
});

test('真实历史 schema83 普通库保留历史并迁入桌面', async t => {
    const f = fixture(t, initializeLegacy83), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
    assert.equal(f.db.pragma('user_version', { simple: true }), 83);
    fs.writeFileSync(`${f.dbPath}.meta.json`, JSON.stringify({ schemaVersion: 2, storageMode: 'plain_sqlite', accountNamespace: namespace,
      initializationState: 'ready', deviceAuthMode: 'ed25519', deviceId: crypto.randomUUID() }));
    const attachment = history(f.db), candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
    assert.ok(candidate.candidateId);
    await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
    const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
    assert.equal((work.prepare('SELECT workspace_id FROM threads').get() as { workspace_id: string }).workspace_id, `${targetClientId}:one`);
    assert.equal(work.prepare('SELECT seq FROM conversation_events').all().length, 1);
    assert.equal(work.prepare('SELECT seq FROM raw_engine_events').all().length, 1);
    assert.deepEqual((work.prepare('SELECT data FROM file_blobs WHERE blob_id=?').get(attachment.blobId) as { data: Buffer }).data, attachment.data);
    assert.equal(f.db.pragma('user_version', { simple: true }), 83);
});

for (const initialize of [initializeLegacy83, migrateClientDb]) test(`卸载清除所有迁移归档凭据但保留历史及原Client：${initialize.name}`, async t => {
  const f = fixture(t, initialize), api = await service(); history(f.db);
  f.db.prepare("INSERT INTO engine_keys(id,label,engine,provider_id,api_key,base_url,is_active,created_at,updated_at) VALUES('archived-key','保留标签','codex','openai','archived-fixture-secret','https://fixture.invalid',1,1,1)").run();
  const candidate = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  const migrationId = crypto.randomUUID();
  await api.migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies);
  const journalPath = path.join(f.dataDir, 'legacy-client-migration-journal.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  const archive = path.join(f.dataDir, 'legacy-client-migration', migrationId), previous = crypto.randomUUID();
  fs.cpSync(path.join(archive, journal.snapshotGeneration), path.join(archive, previous), { recursive: true });
  const live = f.open(path.join(archive, journal.snapshotGeneration, 'source-application.db'));
  live.pragma('journal_mode=WAL'); live.pragma('wal_autocheckpoint=0');
  live.prepare("UPDATE engine_keys SET api_key='archived-wal-secret' WHERE id='archived-key'").run();
  const walArchive = path.join(archive, previous, 'original-workspace-0.db');
  for (const suffix of ['', '-wal', '-shm']) fs.copyFileSync(path.join(archive, journal.snapshotGeneration, `source-application.db${suffix}`), `${walArchive}${suffix}`);
  live.close();
  const sourceBefore = fs.readFileSync(path.join(f.sourceDir, 'config.json'));
  const input = { schemaVersion: 1 as const, requestId: 'review:archive', dataDir: f.dataDir, clientId: targetClientId, deviceId: targetDeviceId };
  runDesktopUninstallCleanup(input); runDesktopUninstallCleanup(input);
  for (const generation of [journal.snapshotGeneration, previous]) {
    const filename = path.join(archive, generation, 'source-application.db'), db = openSqliteDb(filename, { readonly: true, fileMustExist: true });
    try {
      assert.equal((db.prepare("SELECT count(*) AS n FROM engine_keys WHERE api_key <> '' OR is_active <> 0").get() as { n: number }).n, 0);
      assert.equal((db.prepare("SELECT label FROM engine_keys WHERE id='archived-key'").get() as { label: string }).label, '保留标签');
      assert.equal((db.prepare('SELECT count(*) AS n FROM conversation_events').get() as { n: number }).n, 1);
    } finally { db.close(); }
    assert.equal(fs.readFileSync(filename).includes(Buffer.from('archived-fixture-secret')), false);
  }
  const original = f.open(walArchive);
  assert.equal((original.prepare("SELECT api_key FROM engine_keys WHERE id='archived-key'").get() as { api_key: string }).api_key, '');
  original.close();
  for (const suffix of ['', '-wal', '-shm', '-journal']) if (fs.existsSync(`${walArchive}${suffix}`)) {
    assert.equal(fs.readFileSync(`${walArchive}${suffix}`).includes(Buffer.from('archived-wal-secret')), false);
    assert.equal(fs.readFileSync(`${walArchive}${suffix}`).includes(Buffer.from('archived-fixture-secret')), false);
  }
  const updated = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  for (const file of updated.snapshotHashes) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(archive, updated.snapshotGeneration, file.name))).digest('hex'), file.sha256);
  assert.deepEqual(fs.readFileSync(path.join(f.sourceDir, 'config.json')), sourceBefore);
  assert.equal((f.db.prepare("SELECT api_key FROM engine_keys WHERE id='archived-key'").get() as { api_key: string }).api_key, 'archived-fixture-secret');
});

test('迁移完成后保留数据卸载重装可接续新设备且不会重复导入', async t => {
  const f = fixture(t), api = await service(); history(f.db);
  const candidate = await api.discoverLegacyClientMigration(f.input, f.dependencies), migrationId = crypto.randomUUID();
  await api.migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies);
  runDesktopUninstallCleanup({ schemaVersion: 1, requestId: 'review:keep', dataDir: f.dataDir, clientId: targetClientId, deviceId: targetDeviceId });
  const nextDeviceId = crypto.randomUUID(), input = { schemaVersion: 1 as const, action: 'reinstall_local_tasks' as const,
    requestId: 'review:reinstall', dataDir: f.dataDir, clientId: targetClientId, oldDeviceId: targetDeviceId, nextDeviceId };
  runDesktopReinstallLocalTasks(input); runDesktopReinstallLocalTasks(input);
  const result = await api.discoverLegacyClientMigration({ ...f.input, targetDeviceId: nextDeviceId }, f.dependencies);
  assert.equal(result.completed, true); assert.equal(result.migrationId, migrationId);
  const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  assert.equal((work.prepare('SELECT count(*) AS n FROM conversation_events').get() as { n: number }).n, 1);
  assert.throws(() => runDesktopReinstallLocalTasks({ ...input, oldDeviceId: crypto.randomUUID(), nextDeviceId: crypto.randomUUID() }), /MIGRATION_JOURNAL_CONFLICT/u);
});

for (const action of ['migration_credentials', 'reinstall_local_tasks'] as const) test(`历史keep接续${action}补清归档且不再清当前凭据`, async t => {
  const f = fixture(t), api = await service();
  f.db.prepare("INSERT INTO engine_keys(id,label,engine,provider_id,api_key,base_url,is_active,created_at,updated_at) VALUES('archived-key','保留标签','codex','openai','legacy-keep-secret','https://fixture.invalid',1,1,1)").run();
  const candidate = await api.discoverLegacyClientMigration(f.input, f.dependencies), migrationId = crypto.randomUUID();
  await api.migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies);
  const config = path.join(f.dataDir, 'config.json'), dbFile = path.join(f.dataDir, 'codeflowai.db');
  fs.writeFileSync(config, JSON.stringify({ clientId: targetClientId, apiKey: 'current-credential-preserved' }));
  const configBefore = fs.readFileSync(config), dbBefore = fs.readFileSync(dbFile);
  const input = { schemaVersion: 1 as const, requestId: 'review:legacy-keep', dataDir: f.dataDir, clientId: targetClientId };
  if (action === 'migration_credentials') runDesktopUninstallCleanup({ ...input, action, deviceId: targetDeviceId });
  else runDesktopReinstallLocalTasks({ ...input, action, oldDeviceId: targetDeviceId, nextDeviceId: crypto.randomUUID() });
  const journal = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-journal.json'), 'utf8'));
  for (const item of journal.snapshotHashes) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(f.dataDir,
    'legacy-client-migration', migrationId, journal.snapshotGeneration, item.name))).digest('hex'), item.sha256);
  const archived = f.open(path.join(f.dataDir, 'legacy-client-migration', migrationId, journal.snapshotGeneration, 'source-application.db'));
  assert.equal((archived.prepare("SELECT api_key FROM engine_keys WHERE id='archived-key'").get() as { api_key: string }).api_key, '');
  assert.deepEqual(fs.readFileSync(config), configBefore);
  if (action === 'migration_credentials') assert.deepEqual(fs.readFileSync(dbFile), dbBefore);
});

for (const action of ['uninstall', 'reinstall'] as const) test(`迁移${action}记录写失败停止后续写入且可重试`, async t => {
  const f = fixture(t), api = await service(), candidate = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  await api.migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  const journalPath = path.join(f.dataDir, 'legacy-client-migration-journal.json'), before = fs.readFileSync(journalPath);
  const config = path.join(f.dataDir, 'config.json'), configBefore = fs.readFileSync(config), stages: string[] = [];
  const rename = fs.renameSync, failure = new Error('controlled migration journal write failure');
  const fault = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (args[1] === journalPath) throw failure;
    return rename(...args);
  });
  const nextDeviceId = crypto.randomUUID();
  const run = () => action === 'uninstall'
    ? runDesktopUninstallCleanup({ schemaVersion: 1, requestId: 'review:write-failure', dataDir: f.dataDir, clientId: targetClientId, deviceId: targetDeviceId }, { onStage: stage => stages.push(stage) })
    : runDesktopReinstallLocalTasks({ schemaVersion: 1, action: 'reinstall_local_tasks', requestId: 'review:write-failure', dataDir: f.dataDir,
      clientId: targetClientId, oldDeviceId: targetDeviceId, nextDeviceId }, { onStage: stage => stages.push(stage) });
  assert.throws(run, error => error === failure);
  assert.equal(stages.includes('database_open'), false);
  assert.deepEqual(fs.readFileSync(journalPath), before); assert.deepEqual(fs.readFileSync(config), configBefore);
  assert.equal(fs.readdirSync(f.dataDir).some(name => name.startsWith('legacy-client-migration-journal.json.') && name.endsWith('.tmp')), false);
  fault.mock.restore(); run(); run();
});

for (const defect of ['hardlink', 'unknown', 'corrupt', 'unfinished'] as const) test(`迁移归档${defect}失败阻断清理且保留当前凭据`, async t => {
  const f = fixture(t), api = await service(), candidate = await api.discoverLegacyClientMigration(f.input, f.dependencies);
  const migrationId = crypto.randomUUID();
  await api.migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies);
  const journalPath = path.join(f.dataDir, 'legacy-client-migration-journal.json'), journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  const archive = path.join(f.dataDir, 'legacy-client-migration', migrationId), snapshot = path.join(archive, journal.snapshotGeneration, 'source-application.db');
  if (defect === 'hardlink') fs.linkSync(snapshot, path.join(f.root, 'unowned-copy.db'));
  if (defect === 'unknown') fs.writeFileSync(path.join(archive, 'user-owned.txt'), 'preserve');
  if (defect === 'corrupt') fs.writeFileSync(snapshot, 'broken snapshot');
  if (defect === 'unfinished') fs.writeFileSync(journalPath, JSON.stringify({ ...journal, completed: false }));
  const config = path.join(f.dataDir, 'config.json'), before = JSON.stringify({ clientId: targetClientId, apiKey: 'current-fixture-secret' });
  fs.writeFileSync(config, before);
  assert.throws(() => runDesktopUninstallCleanup({ schemaVersion: 1, requestId: 'review:archive-failure', dataDir: f.dataDir, clientId: targetClientId, deviceId: targetDeviceId }));
  assert.equal(fs.readFileSync(config, 'utf8'), before);
  if (defect === 'unfinished') assert.throws(() => runDesktopReinstallLocalTasks({ schemaVersion: 1, action: 'reinstall_local_tasks',
    requestId: 'review:unfinished', dataDir: f.dataDir, clientId: targetClientId, oldDeviceId: targetDeviceId, nextDeviceId: crypto.randomUUID() }), /MIGRATION_NOT_COMPLETED/u);
});

test('退役笔记与资产同步状态不导入新库，其他工作区数据迁移且旧库保留', async t => {
  const f = fixture(t, initializeLegacy83), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  f.db.prepare("INSERT INTO notes(id,workspace_id,title,content,created_at,updated_at) VALUES('note','old-client:one','笔记','必须保留',1,1)").run();
  f.db.prepare('INSERT INTO orch_asset_bundle_sync(workspace_id,bundle_id,bundle_version,synced_at) VALUES(?,?,?,?)')
    .run('old-client:one', 'bundle', 7, 123);
  history(f.db);
  f.db.prepare("INSERT INTO engine_events VALUES(702,'thread','old-client:one','codex','message.user','{}',1)").run();
  f.db.prepare("INSERT INTO conversation_items VALUES('old-item','thread','message','{}',1,1,1)").run();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.ok(candidate.candidateId);
  const migrationId = crypto.randomUUID();
  await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies);

  const migratedApp = f.open(path.join(f.dataDir, 'codeflowai.db'));
  for (const table of ['notes', 'orch_asset_bundle_sync', 'engine_events', 'conversation_items']) {
    assert.equal(migratedApp.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), undefined,
      `${table} remained in target schema ${migratedApp.pragma('user_version', { simple: true })}`);
  }
  const migratedWorkspace = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  assert.equal((migratedWorkspace.prepare('SELECT count(*) AS count FROM threads').get() as { count: number }).count, 1);
  assert.equal((migratedWorkspace.prepare('SELECT count(*) AS count FROM conversation_events').get() as { count: number }).count, 1);

  const journal = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-journal.json'), 'utf8'));
  const sourceSnapshot = f.open(path.join(f.dataDir, 'legacy-client-migration', migrationId, journal.snapshotGeneration, 'source-application.db'));
  assert.equal((sourceSnapshot.prepare('SELECT count(*) AS count FROM notes').get() as { count: number }).count, 1);
  assert.equal((sourceSnapshot.prepare('SELECT count(*) AS count FROM orch_asset_bundle_sync').get() as { count: number }).count, 1);
  assert.equal((sourceSnapshot.prepare('SELECT count(*) AS count FROM engine_events').get() as { count: number }).count, 1);
  assert.equal((sourceSnapshot.prepare('SELECT count(*) AS count FROM conversation_items').get() as { count: number }).count, 1);
  assert.equal((f.db.prepare('SELECT count(*) AS count FROM notes').get() as { count: number }).count, 1);
  assert.equal((f.db.prepare('SELECT count(*) AS count FROM orch_asset_bundle_sync').get() as { count: number }).count, 1);
  assert.equal((f.db.prepare('SELECT count(*) AS count FROM engine_events').get() as { count: number }).count, 1);
  assert.equal((f.db.prepare('SELECT count(*) AS count FROM conversation_items').get() as { count: number }).count, 1);
});

test('Attempt和代码归因结构化引用重算原有摘要规则，投递保持暂停', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); orchestrationHistory(f.db);
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const migrationId = crypto.randomUUID();
  await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies);
  const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  const attempt = work.prepare('SELECT submission_json,submission_hash FROM orch_node_attempts').get() as { submission_json: string; submission_hash: string };
  const submission = JSON.parse(attempt.submission_json);
  assert.equal(submission.answer.data.workspaceId, `${targetClientId}:one`); assert.equal(submission.answer.data.text, 'old-client:one');
  assert.equal(attempt.submission_hash, hashOrchNodeAttemptSubmission(submission).submissionHash);
  const outbox = work.prepare('SELECT payload_json,content_sha256,status,available_at,association_expires_at FROM code_attribution_outbox').get() as any;
  assert.equal(JSON.parse(outbox.payload_json).commit.sourceWorkspaceId, `${targetClientId}:one`);
  assert.equal(outbox.content_sha256, hashCodeAttributionOutboxPayload(JSON.parse(outbox.payload_json)));
  assert.equal(outbox.status, 'failed'); assert.equal(outbox.available_at, Number.MAX_SAFE_INTEGER); assert.equal(outbox.association_expires_at, 0);
});

test('团队协作本机执行范围随 workspace ID 改写，共享执行范围保持原值', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  orchestrationHistory(f.db);
  const localScope = { scopeType: 'local_workspace', scopeId: 'old-client:one' };
  const sharedScope = { scopeType: 'shared_workspace', scopeId: localScope.scopeId };
  const intake = { id: 'intake', title: '历史任务', workspaceId: localScope.scopeId, workspaceScope: localScope };
  f.db.prepare("INSERT INTO orch_intakes(id,workspace_id,intake_json,created_at,updated_at) VALUES('intake',?,?,1,2)")
    .run(localScope.scopeId, JSON.stringify(intake));
  f.db.prepare("INSERT INTO orch_proposals(id,workspace_id,intake_id,proposal_json,created_at,updated_at) VALUES('proposal',?,'intake',?,1,2)")
    .run(localScope.scopeId, JSON.stringify({ id: 'proposal', workspaceId: localScope.scopeId, intakeId: 'intake', intakeSnapshot: intake }));
  f.db.prepare(`INSERT INTO orch_requirement_analysis_sessions(id,workspace_id,title,workspace_scope_json,last_message_at,created_at,updated_at)
    VALUES('requirement',?,'历史需求',?,1,1,2)`).run(localScope.scopeId, JSON.stringify(localScope));
  f.db.prepare("UPDATE orch_instances SET intake_snapshot_json=?,runtime_config_json=? WHERE id='instance'")
    .run(JSON.stringify(intake), JSON.stringify({ executionProfileScope: localScope, keep: 'value' }));
  new OrchIntakeListStateRepo(f.db, new OrchInstanceSummaryProjectionReader(f.db))
    .refreshIntake({ workspaceId: localScope.scopeId as WorkspaceId, intakeId: intake.id });
  f.db.prepare(`INSERT INTO orch_instances(id,workspace_id,workflow_id,workflow_snapshot_json,intake_snapshot_json,runtime_config_json,status,created_at,updated_at)
    VALUES('shared-instance','old-client:one','workflow',?,?,?,'completed',1,2)`)
    .run(JSON.stringify({ id: 'workflow', nodes: [], edges: [] }),
      JSON.stringify({ id: 'shared-intake', title: '共享流程', workspaceId: localScope.scopeId, workspaceScope: sharedScope }),
      JSON.stringify({ executionProfileScope: sharedScope }));
  upsertOrchInstanceSummaryProjection(f.db, parseOrchInstanceSummarySourceRow(
    f.db.prepare("SELECT * FROM orch_instances WHERE id='shared-instance'").get() as Record<string, unknown>));
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  const targetId = `${targetClientId}:one` as WorkspaceId, work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  const summaries = new OrchInstanceSummaryProjectionReader(work), listStates = new OrchIntakeListStateRepo(work, summaries);
  const rows = work.prepare('SELECT id,workspace_id,runtime_config_json FROM orch_instances ORDER BY id').all() as Array<Record<string, string>>;
  const local = JSON.parse(rows.find(row => row.id === 'instance')!.runtime_config_json);
  const shared = JSON.parse(rows.find(row => row.id === 'shared-instance')!.runtime_config_json);
  assert.equal(rows.every(row => row.workspace_id === targetId), true);
  assert.deepEqual(local, { executionProfileScope: { scopeType: 'local_workspace', scopeId: targetId }, keep: 'value' });
  assert.deepEqual(shared.executionProfileScope, sharedScope);
  assert.equal(new OrchIntakeRepo(work, listStates).listByWorkspace(targetId)[0]?.workspaceScope?.scopeId, targetId);
  assert.equal(new OrchProposalRepo(work).listByWorkspace(targetId, { strictScope: true })[0]?.intakeSnapshot.workspaceScope?.scopeId, targetId);
  assert.equal(new OrchRequirementAnalysisSessionRepo(work).listWorkspaceScopeRows(targetId)[0]?.workspaceScope?.scopeId, targetId);
  for (const row of rows) {
    const strict = new OrchInstanceRepo(work, listStates, summaries).get(row.id as OrchestrationId, { strictScope: true });
    assert.equal(strict?.workspaceId, targetId);
    assert.equal(strict.intakeSnapshot.workspaceScope?.scopeId, row.id === 'instance' ? targetId : sharedScope.scopeId);
  }
});

test('旧 Web 需求缺少 workspaceScope 时迁移补齐本机范围', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  orchestrationHistory(f.db);
  const oldId = 'old-client:one';
  f.db.prepare("UPDATE orch_instances SET runtime_config_json=? WHERE id='instance'")
    .run(JSON.stringify({ executionProfileScope: { scopeType: 'local_workspace', scopeId: oldId } }));
  const intake = { id: 'intake', workspaceId: oldId, triggerMode: 'manual', taskType: 'feature', title: '旧需求', goal: '迁移后仍可见', createdAt: 1, updatedAt: 2 };
  const sharedIntake = { ...intake, id: 'shared-intake', sharedContext: { sharedWorkspaceId: 'shared:one' } };
  f.db.prepare("INSERT INTO orch_intakes(id,workspace_id,intake_json,created_at,updated_at) VALUES('intake',?,?,1,2)")
    .run(oldId, JSON.stringify(intake));
  f.db.prepare("INSERT INTO orch_intakes(id,workspace_id,intake_json,created_at,updated_at) VALUES('shared-intake',?,?,1,2)")
    .run(oldId, JSON.stringify(sharedIntake));
  f.db.prepare(`INSERT INTO orch_instances(id,workspace_id,workflow_id,workflow_snapshot_json,intake_snapshot_json,runtime_config_json,status,created_at,updated_at)
    VALUES('shared-instance',?,'workflow',?,?,?,'completed',1,2)`)
    .run(oldId, JSON.stringify({ id: 'workflow', nodes: [], edges: [] }), JSON.stringify(sharedIntake),
      JSON.stringify({ executionProfileScope: { scopeType: 'shared_workspace', scopeId: 'shared:one' } }));
  upsertOrchInstanceSummaryProjection(f.db, parseOrchInstanceSummarySourceRow(
    f.db.prepare("SELECT * FROM orch_instances WHERE id='shared-instance'").get() as Record<string, unknown>));
  f.db.prepare("INSERT INTO orch_proposals(id,workspace_id,intake_id,proposal_json,created_at,updated_at) VALUES('proposal',?,'intake',?,1,2)")
    .run(oldId, JSON.stringify({ id: 'proposal', workspaceId: oldId, intakeId: 'intake', status: 'confirmed', intakeSnapshot: intake, createdAt: 1, updatedAt: 2 }));
  f.db.prepare("INSERT INTO threads(id,workspace_id,engine,title,created_at,updated_at) VALUES('requirement',?,'codex','需求分析',1,2)").run(oldId);
  f.db.prepare(`INSERT INTO orch_requirement_analysis_sessions(id,workspace_id,title,workspace_scope_json,runtime_thread_id,last_message_at,created_at,updated_at)
    VALUES('requirement',?,'需求分析',NULL,'requirement',1,1,2)`).run(oldId);
  new OrchIntakeListStateRepo(f.db, new OrchInstanceSummaryProjectionReader(f.db))
    .refreshIntake({ workspaceId: oldId as WorkspaceId, intakeId: 'intake' });
  new OrchIntakeListStateRepo(f.db, new OrchInstanceSummaryProjectionReader(f.db))
    .refreshIntake({ workspaceId: oldId as WorkspaceId, intakeId: 'shared-intake' as any });
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  const targetId = `${targetClientId}:one` as WorkspaceId, work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  const summaries = new OrchInstanceSummaryProjectionReader(work), listStates = new OrchIntakeListStateRepo(work, summaries);
  assert.deepEqual(new OrchIntakeRepo(work, listStates).get('intake' as any)?.workspaceScope, { scopeType: 'local_workspace', scopeId: targetId });
  const sharedIntakeRecord = new OrchIntakeRepo(work, listStates).get('shared-intake' as any);
  assert.ok(sharedIntakeRecord);
  assert.equal(sharedIntakeRecord.workspaceScope ?? null, null);
  assert.deepEqual(new OrchProposalRepo(work).get('proposal' as any, { strictScope: true })?.intakeSnapshot.workspaceScope, { scopeType: 'local_workspace', scopeId: targetId });
  const instance = new OrchInstanceRepo(work, listStates, summaries).get('instance' as any, { strictScope: true });
  assert.deepEqual(instance?.intakeSnapshot.workspaceScope, { scopeType: 'local_workspace', scopeId: targetId });
  assert.equal(instance && isLocalOrchestrationExecutionFacts(instance), true);
  const sharedInstance = new OrchInstanceRepo(work, listStates, summaries).get('shared-instance' as any, { strictScope: true });
  assert.equal(sharedInstance?.intakeSnapshot.workspaceScope ?? null, null);
  assert.equal(sharedInstance && isLocalOrchestrationExecutionFacts(sharedInstance), false);
  assert.deepEqual(new OrchRequirementAnalysisSessionRepo(work).listWorkspaceScopeRows(targetId)[0]?.workspaceScope, { scopeType: 'local_workspace', scopeId: targetId });
  assert.equal(new OrchInstanceRepo(work, listStates, summaries).listByWorkspace(targetId, { strictScope: true }).some(row => row.id === 'instance'), true);
});

test('严格团队协作归属验收在发布前拒绝无法映射的本机范围', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  orchestrationHistory(f.db);
  f.db.prepare("UPDATE orch_instances SET runtime_config_json=? WHERE id='instance'")
    .run(JSON.stringify({ executionProfileScope: { scopeType: 'local_workspace', scopeId: 'other-client:foreign' } }));
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies),
    error => error instanceof Error && error.message.includes('ORCH_INSTANCE_SCOPE_INVALID')
      && error.message.includes('local_profile_workspace_mismatch'));
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
  assert.equal(fs.existsSync(path.join(f.workspacePath, '.codeflow', 'workspace.db')), false);
  assert.equal((f.db.prepare("SELECT workspace_id FROM orch_instances WHERE id='instance'").get() as { workspace_id: string }).workspace_id, 'old-client:one');
});

for (const layout of ['legacy', 'current', 'both', 'late-resume']) test(`已完成迁移会先备份并可重复修复实际工作区库（${layout}）`, async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration, clearLegacyMigrationCredentials } = await service();
  orchestrationHistory(f.db);
  f.db.prepare("UPDATE orch_instances SET runtime_config_json=? WHERE id='instance'")
    .run(JSON.stringify({ executionProfileScope: { scopeType: 'local_workspace', scopeId: 'old-client:one' }, keep: 'untouched' }));
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies), migrationId = crypto.randomUUID();
  const request = { ...f.input, candidateId: candidate.candidateId!, migrationId };
  let release: (() => void) | undefined;
  let lateResume: Promise<PromiseSettledResult<Awaited<ReturnType<typeof migrateLegacyClientMigration>>>[]> | undefined;
  if (layout === 'late-resume') {
    await assert.rejects(migrateLegacyClientMigration(request, { ...f.dependencies,
      onProgress: () => { throw new Error('fixture interrupted'); },
    }), /fixture interrupted/u);
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    lateResume = Promise.allSettled([migrateLegacyClientMigration(request, { ...f.dependencies, resolveNamespace: async () => {
      entered(); await gate; return namespace;
    } })]);
    t.after(() => { release?.(); });
    await waiting;
  }
  await migrateLegacyClientMigration(request, f.dependencies);
  const movedWorkspace = `${f.workspacePath}-moved`;
  fs.renameSync(f.workspacePath, movedWorkspace);
  const app = f.open(path.join(f.dataDir, 'codeflowai.db'));
  app.prepare('UPDATE workspaces SET path=? WHERE id=?').run(movedWorkspace, `${targetClientId}:one`);
  if (layout !== 'legacy') migrateLegacyWorkspaceRuntimeDirectory(movedWorkspace);
  const workspaceDb = path.join(movedWorkspace, layout === 'legacy' ? '.codeflow' : '.codeflowai', 'workspace.db');
  const work = f.open(workspaceDb);
  work.prepare("UPDATE orch_instances SET runtime_config_json=? WHERE id='instance'")
    .run(JSON.stringify({ executionProfileScope: { scopeType: 'local_workspace', scopeId: 'old-client:one' }, keep: 'untouched' }));
  work.close();
  const legacyCopy = path.join(movedWorkspace, '.codeflow', 'workspace.db');
  const before = fs.readFileSync(workspaceDb);
  if (layout === 'both') {
    fs.mkdirSync(path.dirname(legacyCopy));
    fs.copyFileSync(workspaceDb, legacyCopy);
  }

  release?.();
  const late = (await lateResume)?.[0];
  if (late?.status === 'rejected') throw late.reason;
  const completed = late?.value ?? await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.equal(completed.completed, true);
  const repaired = f.open(workspaceDb);
  const runtimeConfig = JSON.parse((repaired.prepare("SELECT runtime_config_json FROM orch_instances WHERE id='instance'").get() as { runtime_config_json: string }).runtime_config_json);
  assert.deepEqual(runtimeConfig, { executionProfileScope: { scopeType: 'local_workspace', scopeId: `${targetClientId}:one` }, keep: 'untouched' });
  const backupFile = path.join(f.dataDir, 'legacy-client-migration', migrationId, 'workflow-scope-repair.json');
  const backup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  assert.deepEqual(backup.fixes, [{ workspaceId: `${targetClientId}:one`, instanceId: 'instance', previousScopeId: 'old-client:one' }]);

  const repairedBytes = fs.readFileSync(workspaceDb);
  await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.deepEqual(fs.readFileSync(workspaceDb), repairedBytes);
  if (layout === 'both') assert.deepEqual(fs.readFileSync(legacyCopy), before);
  assert.deepEqual(JSON.parse(fs.readFileSync(backupFile, 'utf8')), backup);
  const scope = new OrchInstanceRepo(repaired, new OrchIntakeListStateRepo(repaired, new OrchInstanceSummaryProjectionReader(repaired)),
    new OrchInstanceSummaryProjectionReader(repaired)).get('instance' as OrchestrationId, { strictScope: true });
  assert.equal(scope?.workspaceId, `${targetClientId}:one`);
  clearLegacyMigrationCredentials(f.input);
  assert.deepEqual(JSON.parse(fs.readFileSync(backupFile, 'utf8')), backup, '卸载凭据清理需识别并保留无凭据修复备份');
});

test('当前目录分库保留团队协作历史，发布中断后可按原日志续迁', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const workspaceDb = path.join(f.workspacePath, '.codeflowai', 'workspace.db');
  fs.mkdirSync(path.dirname(workspaceDb));
  fs.writeFileSync(workspaceDb, '');
  const source = f.open(workspaceDb);
  migrateClientDb(source, { scope: 'workspace' });
  ensureWorkspaceCoreQueueTables(source); ensureWorkspaceAdditionalTables(source);
  orchestrationHistory(source);
  source.prepare("UPDATE orch_instances SET runtime_config_json=? WHERE id='instance'")
    .run(JSON.stringify({ executionProfileScope: { scopeType: 'local_workspace', scopeId: 'old-client:one' } }));
  source.close();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const request = { ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() };
  await assert.rejects(migrateLegacyClientMigration(request, { ...f.dependencies, afterPublish: ({ target }) => {
    assert.equal(target, workspaceDb);
    throw new Error('interrupted after workspace publish');
  } }), /interrupted after workspace publish/u);
  assert.equal((await discoverLegacyClientMigration(f.input, f.dependencies)).resume, true);
  assert.equal((await migrateLegacyClientMigration(request, f.dependencies)).completed, true);
  assert.equal((await discoverLegacyClientMigration(f.input, f.dependencies)).completed, true);
  const active = f.open(workspaceDb), projection = new OrchInstanceSummaryProjectionReader(active);
  const instance = new OrchInstanceRepo(active, new OrchIntakeListStateRepo(active, projection), projection)
    .get('instance' as OrchestrationId, { strictScope: true });
  assert.equal(instance?.runtimeConfig?.executionProfileScope?.scopeId, `${targetClientId}:one`);
  assert.equal(fs.existsSync(path.join(f.workspacePath, '.codeflow', 'workspace.db')), false);
});

test('冻结快照后来源分库被搬迁，续迁显式失败并保留当前库', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const legacyDb = path.join(f.workspacePath, '.codeflow', 'workspace.db');
  fs.mkdirSync(path.dirname(legacyDb));
  fs.writeFileSync(legacyDb, '');
  const source = f.open(legacyDb);
  migrateClientDb(source, { scope: 'workspace' });
  ensureWorkspaceCoreQueueTables(source); ensureWorkspaceAdditionalTables(source);
  history(source); source.close();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const request = { ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() };
  await assert.rejects(migrateLegacyClientMigration(request, { ...f.dependencies, onProgress: value => {
    if (value.stage === 'convert') throw new Error('interrupted after snapshots');
  } }), /interrupted after snapshots/u);
  migrateLegacyWorkspaceRuntimeDirectory(f.workspacePath);
  const currentDb = path.join(f.workspacePath, '.codeflowai', 'workspace.db'), before = fs.readFileSync(currentDb);
  await assert.rejects(migrateLegacyClientMigration(request, f.dependencies), (error: any) =>
    error?.code === 'TARGET_CONFLICT' && error?.context?.reason === 'workspace_database_location_changed');
  assert.deepEqual(fs.readFileSync(currentDb), before);
  assert.equal(fs.existsSync(legacyDb), false);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
});

test('Attempt原始摘要损坏不能在重算中被洗成有效历史', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); orchestrationHistory(f.db);
  f.db.prepare("UPDATE orch_node_attempts SET submission_hash=?").run('0'.repeat(64));
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies), { code: 'SOURCE_SUBMISSION_HASH_INVALID' });
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
});

test('损坏的原始事件基础信封在发布前失败', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); history(f.db);
  f.db.prepare("UPDATE raw_engine_events SET event_json=json_remove(event_json,'$.handled')").run();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies), { code: 'SOURCE_RAW_EVENT_INVALID' });
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
});

for (const defect of ['缺基础信封', '父会话引擎不符', '最新diff正文摘要损坏', 'diff同时缺快照和合法信封'] as const) {
  test(`复核修正：canonical${defect}必须拒迁并保留来源`, async t => {
    const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); history(f.db);
    if (defect === '缺基础信封') {
      f.db.prepare('UPDATE conversation_events SET event_json=?').run(JSON.stringify({ seq: 700, threadId: 'thread', workspaceId: 'old-client:one' }));
    } else if (defect === '父会话引擎不符') {
      f.db.prepare("UPDATE conversation_events SET engine='claude',event_json=json_set(event_json,'$.engine','claude')").run();
    } else {
      f.db.prepare('DELETE FROM conversation_events').run();
      new ConversationEventRepo(f.db).appendEnvelope({ schema: 1, seq: 700, ts: 1, workspaceId: 'old-client:one', threadId: 'thread', engine: 'codex',
        type: 'item.diff.created', payload: { itemId: 'diff', diff: '原始diff正文' } } as Parameters<ConversationEventRepo['appendEnvelope']>[0]);
      if (defect === 'diff同时缺快照和合法信封') {
        f.db.exec("DELETE FROM conversation_diff_snapshots; UPDATE conversation_events SET event_json=json_remove(event_json,'$.schema')");
      } else f.db.exec("UPDATE conversation_diff_snapshots SET diff_text='损坏正文'");
    }
    const original = f.db.prepare('SELECT * FROM conversation_events').all(), candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
    await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies), { code: 'SOURCE_CANONICAL_EVENT_INVALID' });
    assert.deepEqual(f.db.prepare('SELECT * FROM conversation_events').all(), original);
    assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
  });
}

test('缺失历史文件、会话与流程父记录时仍迁移完整数据并列出跳过项', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  history(f.db);
  orchestrationHistory(f.db);
  const artifact = new OrchArtifactRepo(f.db).create({ instanceId: 'instance' as OrchestrationId, nodeId: 'node', kind: 'document',
    version: 1, title: '混合产物', status: 'approved', contentJson: '{"body":"保留"}', workspaceStatus: 'published' });
  const legacyPathOnly = new OrchArtifactRepo(f.db).create({ instanceId: 'instance' as OrchestrationId, nodeId: 'legacy-node',
    kind: 'document', version: 1, title: '旧路径索引', status: 'approved', contentJson: '{"body":"流程正文保留"}',
    workspaceStatus: 'published', publishedPath: 'missing/legacy.md' });
  const present = Buffer.from('原有文件');
  fs.writeFileSync(path.join(f.workspacePath, 'valid.md'), present);
  const entries = new OrchArtifactFileRepo(f.db).replaceForArtifact(artifact.id, ['missing/old.md', 'valid.md'].map(file => ({
    relPath: file, publishedPath: file, status: 'published', contentHash: crypto.createHash('sha256').update(present).digest('hex'), sizeBytes: present.length,
  })));
  f.db.prepare('UPDATE orch_artifacts SET published_path=? WHERE id=?').run('missing/old.md', artifact.id);
  f.db.prepare("INSERT INTO thread_draft_attachments(thread_id,attachment_id,kind,order_index,name,size,blob_id) VALUES('thread','missing-image','image',1,'image.png',8,'absent-blob')").run();
  f.db.prepare("INSERT INTO thread_message_queue_attachments(id,queue_item_id,kind,order_index,name,size,blob_id) VALUES('missing-queued','queue','file',0,'queued.txt',8,'absent-blob')").run();
  new ConversationEventRepo(f.db).appendEnvelope({ schema: 1, seq: 702, ts: 3, workspaceId: 'old-client:one', threadId: 'thread', engine: 'codex',
    type: 'item.diff.created', payload: { itemId: 'missing-diff', diff: '曾经有的正文' } } as Parameters<ConversationEventRepo['appendEnvelope']>[0]);
  f.db.exec('DELETE FROM conversation_diff_snapshots');
  f.db.pragma('foreign_keys = OFF');
  f.db.prepare('INSERT INTO conversation_events VALUES(?,?,?,?,?,?,?)').run(703, 'missing-thread', 'old-client:one', 'codex', 'message.user', '{}', 4);
  f.db.prepare("INSERT INTO orch_artifacts(id,instance_id,node_id,kind,version,title,status,content_json,created_at,updated_at) VALUES('orphan','missing-instance','node','document',1,'无父记录','approved','{}',1,1)").run();
  f.db.prepare("INSERT INTO chat_workflow_actions(request_id,task_id,actor_user_id,input_hash,state,created_at,updated_at) VALUES('orphan-action','missing-task','owner','input','processing',1,2)").run();
  f.db.pragma('foreign_keys = ON');
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const migrationId = crypto.randomUUID();
  assert.equal((await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies)).completed, true);
  const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  assert.deepEqual(work.prepare('SELECT seq FROM conversation_events ORDER BY seq').all(), [{ seq: 700 }]);
  assert.equal(work.prepare('SELECT COUNT(*) AS n FROM raw_engine_events').get()?.n, 1);
  assert.deepEqual(work.prepare('SELECT attachment_id FROM thread_draft_attachments').all(), [{ attachment_id: 'attachment' }]);
  assert.deepEqual(work.prepare("SELECT status,failure_code FROM thread_message_queue WHERE id='queue'").get(),
    { status: 'failed', failure_code: 'LEGACY_MIGRATION_ATTACHMENT_MISSING' });
  assert.equal(work.prepare("SELECT content_json FROM orch_artifacts WHERE id=?").get(artifact.id)?.content_json, '{"body":"保留"}');
  assert.equal(work.prepare("SELECT published_path FROM orch_artifacts WHERE id=?").get(artifact.id)?.published_path, null);
  assert.deepEqual(work.prepare("SELECT content_json,published_path,staging_path,workspace_status FROM orch_artifacts WHERE id=?").get(legacyPathOnly.id),
    { content_json: '{"body":"流程正文保留"}', published_path: null, staging_path: null, workspace_status: 'none' });
  assert.deepEqual(new OrchArtifactFileRepo(work).listByArtifact(artifact.id).map(file => file.id), [entries[1]!.id]);
  assert.equal(work.prepare("SELECT 1 FROM orch_artifacts WHERE id='orphan'").get(), undefined);
  const report = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration', migrationId, 'migration-skipped-records.json'), 'utf8'));
  assert.deepEqual(report.skipped.map((entry: { table: string }) => entry.table).sort(),
    ['chat_workflow_actions', 'conversation_events', 'conversation_events', 'orch_artifact_files', 'orch_artifacts', 'orch_artifacts', 'orch_artifacts',
      'thread_draft_attachments', 'thread_message_queue_attachments']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM conversation_events').get()?.n, 3);
  assert.equal(new OrchArtifactFileRepo(f.db).listByArtifact(artifact.id).length, 2);
  assert.equal(fs.existsSync(path.join(f.workspacePath, 'missing')), false);
});

test('分库有孤儿会话记录时迁移其余历史，保留原分库归档', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const directory = path.join(f.workspacePath, '.codeflow'); fs.mkdirSync(directory);
  const filename = path.join(directory, 'workspace.db'); fs.writeFileSync(filename, '');
  const source = f.open(filename);
  migrateClientDb(source, { scope: 'workspace' }); ensureWorkspaceCoreQueueTables(source); ensureWorkspaceAdditionalTables(source);
  history(source);
  source.pragma('foreign_keys = OFF');
  source.prepare('INSERT INTO conversation_events VALUES(?,?,?,?,?,?,?)').run(703, 'missing-thread', 'old-client:one', 'codex', 'message.user', '{}', 4);
  source.close();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const migrationId = crypto.randomUUID();
  assert.equal((await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies)).completed, true);
  assert.deepEqual(f.open(filename).prepare('SELECT seq FROM conversation_events ORDER BY seq').all(), [{ seq: 700 }]);
  const journal = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-journal.json'), 'utf8'));
  const archive = path.join(f.dataDir, 'legacy-client-migration', migrationId, journal.snapshotGeneration, 'source-workspace-0.db');
  assert.deepEqual(f.open(archive).prepare('SELECT seq FROM conversation_events ORDER BY seq').all(), [{ seq: 700 }, { seq: 703 }]);
});

test('分库孤儿记录通过来源检验并在转换副本跳过，原始分库归档不变', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const directory = path.join(f.workspacePath, '.codeflow'); fs.mkdirSync(directory);
  const filename = path.join(directory, 'workspace.db'); fs.writeFileSync(filename, '');
  const source = f.open(filename);
  migrateClientDb(source, { scope: 'workspace' }); ensureWorkspaceCoreQueueTables(source); ensureWorkspaceAdditionalTables(source);
  history(source);
  source.pragma('foreign_keys = OFF');
  source.prepare('INSERT INTO conversation_events VALUES(?,?,?,?,?,?,?)').run(704, 'missing-thread', 'old-client:one', 'codex', 'message.user', '{}', 5);
  source.pragma('foreign_keys = ON');
  source.close();
  const before = fs.readFileSync(filename), candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const migrationId = crypto.randomUUID();
  assert.equal((await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies)).completed, true);
  const migrated = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  assert.deepEqual(migrated.prepare('SELECT seq FROM conversation_events ORDER BY seq').all(), [{ seq: 700 }]);
  const journal = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-journal.json'), 'utf8'));
  const generation = path.join(f.dataDir, 'legacy-client-migration', migrationId, journal.snapshotGeneration);
  const original = f.open(path.join(generation, 'source-workspace-0.db'));
  assert.deepEqual(original.prepare('SELECT seq FROM conversation_events ORDER BY seq').all(), [{ seq: 700 }, { seq: 704 }]);
  assert.deepEqual(fs.readFileSync(path.join(generation, 'original-workspace-0.db')), before);
});

test('主库子记录能从历史分库找到父记录，并保留两库中较新的 diff 快照', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const directory = path.join(f.workspacePath, '.codeflow'); fs.mkdirSync(directory);
  const filename = path.join(directory, 'workspace.db'); fs.writeFileSync(filename, '');
  const work = f.open(filename);
  migrateClientDb(work, { scope: 'workspace' }); ensureWorkspaceCoreQueueTables(work); ensureWorkspaceAdditionalTables(work);
  history(work);
  orchestrationHistory(work);
  const artifact = new OrchArtifactRepo(work).create({ instanceId: 'instance' as OrchestrationId, nodeId: 'node', kind: 'document',
    version: 1, title: '分库父记录', status: 'approved', contentJson: '{}' });
  for (const [db, seq, diff] of [[f.db, 698, '旧正文'], [work, 702, '新正文']] as const) {
    db.pragma('foreign_keys = OFF');
    new ConversationEventRepo(db).appendEnvelope({ schema: 1, seq, ts: 1, workspaceId: 'old-client:one', threadId: 'thread', engine: 'codex',
      type: 'item.diff.created', payload: { itemId: 'same-diff', diff } } as Parameters<ConversationEventRepo['appendEnvelope']>[0]);
  }
  const bytes = Buffer.from('跨库文件');
  fs.writeFileSync(path.join(f.workspacePath, 'valid.md'), bytes);
  const [file] = new OrchArtifactFileRepo(f.db).replaceForArtifact(artifact.id, [{ relPath: 'valid.md', publishedPath: 'valid.md', status: 'published',
    contentHash: crypto.createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length }]);
  f.db.pragma('foreign_keys = ON');
  work.close();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const migrationId = crypto.randomUUID();
  assert.equal((await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies)).completed, true);
  const migrated = f.open(filename);
  assert.deepEqual(migrated.prepare('SELECT seq FROM conversation_events ORDER BY seq').all(), [{ seq: 698 }, { seq: 700 }, { seq: 702 }]);
  assert.deepEqual(migrated.prepare('SELECT event_seq,diff_text FROM conversation_diff_snapshots').all(), [{ event_seq: 702, diff_text: '新正文' }]);
  assert.deepEqual(new OrchArtifactFileRepo(migrated).listByArtifact(artifact.id).map(item => item.id), [file!.id]);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'legacy-client-migration', migrationId, 'migration-skipped-records.json')), false);
});

test('缺失产物发布路径时保留有效暂存文件，并阻止跳过清单丢失的续迁', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  orchestrationHistory(f.db);
  const artifact = new OrchArtifactRepo(f.db).create({ instanceId: 'instance' as OrchestrationId, nodeId: 'node', kind: 'document',
    version: 1, title: '历史产物', status: 'approved', contentJson: '{}', publishedPath: 'missing.md', stagingPath: 'staged.md' });
  const bytes = Buffer.from('仍可用的暂存正文');
  fs.writeFileSync(path.join(f.workspacePath, 'staged.md'), bytes);
  new OrchArtifactFileRepo(f.db).replaceForArtifact(artifact.id, [{ relPath: 'staged.md', publishedPath: 'missing.md', stagingPath: 'staged.md',
    status: 'published', contentHash: crypto.createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length }]);
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const migrationId = crypto.randomUUID(), input = { ...f.input, candidateId: candidate.candidateId!, migrationId };
  await assert.rejects(migrateLegacyClientMigration(input, { ...f.dependencies, onProgress: progress => {
    if (progress.stage === 'verify') throw new Error('before-publish');
  } }), /before-publish/u);
  const filename = path.join(f.dataDir, 'legacy-client-migration', migrationId, 'migration-skipped-records.json');
  const original = fs.readFileSync(filename);
  fs.unlinkSync(filename);
  await assert.rejects(migrateLegacyClientMigration(input, f.dependencies), { code: 'MIGRATION_SKIP_REPORT_INVALID' });
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
  fs.writeFileSync(filename, original);
  assert.equal((await migrateLegacyClientMigration(input, f.dependencies)).completed, true);
  const db = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  const [entry] = new OrchArtifactFileRepo(db).listByArtifact(artifact.id);
  assert.equal(entry?.publishedPath, null);
  assert.equal(entry?.stagingPath, 'staged.md');
  assert.equal(entry?.status, 'staging');
  assert.deepEqual(fs.readFileSync(path.join(f.workspacePath, 'staged.md')), bytes);
});

test('复核修正：被最新快照合法替代的旧diff仍可迁移', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); history(f.db);
  f.db.prepare('DELETE FROM conversation_events').run();
  const events = new ConversationEventRepo(f.db);
  for (const [seq, diff] of [[698, '旧diff正文'], [700, '最新diff正文']] as const) events.appendEnvelope({ schema: 1, seq, ts: 1,
    workspaceId: 'old-client:one', threadId: 'thread', engine: 'codex', type: 'item.diff.created', payload: { itemId: 'diff', diff } } as Parameters<ConversationEventRepo['appendEnvelope']>[0]);
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  assert.deepEqual(work.prepare('SELECT seq FROM conversation_events ORDER BY seq').all(), [{ seq: 698 }, { seq: 700 }]);
  assert.equal((work.prepare('SELECT diff_text FROM conversation_diff_snapshots').get() as { diff_text: string }).diff_text, '最新diff正文');
});

for (const status of ['waiting-approval', 'waiting-feedback'] as const) {
  test(`复核修正：${status}编排暂停且保留恢复事实`, async t => {
    const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); orchestrationHistory(f.db);
    const nodeStates = JSON.stringify({ node: { nodeId: 'node', status, threadId: 'old-thread', turnId: 'old-turn', retryCount: 1 } });
    f.db.prepare("UPDATE orch_instances SET status=?,node_states_json=? WHERE id='instance'").run(status, nodeStates);
    upsertOrchInstanceSummaryProjection(f.db, parseOrchInstanceSummarySourceRow(f.db.prepare("SELECT * FROM orch_instances WHERE id='instance'").get() as Record<string, unknown>));
    const original = f.db.prepare("SELECT status,node_states_json FROM orch_instances WHERE id='instance'").get();
    const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
    await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
    const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
    assert.deepEqual(work.prepare("SELECT status,node_states_json FROM orch_instances WHERE id='instance'").get(), { status: 'paused', node_states_json: nodeStates });
    assert.equal((work.prepare("SELECT status FROM orch_instance_summaries WHERE instance_id='instance'").get() as { status: string }).status, 'paused');
    assert.equal((work.prepare("SELECT status FROM orch_node_attempts WHERE id='attempt'").get() as { status: string }).status, 'completed');
    assert.deepEqual(f.db.prepare("SELECT status,node_states_json FROM orch_instances WHERE id='instance'").get(), original);
  });
}

test('冻结资产正文和来源摘要保留，旧执行授权不授予新桌面身份', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); orchestrationHistory(f.db);
  const definition = { id: 'workflow', workspaceId: 'old-client:one', name: '冻结流程', description: '正文 old-client:one', version: 1, nodes: [], edges: [] };
  const contentHash = crypto.createHash('sha256').update(canonicalizeOrchAssetJson(definition)).digest('hex');
  const snapshot = { authorityMode: 'server', workflow: { assetType: 'workflow', assetId: 'workflow', definition,
    source: { authorityMode: 'server', metadata: { revision: 1, scopeType: 'user', syncChangeSeq: 7, contentHash, cacheStatus: 'ready' } } },
    roles: {}, knowledgeBundles: {}, toolsets: {}, skills: {}, executionAuthorization: {
      serverOrigin: 'https://example.test', userId: 'old-user', deviceId: 'old-device', clientId, hostBindingId: 'old-host', hostScopeEpoch: 1,
      sharedWorkspaceId: 'shared', runtimeWorkspaceId: 'old-client:one', contextKey: 'context', authorityEpoch: 1, appliedChangeSeq: 7,
      revisionSetHash: 'a'.repeat(64), snapshotHash: 'b'.repeat(64) } };
  const original = JSON.stringify(snapshot);
  f.db.prepare("UPDATE orch_instances SET asset_runtime_snapshot_json=?,workflow_snapshot_json=? WHERE id='instance'").run(original, JSON.stringify(definition));
  upsertOrchInstanceSummaryProjection(f.db, parseOrchInstanceSummarySourceRow(f.db.prepare("SELECT * FROM orch_instances WHERE id='instance'").get() as Record<string, unknown>));
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db')), summaries = new OrchInstanceSummaryProjectionReader(work);
  const instance = new OrchInstanceRepo(work, new OrchIntakeListStateRepo(work, summaries), summaries).get('instance' as OrchestrationId)!;
  assert.equal(instance.assetRuntimeSnapshot?.executionAuthorization, undefined);
  assert.equal(instance.assetRuntimeSnapshot?.workflow.definition.workspaceId, `${targetClientId}:one`);
  assert.equal(instance.assetRuntimeSnapshot?.workflow.definition.description, definition.description);
  assert.deepEqual(instance.assetRuntimeSnapshot?.workflow.source, snapshot.workflow.source);
  assert.equal((f.db.prepare("SELECT asset_runtime_snapshot_json FROM orch_instances WHERE id='instance'").get() as { asset_runtime_snapshot_json: string }).asset_runtime_snapshot_json, original);
});

test('有明确SQLCipher元数据时联网前排除，未知格式显式失败', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service(); f.db.close();
  fs.writeFileSync(f.dbPath, 'encrypted bytes'); fs.writeFileSync(`${f.dbPath}.meta.json`, JSON.stringify({ encryptionMode: 'server_managed_sqlcipher', cipher: 'sqlcipher', dbId: crypto.randomUUID(), keyVersion: 1, migrationState: 'ready' }));
  const result = await discoverLegacyClientMigration(f.input, { homeDir: f.homeDir, resolveNamespace: async () => { throw new Error('不应联网'); } });
  assert.equal(result.candidateId, null);
  fs.writeFileSync(`${f.dbPath}.meta.json`, '{}');
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'SOURCE_FORMAT_UNKNOWN' });
});

/** 混合历史目录保留明确加密事实；普通库仍使用真实当前账号 SQLite。 */
function addEncryptedCandidate(sourceDir: string): void {
  const dbPath = path.join(sourceDir, 'client-dbs', 'acct_encryptedaccount', 'codeflowai.db');
  fs.mkdirSync(path.dirname(dbPath));
  fs.writeFileSync(dbPath, 'encrypted fixture');
  fs.writeFileSync(`${dbPath}.meta.json`, JSON.stringify({ encryptionMode: 'server_managed_sqlcipher', cipher: 'sqlcipher', dbId: crypto.randomUUID(), keyVersion: 1 }));
}

/** 核对只读检测前后来源文件、字节和mtime，不以查询结果代替零写入证据。 */
function sourceSnapshot(directory: string): Array<{ file: string; sha256: string; modifiedAt: number }> {
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => { const file = path.join(entry.parentPath, entry.name); return { file: path.relative(directory, file), sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), modifiedAt: fs.statSync(file).mtimeMs }; })
    .sort((left, right) => left.file.localeCompare(right.file));
}

test('混合离线：真实owner本次无候选放行且零来源写入，重开恢复认证后仍提醒当前普通库', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  addEncryptedCandidate(f.sourceDir); f.db.pragma('journal_mode=DELETE'); f.db.close();
  const before = sourceSnapshot(f.sourceDir), logs: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (chunk, encoding, callback) => {
    if (!String(chunk).includes('"event":"LEGACY_MIGRATION_DISCOVERY_DEFERRED"')) return write(chunk, encoding, callback);
    logs.push(String(chunk));
    if (typeof encoding === 'function') encoding(); else callback?.();
    return true;
  });
  let online = false, calls = 0;
  /** 仅替换当前账号认证，owner及磁盘发现保持真实。 */
  const execute: LegacyMigrationExecutor = async request => {
    assert.equal(request.action, 'discover');
    return await discoverLegacyClientMigration(request, { homeDir: f.homeDir, resolveNamespace: async () => {
      calls++;
      if (!online) throw Object.assign(new Error(`offline ${apiKey}`), { code: 'SOURCE_ACCOUNT_UNRESOLVED' });
      return namespace;
    } });
  };
  const options = { dataDir: f.dataDir, workerEntry: 'unused', identity: { deviceId: targetDeviceId, createdAt: new Date().toISOString(), publicKeyBase64: 'fixture' }, execute };
  const owner = createLegacyClientMigration(options);
  const first = owner.prepare(); await owner.whenDiscovered();
  assert.notEqual(owner.snapshot().status, 'failed', JSON.stringify(owner.snapshot()));
  await first;
  assert.equal(owner.snapshot().status, 'running'); assert.equal(owner.snapshot().candidateId, null);
  assert.deepEqual(fs.readdirSync(f.dataDir), []);
  assert.deepEqual(sourceSnapshot(f.sourceDir), before);
  assert.equal(logs.length, 1);
  const log = JSON.parse(logs[0]!);
  assert.equal(log.event, 'LEGACY_MIGRATION_DISCOVERY_DEFERRED');
  assert.equal(log.errorCode, 'SOURCE_ACCOUNT_UNRESOLVED'); assert.equal(log.requestId, 'legacy-discovery');
  assert.equal(log.sourceClientId, clientId); assert.ok(log.targetClientId); assert.equal(log.stage, 'discover');
  assert.ok(log.rootCause); assert.ok(!logs.join('').includes(apiKey));
  await owner.stop(); online = true;
  const reopened = createLegacyClientMigration(options), next = reopened.prepare();
  await reopened.whenDiscovered();
  assert.equal(reopened.snapshot().status, 'available'); assert.equal(reopened.snapshot().workspaceCount, 1);
  assert.ok(reopened.snapshot().candidateId); assert.equal(calls, 2);
  await reopened.defer(); await next; await reopened.stop();
  assert.deepEqual(fs.readdirSync(f.dataDir), []);
  assert.deepEqual(sourceSnapshot(f.sourceDir), before);
});

for (const reason of ['unknown', 'abort-error', 'cancel-signal', 'metadata', 'online-format'] as const) {
  test(`混合离线：${reason}不得被延期边界吞掉`, async t => {
    const f = fixture(t), { discoverLegacyClientMigration } = await service();
    addEncryptedCandidate(f.sourceDir); f.db.close();
    const controller = new AbortController(), unknown = new Error('unexpected namespace failure'), abort = new DOMException('fixture cancelled', 'AbortError');
    let calls = 0;
    if (reason === 'metadata') fs.writeFileSync(`${f.dbPath}.meta.json`, '{broken');
    if (reason === 'online-format') fs.writeFileSync(f.dbPath, 'unknown fixture format');
    const before = sourceSnapshot(f.sourceDir);
    await assert.rejects(discoverLegacyClientMigration(f.input, { homeDir: f.homeDir, signal: controller.signal, resolveNamespace: async () => {
      calls++;
      if (reason === 'unknown') throw unknown;
      if (reason === 'abort-error') throw abort;
      if (reason === 'online-format') return namespace;
      if (reason === 'cancel-signal') controller.abort(abort);
      throw Object.assign(new Error('offline'), { code: 'SOURCE_ACCOUNT_UNRESOLVED' });
    } }), reason === 'metadata' ? { code: 'MIGRATION_JSON_INVALID' } : reason === 'online-format' ? { code: 'SOURCE_FORMAT_UNKNOWN' }
      : reason === 'unknown' ? error => error === unknown : error => error === abort);
    assert.equal(calls, 1, '认证用于缩小归属范围，失败时仍保留无法归类的元数据错误');
    assert.deepEqual(fs.readdirSync(f.dataDir), []);
    assert.deepEqual(sourceSnapshot(f.sourceDir), before);
  });
}

test('混合离线：已有journal优先恢复和核验，不经过本次发现延期', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  addEncryptedCandidate(f.sourceDir);
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies), migrationId = crypto.randomUUID();
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, { ...f.dependencies,
    afterPublish: () => { throw new Error('fixture publish interrupted'); } }), /fixture publish interrupted/u);
  let calls = 0;
  const offline = { homeDir: f.homeDir, resolveNamespace: async (): Promise<string> => { calls++; throw Object.assign(new Error('offline'), { code: 'SOURCE_ACCOUNT_UNRESOLVED' }); } };
  const pending = await discoverLegacyClientMigration(f.input, offline);
  assert.equal(pending.resume, true); assert.equal(pending.migrationId, migrationId); assert.equal(calls, 0);
  await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies);
  f.open(path.join(f.dataDir, 'codeflowai.db')).pragma(`user_version=${CLIENT_DB_SCHEMA_VERSION + 1}`);
  await assert.rejects(discoverLegacyClientMigration(f.input, offline), { code: 'TARGET_SCHEMA_UNSUPPORTED' });
  assert.equal(calls, 0);
});

test('集中库迁出WAL历史和附件，校准水位并暂停队列，来源保持原样', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const attachment = history(f.db); const before = f.db.prepare('SELECT * FROM threads').all();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const progress: Array<{ stage: string; completed: number; total: number | null }> = [];
  const result = await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, { ...f.dependencies, onProgress: value => progress.push(value) });
  assert.equal(result.completed, true); assert.equal(result.accountSource?.apiKey, apiKey);
  const app = f.open(path.join(f.dataDir, 'codeflowai.db')), work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  const id = `${targetClientId}:one`;
  assert.equal((app.prepare('SELECT id FROM workspaces').get() as { id: string }).id, id);
  assert.equal((JSON.parse(fs.readFileSync(path.join(f.dataDir, 'config.json'), 'utf8'))).clientId, targetClientId);
  assert.equal((app.prepare("SELECT value FROM meta WHERE key='client_id'").get() as { value: string }).value, targetClientId);
  assert.equal((app.prepare("SELECT value FROM meta WHERE key='event_seq'").get() as { value: string }).value, '900');
  assert.equal((work.prepare("SELECT value FROM meta WHERE key='event_seq_floor'").get() as { value: string }).value, '701');
  assert.equal(work.prepare("SELECT key FROM meta WHERE key LIKE 'conversation_relay:%'").get(), undefined);
  const event = JSON.parse((work.prepare('SELECT event_json FROM conversation_events WHERE seq=700').get() as { event_json: string }).event_json);
  assert.equal(event.workspaceId, id); assert.equal(event.payload.text, '原文 old-client:one 不得替换');
  assert.equal((work.prepare('SELECT paused FROM thread_queue_states').get() as { paused: number }).paused, 1);
  assert.deepEqual((work.prepare('SELECT data FROM file_blobs WHERE blob_id=?').get(attachment.blobId) as { data: Buffer }).data, attachment.data);
  assert.deepEqual(f.db.prepare('SELECT * FROM threads').all(), before);
  assert.deepEqual(work.prepare('PRAGMA foreign_key_check').all(), []);
  assert.ok(progress.some(value => value.stage === 'verify'));
  const journal = fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-journal.json'), 'utf8');
  assert.ok(!journal.includes(apiKey));
});

test('目标业务库冲突和候选变更均不写来源、不覆盖目标', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  fs.writeFileSync(path.join(f.dataDir, 'codeflowai.db'), 'existing target');
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies), { code: 'TARGET_CONFLICT' });
  assert.equal(fs.readFileSync(path.join(f.dataDir, 'codeflowai.db'), 'utf8'), 'existing target');
});

test('分库路径重合时先归档，并在发布中断后沿同一journal恢复', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const directory = path.join(f.workspacePath, '.codeflow'); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'workspace.db'), '');
  const work = f.open(path.join(directory, 'workspace.db')); migrateClientDb(work, { scope: 'workspace' }); ensureWorkspaceCoreQueueTables(work); ensureWorkspaceAdditionalTables(work); history(work); work.close();
  const original = fs.readFileSync(path.join(directory, 'workspace.db'));
  const migrationId = crypto.randomUUID(), candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, { ...f.dependencies,
    afterPublish: () => { throw new Error('simulated-interruption'); } }), /simulated-interruption/);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
  const recovered = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.equal(recovered.resume, true); assert.equal(recovered.migrationId, migrationId);
  const result = await migrateLegacyClientMigration({ ...f.input, candidateId: recovered.candidateId!, migrationId }, f.dependencies);
  assert.equal(result.completed, true);
  const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-journal.json'), 'utf8'));
  const archived = path.join(f.dataDir, 'legacy-client-migration', migrationId, saved.snapshotGeneration, 'original-workspace-0.db');
  assert.equal(fs.existsSync(archived), true);
  assert.deepEqual(fs.readFileSync(archived), original);
  const completed = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.equal(completed.completed, true); assert.equal(completed.resume, undefined);
});

for (const storage of ['main', 'wal'] as const) {
  test(`评审修复：快照后中断重试不覆盖旧工作区新增历史（${storage}）`, async t => {
    const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
    const directory = path.join(f.workspacePath, '.codeflow'); fs.mkdirSync(directory);
    const filename = path.join(directory, 'workspace.db'); fs.writeFileSync(filename, '');
    const work = f.open(filename); migrateClientDb(work, { scope: 'workspace' }); ensureWorkspaceCoreQueueTables(work); ensureWorkspaceAdditionalTables(work); history(work); work.close();
    const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
    const request = { ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() };
    await assert.rejects(migrateLegacyClientMigration(request, { ...f.dependencies, onProgress: value => {
      if (value.stage === 'convert') throw new Error('review-interrupted-after-snapshot');
    } }), /review-interrupted-after-snapshot/u);
    const resumedSource = f.open(filename);
    if (storage === 'wal') resumedSource.pragma('journal_mode=WAL');
    resumedSource.prepare("INSERT INTO threads(id,workspace_id,engine,title,created_at,updated_at) VALUES('after-snapshot','old-client:one','codex','中断后新增历史',3,4)").run();
    if (storage === 'main') resumedSource.close();
    const before = sourceSnapshot(directory).filter(file => file.file.startsWith('workspace.db'));
    await assert.rejects(migrateLegacyClientMigration(request, f.dependencies), { code: 'TARGET_CONFLICT' });
    assert.deepEqual(sourceSnapshot(directory).filter(file => file.file.startsWith('workspace.db')), before);
    const retained = storage === 'wal' ? resumedSource : f.open(filename);
    assert.equal((retained.prepare("SELECT title FROM threads WHERE id='after-snapshot'").get() as { title: string }).title, '中断后新增历史');
    assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
    const journal = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-journal.json'), 'utf8'));
    assert.equal(journal.completed, false);
  });
}

for (const persisted of [false, true]) {
  test(`评审修复：启动中的团队协作卡片沿仓储恢复为可操作状态（实例${persisted ? '已保存' : '未保存'}）`, async t => {
    const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); history(f.db);
    const task: ChatWorkflowTask = { id: 'task', workspaceId: 'old-client:one', threadId: 'thread', sourceTurnId: 'turn', initiatorUserId: 'owner',
      version: 1, state: 'starting', title: '中断团队协作', goal: '保留卡片', context: '', acceptanceCriteria: ['人工恢复'], rationale: '',
      workflow: { id: 'workflow', workspaceId: 'old-client:one', name: '团队协作', description: '', family: 'feature-dev', version: 1, nodes: [], edges: [] },
      assetHash: 'asset-hash', proposalId: 'proposal', intakeId: null, instanceId: null,
      acceptedResultVersion: null, acceptedBy: null, acceptedAt: null, rework: null, createdAt: 1, updatedAt: 2 };
    new ChatWorkflowRepo(f.db).create(task);
    f.db.prepare("INSERT INTO chat_workflow_actions(request_id,task_id,actor_user_id,input_hash,state,created_at,updated_at) VALUES('start-task','task','owner','input','processing',1,2)").run();
    if (persisted) {
      f.db.prepare(`INSERT INTO orch_instances(id,workspace_id,workflow_id,workflow_snapshot_json,intake_snapshot_json,status,proposal_id,created_at,updated_at)
        VALUES('instance','old-client:one','workflow',?,?,'running','proposal',1,2)`).run(JSON.stringify(task.workflow), JSON.stringify({ id: 'intake', title: '历史任务', workspaceId: 'old-client:one' }));
      upsertOrchInstanceSummaryProjection(f.db, parseOrchInstanceSummarySourceRow(f.db.prepare("SELECT * FROM orch_instances WHERE id='instance'").get() as Record<string, unknown>));
    }
    const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
    await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
    const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db')), repo = new ChatWorkflowRepo(work);
    const migrated = repo.get('task')!;
    assert.equal(migrated.state, persisted ? 'linked' : 'recommended');
    assert.equal(migrated.instanceId, persisted ? 'instance' : null);
    assert.equal(migrated.workspaceId, `${targetClientId}:one`);
    const row = work.prepare("SELECT state,version FROM chat_workflow_tasks WHERE id='task'").get() as { state: string; version: number };
    assert.equal(row.state, migrated.state); assert.equal(row.version, migrated.version);
    assert.equal((work.prepare("SELECT state FROM chat_workflow_actions WHERE request_id='start-task'").get() as { state: string }).state, persisted ? 'completed' : 'interrupted');
    if (persisted) assert.equal((work.prepare("SELECT status FROM orch_instances WHERE id='instance'").get() as { status: string }).status, 'paused');
    assert.deepEqual(repo.recoverStarts(), []);
    assert.equal(f.db.prepare("SELECT state FROM chat_workflow_tasks WHERE id='task'").get()?.state, 'starting');
  });
}

for (const mode of ['relative', 'absolute', 'staging', 'hash', 'traversal', 'link', 'superseded', 'superseded-current-invalid',
  'same-time-reordered', 'same-time-conflict'] as const) {
  test(`评审修复：产物沿工作区真实路径校验且保留原路径语义（${mode}）`, async t => {
    const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); orchestrationHistory(f.db);
    const outside = path.join(f.root, 'outside'), documents = path.join(f.workspacePath, 'codeflow-docs');
    fs.mkdirSync(outside); fs.mkdirSync(documents);
    const content = Buffer.from('团队协作交付内容'), filename = path.join(documents, 'result.md');
    fs.writeFileSync(filename, mode === 'hash' ? 'changed' : content);
    fs.writeFileSync(path.join(outside, 'result.md'), content);
    if (mode === 'link') fs.symlinkSync(outside, path.join(f.workspacePath, 'linked'), 'junction');
    const file = mode === 'absolute' ? filename : mode === 'traversal' ? '../outside/result.md' : mode === 'link' ? 'linked/result.md' : 'codeflow-docs/result.md';
    const artifact = new OrchArtifactRepo(f.db).create({ instanceId: 'instance' as OrchestrationId, nodeId: 'node', kind: 'document', version: 1,
      title: '历史产物', status: 'approved', contentJson: '{}', workspaceStatus: 'published' });
    const repo = new OrchArtifactFileRepo(f.db);
    repo.replaceForArtifact(artifact.id, [{ relPath: 'result.md', stagingPath: mode === 'staging' ? file : null,
      publishedPath: mode === 'staging' ? null : file, status: mode === 'staging' ? 'staging' : 'published', contentHash: crypto.createHash('sha256').update(content).digest('hex'), sizeBytes: content.length }]);
    const sameTime = mode === 'same-time-reordered' || mode === 'same-time-conflict';
    const revision = mode === 'superseded' || mode === 'superseded-current-invalid' || sameTime
      ? new OrchArtifactRepo(f.db).create({ instanceId: 'instance' as OrchestrationId,
        nodeId: mode === 'same-time-conflict' ? 'other-node' : 'node', kind: 'document', version: 2,
        title: '当前产物', status: 'approved', contentJson: '{}', workspaceStatus: 'published' })
      : null;
    const currentContent = Buffer.from('后续版本');
    if (revision) {
      repo.replaceForArtifact(revision.id, [{ relPath: 'result.md', stagingPath: null, publishedPath: filename, status: 'published',
        contentHash: crypto.createHash('sha256').update(currentContent).digest('hex'), sizeBytes: currentContent.length }]);
      if (mode !== 'superseded-current-invalid') fs.writeFileSync(filename, currentContent);
      if (sameTime) {
        f.db.exec('UPDATE orch_artifact_files SET created_at = 1000');
        f.db.prepare('UPDATE orch_artifact_files SET rowid = 100, updated_at = 2000 WHERE artifact_id = ?').run(artifact.id);
      }
    }
    const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
    const migration = migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
    if (mode === 'same-time-conflict') {
      await assert.rejects(migration, { code: 'SOURCE_ARTIFACT_INVALID', context: {
        phase: 'artifacts', workspaceId: `${targetClientId}:one`, table: 'orch_artifact_files',
        recordId: repo.listByArtifact(artifact.id)[0]!.id,
        expectedSize: content.length, actualSize: currentContent.length, reason: 'ambiguous_current_version',
      } });
      assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
    } else if (mode === 'hash' || mode === 'traversal' || mode === 'link' || mode === 'superseded-current-invalid') {
      await assert.rejects(migration, { code: mode === 'traversal' || mode === 'link' ? 'FILE_TRANSFER_PATH_INVALID' : 'SOURCE_ARTIFACT_INVALID' });
      assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
    } else {
      assert.equal((await migration).completed, true);
      const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
      const migrated = new OrchArtifactFileRepo(work).listByArtifact(artifact.id)[0]!;
      assert.equal(mode === 'staging' ? migrated.stagingPath : migrated.publishedPath, file);
      assert.equal(migrated.contentHash, repo.listByArtifact(artifact.id)[0]!.contentHash);
      if (revision) assert.deepEqual(new OrchArtifactFileRepo(work).listByArtifact(revision.id), repo.listByArtifact(revision.id));
      assert.deepEqual(fs.readFileSync(filename), revision ? currentContent : content);
    }
  });
}

test('损坏附件失败，不发布半套数据', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); const attachment = history(f.db);
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  f.db.prepare("UPDATE file_blobs SET data=X'00' WHERE blob_id=?").run(attachment.blobId);
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies), { code: 'SOURCE_BLOB_INVALID' });
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
});

test('旧图片Data URL按解码后二进制大小迁移，草稿和待发送附件均保留原内容', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); history(f.db);
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const dataUrl = Buffer.from(`data:image/png;base64,${image.toString('base64')}`, 'utf8');
  const blobId = crypto.createHash('sha256').update(dataUrl).digest('hex');
  f.db.prepare("INSERT INTO file_blobs VALUES(?,?,'utf8',?,1)").run(blobId, dataUrl.length, dataUrl);
  f.db.prepare("INSERT INTO thread_draft_attachments(thread_id,attachment_id,kind,order_index,name,size,blob_id) VALUES('thread','draft-image','image',1,'image.png',?,?)")
    .run(image.length, blobId);
  f.db.prepare("INSERT INTO thread_message_queue_attachments(id,queue_item_id,kind,order_index,name,display_name,mime,size,blob_id) VALUES('queued-image','queue','image',0,'image.png',NULL,'image/png',?,?)")
    .run(image.length, blobId);

  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const result = await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  assert.equal(result.completed, true);
  const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  const draft = work.prepare("SELECT a.size,b.byte_len,b.encoding,b.data FROM thread_draft_attachments a JOIN file_blobs b ON b.blob_id=a.blob_id WHERE a.attachment_id='draft-image'").get() as
    { size: number; byte_len: number; encoding: string; data: Buffer };
  const queued = work.prepare("SELECT a.size,b.byte_len,b.encoding,b.data FROM thread_message_queue_attachments a JOIN file_blobs b ON b.blob_id=a.blob_id WHERE a.id='queued-image'").get() as
    { size: number; byte_len: number; encoding: string; data: Buffer };
  for (const attachment of [draft, queued]) {
    assert.equal(attachment.size, image.length);
    assert.equal(attachment.byte_len, dataUrl.length);
    assert.equal(attachment.encoding, 'utf8');
    assert.deepEqual(attachment.data, dataUrl);
  }
});

for (const defect of ['invalid-base64', 'wrong-size', 'invalid-encoding'] as const) {
  test(`旧图片Data URL仍拒绝损坏附件：${defect}`, async t => {
    const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); history(f.db);
    const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const dataUrl = Buffer.from(defect === 'invalid-base64' ? 'data:image/png;base64,!' : `data:image/png;base64,${image.toString('base64')}`, 'utf8');
    const blobId = crypto.createHash('sha256').update(dataUrl).digest('hex');
    const encoding = defect === 'invalid-encoding' ? 'utf16' : 'utf8';
    f.db.prepare('INSERT INTO file_blobs VALUES(?,?,?,?,1)').run(blobId, dataUrl.length, encoding, dataUrl);
    const size = defect === 'wrong-size' ? dataUrl.length : image.length;
    f.db.prepare("INSERT INTO thread_draft_attachments(thread_id,attachment_id,kind,order_index,name,size,blob_id) VALUES('thread','broken-image','image',1,'image.png',?,?)")
      .run(size, blobId);
    const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
    await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies),
      (error: any) => error.code === 'SOURCE_BLOB_INVALID' && error.context?.table === 'thread_draft_attachments');
    assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
  });
}

test('未知表、高版本与metadata缺失必须保留原数据并显式失败', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  f.db.exec('CREATE TABLE unknown_business(id TEXT);');
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'SOURCE_TABLE_UNSUPPORTED' });
  f.db.exec('DROP TABLE unknown_business; PRAGMA user_version=999');
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'SOURCE_SCHEMA_UNSUPPORTED' });
  f.db.exec('PRAGMA user_version=102'); fs.unlinkSync(`${f.dbPath}.meta.json`);
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'SOURCE_META_UNSUPPORTED' });
  assert.deepEqual(fs.readdirSync(f.dataDir), []);
});

test('当前来源无法认证时不猜其他账号，活跃未知owner不会被停止', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  await assert.rejects(discoverLegacyClientMigration(f.input, { ...f.dependencies, resolveNamespace: async () => { throw Object.assign(new Error('offline'), { code: 'SOURCE_ACCOUNT_UNRESOLVED' }); } }), { code: 'SOURCE_ACCOUNT_UNRESOLVED' });
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  fs.writeFileSync(buildClientProcessLockPath(f.dbPath), JSON.stringify({ pid: process.pid, token: 'unverified', clientId, dbPath: f.dbPath, startedAt: Date.now() }));
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: result.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies), { code: 'SOURCE_OWNER_UNVERIFIED' });
  assert.equal(process.kill(process.pid, 0), true);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
});

test('迁移回收 PID 已被复用的来源锁及陈旧 daemon 状态', { skip: !['win32', 'darwin'].includes(process.platform) }, async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const startedAt = Math.floor(performance.timeOrigin) - 60_000;
  const lockPath = buildClientProcessLockPath(f.dbPath);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'stale', clientId, dbPath: f.dbPath, startedAt }));
  fs.writeFileSync(path.join(f.sourceDir, 'client-daemon.json'), JSON.stringify({
    schemaVersion: 2, pid: process.pid, supervisorPid: process.pid, clientPid: null,
    startedAt: new Date(startedAt).toISOString(), clientStartedAt: null,
  }));
  const result = await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  assert.equal(result.completed, true);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(process.kill(process.pid, 0), true);
});

test('本机定时配置、runtime及历史随工作区迁入并禁用，应用副本不残留', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  f.db.prepare(`INSERT INTO scheduled_task_configs(id,source,client_id,device_id,workspace_scope_type,workspace_scope_id,name,task_type,cron_expr,timezone,enabled,payload_json,concurrency_policy,missed_policy,timeout_ms,revision,created_at,updated_at)
    VALUES('task','local','old-client','runtime_old','local_workspace','old-client:one','定时任务','script','* * * * *','UTC',1,'{}','skip_if_running','skip_missed',1000,1,1,1)`).run();
  f.db.prepare(`INSERT INTO scheduled_task_runtime_states(task_id,client_id,device_id,last_scheduled_at,updated_at)
    VALUES('__local_scheduled_task__:task','old-client','runtime_old',123,1)`).run();
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  await migrateLegacyClientMigration({ ...f.input, candidateId: result.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  const app = f.open(path.join(f.dataDir, 'codeflowai.db')), work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  assert.deepEqual(work.prepare('SELECT enabled,client_id,device_id,workspace_scope_id FROM scheduled_task_configs').get(),
    { enabled: 0, client_id: targetClientId, device_id: targetDeviceId, workspace_scope_id: `${targetClientId}:one` });
  assert.deepEqual(work.prepare('SELECT client_id,device_id,last_scheduled_at FROM scheduled_task_runtime_states').get(),
    { client_id: targetClientId, device_id: targetDeviceId, last_scheduled_at: 123 });
  assert.equal(app.prepare("SELECT 1 FROM scheduled_task_runtime_states WHERE task_id='__local_scheduled_task__:task'").get(), undefined);
});

test('定时任务副本冲突仅跳过冲突记录，其他配置和独立运行历史继续迁移', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const insertTask = f.db.prepare(`INSERT INTO scheduled_task_configs(id,source,client_id,device_id,workspace_scope_type,workspace_scope_id,name,task_type,cron_expr,timezone,enabled,payload_json,concurrency_policy,missed_policy,timeout_ms,revision,created_at,updated_at)
    VALUES(?, 'local', 'old-client', 'runtime_old', 'local_workspace', 'old-client:one', ?, 'script', '* * * * *', 'UTC', 1, '{}', 'skip_if_running', 'skip_missed', 1000, 1, 1, 1)`);
  insertTask.run('duplicate-task', '应用配置');
  insertTask.run('good-task', '独立配置');
  f.db.prepare(`INSERT INTO scheduled_task_runtime_states(task_id,client_id,device_id,last_scheduled_at,updated_at)
    VALUES('__local_scheduled_task__:good-task','old-client','runtime_old',77,1)`).run();
  f.db.prepare(`INSERT INTO scheduled_task_runs(id,task_id,client_id,device_id,workspace_id,scheduled_at,status,trigger_source,attempt,created_at,source,config_revision,task_name_snapshot)
    VALUES('good-run','deleted-task','old-client','runtime_old','old-client:one',1,'failed','schedule',1,1,'local',1,'已删除任务历史')`).run();

  fs.mkdirSync(path.join(f.workspacePath, '.codeflow'));
  fs.writeFileSync(path.join(f.workspacePath, '.codeflow', 'workspace.db'), Buffer.alloc(0));
  const sourceWorkspace = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  migrateClientDb(sourceWorkspace, { scope: 'workspace' });
  ensureWorkspaceCoreQueueTables(sourceWorkspace); ensureWorkspaceAdditionalTables(sourceWorkspace);
  sourceWorkspace.prepare(`INSERT INTO scheduled_task_configs(id,source,client_id,device_id,workspace_scope_type,workspace_scope_id,name,task_type,cron_expr,timezone,enabled,payload_json,concurrency_policy,missed_policy,timeout_ms,revision,created_at,updated_at)
    VALUES(?, 'local', 'old-client', 'runtime_old', 'local_workspace', 'old-client:one', ?, 'script', '* * * * *', 'UTC', 1, '{}', 'skip_if_running', 'skip_missed', 1000, 1, 1, 1)`)
    .run('duplicate-task', '工作区副本');
  sourceWorkspace.close();

  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  const migrationId = crypto.randomUUID();
  await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId }, f.dependencies);

  const work = f.open(path.join(f.workspacePath, '.codeflow', 'workspace.db'));
  assert.deepEqual(work.prepare('SELECT id,name,enabled FROM scheduled_task_configs ORDER BY id').all(), [
    { id: 'duplicate-task', name: '应用配置', enabled: 0 },
    { id: 'good-task', name: '独立配置', enabled: 0 },
  ]);
  assert.deepEqual(work.prepare('SELECT id,task_id,task_name_snapshot,status FROM scheduled_task_runs').get(),
    { id: 'good-run', task_id: 'deleted-task', task_name_snapshot: '已删除任务历史', status: 'failed' });
  assert.deepEqual(work.prepare('SELECT task_id,last_scheduled_at FROM scheduled_task_runtime_states ORDER BY task_id').all(), [
    { task_id: '__local_scheduled_task__:good-task', last_scheduled_at: 77 },
  ]);
  const skipFile = path.join(f.dataDir, 'legacy-client-migration', migrationId, 'migration-skipped-records.json');
  const skipped = JSON.parse(fs.readFileSync(skipFile, 'utf8'));
  assert.deepEqual(skipped.skipped.map((row: Record<string, string>) => [row.table, row.recordId, row.reason, row.rootCauseCode]), [
    ['scheduled_task_configs', 'duplicate-task', 'constraint', 'SQLITE_CONSTRAINT_IGNORED'],
  ]);
  const { clearLegacyMigrationCredentials } = await service();
  clearLegacyMigrationCredentials(f.input);
  assert.deepEqual(JSON.parse(fs.readFileSync(skipFile, 'utf8')), skipped);
});

test('多工作区的序号空间冲突和结构化悬空引用阻止发布', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service(); history(f.db);
  f.db.prepare("UPDATE thread_drafts SET path_references_json=?").run(JSON.stringify([{ workspaceId: 'old-client:missing', path: 'note.txt' }]));
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: result.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies), { code: 'SOURCE_REFERENCE_INVALID' });
});

test('发布完成前关闭后仍沿原编号恢复，篡改journal路径不能重命名任意文件', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const result = await discoverLegacyClientMigration(f.input, f.dependencies), migrationId = crypto.randomUUID();
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: result.candidateId!, migrationId }, { ...f.dependencies,
    afterPublish: () => { throw new Error('interrupt'); } }), /interrupt/);
  const journalPath = path.join(f.dataDir, 'legacy-client-migration-journal.json'), journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  journal.files[1].staged = path.join(f.sourceDir, 'config.json'); fs.writeFileSync(journalPath, JSON.stringify(journal));
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'MIGRATION_JOURNAL_INVALID' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.sourceDir, 'config.json'), 'utf8')).apiKey, apiKey);
});

test('完成后新增本地历史不会再次导入或被原始hash阻断，旧账号凭据缺失单独失败', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  await migrateLegacyClientMigration({ ...f.input, candidateId: result.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  const app = f.open(path.join(f.dataDir, 'codeflowai.db'));
  app.prepare("UPDATE workspaces SET title='迁移后新标题'").run();
  fs.unlinkSync(path.join(f.sourceDir, 'config.json'));
  const completed = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.equal(completed.completed, true); assert.equal(completed.accountSource, undefined);
  assert.equal((app.prepare('SELECT title FROM workspaces').get() as { title: string }).title, '迁移后新标题');
  app.prepare('DELETE FROM workspaces').run();
  fs.renameSync(f.workspacePath, `${f.workspacePath}-moved`);
  assert.equal((await discoverLegacyClientMigration(f.input, f.dependencies)).completed, true);
});

test('最终复核：完成库的已知低版本留给正常Client升级，过高或未知版本仍拒绝', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  await migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies);
  const app = f.open(path.join(f.dataDir, 'codeflowai.db'));
  app.exec('DROP TABLE local_model_context_preferences; DROP TABLE local_quick_phrase_collection; DROP TABLE local_quick_phrases; PRAGMA user_version=101');
  assert.equal((await discoverLegacyClientMigration(f.input, f.dependencies)).completed, true);
  assert.equal(app.pragma('user_version', { simple: true }), 101, '发现不得代替正常Client执行升级');
  migrateClientDb(app);
  assert.equal(app.pragma('user_version', { simple: true }), CLIENT_DB_SCHEMA_VERSION);
  for (const version of [82, CLIENT_DB_SCHEMA_VERSION + 1]) {
    app.pragma(`user_version=${version}`);
    await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'TARGET_SCHEMA_UNSUPPORTED' });
  }
});

test('稍后生成的空默认桌面库可以归档接管，包含历史时仍拒绝', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  fs.writeFileSync(path.join(f.dataDir, 'codeflowai.db'), '');
  const target = f.open(path.join(f.dataDir, 'codeflowai.db')); migrateClientDb(target);
  target.prepare("INSERT INTO meta(key,value) VALUES('client_id',?)").run(targetClientId);
  target.prepare("INSERT INTO workspaces(id,title,path,is_deleted,created_at,updated_at) VALUES(?,'默认工作区',?,0,1,1)")
    .run(`${targetClientId}:default`, path.join(f.dataDir, 'workspace')); target.close();
  fs.writeFileSync(path.join(f.dataDir, 'config.json'), JSON.stringify({ clientId: targetClientId, apiKey: '', serverWs: 'ws://localhost:39280/ws/client' }));
  fs.writeFileSync(path.join(f.dataDir, 'codeflowai.db.meta.json'), JSON.stringify({ schemaVersion: 3, storageMode: 'plain_sqlite', ownership: 'local_os_user', initializationState: 'ready' }));
  const result = await discoverLegacyClientMigration(f.input, f.dependencies), migrationId = crypto.randomUUID();
  await migrateLegacyClientMigration({ ...f.input, candidateId: result.candidateId!, migrationId }, f.dependencies);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'legacy-client-migration', migrationId, 'original-empty-application.db')), true);
  assert.equal((f.open(path.join(f.dataDir, 'codeflowai.db')).prepare('SELECT title FROM workspaces').get() as { title: string }).title, '中文项目');
});

test('目标已被正常使用时发现阶段判定不适用，写标记且不覆盖目标', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  usedTarget(f, useEngine);
  const target = path.join(f.dataDir, 'codeflowai.db'), before = fs.readFileSync(target);
  let calls = 0;
  const result = await discoverLegacyClientMigration(f.input,
    { homeDir: f.homeDir, resolveNamespace: async () => { calls++; return namespace; } });
  assert.equal(result.candidateId, null); assert.equal(result.workspaceCount, 0);
  assert.deepEqual(result.targetInUse, { reason: 'business_data', table: 'engine_keys' });
  assert.equal(calls, 0, '目标已使用时不得联网探测旧来源');
  assert.deepEqual(fs.readFileSync(target), before);
  const marker = JSON.parse(fs.readFileSync(targetInUseMarker(f), 'utf8'));
  assert.equal(marker.schemaVersion, 1); assert.equal(marker.targetClientId, targetClientId);
  assert.equal(marker.reason, 'business_data'); assert.equal(marker.table, 'engine_keys');
  assert.ok(!fs.readFileSync(targetInUseMarker(f), 'utf8').includes(apiKey));
});

for (const initialized of [false, true]) test(`默认工作区空分库可迁移，有业务数据后判定目标已使用（应用库${initialized ? '存在' : '缺失'}）`, async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  if (initialized) usedTarget(f);
  const filename = path.join(f.dataDir, 'workspace', '.codeflowai', 'workspace.db');
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, '');
  const workspace = f.open(filename);
  migrateClientDb(workspace, { scope: 'workspace' });
  workspace.close();
  assert.ok((await discoverLegacyClientMigration(f.input, f.dependencies)).candidateId);
  const usedWorkspace = f.open(filename);
  usedWorkspace.prepare("INSERT INTO workspace_prefs VALUES (?,'codex','general',1,12000,NULL)").run(`${targetClientId}:default`);
  usedWorkspace.close();
  const before = fs.readFileSync(filename);
  const dependencies = { ...f.dependencies, resolveNamespace: async () => assert.fail('目标已使用时不得探测旧来源') };
  const result = await discoverLegacyClientMigration(f.input, dependencies);
  assert.equal(result.candidateId, null);
  assert.deepEqual(result.targetInUse, { reason: 'workspace_database' });
  assert.deepEqual(await discoverLegacyClientMigration(f.input, dependencies), { candidateId: null, workspaceCount: 0 });
  assert.deepEqual(fs.readFileSync(filename), before);
});

test('默认工作区分库损坏时显式冲突，配置已登录时优先判定不适用', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  const filename = path.join(f.dataDir, 'workspace', '.codeflowai', 'workspace.db');
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, '');
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), (error: any) =>
    error?.code === 'TARGET_CONFLICT' && error?.context?.reason === 'workspace_database_unreadable');
  fs.writeFileSync(path.join(f.dataDir, 'config.json'), JSON.stringify({ clientId: targetClientId, apiKey: 'fixture-secret',
    serverWs: 'ws://localhost:39280/ws/client' }));
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.deepEqual(result.targetInUse, { reason: 'config_api_key' });
});

test('默认工作区仅含系统内置资产时仍允许迁移', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  usedTarget(f);
  const filename = path.join(f.dataDir, 'workspace', '.codeflowai', 'workspace.db');
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, '');
  const workspace = f.open(filename);
  migrateClientDb(workspace, { scope: 'workspace' });
  ensureWorkspaceCoreQueueTables(workspace);
  ensureWorkspaceAdditionalTables(workspace);
  workspace.prepare("INSERT INTO orch_roles(id,workspace_id,name,definition_json,kind,created_at,updated_at) VALUES('bundle-role-fixture',?,'内置','{}','builtin',1,1)")
    .run(`${targetClientId}:default`);
  workspace.close();
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.ok(result.candidateId);
});

test('不适用标记命中后不再扫描旧数据，也不重复返回提示', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  usedTarget(f, useEngine);
  let calls = 0;
  const dependencies = { homeDir: f.homeDir, resolveNamespace: async () => { calls++; return namespace; } };
  const first = await discoverLegacyClientMigration(f.input, dependencies);
  assert.equal(first.targetInUse?.reason, 'business_data'); assert.equal(calls, 0);
  const second = await discoverLegacyClientMigration(f.input, dependencies);
  assert.equal(second.candidateId, null); assert.equal(second.workspaceCount, 0);
  assert.equal(second.targetInUse, undefined); assert.equal(calls, 0);
});

test('不适用标记损坏时重新判定并覆盖，不阻断迁移判定', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  usedTarget(f, useEngine);
  fs.mkdirSync(path.dirname(targetInUseMarker(f)), { recursive: true });
  fs.writeFileSync(targetInUseMarker(f), '{broken');
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.deepEqual(result.targetInUse, { reason: 'business_data', table: 'engine_keys' });
  assert.equal(JSON.parse(fs.readFileSync(targetInUseMarker(f), 'utf8')).schemaVersion, 1);
});

test('新桌面已有业务数据但目标版本不一致时直接跳过迁移', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  usedTarget(f, useEngine);
  const target = f.open(path.join(f.dataDir, 'codeflowai.db'));
  target.pragma('user_version = 82'); target.close();
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.equal(result.candidateId, null); assert.equal(result.workspaceCount, 0);
  assert.deepEqual(result.targetInUse, { reason: 'business_data', table: 'engine_keys' });
  assert.equal(JSON.parse(fs.readFileSync(targetInUseMarker(f), 'utf8')).reason, 'business_data');
  assert.deepEqual(await discoverLegacyClientMigration(f.input, f.dependencies), { candidateId: null, workspaceCount: 0 });
});

test('目标库损坏或身份不符仍显式失败且不写不适用标记', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  fs.writeFileSync(path.join(f.dataDir, 'codeflowai.db'), 'not a sqlite database');
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'TARGET_CONFLICT' });
  assert.equal(fs.existsSync(targetInUseMarker(f)), false);
});

test('新桌面目标库结构缺表时不得按空库覆盖', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  usedTarget(f, db => db.exec('DROP TABLE raw_engine_events'));
  const target = path.join(f.dataDir, 'codeflowai.db'), before = fs.readFileSync(target);
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'TARGET_CONFLICT' });
  assert.deepEqual(fs.readFileSync(target), before);
  assert.equal(fs.existsSync(targetInUseMarker(f)), false);
});

test('仅修改常用词集合版本时也判定目标已使用', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  usedTarget(f, db => db.prepare('UPDATE local_quick_phrase_collection SET revision=1 WHERE id=1').run());
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.deepEqual(result.targetInUse, { reason: 'business_data', table: 'local_quick_phrase_collection' });
});

test('config已登录但目标库尚未生成时同样判定不适用', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  fs.writeFileSync(path.join(f.dataDir, 'config.json'), JSON.stringify({ clientId: targetClientId, apiKey: 'fixture-secret', serverWs: 'ws://localhost:39280/ws/client' }));
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.deepEqual(result.targetInUse, { reason: 'config_api_key' });
  assert.ok(!fs.readFileSync(targetInUseMarker(f), 'utf8').includes('fixture-secret'));
  const repeated = await discoverLegacyClientMigration(f.input, f.dependencies);
  assert.equal(repeated.targetInUse, undefined);
});

test('发现目标已被使用后的新迁移显式失败，不写journal也不覆盖目标', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  usedTarget(f, useEngine);
  const target = path.join(f.dataDir, 'codeflowai.db'), before = fs.readFileSync(target);
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies),
    { code: 'TARGET_IN_USE' });
  assert.deepEqual(fs.readFileSync(target), before);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'legacy-client-migration-journal.json')), false);
  assert.equal(fs.existsSync(targetInUseMarker(f)), true, '竞态失败也要留下不适用标记');
});

test('目标已使用但旧来源不可达时仍判定不适用，不再被来源错误阻塞', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  usedTarget(f, useEngine);
  let calls = 0;
  const result = await discoverLegacyClientMigration(f.input, { homeDir: f.homeDir,
    resolveNamespace: async () => { calls++; throw Object.assign(new Error('offline'), { code: 'SOURCE_ACCOUNT_UNRESOLVED' }); } });
  assert.deepEqual(result.targetInUse, { reason: 'business_data', table: 'engine_keys' });
  assert.equal(calls, 0);
});

test('不适用标记命中后目标损坏仍显式失败', async t => {
  const f = fixture(t), { discoverLegacyClientMigration } = await service();
  usedTarget(f, useEngine);
  await discoverLegacyClientMigration(f.input, f.dependencies);
  fs.writeFileSync(path.join(f.dataDir, 'codeflowai.db'), 'not a sqlite database');
  await assert.rejects(discoverLegacyClientMigration(f.input, f.dependencies), { code: 'TARGET_CONFLICT' });
});

test('rename已完成但journal提交未完成时，通过目标摘要恢复原任务', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const result = await discoverLegacyClientMigration(f.input, f.dependencies), migrationId = crypto.randomUUID();
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: result.candidateId!, migrationId }, { ...f.dependencies,
    afterPublish: () => { throw new Error('interrupt'); } }), /interrupt/);
  const journalPath = path.join(f.dataDir, 'legacy-client-migration-journal.json'), journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  journal.files[0].published = false; fs.writeFileSync(journalPath, JSON.stringify(journal));
  const resumed = await migrateLegacyClientMigration({ ...f.input, candidateId: result.candidateId!, migrationId }, f.dependencies);
  assert.equal(resumed.completed, true);
});

test('真实Worker发送加密排除结果后退出0，非法请求返回失败且不泄漏Key', async t => {
  const f = fixture(t); f.db.close(); fs.writeFileSync(f.dbPath, 'encrypted');
  fs.writeFileSync(`${f.dbPath}.meta.json`, JSON.stringify({ encryptionMode: 'server_managed_sqlcipher', cipher: 'sqlcipher', dbId: crypto.randomUUID(), keyVersion: 1 }));
  const entry = fileURLToPath(new URL('../src/legacy-migration/legacyClientMigrationWorker.ts', import.meta.url));
  /** 真正 fork 同一入口，断言 IPC 结果只有在正常退出后成立。 */
  const run = (request: unknown) => new Promise<{ code: number | null; messages: any[]; stderr: string }>((resolve, reject) => {
    const child = fork(entry, [], { execArgv: ['--conditions=development', '--import', 'tsx'],
      env: { ...process.env, USERPROFILE: f.homeDir, HOME: f.homeDir }, silent: true });
    const messages: any[] = []; let stderr = '';
    child.stderr!.on('data', chunk => { stderr += chunk; }); child.on('message', value => messages.push(value));
    child.once('error', reject); child.once('close', code => resolve({ code, messages, stderr })); child.send(request);
  });
  const success = await run({ ...f.input, action: 'discover' }); assert.equal(success.code, 0);
  assert.deepEqual(success.messages, [{ type: 'result', result: { candidateId: null, workspaceCount: 0 } }]);
  const failure = await run({ ...f.input, action: 'migrate' }); assert.equal(failure.code, 1);
  assert.equal(failure.messages[0].error.code, 'MIGRATION_REQUEST_INVALID'); assert.ok(!failure.stderr.includes(apiKey));
});

for (const interrupted of [false, true]) test(`真实owner暂缓后启动正常Client，重开和维护沿实际身份：已有journal=${interrupted}`, { timeout: 30_000 }, async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration, deferLegacyClientMigration } = await service();
  const ids: string[] = [];
  /** 复用真实迁移服务，仅隔离旧HOME与namespace认证。 */
  const execute: LegacyMigrationExecutor = async request => {
    ids.push(request.targetClientId);
    if (request.action === 'defer') return deferLegacyClientMigration(request);
    return await (request.action === 'discover' ? discoverLegacyClientMigration : migrateLegacyClientMigration)(request,
      { ...f.dependencies, ...(interrupted ? { onProgress: () => { throw new Error('fixture prepublication interruption'); } } : {}) });
  };
  const identity = { deviceId: targetDeviceId, createdAt: new Date().toISOString(), publicKeyBase64: 'fixture' };
  const options = { dataDir: f.dataDir, workerEntry: 'unused', identity, execute };
  const owner = createLegacyClientMigration(options), preparation = owner.prepare();
  await owner.whenDiscovered();
  assert.equal(owner.snapshot().status, 'available');
  if (interrupted) await assert.rejects(owner.start(owner.snapshot().candidateId!), /fixture prepublication interruption/u);
  await owner.defer(); await preparation;
  fs.writeFileSync(path.join(f.dataDir, 'device-identity.json'), JSON.stringify({ deviceId: targetDeviceId, createdAt: new Date().toISOString() }));
  const defaultWorkspace = path.join(f.dataDir, 'workspace'); fs.mkdirSync(defaultWorkspace);
  const requestId = crypto.randomUUID(), env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CODEFLOWAI_')));
  const child = fork(fileURLToPath(new URL('../src/index.ts', import.meta.url)), ['--foreground'], {
    execArgv: ['--conditions=development', '--import', 'tsx'], silent: true,
    env: { ...env, CODEFLOWAI_SERVER_WS: 'ws://127.0.0.1:1/ws/client', CODEFLOWAI_DESKTOP_REQUEST_ID: requestId, CODEFLOWAI_CLIENT_CONFIG_PATH: path.join(f.dataDir, 'config.json'),
      CODEFLOWAI_CLIENT_DB_PATH: path.join(f.dataDir, 'codeflowai.db'), CODEFLOWAI_CLIENT_LOG_DIR: path.join(f.dataDir, 'logs'),
      CODEFLOWAI_WORKSPACES_JSON: JSON.stringify([{ path: defaultWorkspace, label: '默认工作区' }]),
      CODEFLOWAI_DESKTOP_BUILTIN_ASSET_DIR: fileURLToPath(new URL('../assets/orchestration-builtin', import.meta.url)) },
  });
  let stderr = ''; child.stdout!.resume(); child.stderr!.on('data', chunk => { stderr += chunk; });
  const closed = new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await closed; } });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`READY_TIMEOUT: ${stderr}`)), 15_000);
    child.on('message', (value: any) => { if (value.t === 'desktop.ready') { clearTimeout(timer); resolve(); } });
    void closed.then(code => { clearTimeout(timer); reject(new Error(`READY_EXIT: ${code}: ${stderr}`)); });
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  child.send({ t: 'desktop.shutdown', requestId }); assert.equal(await closed, 0, stderr);
  const normalClientId = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'config.json'), 'utf8')).clientId;
  assert.notEqual(normalClientId, ids[0]);
  await owner.runtimeReady(); await owner.cancelAccount(); await owner.stop();
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, 'legacy-client-migration-account.json'), 'utf8')).migrationId, null);
  const reopened = createLegacyClientMigration(options), next = reopened.prepare();
  await reopened.whenDiscovered();
  if (interrupted) {
    await next; await reopened.runtimeReady(); assert.equal(reopened.snapshot().status, 'ready');
    assert.equal(ids.at(-1), normalClientId);
    runDesktopUninstallCleanup({ schemaVersion: 1, requestId: 'review:deferred-keep', dataDir: f.dataDir, clientId: normalClientId, deviceId: targetDeviceId });
    const nextDeviceId = crypto.randomUUID();
    runDesktopReinstallLocalTasks({ schemaVersion: 1, action: 'reinstall_local_tasks', requestId: 'review:deferred-reinstall',
      dataDir: f.dataDir, clientId: normalClientId, oldDeviceId: targetDeviceId, nextDeviceId });
    assert.equal((await discoverLegacyClientMigration({ dataDir: f.dataDir, targetClientId: normalClientId, targetDeviceId: nextDeviceId }, f.dependencies)).deferred, true);
  } else {
    // 正常 Client 只生成空默认分库时仍允许迁移，用户选择后按实际身份续跑。
    assert.equal(reopened.snapshot().status, 'available');
    await reopened.start(reopened.snapshot().candidateId!); await next;
    assert.deepEqual(ids.slice(1), [normalClientId, normalClientId]);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, 'config.json'), 'utf8')).clientId, normalClientId);
  await reopened.stop();
});

test('分库全局事件序号冲突会失败而不是发布两个互相重叠的事件空间', async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  const second = path.join(f.root, 'second'); fs.mkdirSync(second);
  f.db.prepare("INSERT INTO workspaces(id,title,path,is_deleted,created_at,updated_at) VALUES('old-client:two','第二项目',?,0,1,2)").run(second);
  for (const [root, id] of [[f.workspacePath, 'old-client:one'], [second, 'old-client:two']]) {
    const directory = path.join(root!, '.codeflow'); fs.mkdirSync(directory); const filename = path.join(directory, 'workspace.db'); fs.writeFileSync(filename, '');
    const db = f.open(filename); migrateClientDb(db, { scope: 'workspace' }); ensureWorkspaceCoreQueueTables(db); ensureWorkspaceAdditionalTables(db); history(db, id); db.close();
  }
  const result = await discoverLegacyClientMigration(f.input, f.dependencies);
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: result.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies), { code: 'SOURCE_EVENT_SEQUENCE_CONFLICT' });
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
});

for (const collision of ['workspace-db', 'retained-raw'] as const) test(`缺目录的已删除工作区保留事件仍参加全局序号查重（${collision}）`, async t => {
  const f = fixture(t), { discoverLegacyClientMigration, migrateLegacyClientMigration } = await service();
  f.db.prepare("INSERT INTO workspaces(id,title,path,is_deleted,created_at,updated_at) VALUES('old-client:removed','已删除项目',?,1,1,2)")
    .run(path.join(f.root, 'removed-project'));
  history(f.db, 'old-client:removed');
  if (collision === 'workspace-db') {
    const directory = path.join(f.workspacePath, '.codeflow'); fs.mkdirSync(directory);
    const filename = path.join(directory, 'workspace.db'); fs.writeFileSync(filename, '');
    const work = f.open(filename);
    migrateClientDb(work, { scope: 'workspace' }); ensureWorkspaceCoreQueueTables(work); ensureWorkspaceAdditionalTables(work);
    history(work); work.close();
  } else {
    f.db.exec("UPDATE raw_engine_events SET seq=700,event_json=json_set(event_json,'$.seq',700) WHERE seq=701");
  }
  const candidate = await discoverLegacyClientMigration(f.input, f.dependencies);
  await assert.rejects(migrateLegacyClientMigration({ ...f.input, candidateId: candidate.candidateId!, migrationId: crypto.randomUUID() }, f.dependencies),
    { code: 'SOURCE_EVENT_SEQUENCE_CONFLICT' });
  assert.equal(fs.existsSync(path.join(f.dataDir, 'codeflowai.db')), false);
});

test('完成态启动跳过发现，旧scope团队协作会阻断相关会话读取', { timeout: 40_000 }, async t => {
  const f = fixture(t, initializeLegacy83); history(f.db);
  fs.writeFileSync(path.join(f.sourceDir, 'codeflowai.db'), 'unowned default fixture');
  const legacyScope = { scopeType: 'local_workspace', scopeId: `${clientId}:one` };
  f.db.prepare(`INSERT INTO orch_instances(id,workspace_id,workflow_id,workflow_snapshot_json,intake_snapshot_json,runtime_config_json,status,created_at,updated_at)
    VALUES('instance',?,'workflow',?,?,?,'completed',1,2)`)
    .run(legacyScope.scopeId, JSON.stringify({ id: 'workflow', nodes: [], edges: [] }),
      JSON.stringify({ id: 'intake', title: '历史任务', workspaceId: legacyScope.scopeId, workspaceScope: legacyScope }),
      JSON.stringify({ executionProfileScope: legacyScope }));
  upsertOrchInstanceSummaryProjection(f.db, parseOrchInstanceSummarySourceRow(f.db.prepare("SELECT * FROM orch_instances WHERE id='instance'").get()));
  const workerEntry = fileURLToPath(new URL('../dist/legacyClientMigrationWorker.cjs', import.meta.url));
  assert.equal(fs.existsSync(workerEntry), true, `Worker缺失：${workerEntry}；测试模块：${import.meta.url}；先运行 node scripts/build-bundle.mjs`);
  const requests: string[] = [], children = new Map<ChildProcess, Promise<number | null>>();
  const server = createServer((request, response) => {
    requests.push(request.url!); request.resume();
    if (request.method !== 'POST' || request.url !== '/api/client-db/startup-context?legacyMigration=1' || request.headers.authorization !== `Bearer ${apiKey}`) {
      response.writeHead(403).end(); return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true,
      accountNamespace: 'acct_newproduction', legacyAccountNamespace: namespace }));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as { port: number }).port;
  fs.writeFileSync(path.join(f.sourceDir, 'config.json'), JSON.stringify({ apiKey, serverWs: `ws://127.0.0.1:${port}/ws/client`, clientId }));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CODEFLOWAI_'))), HOME: f.homeDir, USERPROFILE: f.homeDir };
  let migrateCount = 0, migratedClientId = '';
  /** IPC或关闭未收口时明确超时，finally仍可停止本例子进程。 */
  const bounded = <T>(pending: Promise<T>, code: string): Promise<T> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(code)), 12_000);
    void pending.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
  /** 适配器仅隔离 HOME 和收取真实 IPC，结果必须等 Worker close=0。 */
  const execute: LegacyMigrationExecutor = async (request, progress) => {
    if (request.action === 'migrate') { migrateCount++; migratedClientId = request.targetClientId; }
    const child = fork(workerEntry, [], { silent: true, execArgv: [], env });
    const closed = new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject); }); children.set(child, closed);
    let result: LegacyMigrationResult | undefined, failure: Error | undefined, stderr = '';
    child.stdout!.resume(); child.stderr!.on('data', chunk => { stderr += chunk; });
    child.on('message', (message: any) => {
      if (message.type === 'progress') progress(message.progress);
      else if (message.type === 'result') result = message.result;
      else if (message.type === 'error') failure = Object.assign(new Error(message.error.message), { code: message.error.code });
      else { failure = new Error('UNEXPECTED_WORKER_MESSAGE'); child.kill(); }
    });
    child.send(request, error => { if (error) { failure = error; child.kill(); } });
    const code = await bounded(closed, 'WORKER_CLOSE_TIMEOUT'); children.delete(child);
    if (failure) throw failure;
    assert.equal(code, 0, stderr); assert.ok(result); return result;
  };
  const identity = { deviceId: targetDeviceId, createdAt: new Date().toISOString(), publicKeyBase64: 'test-public-key' };
  let accountChecks = 0;
  const restoreAccount = async (source: { sourceClientId: string }): Promise<never> => {
    assert.equal(source.sourceClientId, clientId);
    accountChecks++;
    throw Object.assign(new Error('TEST_ACCOUNT_OFFLINE'), { code: 'TEST_ACCOUNT_OFFLINE' });
  };
  try {
    const owner = createLegacyClientMigration({ dataDir: f.dataDir, workerEntry, identity, execute, restoreAccount });
    const preparation = owner.prepare(); await owner.whenDiscovered();
    assert.equal(owner.snapshot().status, 'available'); await owner.start(owner.snapshot().candidateId!); await preparation;
    assert.equal(migrateCount, 1);
    fs.writeFileSync(path.join(f.dataDir, 'device-identity.json'), JSON.stringify(identity));
    for (let opening = 0; opening < 2; opening++) {
      const requestId = crypto.randomUUID();
      const child = fork(fileURLToPath(new URL('../src/index.ts', import.meta.url)), ['--foreground'], { silent: true,
        execArgv: ['--conditions=development', '--import', 'tsx'], env: { ...env, CODEFLOWAI_DESKTOP_REQUEST_ID: requestId,
          CODEFLOWAI_CLIENT_CONFIG_PATH: path.join(f.dataDir, 'config.json'), CODEFLOWAI_CLIENT_DB_PATH: path.join(f.dataDir, 'codeflowai.db'),
          CODEFLOWAI_CLIENT_LOG_DIR: path.join(f.dataDir, 'logs'), CODEFLOWAI_WORKSPACES_JSON: '[]',
          CODEFLOWAI_DESKTOP_BUILTIN_ASSET_DIR: fileURLToPath(new URL('../assets/orchestration-builtin', import.meta.url)) } });
      const closed = new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject); }); children.set(child, closed);
      let stderr = ''; child.stdout!.resume(); child.stderr!.on('data', chunk => { stderr += chunk; });
      /** 每个真实响应都绑定当前父进程和请求编号，并有独立等待预算。 */
      const response = <T>(match: (value: any) => T | undefined): Promise<T> => new Promise((resolve, reject) => {
        const finish = (error?: Error, value?: T) => { clearTimeout(timer); child.off('message', onMessage); error ? reject(error) : resolve(value!); };
        const onMessage = (value: any) => { const accepted = match(value); if (accepted !== undefined) finish(undefined, accepted); };
        const timer = setTimeout(() => finish(new Error(`CLIENT_IPC_TIMEOUT: ${stderr}`)), 12_000);
        child.on('message', onMessage); void closed.then(code => finish(new Error(`CLIENT_EARLY_EXIT:${code}: ${stderr}`)), finish);
      });
      await response(value => value.t === 'desktop.ready' && value.requestId === requestId ? true : undefined);
      if (opening === 0) { await owner.runtimeReady(); assert.equal(owner.snapshot().account.status, 'failed'); await owner.stop(); }
      /** 仅经运行中的业务 API 读取，不用直接查目标 SQLite 代替可用性。 */
      const request = async (method: string, body?: Record<string, unknown>): Promise<any> => {
        const id = crypto.randomUUID(), pending = response(value => value.t === 'desktop.api.res' && value.requestId === requestId && value.id === id ? value.response : undefined);
        child.send({ t: 'desktop.api.req', requestId, id, request: { method, ...(body ? { body } : {}) } });
        return await pending;
      };
      const api = async (method: string, body?: Record<string, unknown>): Promise<any> => {
        const deadline = Date.now() + 8_000;
        let result = await request(method, body);
        // 首次只读请求等待 ready 后的本地事件恢复，其他响应仍立即断言。
        while (method === 'workspaces.list' && result.status === 503 && result.body?.code === 'DESKTOP_RUNTIME_NOT_READY' && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 25));
          result = await request(method, body);
        }
        assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body;
      };
      const workspaceId = `${migratedClientId}:one`, scope = { workspaceId, threadId: 'thread' };
      assert.ok((await api('workspaces.list')).workspaces.some((work: any) => work.id === workspaceId));
      if (opening === 0) {
        assert.deepEqual((await api('threads.list', { workspaceId, scope: 'current' })).threads.map((thread: any) => thread.id), ['thread']);
        assert.deepEqual((await api('threads.load', scope)).events.map((event: any) => event.seq), [700]);
        assert.deepEqual((await api('threads.events', scope)).events.map((event: any) => event.seq), [701]);
        const scopeId = (await api('orch.instances.get', { workspaceId, instanceId: 'instance' })).instance.runtimeConfig.executionProfileScope.scopeId;
        assert.equal(scopeId, workspaceId);
        await api('orch.intakes.list', { workspaceId });
      } else {
        const result = await request('threads.list', { workspaceId, scope: 'current' });
        assert.equal(result.status, 500);
        assert.match(result.body.message, /ORCH_INSTANCE_SCOPE_INVALID/u);
      }
      child.send({ t: 'desktop.shutdown', requestId }); assert.equal(await bounded(closed, 'CLIENT_CLOSE_TIMEOUT'), 0, stderr); children.delete(child);
      if (opening === 0) {
        const workspace = f.open(path.join(f.workspacePath, '.codeflowai', 'workspace.db'));
        workspace.prepare("UPDATE orch_instances SET runtime_config_json=? WHERE id='instance'")
          .run(JSON.stringify({ executionProfileScope: legacyScope }));
        workspace.close();
      }
      const reopened = createLegacyClientMigration({ dataDir: f.dataDir, workerEntry, identity, execute, restoreAccount });
      const next = reopened.prepare(); await reopened.whenDiscovered();
      assert.notEqual(reopened.snapshot().status, 'failed', JSON.stringify(reopened.snapshot()));
      await next; assert.equal(reopened.snapshot().status, 'running'); assert.equal(migrateCount, 1); await reopened.stop();
    }
    assert.ok(requests.length >= 3); assert.ok(requests.every(url => url === '/api/client-db/startup-context?legacyMigration=1'));
    assert.equal(accountChecks, 1);
  } finally {
    for (const [child, closed] of children) { if (child.exitCode === null && child.signalCode === null) child.kill(); await bounded(closed, 'TEST_CHILD_CLEANUP_TIMEOUT'); }
    server.closeAllConnections(); await bounded(new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())), 'TEST_SERVER_CLOSE_TIMEOUT');
  }
});
