const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CLOCK_CHECK_MS = 60_000;
const RETRY_MS = 60_000;

type Source = "startup" | "daily";

/** 依据本地墙钟在启动后及每日 03:00 触发一次七日知识线程清理。 */
export function createKnowledgeThreadRetentionSchedule(input: {
  now?: () => number;
  run(value: { cutoff: number; sources: Source[] }): Promise<void>;
  onFailure(error: unknown): void;
}) {
  const now = input.now ?? Date.now;
  let startupDue = true;
  let startupAt = now();
  let nextDaily = nextNight(now());
  let retryAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let closed = false;
  let diagnosticFailure: AggregateError | undefined;

  /** 为下一个启动、每日或失败重试检查安排有限计时器。 */
  function arm(): void {
    if (closed || diagnosticFailure) return;
    const current = now();
    const target = retryAt || Math.min(startupDue ? startupAt : Infinity, nextDaily);
    timer = setTimeout(tick, Math.max(0, Math.min(CLOCK_CHECK_MS, target - current)));
    timer.unref?.();
  }

  /** 执行到期清理并在失败时保留重试水位。 */
  function check(): Promise<void> {
    if (closed) return Promise.resolve();
    if (diagnosticFailure) return Promise.reject(diagnosticFailure);
    if (active) return active;
    const current = now();
    const sources: Source[] = [];
    if (startupDue && current >= startupAt) sources.push("startup");
    if (current >= nextDaily) sources.push("daily");
    if (!sources.length) return Promise.resolve();
    const operation = input.run({ cutoff: current - RETENTION_MS, sources }).then(() => {
      if (sources.includes("startup")) startupDue = false;
      if (sources.includes("daily")) nextDaily = nextNight(now());
      retryAt = 0;
    }).finally(() => { active = undefined; });
    active = operation;
    return operation;
  }

  /** 定时边界记录失败后延迟重试，不继续同一轮删除批次。 */
  function tick(): void {
    timer = undefined;
    if (closed) return;
    void check().catch(error => {
      try { input.onFailure(error); }
      catch (diagnostic) {
        diagnosticFailure = new AggregateError([error, diagnostic], "KNOWLEDGE_THREAD_RETENTION_DIAGNOSTIC_FAILED", { cause: error });
      }
      retryAt = now() + RETRY_MS;
    }).finally(arm);
  }

  return {
    check,
    /** 延迟启动扫描，避免恢复和首屏操作期间争用数据库。 */
    start(delayMs = 60_000): void {
      if (timer || closed) return;
      startupAt = now() + Math.max(0, delayMs);
      arm();
    },
    /** 退出时停止派发，等待已开始扫描和删除请求收口。 */
    async close(): Promise<void> {
      closed = true;
      if (timer) clearTimeout(timer);
      await active;
      if (diagnosticFailure) throw diagnosticFailure;
    },
  };
}

/** 解析下一个本地 03:00，避免把夏令时当天按固定 24 小时计算。 */
function nextNight(timestamp: number): number {
  const current = new Date(timestamp);
  const next = new Date(current.getFullYear(), current.getMonth(), current.getDate(), 3);
  if (next.getTime() <= timestamp) next.setDate(next.getDate() + 1);
  return next.getTime();
}
