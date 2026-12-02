import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";

/** 按真实入口加载，缺失实现作为明确失败而非以模块解析异常代替断言。 */
async function readerClass() {
  assert.ok(fs.existsSync(new URL("../src/engines/codex-app-server/codexAppServerProtocolReader.ts", import.meta.url)), "缺少异步协议解码入口");
  return (await import("../src/engines/codex-app-server/codexAppServerProtocolReader.js")).CodexAppServerProtocolReader;
}

test("大帧不在push内解析，后续小帧与EOF按原顺序排空，UTF-8分片保持完整", async () => {
  const Reader = await readerClass(), messages: any[] = [], errors: unknown[] = [];
  const reader = new Reader({ onMessage(message, bytes) { messages.push({ message, bytes }); }, onFailure(error) { errors.push(error); } });
  const text = "中文🙂".repeat(100_000);
  const first = Buffer.from(JSON.stringify({ id: 1, result: { text } }) + "\n");
  try {
    for (let index = 0; index < first.length; index += 65535) reader.push(first.subarray(index, index + 65535));
    reader.push(Buffer.from('{"id":2,"result":true}\n{"id":3,"result":false}'));
    assert.equal(messages.length, 0);
    await reader.end();
    assert.deepEqual(errors, []);
    assert.deepEqual(messages.map(row => row.message.id), [1, 2, 3]);
    assert.equal(messages[0].message.result.text, text);
    assert.equal(messages[0].bytes, first.length - 1);
  } finally { await reader.close(); }
});

test("解码错误只失败一次，停止后续帧且原因不丢失", async () => {
  const Reader = await readerClass(), messages: unknown[] = [], errors: unknown[] = [];
  const reader = new Reader({ onMessage(message) { messages.push(message); }, onFailure(error) { errors.push(error); } });
  try {
    reader.push(Buffer.from('{"text":"' + 'x'.repeat(300_000) + '",invalid}\n{"id":2,"result":true}\n'));
    await assert.rejects(reader.end());
    assert.equal(messages.length, 0); assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof SyntaxError);
  } finally { await reader.close(); }
});

test("关闭解码器退休所有在途结果，超长帧显式失败", async () => {
  const Reader = await readerClass(), messages: unknown[] = [], errors: unknown[] = [];
  const reader = new Reader({ onMessage(message) { messages.push(message); }, onFailure(error) { errors.push(error); }, maxLineBytes: 1024 });
  reader.push(Buffer.alloc(1025, 0x78));
  await assert.rejects(reader.end(), /codex_app_server_protocol_line_too_large/);
  assert.equal(errors.length, 1); assert.deepEqual(messages, []);
  await reader.close();
  const active = new Reader({ onMessage(message) { messages.push(message); }, onFailure(error) { errors.push(error); } });
  active.push(Buffer.from(JSON.stringify({ result: "x".repeat(1_000_000) }) + "\n"));
  await active.close();
  assert.deepEqual(messages, []);
});

test("原始半帧不能触发背压死锁，大帧解析不调用主线程JSON.parse且心跳可运行", async t => {
  const Reader = await readerClass(), errors: unknown[] = [], backpressure: boolean[] = [];
  let decoded = 0, ticks = 0;
  const payload = Buffer.from(JSON.stringify({ result: "x".repeat(16 * 1024 * 1024) }));
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (text: string, ...args: any[]) => {
    assert.ok(text.length <= 256 * 1024, "大帧不允许在主线程解析");
    return parse(text, ...args);
  });
  const reader = new Reader({ onMessage(message) { decoded = (message.result as string).length; }, onFailure(error) { errors.push(error); }, onBackpressure(paused) { backpressure.push(paused); } });
  const pulse = setInterval(() => { ticks++; }, 1);
  try {
    for (let index = 0; index < payload.length; index += 65536) reader.push(payload.subarray(index, index + 65536));
    assert.deepEqual(backpressure, [], "无完整帧时不能暂停等待余下原始字节");
    reader.push(Buffer.from("\n"));
    await reader.end();
    assert.equal(decoded, 16 * 1024 * 1024); assert.deepEqual(errors, []);
    assert.deepEqual(backpressure, [true, false]); assert.ok(ticks > 1);
  } finally { clearInterval(pulse); await reader.close(); }
});

test("Node22目标打包Worker同样可解码stdout及大段stderr，线程退出显式失败", async t => {
  const Reader = await readerClass();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-decode-bundle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workerPath = path.join(root, "codexAppServerDecodeWorker.cjs");
  await build({ entryPoints: [fileURLToPath(new URL("../src/engines/codex-app-server/codexAppServerDecodeWorker.ts", import.meta.url))], outfile: workerPath,
    bundle: true, platform: "node", format: "cjs", target: "node22", logLevel: "silent" });
  const text = "stderr中文🙂".repeat(50_000), output: string[] = [];
  const reader = new Reader({ workerPath, onText(value) { output.push(value); }, onFailure(error) { throw error; } });
  try { reader.push(Buffer.from(text + "\r\n")); await reader.end(); assert.deepEqual(output, [text]); }
  finally { await reader.close(); }
  const brokenPath = path.join(root, "broken.cjs"); fs.writeFileSync(brokenPath, "process.exit(2);", "utf8");
  const errors: unknown[] = [];
  const broken = new Reader({ workerPath: brokenPath, onMessage() { assert.fail("must not deliver"); }, onFailure(error) { errors.push(error); } });
  try {
    broken.push(Buffer.from(JSON.stringify({ result: text }) + "\n"));
    await assert.rejects(broken.end(), /codex_app_server_decode_worker_exited/);
    assert.equal(errors.length, 1);
  } finally { await broken.close(); }
});

test("解码与故障上报双失败保留两个原因，不能由外层catch吞掉诊断异常", async () => {
  const Reader = await readerClass(), diagnostic = new Error("diagnostic failed");
  const reader = new Reader({ onMessage() {}, onFailure() { throw diagnostic; } });
  assert.throws(() => reader.push(Buffer.from("invalid\n")), (error: any) => {
    assert.ok(error instanceof AggregateError); assert.ok(error.errors[0] instanceof SyntaxError); assert.equal(error.errors[1], diagnostic); return true;
  });
  await assert.rejects(reader.end(), AggregateError);
  await reader.close();
});

test("原始字节和帧数量分别有界，超出容量明确失败而非丢弃后继续", async () => {
  const Reader = await readerClass();
  for (const payload of [Buffer.allocUnsafe(128 * 1024 * 1024 + 1), Buffer.from('{}\n'.repeat(8193))]) {
    const errors: unknown[] = [], messages: unknown[] = [];
    const reader = new Reader({ onMessage(message) { messages.push(message); }, onFailure(error) { errors.push(error); } });
    try {
      reader.push(payload);
      await assert.rejects(reader.end(), /codex_app_server_decode_capacity_exceeded/);
      assert.equal(errors.length, 1); assert.deepEqual(messages, []);
    } finally { await reader.close(); }
  }
});

test("故障owner同步重入close不能把解析失败的EOF伪装成成功", async () => {
  const Reader = await readerClass();
  let closing: Promise<void> | undefined;
  const reader = new Reader({ onMessage() { assert.fail("must fail"); }, onFailure() { closing = reader.close(); } });
  reader.push(Buffer.from("invalid\n"));
  await assert.rejects(reader.end(), SyntaxError);
  await closing;
});
