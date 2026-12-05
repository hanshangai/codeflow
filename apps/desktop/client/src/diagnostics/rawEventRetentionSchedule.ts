const RETENTION_MS = 72 * 60 * 60 * 1000;
const CLOCK_CHECK_MS = 60_000;
type State = { startup?: string; night?: string; pendingNight?: string };
type Source = "startup" | "night";
export type RawEventRetentionRun = { sources: Source[]; cutoff: number; signal: AbortSignal };

/** 按本地日历生成可排序日期，避免把夏令时当天当作固定 24 小时。 */
function day(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, "0")).join("-");
}

/** 每个日期单独构造本地 03:00，夏令时调整不会被带到相邻日期。 */
function nightAt(date: Date, offset = 0): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset, 3);
}

/** 只允许已完成的启动与夜间检查水位，损坏状态需明确失败。 */
function readState(value: unknown): State {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    !Object.entries(value).every(([key, date]) => {
      if (key !== "startup" && key !== "night" && key !== "pendingNight" ||
        typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) return false;
      const utc = new Date(`${date}T00:00:00Z`);
      return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0, 10) === date;
    })) throw new Error("RAW_RETENTION_SCHEDULE_STATE_INVALID");
  return value;
}

/** 一个 Client 只运行一轮清理，完成后原子保存本地触发水位。 */
export function createRawEventRetentionSchedule(input: {
  now?: () => Date;
  read(): Promise<unknown>;
  write(value: State): Promise<void>;
  run(value: RawEventRetentionRun): Promise<void>;
  onFailure(error: unknown): void;
}) {
  const now = input.now ?? (() => new Date());
  const controller = new AbortController();
  let started: Date | undefined, state: State | undefined, active: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextCheck = 0;
  let diagnosticFailure: AggregateError | undefined;

  /** 曾经跨过本地 03:00 才补跑，长休眠只处理最近一档。 */
  function nightDue(current: Date): string | undefined {
    const today = nightAt(current);
    const night = today > current ? nightAt(current, -1) : today;
    return started && started < night ? day(night) : undefined;
  }

  /** 以完成事实去重；中断重启时安全续查尚未完成的日期。 */
  function check(): Promise<void> {
    if (controller.signal.aborted) return Promise.resolve();
    if (diagnosticFailure) return Promise.reject(diagnosticFailure);
    if (active) return active;
    started ??= now();
    const operation = (async () => {
      const current = now();
      state ??= readState(await input.read());
      if (controller.signal.aborted) return;
      const startup = day(started!);
      const due = nightDue(current);
      const night = due && (!state.pendingNight || due > state.pendingNight) ? due : state.pendingNight;
      const sources: Source[] = [];
      if (!state.startup || startup > state.startup) sources.push("startup");
      if (night && (!state.night || night > state.night)) sources.push("night");
      if (!sources.length) return;
      if (sources.includes("night") && state.pendingNight !== night) {
        const scheduled = { ...state, pendingNight: night };
        await input.write(scheduled);
        state = scheduled;
        if (controller.signal.aborted) return;
      }
      await input.run({ sources, cutoff: current.getTime() - RETENTION_MS, signal: controller.signal });
      if (controller.signal.aborted) return;
      const completed = { ...state, ...(sources.includes("startup") ? { startup } : {}) };
      if (night && sources.includes("night")) {
        completed.night = night;
        delete completed.pendingNight;
      }
      await input.write(completed);
      state = completed;
    })().finally(() => { active = undefined; });
    active = operation;
    return operation;
  }

  /** 最迟一分钟复核墙钟，正常运行时在 03:00 到点触发。 */
  function arm(): void {
    const current = now();
    const today = nightAt(current);
    const night = today <= current ? nightAt(current, 1) : today;
    timer = setTimeout(tick, Math.max(0, nextCheck > current.getTime()
      ? Math.min(CLOCK_CHECK_MS, nextCheck - current.getTime())
      : Math.min(CLOCK_CHECK_MS, night.getTime() - current.getTime())));
    timer.unref?.();
  }

  /** 失败终止当前轮次并上报，下一次定期检查才能再试。 */
  function tick(): void {
    timer = undefined;
    if (controller.signal.aborted) return;
    if (now().getTime() < nextCheck) { arm(); return; }
    void check().then(() => {
      nextCheck = 0;
      if (!controller.signal.aborted) arm();
    }, error => {
      try { input.onFailure(error); }
      catch (logError) {
        diagnosticFailure = new AggregateError([error, logError], "RAW_RETENTION_DIAGNOSTIC_FAILED", { cause: error });
        return;
      }
      nextCheck = now().getTime() + CLOCK_CHECK_MS;
      if (!controller.signal.aborted) arm();
    });
  }

  /** 同步禁止新派发，允许退出流程稍后等待已派发批次。 */
  function stop(): void {
    controller.abort();
    if (timer) clearTimeout(timer);
  }

  return {
    check,
    stop,
    /** 放行后登记，延迟启动工作，避免和恢复及首屏争用。 */
    start(delayMs = 60_000): void {
      if (started || controller.signal.aborted) return;
      started = now();
      nextCheck = started.getTime() + delayMs;
      arm();
    },
    /** 禁止后续批次，等待已派发轮次收口。 */
    async close(): Promise<void> {
      stop();
      await active;
      if (diagnosticFailure) throw diagnosticFailure;
    },
  };
}
