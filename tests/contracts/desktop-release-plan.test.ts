import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { allowsDirtyWorktree, createDesktopReleasePlan, readDesktopPlanFacts, readDesktopReleasePlan } from "../../tools/release/desktop-release-plan.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("allocates one shared desktop plan and rejects platform drift", async t => {
  const planDir = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-plans-"));
  t.after(() => fs.rm(planDir, { recursive: true, force: true }));
  const platforms = ["win32/x64", "darwin/x64", "darwin/arm64"];
  const first = await createDesktopReleasePlan({ root, platforms, keyId: "test-key",
    expiresAt: "2099-01-01T00:00:00.000Z", environment: "test", planDir, allowDirty: true });
  assert.match(first.plan.version, /^\d{4}\.\d{2}\.\d{2}\.\d+$/u);
  assert.equal(first.plan.releaseId, `desktop-${first.plan.version}`);
  assert.ok(Number.isSafeInteger(first.plan.dbSchemaVersion) && first.plan.dbSchemaVersion > 0);
  assert.deepEqual(first.plan.platformSet, platforms);
  assert.equal((await readDesktopReleasePlan({ root, file: first.file, allowDirty: true })).releaseId, first.plan.releaseId);
  const second = await createDesktopReleasePlan({ root, platforms: ["win32/x64", "darwin/arm64"], keyId: "test-key",
    expiresAt: "2099-01-01T00:00:00.000Z", environment: "test", planDir, allowDirty: true });
  assert.notEqual(second.plan.version, first.plan.version);
  await assert.rejects(() => createDesktopReleasePlan({ root, platforms: ["linux/x64"], keyId: "test-key",
    expiresAt: "2099-01-01T00:00:00.000Z", environment: "test", planDir, allowDirty: true }), /DESKTOP_PLAN_PLATFORMS_INVALID/u);
  const production = await createDesktopReleasePlan({ root, platforms, keyId: "test-key",
    expiresAt: "2099-01-01T00:00:00.000Z", environment: "production", planDir, allowDirty: true });
  assert.deepEqual(production.plan.platformSet, platforms);
  await assert.rejects(() => createDesktopReleasePlan({ root, platforms: ["win32/x64", "darwin/arm64"], keyId: "test-key",
    expiresAt: "2099-01-01T00:00:00.000Z", environment: "production", planDir, allowDirty: true }), /DESKTOP_PLAN_PRODUCTION_PLATFORMS_REQUIRED/u);
});

test("测试计划允许脏工作区，生产计划保留脏工作区检测", async t => {
  assert.equal(allowsDirtyWorktree("test", false), true);
  assert.equal(allowsDirtyWorktree("production", false), false);
  assert.equal(allowsDirtyWorktree("production", true), true);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-plan-dirty-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd: directory, encoding: "utf8" });
  git(["init", "--quiet"]);
  await fs.mkdir(path.join(directory, "apps/desktop/client/src/db"), { recursive: true });
  const schema = path.join(directory, "apps/desktop/client/src/db/clientDbSchemaVersion.ts");
  await fs.writeFile(schema, "export const CLIENT_DB_SCHEMA_VERSION = 105;\n");
  git(["add", "."]);
  git(["commit", "--quiet", "-m", "fixture"]);
  await fs.writeFile(schema, "export const CLIENT_DB_SCHEMA_VERSION = 106;\n");
  await assert.rejects(() => readDesktopPlanFacts(directory, { allowDirty: false }), /DESKTOP_PLAN_WORKTREE_DIRTY/u);
  assert.equal((await readDesktopPlanFacts(directory, { allowDirty: true })).dbSchemaVersion, 106);
});
