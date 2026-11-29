import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  closeCredentialStore,
  configureCredentialStoreDbPath,
  createCredentialStore,
  FileCredentialStore,
  SqliteCredentialStore,
} from "../src/security/credentialStore.ts";

function tempFile(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-credential-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "credentials.json");
}

function tempDbPath(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-credential-db-"));
  t.after(() => {
    closeCredentialStore();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return path.join(dir, "credentials", "credentials.db");
}

test("SQLite store rejects a non-private existing directory", (t) => {
  if (process.platform === "win32") return t.skip("POSIX permissions only");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-credential-shared-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o755);
  assert.throws(
    () => new SqliteCredentialStore(path.join(dir, "credentials.db")),
    /must not be group or world accessible/,
  );
});

test("FileCredentialStore persists, reads, and deletes credentials", (t) => {
  const filePath = tempFile(t);
  const store = new FileCredentialStore(filePath);

  store.set("device-id:http://127.0.0.1:39280", "dev_test");
  assert.equal(store.get("device-id:http://127.0.0.1:39280"), "dev_test");

  store.delete("device-id:http://127.0.0.1:39280");
  assert.equal(store.get("device-id:http://127.0.0.1:39280"), null);
});

test("FileCredentialStore fails on invalid persisted JSON", (t) => {
  const filePath = tempFile(t);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "[]", "utf8");

  const store = new FileCredentialStore(filePath);
  assert.throws(() => store.get("device-id"), /Invalid credential store file/);
});

test("SQLite credential store persists values across reopen", (t) => {
  const dbPath = tempDbPath(t);
  configureCredentialStoreDbPath(dbPath);

  const store = createCredentialStore({ requireDatabase: true });
  store.set("builtin-relay:test", "secret");
  assert.equal(store.get("builtin-relay:test"), "secret");
  assert.equal(store.get("missing"), null);

  closeCredentialStore();
  const reopened = createCredentialStore({ requireDatabase: true });
  assert.equal(reopened.get("builtin-relay:test"), "secret");
  reopened.delete("builtin-relay:test");
  assert.equal(reopened.get("builtin-relay:test"), null);
  if (process.platform !== "win32") assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
});

test("explicit database path env wins over the configured client path", (t) => {
  const previous = process.env.CODEFLOWAI_CLIENT_CREDENTIAL_DB_PATH;
  const envPath = tempDbPath(t);
  t.after(() => restoreEnv("CODEFLOWAI_CLIENT_CREDENTIAL_DB_PATH", previous));
  process.env.CODEFLOWAI_CLIENT_CREDENTIAL_DB_PATH = envPath;

  const overridePath = path.join(path.dirname(envPath), "override", "credentials.db");
  configureCredentialStoreDbPath(overridePath);
  const store = createCredentialStore({ requireDatabase: true });
  store.set("env-path", "value");
  closeCredentialStore();

  assert.equal(fs.existsSync(envPath), true);
  assert.equal(fs.existsSync(overridePath), false);
});

test("createCredentialStore uses explicit file mode", (t) => {
  const previousMode = process.env.CODEFLOWAI_CLIENT_CREDENTIAL_STORE;
  const previousFile = process.env.CODEFLOWAI_CLIENT_CREDENTIAL_STORE_FILE;
  const filePath = tempFile(t);
  t.after(() => {
    restoreEnv("CODEFLOWAI_CLIENT_CREDENTIAL_STORE", previousMode);
    restoreEnv("CODEFLOWAI_CLIENT_CREDENTIAL_STORE_FILE", previousFile);
  });
  process.env.CODEFLOWAI_CLIENT_CREDENTIAL_STORE = "file";
  process.env.CODEFLOWAI_CLIENT_CREDENTIAL_STORE_FILE = filePath;

  const store = createCredentialStore();
  store.set("device-private-key:http://127.0.0.1:39280", "secret");

  assert.equal(store.get("device-private-key:http://127.0.0.1:39280"), "secret");
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("builtin credentials cannot use the explicit headless file mode", t => {
  const previous = process.env.CODEFLOWAI_CLIENT_CREDENTIAL_STORE;
  t.after(() => restoreEnv("CODEFLOWAI_CLIENT_CREDENTIAL_STORE", previous));
  process.env.CODEFLOWAI_CLIENT_CREDENTIAL_STORE = "file";
  assert.throws(() => createCredentialStore({ requireDatabase: true }), /SQLite credential store required/);
  assert.throws(() => createCredentialStore({ requireOs: true }), /SQLite credential store required/);
});
