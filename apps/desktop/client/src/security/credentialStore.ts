import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { resolveCreateRequireBase } from "../utils/createRequireBase.js";
import { openSqliteDb, type SqliteDb } from "../db/sqliteDb.js";

const SERVICE_NAME = "codeflowai-client";
const STORE_MODE_ENV = "CODEFLOWAI_CLIENT_CREDENTIAL_STORE";
const STORE_FILE_ENV = "CODEFLOWAI_CLIENT_CREDENTIAL_STORE_FILE";
const STORE_DB_ENV = "CODEFLOWAI_CLIENT_CREDENTIAL_DB_PATH";
const CREDENTIAL_TABLE = "credential_secrets";
const CREDENTIAL_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${CREDENTIAL_TABLE} (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`;

let credentialDbPathOverride: string | null = null;
let defaultSqliteStore: { path: string; store: SqliteCredentialStore } | null = null;

type KeyringEntry = {
  getPassword: () => string | null;
  setPassword: (password: string) => void;
  deletePassword: () => void;
};

/** Minimal legacy OS keyring reader; only used to migrate and clean existing secrets. */
export type LegacyKeyringReader = {
  get: (account: string) => string | null;
  delete: (account: string) => void;
};

export type CredentialStore = {
  get: (key: string) => string | null;
  set: (key: string, value: string) => void;
  delete: (key: string) => void;
};

/** Minimal OS credential store wrapper; unavailable storage must fail explicitly. */
export class OsCredentialStore implements CredentialStore {
  private readonly Entry: new (service: string, account: string) => KeyringEntry;

  /** Loads the native keyring module lazily so file mode does not require it. */
  constructor() {
    const require = createRequire(resolveCreateRequireBase());
    const mod = require("@napi-rs/keyring") as { Entry?: new (service: string, account: string) => KeyringEntry };
    if (!mod.Entry) throw new Error("@napi-rs/keyring Entry export missing");
    this.Entry = mod.Entry;
  }

  /** Reads one credential key and lets native storage errors bubble up. */
  get(key: string): string | null {
    const value = this.entry(key).getPassword();
    return typeof value === "string" && value.trim() ? value : null;
  }

  /** Writes one credential key; empty values indicate caller state corruption. */
  set(key: string, value: string): void {
    const text = String(value ?? "");
    if (!text) throw new Error(`credential value is empty: ${key}`);
    this.entry(key).setPassword(text);
  }

  /** Deletes one credential key for rotation or recovery flows. */
  delete(key: string): void {
    this.entry(key).deletePassword();
  }

  /** Builds a stable service/account pair for the OS keyring entry. */
  private entry(key: string): KeyringEntry {
    const account = normalizeCredentialKey(key);
    return new this.Entry(SERVICE_NAME, account);
  }
}

/** SQLite-backed store; plaintext stays inside a 0600 private database file. */
export class SqliteCredentialStore implements CredentialStore {
  private readonly db: SqliteDb;
  readonly dbPath: string;

  /** Creates the database, table and private file permissions; init errors close the handle. */
  constructor(dbPath = resolveCredentialDbPath()) {
    this.dbPath = path.resolve(dbPath);
    const directory = path.dirname(this.dbPath);
    const created = !fs.existsSync(directory);
    if (created) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      if (created) fs.chmodSync(directory, 0o700);
      else if ((fs.statSync(directory).mode & 0o077) !== 0) {
        throw new Error("credential database directory must not be group or world accessible");
      }
    }
    this.db = openSqliteDb(this.dbPath, { busyTimeoutMs: 5_000 });
    try {
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("secure_delete = ON");
      this.db.exec(CREDENTIAL_TABLE_SQL);
      if (process.platform !== "win32") fs.chmodSync(this.dbPath, 0o600);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Reads one credential; missing rows are an empty value, not an error. */
  get(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM ${CREDENTIAL_TABLE} WHERE key = ?`)
      .get(normalizeCredentialKey(key)) as { value?: unknown } | undefined;
    const value = row?.value;
    return typeof value === "string" && value.trim() ? value : null;
  }

  /** Upserts one credential; empty values indicate caller state corruption. */
  set(key: string, value: string): void {
    const account = normalizeCredentialKey(key);
    const text = String(value ?? "");
    if (!text) throw new Error(`credential value is empty: ${account}`);
    this.db.prepare(`INSERT INTO ${CREDENTIAL_TABLE}(key, value, updated_at) VALUES(?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run(account, text, Date.now());
  }

  /** Deletes one credential for rotation or uninstall cleanup. */
  delete(key: string): void {
    this.db.prepare(`DELETE FROM ${CREDENTIAL_TABLE} WHERE key = ?`).run(normalizeCredentialKey(key));
  }

  /** Closes the connection before uninstall removes the database file. */
  close(): void {
    this.db.close();
  }
}

/** Explicit headless file store; enabled only by CODEFLOWAI_CLIENT_CREDENTIAL_STORE=file. */
export class FileCredentialStore implements CredentialStore {
  constructor(private readonly filePath = resolveCredentialStoreFilePath()) {}

  /** Reads one credential from JSON; a missing file means an empty store. */
  get(key: string): string | null {
    const value = this.readValues()[normalizeCredentialKey(key)];
    return typeof value === "string" && value.trim() ? value : null;
  }

  /** Writes one credential into a 0600 JSON file and rejects empty values. */
  set(key: string, value: string): void {
    const account = normalizeCredentialKey(key);
    const text = String(value ?? "");
    if (!text) throw new Error(`credential value is empty: ${account}`);
    const values = this.readValues();
    values[account] = text;
    this.writeValues(values);
  }

  /** Deletes one credential and fails if the backing file is invalid. */
  delete(key: string): void {
    const account = normalizeCredentialKey(key);
    const values = this.readValues();
    if (!(account in values)) return;
    delete values[account];
    this.writeValues(values);
  }

  /** Parses and validates the JSON file instead of treating corruption as empty. */
  private readValues(): Record<string, string> {
    if (!fs.existsSync(this.filePath)) return {};
    const raw = fs.readFileSync(this.filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid credential store file: ${this.filePath}`);
    }
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "string") throw new Error(`Invalid credential value in ${this.filePath}: ${key}`);
      values[key] = value;
    }
    return values;
  }

  /** Writes JSON atomically and restricts POSIX file permissions. */
  private writeValues(values: Record<string, string>): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(values, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
    if (process.platform !== "win32") fs.chmodSync(this.filePath, 0o600);
  }
}

/** Creates the configured store; SQLite is the default, file mode is explicit. */
/** `requireOs` 为旧参数名，现与 `requireDatabase` 等价：只允许 SQLite。 */
export function createCredentialStore(options: { requireDatabase?: boolean; requireOs?: boolean } = {}): CredentialStore {
  const mode = readCredentialStoreMode();
  const requireDatabase = options.requireDatabase ?? options.requireOs ?? false;
  if (requireDatabase && mode !== "sqlite") throw new Error("SQLite credential store required for managed credentials");
  if (mode === "file") return new FileCredentialStore();
  return sqliteCredentialStore(resolveCredentialDbPath());
}

/** Pin the credentials database next to the active client database. */
export function configureCredentialStoreDbPath(dbPath: string): void {
  const next = String(dbPath ?? "").trim();
  if (!next) throw new Error("credential database path is empty");
  const resolved = path.resolve(next);
  if (defaultSqliteStore && defaultSqliteStore.path !== resolved) {
    defaultSqliteStore.store.close();
    defaultSqliteStore = null;
  }
  credentialDbPathOverride = resolved;
}

/** Resolve the credentials database path without opening it. */
export function resolveCredentialDbPath(): string {
  const configured = String(process.env[STORE_DB_ENV] ?? "").trim();
  if (configured) return path.resolve(configured);
  if (credentialDbPathOverride) return credentialDbPathOverride;
  const clientDbPath = String(process.env.CODEFLOWAI_CLIENT_DB_PATH ?? "").trim();
  if (clientDbPath) return path.join(path.dirname(path.resolve(clientDbPath)), "credentials", "credentials.db");
  return path.join(os.homedir(), ".codeflowai", "credentials", "credentials.db");
}

/** Close the shared SQLite store before uninstall deletes its files. */
export function closeCredentialStore(): void {
  defaultSqliteStore?.store.close();
  defaultSqliteStore = null;
}

/** Reads and deletes legacy keyring entries during the SQLite migration window. */
export function createLegacyKeyringReader(): LegacyKeyringReader {
  const require = createRequire(resolveCreateRequireBase());
  const mod = require("@napi-rs/keyring") as { Entry?: new (service: string, account: string) => KeyringEntry };
  if (!mod.Entry) throw new Error("@napi-rs/keyring Entry export missing");
  const Entry = mod.Entry;
  return {
    get(account: string): string | null {
      const value = new Entry(SERVICE_NAME, normalizeCredentialKey(account)).getPassword();
      return typeof value === "string" && value.trim() ? value : null;
    },
    delete(account: string): void {
      const entry = new Entry(SERVICE_NAME, normalizeCredentialKey(account));
      if (entry.getPassword() !== null) entry.deletePassword();
    },
  };
}

/** Reuses one connection per path; switching paths closes the previous store. */
function sqliteCredentialStore(dbPath: string): SqliteCredentialStore {
  const resolved = path.resolve(dbPath);
  if (!defaultSqliteStore || defaultSqliteStore.path !== resolved) {
    defaultSqliteStore?.store.close();
    defaultSqliteStore = { path: resolved, store: new SqliteCredentialStore(resolved) };
  }
  return defaultSqliteStore.store;
}

/** Reads the store mode and fails on unknown values to avoid silent downgrade. */
function readCredentialStoreMode(): "sqlite" | "file" {
  const raw = String(process.env[STORE_MODE_ENV] ?? "").trim().toLowerCase();
  if (!raw || ["sqlite", "database", "db"].includes(raw)) return "sqlite";
  if (raw === "file" || raw === "local_file" || raw === "headless") return "file";
  throw new Error(`Unsupported ${STORE_MODE_ENV}: ${raw}`);
}

/** Resolves the file store path; the default stays under the CodeFlow home. */
function resolveCredentialStoreFilePath(): string {
  const configured = String(process.env[STORE_FILE_ENV] ?? "").trim();
  return configured || path.join(os.homedir(), ".codeflowai", "credential-store.json");
}

/** Normalizes credential keys and fails on empty keys. */
function normalizeCredentialKey(key: string): string {
  const account = String(key ?? "").trim();
  if (!account) throw new Error("credential key is empty");
  return account;
}
