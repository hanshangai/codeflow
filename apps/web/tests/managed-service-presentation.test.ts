import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import type { ManagedServiceSnapshot, TurnId } from "@codeflowai/shared";
import {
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
  assert.equal(managedServiceStateDescription(service), "启动失败（ENOENT） · 退出码 1");
});

test("工具栏和紧凑面板折叠时都能显示失败数", async () => {
  const source = await readFile(new URL("../src/features/chat/components/managed-services-panel.vue", import.meta.url), "utf8");
  const chipStart = source.indexOf('class="fc-bar__chip"');
  const chipEnd = source.indexOf("</button>", chipStart);
  const chip = source.slice(chipStart, chipEnd);

  assert.notEqual(chipStart, -1);
  assert.ok(chipEnd > chipStart);
  assert.match(chip, /<a-badge v-if="failedCount" :count="failedCount" size="small"\s*\/>/u);
  assert.match(chip, /:aria-label="failedCount \?/u);
  const header = source.slice(source.indexOf('class="fc-bar__header"'), source.indexOf('<template v-if="props.expanded">'));
  assert.match(header, /<a-badge v-if="failedCount && !isToolbarMode" :count="failedCount" size="small"\s/u);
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
