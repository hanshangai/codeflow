import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveAntigravityCli } from "../src/engines/antigravity/antigravityCli.js";
import { readAntigravityNativeAuthState } from "../src/engines/antigravity/antigravityAuth.js";

test("Antigravity CLI resolver prefers the official local install path on Windows", (t) => {
  if (process.platform !== "win32") return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-cli-resolve-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, "agy", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const exe = path.join(binDir, "agy.exe");
  fs.writeFileSync(exe, "");
  assert.deepEqual(resolveAntigravityCli({ LOCALAPPDATA: root }), { command: exe, argsPrefix: [], label: "antigravity" });
});

test("Antigravity CLI resolver falls back to PATH when the default install path is missing", () => {
  const resolved = resolveAntigravityCli({ LOCALAPPDATA: path.join(os.tmpdir(), "missing-antigravity-cli") });
  assert.equal(resolved.command, process.platform === "win32" ? "agy.exe" : "agy");
  assert.deepEqual(resolved.argsPrefix, []);
});

test("Antigravity native auth maps login status exit code to OAuth availability", async () => {
  const signedIn = await readAntigravityNativeAuthState({ command: process.execPath, argsPrefix: ["-e", "process.exit(0)"], label: "test" });
  assert.deepEqual(signedIn, { available: true, source: "local_oauth", issue: null });

  const signedOut = await readAntigravityNativeAuthState({
    command: process.execPath,
    argsPrefix: ["-e", "console.error(\"Error: not signed in; run 'agy.exe login' to sign in\"); process.exit(1)"],
    label: "test",
  });
  assert.deepEqual(signedOut, { available: false, source: "none", issue: "尚未登录 Google 账号" });
});
