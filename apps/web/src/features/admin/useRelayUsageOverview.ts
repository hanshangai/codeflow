import { onScopeDispose, ref, shallowRef, watch } from "vue";
import type { RelaySelfBalancesResponseBody, RelaySelfUsageResponseBody } from "@codeflowai/shared";
import { createCancelledRequestError, isCancelledRequestError } from "../../api/request";
import { formatRelayUsdUnitsAsYuan } from "../account/relayUsdUnits";

export type RelayUsageOverview = RelaySelfUsageResponseBody & { balances: RelaySelfBalancesResponseBody };

let cached: { key: string; overview: RelayUsageOverview } | null = null;

/** 余额读取成功但未分配额度时显示零。读取前保留未知状态。 */
export function resolveEnterpriseBalanceText(enterpriseId: string | null, balances: RelaySelfBalancesResponseBody | null): string {
  if (balances?.enterprise) return formatRelayUsdUnitsAsYuan(balances.enterprise.remainingUsdUnits);
  if (!enterpriseId) return "未加入企业";
  return balances ? formatRelayUsdUnitsAsYuan("0") : "—";
}

/** 回到页面立即复用同账号缓存，换账号和离开页面均停止旧请求。 */
export function useRelayUsageOverview(
  scope: () => string | null,
  read: (signal: AbortSignal) => Promise<RelayUsageOverview>,
  reportError?: (error: unknown) => void,
) {
  /** 缓存只用于匹配的账号及企业。 */
  const readCache = (key: string | null) => cached && cached.key === key ? cached.overview : null;
  const overview = shallowRef(readCache(scope()));
  const loading = ref(false);
  const error = ref("");
  let pending: AbortController | null = null;

  watch(scope, key => {
    pending?.abort(createCancelledRequestError("scope-change"));
    pending = null;
    overview.value = readCache(key);
    loading.value = false;
    error.value = "";
  }, { flush: "sync" });
  onScopeDispose(() => {
    pending?.abort(createCancelledRequestError("component-unmount"));
    pending = null;
  });

  /** 后台及手动刷新共用入口，更新失败仍展示最近一次成功结果。 */
  async function refresh(): Promise<void> {
    const key = scope();
    if (!key) return;
    pending?.abort(createCancelledRequestError("scope-change"));
    const controller = new AbortController();
    pending = controller;
    loading.value = true;
    error.value = "";
    try {
      const result = await read(controller.signal);
      if (pending !== controller) return;
      cached = { key, overview: result };
      overview.value = result;
    } catch (cause) {
      if (pending !== controller || isCancelledRequestError(cause)) return;
      error.value = cause instanceof Error ? cause.message : "余额概览加载失败";
      reportError?.(cause);
    } finally {
      if (pending === controller) {
        pending = null;
        loading.value = false;
      }
    }
  }

  return { overview, loading, error, refresh };
}
