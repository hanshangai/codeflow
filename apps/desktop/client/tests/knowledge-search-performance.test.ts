import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { KnowledgeSearchIndex } from "../src/knowledge/knowledgeSearchIndex.js";

/** 用重复内容放大重复编译与编码分配；索引、SQL 和返回结果均为真实实现。 */
function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-search-performance-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const count = process.env.CODEFLOWAI_KNOWLEDGE_PERF === "1" ? 200 : 20;
  const documents = Array.from({ length: count }, (_, index) => ({
    nodeId: `doc-${index}`, revisionId: "r1", contentHash: `hash-${index}`, title: `Document ${index}`,
    summary: "synthetic search workload", tags: ["synthetic"], path: null,
    content: `# Document ${index}\n${(`Synthetic indexing token ${index} alpha beta gamma delta.\n`).repeat(160)}`,
  }));
  return { index: new KnowledgeSearchIndex(root), documents };
}

test("多文档重建复用已编译语句而不随分块数量重复编译", t => {
  const f = fixture(t), prepare = DatabaseSync.prototype.prepare;
  let preparations = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    preparations++;
    return prepare.call(this, sql);
  });
  const startedAt = performance.now();
  f.index.rebuild(f.documents, "compiled-statements");
  const elapsedMs = performance.now() - startedAt;
  t.diagnostic(JSON.stringify({ documents: f.documents.length, elapsedMs, preparations }));
  assert.ok(preparations <= 40, `重复 SQL 编译 ${preparations} 次`);
  assert.equal(f.index.search("synthetic alpha beta", f.documents.map(document => document.nodeId)).items.length, 50);
});

test("重复特征正文的 UTF-8 分配不随每个字符重复增长", t => {
  const f = fixture(t), from = Buffer.from;
  let encodings = 0;
  t.mock.method(Buffer, "from", ((...args: unknown[]) => {
    if (typeof args[0] === "string" && args[1] === "utf8") encodings++;
    return Reflect.apply(from, Buffer, args);
  }) as typeof Buffer.from);
  f.index.rebuild(f.documents, "feature-encodings");
  t.diagnostic(JSON.stringify({ documents: f.documents.length, encodings }));
  assert.ok(encodings <= f.documents.length * 1000, `重复 UTF-8 分配 ${encodings} 次`);
  assert.equal(f.index.hasManifest("feature-encodings"), true);
});
