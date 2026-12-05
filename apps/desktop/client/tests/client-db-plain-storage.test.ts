import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { ClientConfig } from "../src/config.js";
import { openSqliteDb } from "../src/db/sqliteDb.js";
import { confirmPlainClientDbInitialized, prepareClientDbSecurity, prepareClientDeviceIdentity, resolveClientDbStartupContext } from "../src/security/clientDbSecurity.js";

/** 普通账号库只使用隔离测试目录，不读取旧 Client 目录或系统凭据。 */
function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-plain-storage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "client.db");
  const startupContext = { accountNamespace: "acct_plainStorageTest", dbPath, explicitDbPath: true };
  return { root, dbPath, startupContext, clientVersion: "1.0.0", config: { clientId: "test-client", serverWsUrl: "ws://localhost:39280/ws/client", apiKey: "test-api-key" } as ClientConfig };
}

test("plain storage creates runtime metadata without migration or encryption fields", async (t) => {
  const input = fixture(t);
  await prepareClientDbSecurity(input);
  const meta = JSON.parse(fs.readFileSync(`${input.dbPath}.meta.json`, "utf8"));
  assert.equal(meta.storageMode, "plain_sqlite");
  assert.equal(meta.deviceAuthMode, "runtime");
  assert.equal(meta.migratedFrom, undefined);
  assert.equal(meta.migrationState, undefined);
  const db = openSqliteDb(input.dbPath);
  db.exec("CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES ('history')");
  db.close();
  confirmPlainClientDbInitialized({ dbPath: input.dbPath, accountNamespace: input.startupContext.accountNamespace });
  await prepareClientDbSecurity(input);
  const reopened = openSqliteDb(input.dbPath, { readonly: true });
  try { assert.deepEqual(reopened.prepare("SELECT value FROM retained").get(), { value: "history" }); }
  finally { reopened.close(); }
});

test("plain startup context no longer requests or returns legacy database metadata", async (t) => {
  const input = fixture(t);
  const previous = process.env.CODEFLOWAI_CLIENT_DB_PATH;
  process.env.CODEFLOWAI_CLIENT_DB_PATH = input.dbPath;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEFLOWAI_CLIENT_DB_PATH;
    else process.env.CODEFLOWAI_CLIENT_DB_PATH = previous;
  });
  let body: Record<string, unknown> | undefined;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ ok: true, accountNamespace: "acct_plainStorageTest", serverNow: 1 }));
  });
  const context = await resolveClientDbStartupContext(input);
  assert.equal(body?.legacyDbId, undefined);
  assert.equal(Object.hasOwn(context, "legacyDb"), false);
});

test("普通启动准备前重查已认证的历史路径，拒绝再创建一份空库", async t => {
  const input = fixture(t), home = fs.realpathSync(input.root);
  t.mock.method(os, "homedir", () => home);
  const previous = process.env.CODEFLOWAI_CLIENT_DB_PATH;
  delete process.env.CODEFLOWAI_CLIENT_DB_PATH;
  t.after(() => { if (previous !== undefined) process.env.CODEFLOWAI_CLIENT_DB_PATH = previous; });
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true,
    accountNamespace: "acct_currentFixture", legacyAccountNamespace: "acct_legacyFixture" })));
  const context = await resolveClientDbStartupContext(input);
  const old = path.join(home, ".codeflowai", "client-dbs", "acct_legacyFixture", "codeflowai.db");
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, "existing fixture");
  fs.writeFileSync(`${old}.meta.json`, JSON.stringify({ schemaVersion: 2, storageMode: "plain_sqlite", deviceAuthMode: "runtime",
    accountNamespace: "acct_legacyFixture", initializationState: "ready", deviceId: "fixture-device" }));
  await assert.rejects(prepareClientDbSecurity({ ...input, dbPath: context.dbPath, startupContext: context }), { code: "CLIENT_DB_STORAGE_SELECTION_CHANGED" });
  assert.equal(fs.existsSync(`${context.dbPath}.meta.json`), false);
});

for (const stage of ["resolve", "prepare"] as const) test(`普通 Client ${stage} 拒绝经过目录链接的账号库`, async t => {
  const input = fixture(t);
  const actual = path.join(fs.realpathSync(input.root), "actual"), redirect = path.join(fs.realpathSync(input.root), "redirect");
  fs.mkdirSync(actual);
  fs.symlinkSync(actual, redirect, process.platform === "win32" ? "junction" : "dir");
  const dbPath = path.join(redirect, "client.db"), startupContext = { ...input.startupContext, dbPath };
  if (stage === "prepare") {
    await assert.rejects(prepareClientDbSecurity({ ...input, dbPath, startupContext }), { code: "CLIENT_DB_STORAGE_PATH_UNSAFE" });
  } else {
    const previous = process.env.CODEFLOWAI_CLIENT_DB_PATH;
    process.env.CODEFLOWAI_CLIENT_DB_PATH = dbPath;
    t.after(() => { if (previous === undefined) delete process.env.CODEFLOWAI_CLIENT_DB_PATH; else process.env.CODEFLOWAI_CLIENT_DB_PATH = previous; });
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, accountNamespace: startupContext.accountNamespace })));
    await assert.rejects(resolveClientDbStartupContext(input), { code: "CLIENT_DB_STORAGE_PATH_UNSAFE" });
  }
  assert.deepEqual(fs.readdirSync(actual), []);
});

for (const scenario of ["empty", "historical", "explicit", "both", "hardlink", "metadata-mismatch", "orphan"] as const) {
  test(`普通 Client 选库兼容历史命名空间 ${scenario}`, async t => {
    const input = fixture(t);
    const home = fs.realpathSync(input.root);
    t.mock.method(os, "homedir", () => home);
    const env = "CODEFLOWAI_CLIENT_DB_PATH", previous = process.env[env];
    t.after(() => { if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
    const current = "acct_namespaceCurrent", legacy = "acct_namespaceLegacy";
    const dbPath = (namespace: string) => path.join(home, ".codeflowai", "client-dbs", namespace, "codeflowai.db");
    const old = dbPath(legacy), next = dbPath(current);
    if (scenario === "explicit") process.env[env] = old; else delete process.env[env];
    const create = (file: string, accountNamespace: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const db = openSqliteDb(file);
      try { db.exec("CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES ('history')"); } finally { db.close(); }
      fs.writeFileSync(`${file}.meta.json`, JSON.stringify({ schemaVersion: 2, storageMode: "plain_sqlite", deviceAuthMode: "runtime",
        accountNamespace, initializationState: "ready", deviceId: "fixture-device" }));
    };
    if (scenario === "orphan") {
      fs.mkdirSync(path.dirname(old), { recursive: true }); fs.writeFileSync(`${old}-wal`, "orphan");
    } else if (scenario !== "empty") {
      create(old, scenario === "metadata-mismatch" ? current : legacy);
      if (scenario === "hardlink") fs.linkSync(old, path.join(home, "another.db"));
    }
    if (scenario === "both") create(next, current);
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      requests.push(String(url));
      return new Response(JSON.stringify({ ok: true, accountNamespace: current, legacyAccountNamespace: legacy, serverNow: 1 }));
    });
    const expectedError = { both: "CLIENT_DB_STORAGE_ACCOUNT_AMBIGUOUS", hardlink: "CLIENT_DB_STORAGE_PATH_UNSAFE",
      "metadata-mismatch": "CLIENT_DB_STORAGE_ACCOUNT_MISMATCH", orphan: "CLIENT_DB_STORAGE_FILE_MISSING" } as const;
    if (scenario in expectedError) {
      await assert.rejects(resolveClientDbStartupContext(input), { code: expectedError[scenario as keyof typeof expectedError] });
    } else {
      const context = await resolveClientDbStartupContext(input);
      assert.equal(context.dbPath, scenario === "empty" ? next : old);
      assert.equal(context.accountNamespace, scenario === "empty" ? current : legacy);
      if (scenario !== "empty") await prepareClientDbSecurity({ ...input, dbPath: old, startupContext: context });
    }
    assert.match(requests[0]!, /startup-context\?legacyMigration=1$/u);
    assert.equal(fs.existsSync(next), scenario === "both");
  });
}

test("plain device registration reuses runtime identity without creating private keys", async (t) => {
  const input = fixture(t);
  await prepareClientDbSecurity(input);
  const calls: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ ok: true }));
  });
  const first = await prepareClientDeviceIdentity(input);
  const second = await prepareClientDeviceIdentity(input);
  assert.deepEqual(second, first);
  assert.equal(first.authMode, "runtime");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.devicePublicKey, undefined);
});

test("plain storage preserves unsupported metadata and never creates a replacement database", async (t) => {
  const input = fixture(t);
  const original = JSON.stringify({ schemaVersion: 1, storageMode: "unsupported" });
  fs.writeFileSync(`${input.dbPath}.meta.json`, original, "utf8");
  t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected network access"); });
  await assert.rejects(() => prepareClientDbSecurity(input), { code: "CLIENT_DB_STORAGE_META_UNSUPPORTED" });
  assert.equal(fs.readFileSync(`${input.dbPath}.meta.json`, "utf8"), original);
  assert.equal(fs.existsSync(input.dbPath), false);
});

for (const response of [
  { status: 403, body: JSON.stringify({ ok: false, code: "FORBIDDEN", message: "secret-echo-test-api-key" }) },
  { status: 502, body: "upstream secret-echo-test-api-key unavailable" },
  { status: 200, body: "malformed secret-echo-test-api-key" },
]) {
  test(`plain startup API fails safely without echoing response content (${response.status})`, async (t) => {
    const input = fixture(t);
    t.mock.method(globalThis, "fetch", async () => new Response(response.body, { status: response.status, headers: { "x-request-id": "startup-request-1" } }));
    await assert.rejects(() => resolveClientDbStartupContext(input), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, "CLIENT_DB_STARTUP_API_FAILED");
      assert.match(error.message, /startup-context/);
      assert.match(error.message, new RegExp(String(response.status)));
      assert.doesNotMatch(error.message, /secret-echo|test-api-key|DB security/);
      assert.equal((error as Error & { requestId?: string }).requestId, "startup-request-1");
      return true;
    });
  });
}
