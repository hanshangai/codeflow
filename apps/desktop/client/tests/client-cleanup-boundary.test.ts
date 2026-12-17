import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import ts from "typescript";
import { EventEmitter } from "node:events";
import { runClientAsyncCleanupStep, runClientCleanupStep } from "../src/runtime/clientCleanup.js";
import { installSuperpowersIfMissing } from "../src/skills/superpowersAutoInstaller.js";

test("同步关闭忽略诊断故障，仍保留真实清理失败", () => {
  let released = false;
  const business = new Error("CLOSE_FAILED");
  assert.throws(() => runClientCleanupStep(() => { released = true; throw business; }, phase => {
    if (phase === "start") throw undefined;
    throw 0;
  }), error => {
    assert.equal(error, business); return true;
  });
  assert.equal(released, true);
});

test("异步释放等待真实收口，诊断再错保持业务原对象", async () => {
  let release!: () => void, done = false;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const business = Object.freeze(new Error("SESSION_CLOSE_FAILED"));
  const result = runClientAsyncCleanupStep(async () => { await pending; done = true; throw business; }, phase => {
    if (phase === "fail") throw false;
  });
  const rejected = assert.rejects(result, error => {
    assert.equal(error, business); return true;
  });
  await Promise.resolve(); assert.equal(done, false);
  release(); await rejected; assert.equal(done, true);
});

test("健康关闭保start/success顺序，单一清理错误保持身份", () => {
  const phases: string[] = [];
  runClientCleanupStep(() => phases.push("cleanup"), phase => phases.push(phase));
  assert.deepEqual(phases, ["start", "cleanup", "success"]);
  const original = Object.freeze(new Error("CLOSE_FAILED"));
  assert.throws(() => runClientCleanupStep(() => { throw original; }, () => {}), error => error === original);
});

/** 运行启动入口的真实关闭函数，仅替换资源和进程退出，不启动 Client。 */
function shutdownFixture(failStep: string, configure?: (dependencies: Record<string, any>) => void) {
  const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const tree = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
  const ownerNames = ["createEventIndexRuntime", "installSuperpowersForWorkspace", "scheduleSuperpowersInstall", "shutdownAndExit"];
  const declarations = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && ownerNames.includes(node.name.text)) declarations.set(node.name.text, node.getText(tree));
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && ownerNames.includes(node.name.text)) {
      declarations.set(node.name.text, `const ${node.getText(tree)};`);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.equal(declarations.size, ownerNames.length);
  const code = ts.transpileModule(ownerNames.map(name => declarations.get(name)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const released: string[] = [];
  const diagnostics: Array<{ step: string; phase: string; data: Record<string, unknown> }> = [];
  const resource = (name: string) => ({ stop() {}, dispose() { released.push(name); },
    async stopAndDrain() { released.push(name); }, async close() { released.push(name); } });
  const buffer = () => ({ getPendingCount: () => 0, dispose() {} });
  const dependencies = {
    config: { clientId: "client" }, process: Object.assign(new EventEmitter(), { pid: 1, connected: false }), logger: { info() {} },
    workspaces: new Map(), eventPipeline: null, databaseWriter: null,
    runClientCleanupStep, runClientAsyncCleanupStep,
    describeWorkspaceApiFailure: (error: unknown) => ({ rootCause: { type: typeof error } }),
    describeClientErrorTree: (error: unknown) => ({ type: typeof error }),
    logClientStep: (_level: string, step: string, phase: string, _message: string, data: Record<string, unknown>) => {
      if (step === failStep) throw 0;
      diagnostics.push({ step, phase, data });
    },
    workspaceMigrationService: resource("migration"), conversationEventAckBuffer: buffer(), rawEventAckBuffer: buffer(), threadTouchBuffer: buffer(),
    lastEventLoopLagSnapshot: null, desktopLifecycle: null, hostRpcHttpTransport: resource("http"), transport: resource("transport"),
    localEventRelay: resource("relay"), scheduledTaskScheduler: resource("scheduler"),
    orchEngine: { ...resource("engine"), requestDesktopQuitStops() {}, async stopAllManagedTurnTasks() {}, async disposeManagedServices() {} },
    eventFlowMonitor: resource("monitor"), dbCleanup: null, stopEventLoopLagMonitor() {}, rawEventRetention: resource("retention"),
    knowledgeThreadRetentionSchedule: resource("knowledgeRetention"),
    async waitForKnowledgeUpdateCheck() {}, async stopKnowledgeGenerationForUpdate() {},
    pendingReminderDirtyWorkspaces: new Set(), desktopCloudAccount: null,
    queueDispatcher: { async waitForIdle() {} }, sessions: resource("sessions"),
    runtime: { async waitForIdle() {}, trackWork: undefined as unknown },
    workspaceOperationGate: { beginActivity: () => () => released.push("skills") },
    installSuperpowersIfMissing, markCurrentClientDaemonStartup() {}, toErrorLogValue: (error: unknown) => error,
    superpowersDownloadController: new AbortController(),
    drainOrdinaryTurnExecutions: async (_sessions: object) => {},
    retiredCredentialDrains: [], retiredCredentialFailures: [], workspaceMigrationIndexCoordinator: resource("migrationIndex"),
    workspacePathIndex: resource("pathIndex"), codeAttributionSyncWorker: null, codeAttributionRetentionWorker: null,
    openedClientDbReader: resource("reader"), controlledExperiments: resource("experiments"),
    db: { close() { released.push("database"); } }, clientProcessLock: { release() { released.push("lock"); } },
    closeCredentialStore() {},
    exitAfterLogFlush: async (exitCode: number) => exitCode,
  };
  configure?.(dependencies);
  const owners = new Function(...Object.keys(dependencies), `let shutdownRequested = false, reminderDirtyTimer = null;
    ${code}\nreturn { shutdownAndExit, scheduleSuperpowersInstall, createEventIndexRuntime };`)(...Object.values(dependencies));
  return { run: owners.shutdownAndExit as (reason: string, code: number) => Promise<number>,
    scheduleSuperpowersInstall: owners.scheduleSuperpowersInstall as (workspaceId: string) => void,
    useEventIndex: () => Object.assign(dependencies.runtime, owners.createEventIndexRuntime()), diagnostics, released, dependencies };
}

for (const scenario of ["下载失败", "退出时仍在下载"]) {
  test(`自动安装${scenario}，保留安装失败并正常关库`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "client-superpowers-shutdown-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const workspaceId = "client:skills";
    const f = shutdownFixture("none", deps => { deps.workspaces.set(workspaceId, root); });
    f.useEventIndex();
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    f.dependencies.workspaceOperationGate.beginActivity = () => () => { f.released.push("skills"); released.resolve(); };
    let downloadSignal: AbortSignal | undefined;
    const completeDownload = Promise.withResolvers<Response>();
    t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
      downloadSignal = options.signal ?? undefined;
      started.resolve();
      if (scenario === "下载失败") throw new TypeError("controlled fetch failure");
      options.signal?.addEventListener("abort", () => completeDownload.reject(options.signal?.reason), { once: true });
      return completeDownload.promise;
    });
    f.scheduleSuperpowersInstall(workspaceId);
    await started.promise;
    if (scenario === "下载失败") await released.promise;
    const stopping = f.run("desktop_quit", 0);
    if (scenario === "退出时仍在下载") {
      await new Promise(setImmediate);
      const aborted = downloadSignal?.aborted;
      if (!aborted) completeDownload.reject(new TypeError("controlled fetch failure"));
      assert.equal(await stopping, 0, inspect(f.diagnostics.filter(row => row.phase === "fail"), { depth: 4 }));
      assert.equal(aborted, true);
    } else {
      assert.equal(await stopping, 0, inspect(f.diagnostics.filter(row => row.phase === "fail"), { depth: 4 }));
    }
    assert.deepEqual(f.released.filter(name => ["skills", "database", "lock"].includes(name)), ["skills", "database", "lock"]);
    assert.ok(f.diagnostics.some(row => row.step === "workspace.superpowers_install" && row.phase === "fail"
      && row.data.requestId === `workspace-create:${workspaceId}`));
    assert.deepEqual(fs.readdirSync(root), []);
  });
}

test("技能下载失败且临时资源未清理时阻止正常退出", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "client-superpowers-shutdown-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceId = "client:skills";
  const f = shutdownFixture("none", deps => { deps.workspaces.set(workspaceId, root); });
  f.useEventIndex();
  const cleanup = Promise.withResolvers<string>();
  const rm = fs.promises.rm.bind(fs.promises);
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("controlled fetch failure"); });
  t.mock.method(fs.promises, "rm", async (target: string, options: Parameters<typeof rm>[1]) => {
    if (path.basename(target).startsWith("codeflowai-community-obra-superpowers-")) {
      cleanup.resolve(target);
      throw new Error("TEMP_CLEANUP_FAILED");
    }
    return rm(target, options);
  });
  f.scheduleSuperpowersInstall(workspaceId);
  const tempDirectory = await cleanup.promise;
  t.after(() => rm(tempDirectory, { recursive: true, force: true }));
  assert.equal(await f.run("desktop_quit", 0), 1);
  assert.equal(f.released.includes("database"), false);
  assert.equal(f.released.includes("lock"), false);
  assert.ok(f.diagnostics.some(row => row.step === "shutdown.event_index_drain" && row.phase === "fail"));
});

test("关闭在原会话及编排尾链停止生产后再等待事件索引，避免迟到通知越过DB关闭", async () => {
  let finished = false, ordinaryFinished = false;
  const f = shutdownFixture("none", dependencies => {
    dependencies.drainOrdinaryTurnExecutions = async (sessions: object) => {
      assert.equal(sessions, dependencies.sessions); assert.equal(finished, true); ordinaryFinished = true;
    };
  });
  f.dependencies.sessions.stopAndDrain = async () => { await Promise.resolve(); finished = true; };
  f.dependencies.runtime.waitForIdle = async () => { assert.equal(ordinaryFinished, true); };
  assert.equal(await f.run("test", 0), 0);
});

for (const owner of ["desktop", "migration", "pathIndex"]) {
  test(`${owner}排空失败仍释放其它独立资源，未确认前不主动关库或释放进程锁`, async () => {
    const failure = new Error("RESOURCE_DRAIN_FAILED");
    const f = shutdownFixture("none", dependencies => {
      if (owner === "desktop") dependencies.desktopLifecycle = { async drainRequests() { throw failure; } };
    });
    if (owner === "migration") f.dependencies.workspaceMigrationService.stopAndDrain = async () => { throw failure; };
    if (owner === "pathIndex") f.dependencies.workspacePathIndex.dispose = () => { throw failure; };
    assert.equal(await f.run("test", 0), 1);
    for (const name of ["sessions", "reader"]) assert.ok(f.released.includes(name), name);
    assert.equal(f.released.includes("database"), false); assert.equal(f.released.includes("lock"), false);
  });
}

test("清理总预算耗尽后仍独立上报失败阶段", async () => {
  let now = 0;
  const phases: string[] = [];
  const f = shutdownFixture("none", dependencies => {
    dependencies.Date = { now: () => now };
    const parent = dependencies.process;
    parent.connected = true;
    dependencies.desktopLifecycle = {
      async drainRequests() {},
      async reportShutdownFailure(phase: string) {
        phases.push(phase);
        parent.connected = false;
      },
    };
  });
  f.dependencies.rawEventRetention.dispose = async () => { now = 25_000; throw new Error("RETENTION_STOP_FAILED"); };
  const stopping = f.run("desktop_exit", 0);
  await new Promise(setImmediate);
  f.dependencies.process.connected = false;
  f.dependencies.process.emit("disconnect");
  assert.equal(await stopping, 1);
  assert.deepEqual(phases, ["raw_event_retention_stop"]);
});

test("进程锁释放失败仍上报阶段，并按非零退出码关闭", async () => {
  const phases: string[] = [];
  const f = shutdownFixture("none", dependencies => {
    dependencies.process.connected = true;
    dependencies.desktopLifecycle = {
      async drainRequests() {},
      async reportShutdownFailure(phase: string) { phases.push(phase); },
    };
    dependencies.clientProcessLock.release = () => { throw new Error("LOCK_RELEASE_FAILED"); };
  });
  assert.equal(await f.run("desktop_exit", 0), 1);
  assert.deepEqual(phases, ["process_lock_release"]);
});

test("数据库关闭失败保留进程锁，避免未退出时允许第二个writer进入", async () => {
  const f = shutdownFixture("none");
  f.dependencies.db.close = () => { throw 0; };
  assert.equal(await f.run("test", 0), 1);
  assert.equal(f.released.includes("lock"), false);
});

test("写入器关闭失败阻止正常退出并保留进程锁", async () => {
  const f = shutdownFixture("none", dependencies => {
    dependencies.databaseWriter = { async close() { throw new Error("WRITER_CLOSE_FAILED"); } };
  });
  assert.equal(await f.run("desktop_exit", 0), 1);
  assert.equal(f.released.includes("database"), false);
  assert.equal(f.released.includes("lock"), false);
});


for (const step of ["shutdown.begin", "shutdown.complete"]) {
  test(`真实关闭入口 ${step} 诊断失败只告警，仍正常释放资源并退出`, async () => {
    const f = shutdownFixture(step);
    assert.equal(await f.run("test", 0), 0);
    for (const name of ["sessions", "engine", "reader", "database", "lock"]) assert.ok(f.released.includes(name), name);
  });
}

test("普通关闭等待托管服务真实停止，再排空事件和关闭数据库", async () => {
  let enter!: () => void, release!: () => void, serviceStopped = false;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const f = shutdownFixture("none", dependencies => {
    dependencies.orchEngine.disposeManagedServices = async (reason: string) => {
      assert.equal(reason, "client-shutdown"); enter(); await pending; serviceStopped = true;
    };
    dependencies.runtime.waitForIdle = async () => { assert.equal(serviceStopped, true); };
  });
  const stopping = f.run("desktop_exit", 0);
  await Promise.race([entered, stopping.then(() => { throw new Error("MANAGED_SERVICES_NOT_DRAINED"); })]);
  assert.equal(f.released.includes("database"), false);
  release(); assert.equal(await stopping, 0);
  assert.equal(f.released.includes("database"), true);
});

test("托管服务释放失败向壳报告阶段，并保留数据库、进程锁和父链", async () => {
  const reported: string[] = [];
  const f = shutdownFixture("none", dependencies => {
    dependencies.process.connected = true;
    dependencies.desktopLifecycle = {
      async drainRequests() {},
      async reportShutdownFailure(phase: string) { reported.push(phase); },
    };
    dependencies.orchEngine.disposeManagedServices = async () => { throw new Error("SERVICE_STOP_FAILED"); };
  });
  let settled = false;
  const stopping = f.run("desktop_exit", 0).then(code => { settled = true; return code; });
  await new Promise(setImmediate);
  assert.equal(f.released.includes("reader"), true);
  assert.equal(f.released.includes("database"), false);
  assert.equal(f.released.includes("lock"), false);
  assert.deepEqual(reported, ["managed_services_drain"]);
  assert.equal(settled, false);
  f.dependencies.process.connected = false;
  f.dependencies.process.emit("disconnect");
  assert.equal(await Promise.race([stopping, new Promise(resolve => setImmediate(() => resolve("STILL_WAITING_FOR_DEAD_PARENT")))]), 1);
});
