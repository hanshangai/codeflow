import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import type { ManagedServiceSnapshot, TurnId } from "@codeflowai/shared";
import {
  findManagedServiceAttempt,
  isManagedServiceFailure,
  managedServiceStateDescription,
  managedServiceStatusLabel,
  summarizeManagedServices,
} from "../src/features/chat/managedServicePresentation.ts";

/** 构造管理服务状态展示所需的最小快照。 */
function serviceSnapshot(overrides: Partial<ManagedServiceSnapshot> = {}): ManagedServiceSnapshot {
  return {
    serviceId: "build",
    status: "exited",
    pid: null,
    command: "node",
    args: [],
    workingDirectory: "D:/workspace",
    startupTimeoutMs: 30_000,
    readySummary: "exited: process-exit",
    startedAt: 1,
    readyAt: 2,
    exitedAt: 3,
    exitCode: 1,
    exitSignal: null,
    ...overrides,
  };
}

test("非零退出明确显示任务失败和退出码", () => {
  const service = serviceSnapshot({ exitCode: 4 });

  assert.equal(managedServiceStatusLabel(service), "运行失败");
  assert.equal(managedServiceStateDescription(service), "退出码 4");
  assert.equal(isManagedServiceFailure(service), true);
});

test("托管进程收到停止请求后保留待退出提示", () => {
  const service = serviceSnapshot({ status: "ready", stopDispatched: true, exitCode: null, exitedAt: null, readySummary: "ready" });
  assert.equal(managedServiceStatusLabel(service), "已请求停止");
  assert.equal(managedServiceStateDescription(service), "已发送强制停止请求");
});

test("退出码未知或有退出信号仍显示失败原因", () => {
  assert.equal(managedServiceStatusLabel(serviceSnapshot({ exitCode: null })), "运行失败");
  assert.equal(managedServiceStateDescription(serviceSnapshot({ exitCode: null })), "退出状态未知");
  assert.equal(managedServiceStateDescription(serviceSnapshot({ exitCode: null, exitSignal: "SIGTERM" })), "退出信号 SIGTERM");
});

test("进程监测标记失败时保留失败状态", () => {
  const service = serviceSnapshot({
    exitCode: 0,
    progress: { turnId: "turn-progress" as TurnId, phase: null, lastOutputAt: null, checkedAt: 4, outcome: "failed" },
  });

  assert.equal(managedServiceStatusLabel(service), "运行失败");
  assert.equal(managedServiceStateDescription(service), "任务失败");
  const pendingExit = { ...service, status: "ready" as const, exitCode: null };
  assert.equal(managedServiceStatusLabel(pendingExit), "运行失败");
  assert.equal(managedServiceStateDescription(pendingExit), "任务失败，退出状态未确认");
  assert.equal(isManagedServiceFailure({ ...pendingExit, status: "stopped" }), false);
});

test("启动失败原因与非零退出码同时展示", () => {
  const service = serviceSnapshot({
    exitCode: 1,
    readySummary: "启动失败（ENOENT）",
    startupFailure: { code: "ENOENT", requestId: "managed-start-request" },
  });

  assert.equal(managedServiceStatusLabel(service), "启动失败");
  assert.equal(managedServiceStateDescription(service), "启动失败（ENOENT） · 退出码 1 · 请求编号 managed-start-request");
});

test("工具栏折叠时不再展示失败数，紧凑面板展开仍保留失败徽标", async () => {
  const source = await readFile(new URL("../src/features/chat/components/managed-services-panel.vue", import.meta.url), "utf8");
  const chipStart = source.indexOf('class="fc-bar__chip"');
  const chipEnd = source.indexOf("</button>", chipStart);
  const chip = source.slice(chipStart, chipEnd);

  assert.notEqual(chipStart, -1);
  assert.ok(chipEnd > chipStart);
  assert.doesNotMatch(chip, /<a-badge/u);
  assert.match(chip, /:aria-label="failedCount \?/u);
  const header = source.slice(source.indexOf('class="fc-bar__header"'), source.indexOf('<template v-if="props.expanded">'));
  assert.match(header, /<a-badge v-if="failedCount && !isToolbarMode && props\.expanded" :count="failedCount" size="small"\s/u);
});

test("同名重试后详情仍指向原失败记录，原记录移除后不切到新进程", () => {
  const failed = serviceSnapshot({ startupFailure: { code: "ENOENT", requestId: "initial-request" } });
  const archived = { ...failed, serviceId: "build:failed:history", displayName: "build", stopSupported: false };
  const retry = serviceSnapshot({ status: "ready", startedAt: 20 });
  const opening = serviceSnapshot({ status: "starting" });
  assert.equal(findManagedServiceAttempt([retry, archived], failed), archived);
  assert.equal(findManagedServiceAttempt([retry, archived], opening), archived);
  assert.equal(findManagedServiceAttempt([retry], failed), null);
  assert.equal(findManagedServiceAttempt([retry], opening), null);
});

test("为启动失败回收进程后仍呈现原始失败", () => {
  const service = serviceSnapshot({ status: "stopped", exitCode: null, exitSignal: "SIGTERM", readySummary: "等待就绪超时",
    startupFailure: { code: "MANAGED_SERVICE_READY_TIMEOUT", requestId: "probe-request" } });
  assert.equal(managedServiceStatusLabel(service), "启动失败");
  assert.equal(managedServiceStateDescription(service), "等待就绪超时 · 请求编号 probe-request");
  assert.deepEqual(summarizeManagedServices([service]), { ready: 0, starting: 0, history: 1, failed: 1 });
});

test("正常退出、停止和运行状态保留原有文案", () => {
  assert.equal(managedServiceStatusLabel(serviceSnapshot({ exitCode: 0 })), "已退出");
  assert.equal(managedServiceStateDescription(serviceSnapshot({ exitCode: 0 })), "已退出");
  const legacyExit = serviceSnapshot({ exitCode: 0, exitSignal: undefined as any });
  assert.equal(managedServiceStatusLabel(legacyExit), "已退出");
  assert.equal(isManagedServiceFailure(legacyExit), false);
  assert.equal(managedServiceStatusLabel(serviceSnapshot({ status: "stopped" })), "已停止");
  assert.equal(managedServiceStatusLabel(serviceSnapshot({ status: "ready" })), "运行中");
  assert.equal(managedServiceStateDescription(serviceSnapshot({ status: "ready", readySummary: "ready" })), "已可用");
});

test("失败且尚未确认退出的任务只计入失败", () => {
  const pendingExit = serviceSnapshot({
    status: "ready",
    exitCode: null,
    progress: { turnId: "turn-progress" as TurnId, phase: null, lastOutputAt: null, checkedAt: 4, outcome: "failed" },
  });
  assert.deepEqual(summarizeManagedServices([pendingExit]), { ready: 0, starting: 0, history: 0, failed: 1 });
  assert.deepEqual(summarizeManagedServices([
    pendingExit,
    serviceSnapshot({ status: "starting" }),
    serviceSnapshot({ status: "ready" }),
    serviceSnapshot({ exitCode: 4 }),
    serviceSnapshot({ exitCode: 0 }),
    serviceSnapshot({ status: "stopped", exitCode: 4 }),
    serviceSnapshot({ exitCode: null, exitSignal: "SIGTERM" }),
  ]), { ready: 1, starting: 1, history: 4, failed: 3 });
});
