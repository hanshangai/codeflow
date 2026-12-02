import assert from "node:assert/strict";
import test from "node:test";
import { openSqliteDb } from "../src/db/sqliteDb.js";
import { getSqliteDiagnostics, getSqliteErrorDiagnostics, readSqliteDiagnostics, withSqliteDiagnosticContext } from "../src/db/sqliteDiagnostics.js";

test("连接诊断区分缓存空闲、显式事务和悬挂迭代器且不含SQL正文或参数", () => {
  const db = openSqliteDb(":memory:", { statementCacheSize: 32 });
  try {
    db.exec("CREATE TABLE secret_records(value TEXT); INSERT INTO secret_records VALUES ('PRIVATE_SQL_VALUE'),('second')");
    const connection = () => getSqliteDiagnostics().connections.find(item => item.connectionId === getSqliteDiagnostics().connections[0]?.connectionId)!;
    const statement = db.prepare("SELECT value FROM secret_records WHERE value <> ?");
    withSqliteDiagnosticContext({ requestId: "request-read", workspaceId: "workspace-test", operation: "threads.load" }, () => {
      statement.get("PRIVATE_PARAMETER");
    });
    assert.equal(connection().nativeInTransaction, false);
    assert.equal(connection().activeIterators, 0);
    assert.equal(connection().lastContext?.requestId, "request-read");
    db.pragma("busy_timeout = 0");
    assert.equal(connection().busyTimeoutMs, 0);
    withSqliteDiagnosticContext({ requestId: "request-held" }, () => db.exec("BEGIN"));
    assert.equal(connection().nativeInTransaction, true);
    assert.equal(connection().transactionMode, "DEFERRED");
    assert.equal(connection().transactionContext?.requestId, "request-held");
    assert.equal(typeof connection().transactionAgeMs, "number");
    db.exec("ROLLBACK");
    assert.equal(connection().transactionAgeMs, null);
    const iterator = statement.iterate("PRIVATE_PARAMETER");
    iterator.next();
    assert.equal(connection().activeIterators, 1);
    iterator.return(undefined);
    assert.equal(connection().activeIterators, 0);
    assert.doesNotMatch(JSON.stringify(getSqliteDiagnostics()), /PRIVATE_|secret_records|SELECT value/);
  } finally { db.close(); }
  assert.equal(getSqliteDiagnostics().connections.length, 0);
});

test("原生SQL失败保留同线程连接现场和去敏操作指纹，关闭后仍可追踪原错误", () => {
  const db = openSqliteDb(":memory:");
  let original: unknown;
  try {
    withSqliteDiagnosticContext({ requestId: "request-failed", operation: "synthetic-failure" }, () => {
      assert.throws(() => db.prepare("SELECT PRIVATE_MISSING_COLUMN"), error => { original = error; return true; });
    });
  } finally { db.close(); }
  const failure = getSqliteErrorDiagnostics(new Error("outer", { cause: original }));
  assert.ok(failure);
  assert.equal(failure.context?.requestId, "request-failed");
  assert.match(failure.sqlFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(failure.operation, "prepare");
  assert.equal(failure.connections.length, 1);
  assert.doesNotMatch(JSON.stringify(failure), /PRIVATE_MISSING|SELECT PRIVATE/);
});

test("调用位置不泄露含空格的Windows或POSIX目录", t => {
  t.mock.method(Error, "prepareStackTrace", () => "Error\n    at caller (D:\\Secret Folder\\source\\handler.ts:10:2)\n    at other (/Users/private folder/source/reader.ts:20:4)");
  const db = openSqliteDb(":memory:");
  let original: unknown;
  try { assert.throws(() => db.prepare("SELECT missing"), error => { original = error; return true; }); }
  finally { db.close(); }
  const diagnostic = getSqliteErrorDiagnostics(original)!;
  assert.deepEqual(diagnostic.callSites, ["at caller (handler.ts:10:2)", "at other (reader.ts:20:4)"]);
});

test("Worker诊断只允许有限快照字段，未知正文或过量连接显式拒绝", () => {
  const db = openSqliteDb(":memory:");
  try {
    const snapshot = getSqliteDiagnostics();
    assert.equal(readSqliteDiagnostics(snapshot), snapshot);
    assert.throws(() => readSqliteDiagnostics({ ...snapshot, privateSql: "PRIVATE" }), /SQLITE_DIAGNOSTIC_PROTOCOL_INVALID/);
    assert.throws(() => readSqliteDiagnostics({ ...snapshot, connections: Array(33).fill(snapshot.connections[0]) }), /SQLITE_DIAGNOSTIC_PROTOCOL_INVALID/);
    assert.throws(() => readSqliteDiagnostics({ ...snapshot, connections: [{ ...snapshot.connections[0], sql: "PRIVATE" }] }), /SQLITE_DIAGNOSTIC_PROTOCOL_INVALID/);
  } finally { db.close(); }
});
