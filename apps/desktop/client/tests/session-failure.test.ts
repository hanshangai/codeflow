import assert from "node:assert/strict";
import test from "node:test";
import { describeSessionFailure } from "../src/diagnostics/sessionFailure.js";

test("运行异常保留有界原因链、SQLite扩展码与阶段，剥离凭据路径及SQL值", () => {
  const sqlite = Object.assign(new Error("UNIQUE constraint failed: records.id token=PRIVATE_TOKEN C:\\Users\\private user\\data.db SQL 'PRIVATE_SQL_VALUE'"), { code: "ERR_SQLITE_ERROR", errcode: 1555 });
  const outer = Object.assign(new AggregateError([sqlite, false], "session failure", { cause: sqlite }), {
    code: "CLIENT_DB_WRITER_OPERATION_FAILED", requestId: "command-1", phase: "commit", privatePrompt: "PRIVATE_PROMPT",
  });
  const value = describeSessionFailure(outer);
  assert.equal(value.code, "CLIENT_DB_WRITER_OPERATION_FAILED");
  assert.equal(value.requestId, "command-1");
  assert.equal(value.phase, "commit");
  assert.equal(value.cause?.sqliteCode, 1555);
  assert.equal(value.errors?.[0].sqliteCode, 1555);
  assert.match(value.cause?.message ?? "", /UNIQUE constraint failed/);
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE_|private user|C:\\/);
});

test("解析异常不记录原JSON，未知对象不执行访问器，循环及子错数量有界", () => {
  let calls = 0;
  const syntax = new SyntaxError('Unexpected token P in JSON at position 1: {"prompt":"PRIVATE_PROMPT"}');
  assert.doesNotMatch(JSON.stringify(describeSessionFailure(syntax)), /PRIVATE_PROMPT|Unexpected token/);
  const unknown = Object.defineProperty({}, "message", { get() { calls++; throw new Error("getter"); } });
  assert.equal(describeSessionFailure(unknown).name, "Object");
  assert.equal(calls, 0);
  const failure = new AggregateError(Array(20).fill(syntax), "many failures");
  Object.defineProperty(failure, "cause", { value: failure });
  const value = describeSessionFailure(failure);
  assert.ok((value.errors?.length ?? 0) <= 5);
  assert.equal(value.cause?.name, "Circular");
  assert.doesNotMatch(JSON.stringify(describeSessionFailure("PRIVATE_OUTPUT")), /PRIVATE_OUTPUT/);
});

test("跨Worker的安全原因描述保留SQLite消息和指纹，运行异常不泄露任意正文", () => {
  const failure = describeSessionFailure(Object.assign(new Error("no such table: missing_records"), { code: "ERR_SQLITE_ERROR", errcode: 1 }));
  assert.deepEqual(describeSessionFailure(structuredClone(failure)), failure);
  for (const error of [new TypeError("PRIVATE_PROMPT"), new RangeError("PRIVATE_PROMPT"), new ReferenceError("PRIVATE_PROMPT")]) {
    const value = describeSessionFailure(error);
    assert.equal(value.name, error.name);
    assert.ok(value.message);
    assert.doesNotMatch(JSON.stringify(value), /PRIVATE_PROMPT/);
  }
  const stderr = Object.assign(new Error("Codex app-server fatal stderr: PRIVATE_PROVIDER_BODY"), { code: "codex_app_server_fatal" });
  assert.doesNotMatch(JSON.stringify(describeSessionFailure(stderr)), /PRIVATE_PROVIDER_BODY/);
});
