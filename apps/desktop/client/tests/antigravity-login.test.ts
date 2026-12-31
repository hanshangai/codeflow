import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAntigravityLoginManager } from "../src/engines/antigravity/antigravityLogin.js";
import { buildProviderKeyTestRequest } from "../src/engines/providerKeyTest.js";
import { beginCliActivation } from "../src/app/handlers/globalNpmInstallLock.js";

function fakeCliScript(root: string, body: string): string {
  const script = path.join(root, "fake-agy.cjs");
  fs.writeFileSync(script, body, "utf8");
  return script;
}

/** 等待子进程实际完成，避免把 Windows 冷启动延迟当成失败。 */
async function waitForLoginStatus(manager: ReturnType<typeof createAntigravityLoginManager>, status: "success" | "failed"): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (manager.status()?.status === "pending" && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(manager.status()?.status, status);
}

test("Antigravity login manager reports success, failure and logout", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-login-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mode = process.env.CODEFLOW_TEST_AGY_MODE ?? "success";
  const script = fakeCliScript(root, `
const mode = process.env.CODEFLOW_TEST_AGY_MODE;
if (process.argv.includes("logout")) process.exit(0);
if (mode === "fail") { console.error("Your current account is not eligible for Antigravity"); process.exit(1); }
console.log("Opening your browser to sign in with Google...");
console.log("https://accounts.google.com/o/oauth2/auth?state=abc");
setTimeout(() => process.exit(0), 30);
`);
  process.env.CODEFLOW_TEST_AGY_MODE = "success";
  const success = createAntigravityLoginManager({ resolveCli: () => ({ command: process.execPath, argsPrefix: [script], label: "fake" }) });
  const started = await success.start();
  assert.equal(started.status, "pending");
  assert.throws(beginCliActivation, { code: "CLI_UPDATE_BUSY" });
  await waitForLoginStatus(success, "success");
  beginCliActivation()();
  assert.match(success.status()?.verificationUrl ?? "", /accounts\.google\.com/u);
  await success.logout();
  assert.equal(success.status(), null);
  await success.dispose();

  process.env.CODEFLOW_TEST_AGY_MODE = "fail";
  const failed = createAntigravityLoginManager({ resolveCli: () => ({ command: process.execPath, argsPrefix: [script], label: "fake" }) });
  await failed.start();
  await waitForLoginStatus(failed, "failed");
  assert.match(failed.status()?.message ?? "", /not eligible/u);
  process.env.CODEFLOW_TEST_AGY_MODE = mode;
  await failed.dispose();
});

test("Gemini API key test builds a Gemini Developer API request", () => {
  const request = buildProviderKeyTestRequest({
    engine: "antigravity",
    providerId: "gemini",
    apiKey: "test-key",
    baseUrl: "https://relay.example.test",
  });
  assert.equal(request.method, "POST");
  assert.equal(request.url, "https://relay.example.test/v1beta/models/gemini-4-neon:generateContent");
  assert.equal(request.headers["x-goog-api-key"], "test-key");
  assert.equal(request.headers.authorization, undefined);
  assert.equal(JSON.parse(String(request.body)).contents[0].parts[0].text, "ping");
});
