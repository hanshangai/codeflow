import type { CredentialStore } from "./credentialStore.js";

export type LegacyCredentialMigrationResult = {
  migrated: number;
  skipped: number;
  failed: Array<{ secretRef: string; code: string; message: string }>;
};

/** 把旧钥匙串里的内置中转秘密迁入 SQLite；已有值不覆盖，单项失败不阻断其他项。 */
export function migrateLegacyBuiltinRelayCredentials(input: {
  store: CredentialStore;
  secretRefs: Iterable<string | null | undefined>;
  readLegacy: (secretRef: string) => string | null;
}): LegacyCredentialMigrationResult {
  const result: LegacyCredentialMigrationResult = { migrated: 0, skipped: 0, failed: [] };
  for (const raw of input.secretRefs) {
    const secretRef = String(raw ?? "").trim();
    if (!secretRef) continue;
    try {
      if (input.store.get(secretRef) !== null) { result.skipped += 1; continue; }
      const value = input.readLegacy(secretRef);
      if (value === null) { result.skipped += 1; continue; }
      input.store.set(secretRef, value);
      result.migrated += 1;
    } catch (error) {
      result.failed.push({
        secretRef,
        code: "CREDENTIAL_MIGRATION_FAILED",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
