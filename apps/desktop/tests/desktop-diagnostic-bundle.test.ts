import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as tar from "tar";

import { exportDesktopDiagnosticBundle } from "../src/desktopDiagnosticBundle.js";

test("诊断包只收集固定日志尾部并生成 tar.gz", async t => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "desktop-diag-bundle-"));
  t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
  await fsp.mkdir(path.join(dataDir, "logs"), { recursive: true });
  await fsp.writeFile(path.join(dataDir, "logs", "desktop-errors.jsonl"), `${"x".repeat(100)}\n{"errorCode":"DESKTOP_TEST_FAILED"}\n`);
  await fsp.writeFile(path.join(dataDir, "logs", "client.log"), "line-1\nline-2\n");
  await fsp.writeFile(path.join(dataDir, "logs", "secret.txt"), "PRIVATE_TOKEN");
  const result = await exportDesktopDiagnosticBundle({ dataDir, shellVersion: "1.2.3", maxBytesPerFile: 40 });
  assert.equal(result.directory, path.join(dataDir, "diagnostics"));
  const archive = path.join(result.directory, result.fileName);
  assert.equal(fs.existsSync(archive), true);
  const entries: string[] = [];
  await tar.t({ file: archive, onReadEntry: entry => { entries.push(entry.path); } });
  assert.ok(entries.includes("metadata.json"));
  assert.ok(entries.includes("logs/desktop-errors.jsonl"));
  assert.ok(!entries.includes("logs/secret.txt"));
  assert.ok(!entries.some(entry => entry.includes("secret")));
});
