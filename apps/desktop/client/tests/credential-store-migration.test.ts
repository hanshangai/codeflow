import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SqliteCredentialStore, closeCredentialStore, configureCredentialStoreDbPath, type CredentialStore } from "../src/security/credentialStore.ts";
import { migrateLegacyBuiltinRelayCredentials } from "../src/security/legacyKeyringCredentialMigration.ts";

function tempDbPath(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeflow-credential-migration-"));
  t.after(() => {
    closeCredentialStore();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return path.join(dir, "credentials", "credentials.db");
}

/** 最小内存 store，隔离迁移逻辑本身。 */
function memoryStore(initial: Record<string, string> = {}): CredentialStore & { values: Map<string, string> } {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: key => values.get(key) ?? null,
    set: (key, value) => { values.set(key, value); },
    delete: key => { values.delete(key); },
  };
}

test("迁移旧钥匙串值，已有值不覆盖，单项失败不阻断其他项", () => {
  const store = memoryStore({ "builtin-relay:existing": "old" });
  const result = migrateLegacyBuiltinRelayCredentials({
    store,
    secretRefs: ["builtin-relay:existing", "builtin-relay:new", "builtin-relay:missing", "builtin-relay:broken"],
    readLegacy: secretRef => {
      if (secretRef === "builtin-relay:new") return "fresh";
      if (secretRef === "builtin-relay:broken") throw new Error("keyring read failed");
      return null;
    },
  });

  assert.equal(result.migrated, 1);
  assert.equal(result.skipped, 2);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0]?.secretRef, "builtin-relay:broken");
  assert.equal(store.get("builtin-relay:existing"), "old");
  assert.equal(store.get("builtin-relay:new"), "fresh");
  assert.equal(store.get("builtin-relay:missing"), null);
});

test("迁移幂等：重复执行不会重复写入", () => {
  const store = memoryStore();
  const input = {
    store,
    secretRefs: ["builtin-relay:a"],
    readLegacy: () => "secret",
  };
  assert.equal(migrateLegacyBuiltinRelayCredentials(input).migrated, 1);
  const second = migrateLegacyBuiltinRelayCredentials(input);
  assert.equal(second.migrated, 0);
  assert.equal(second.skipped, 1);
  assert.equal(store.get("builtin-relay:a"), "secret");
});

test("真实 SQLite store 迁移后可重开，重复启动不覆盖", (t) => {
  const dbPath = tempDbPath(t);
  configureCredentialStoreDbPath(dbPath);
  const store = new SqliteCredentialStore(dbPath);
  const input = { store, secretRefs: ["builtin-relay:sqlite"], readLegacy: () => "secret" };
  assert.equal(migrateLegacyBuiltinRelayCredentials(input).migrated, 1);
  assert.equal(migrateLegacyBuiltinRelayCredentials(input).migrated, 0);
  store.close();

  const reopened = new SqliteCredentialStore(dbPath);
  assert.equal(reopened.get("builtin-relay:sqlite"), "secret");
  reopened.close();
});
