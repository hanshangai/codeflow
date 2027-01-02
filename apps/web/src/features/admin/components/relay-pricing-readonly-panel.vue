<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ENGINE_MODEL_PROVIDERS, getEngineModelInfo, type EngineModelProviderId, type RelayModelPriceView, type RelayOfficialPricePeriod, type RelayOfficialPriceReference } from "@codeflowai/shared";
import { getPublicRelayPricingCurrent } from "../../../api/relay-pricing";
import { createApiResultError, isApiResultError, isCancelledRequestError } from "../../../api/request";
import { useApiContext } from "../../../composables/useApiContext";
import { getDesktopBridge, subscribeDesktopEvents } from "../../../services/desktop";
import { createBrowserUuid } from "../../../utils/browserUuid";

type PriceValues = {
  cached: number;
  uncached: number;
  output: number;
};

type DisplayRow = {
  key: string;
  kind: "official" | "subsidized" | "regular";
  label: string;
  detail?: string;
  note?: string;
  prices: PriceValues;
};

type DisplaySection = {
  key: string;
  title: string;
  subtitle?: string;
  rows: DisplayRow[];
};

const { ctx } = useApiContext();
const rows = ref<RelayModelPriceView[]>([]);
const loading = ref(false);
const errorText = ref("");
let loadRequest = 0;
let unsubscribePricing: (() => void) | null = null;

/** 刷新前清除旧价；失败持久展示并抛给 Vue 边界，下一次刷新可重试；只接收最新一次请求结果。 */
async function load(): Promise<void> {
  const requestId = createBrowserUuid();
  const request = ++loadRequest;
  loading.value = true;
  rows.value = [];
  errorText.value = "";
  try {
    const result = await getPublicRelayPricingCurrent(ctx.value);
    if (request !== loadRequest) return;
    if (!result.ok) throw createApiResultError(result);
    rows.value = result.rows;
  } catch (error) {
    if (request !== loadRequest) return;
    // 请求取消不展示为业务错误。
    if (isCancelledRequestError(error)) return;
    errorText.value = error instanceof Error ? error.message : String(error);
    const details = isApiResultError(error) && error.details && typeof error.details === "object"
      ? error.details as { requestId?: string } : undefined;
    console.error("[PUBLIC_RELAY_PRICING_FAILED]", {
      code: isApiResultError(error) ? error.code : "PUBLIC_RELAY_PRICING_FAILED",
      requestId: details?.requestId || requestId,
      path: "/api/public/relay/pricing/current",
      rootCause: errorText.value,
    });
    // 失败已由面板 alert 展示，不再向全局抛出未处理拒绝。
  } finally {
    if (request === loadRequest) loading.value = false;
  }
}

/** 将稳定供应商标识映射为公开名称，旧数据缺失时保留明确占位。 */
function providerLabel(value: unknown): string {
  return ENGINE_MODEL_PROVIDERS[String(value ?? "") as EngineModelProviderId]?.providerLabel ?? "待补齐";
}

/** 优先展示模型目录里的中文名，目录缺失或已下线时回退到配置的模型版本。 */
function resolveDisplayName(row: RelayModelPriceView): string {
  const engine = row.providerId ? ENGINE_MODEL_PROVIDERS[row.providerId]?.engines[0] : undefined;
  const displayName = engine ? getEngineModelInfo(engine, row.modelVersion)?.displayName : null;
  if (!displayName || displayName.includes("（已下线）")) return row.modelVersion;
  return displayName;
}

/** 归一化官方参考价，只有存在折扣、说明或时段时才参与用户端展示。 */
function officialReferenceOf(row: RelayModelPriceView & { officialPriceReference?: RelayOfficialPriceReference | null }): {
  discountLabel: string;
  billingNote: string;
  periods: RelayOfficialPricePeriod[];
} | null {
  const reference = row.officialPriceReference;
  if (!reference || typeof reference !== "object") return null;
  const discountLabel = String(reference.discountLabel ?? "").trim();
  const billingNote = String(reference.billingNote ?? "").trim();
  const periods = Array.isArray(reference.periods)
    ? reference.periods.filter(period => period && typeof period.label === "string" && period.label.trim())
    : [];
  if (!discountLabel && !billingNote && periods.length === 0) return null;
  return { discountLabel, billingNote, periods };
}

/** 官方参考价的高峰时间段（北京时间）；时段配置无时间字段，由用户端固定补充展示。 */
const OFFICIAL_PEAK_TIME_RANGE = "北京时间 08:30–次日 00:30";

/** 仅「高峰」时段附带时间段说明，其余时段保持原名称。 */
function officialPeriodDetail(label: string): string {
  return label.includes("高峰") ? `${label}（${OFFICIAL_PEAK_TIME_RANGE}）` : label;
}

function priceValues(row: RelayModelPriceView): PriceValues {
  return {
    cached: row.inputCachedPriceMilliYuanPerMillionTokens,
    uncached: row.inputUncachedPriceMilliYuanPerMillionTokens,
    output: row.outputPriceMilliYuanPerMillionTokens,
  };
}

/** 金额按元 / 百万 Token 展示：保留有效小数，至少两位，最多三位。 */
function formatPrice(milliYuan: number): string {
  const value = Number(milliYuan);
  if (!Number.isFinite(value) || value < 0) return "-";
  const fixed = (value / 1000).toFixed(3);
  const trimmed = fixed.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  const [integerPart, decimalPart = ""] = trimmed.split(".");
  const decimals = decimalPart.padEnd(2, "0").slice(0, Math.max(2, decimalPart.length));
  return `¥${integerPart}.${decimals}`;
}

const sections = computed<DisplaySection[]>(() => {
  const officialSections: DisplaySection[] = [];
  const regularGroups = new Map<string, { first: RelayModelPriceView; rows: Map<string, RelayModelPriceView[]> }>();
  for (const row of rows.value as Array<RelayModelPriceView & { officialPriceReference?: RelayOfficialPriceReference | null }>) {
    const reference = officialReferenceOf(row);
    if (reference) {
      const items: DisplayRow[] = reference.periods.map((period, index) => ({
        key: `${row.id}:official:${index}`,
        kind: "official",
        label: "官方原价",
        detail: officialPeriodDetail(period.label),
        prices: {
          cached: period.inputCachedPriceMilliYuanPerMillionTokens,
          uncached: period.inputUncachedPriceMilliYuanPerMillionTokens,
          output: period.outputPriceMilliYuanPerMillionTokens,
        },
      }));
      items.push({
        key: `${row.id}:codeflow`,
        kind: "subsidized",
        label: "CodeFlow 补贴价",
        note: reference.billingNote ? `（${reference.billingNote}）` : undefined,
        prices: priceValues(row),
      });
      officialSections.push({
        key: `official:${row.id}`,
        title: resolveDisplayName(row),
        subtitle: reference.periods.length ? "官方价与 CodeFlow 补贴价对比" : undefined,
        rows: items,
      });
      continue;
    }
    const providerKey = `${row.providerId ?? "unknown"}:${row.modelVendor || ""}`;
    let group = regularGroups.get(providerKey);
    if (!group) {
      group = { first: row, rows: new Map() };
      regularGroups.set(providerKey, group);
    }
    const priceKey = `${row.inputCachedPriceMilliYuanPerMillionTokens}|${row.inputUncachedPriceMilliYuanPerMillionTokens}|${row.outputPriceMilliYuanPerMillionTokens}`;
    const list = group.rows.get(priceKey) ?? [];
    list.push(row);
    group.rows.set(priceKey, list);
  }
  const regularSections: DisplaySection[] = [];
  for (const [providerKey, group] of regularGroups) {
    const allRows = [...group.rows.values()].flat();
    const isGpt = allRows.length > 0 && allRows.every(row => row.modelVersion.toLowerCase().startsWith("gpt-"));
    const title = isGpt ? "GPT 模型" : `${providerLabel(group.first.providerId)} 模型`;
    const items: DisplayRow[] = [];
    for (const [priceKey, list] of group.rows) {
      const first = list[0]!;
      items.push({
        key: `${providerKey}:${priceKey}`,
        kind: "regular",
        label: list.map(resolveDisplayName).join(" / "),
        prices: priceValues(first),
      });
    }
    regularSections.push({ key: providerKey, title, rows: items });
  }
  return [...officialSections, ...regularSections];
});

const promo = computed(() => {
  for (const row of rows.value as Array<RelayModelPriceView & { officialPriceReference?: RelayOfficialPriceReference | null }>) {
    const reference = officialReferenceOf(row);
    if (reference?.discountLabel) {
      const vendor = row.modelVendor || providerLabel(row.providerId);
      return { label: `${vendor} 补贴价`, main: reference.discountLabel };
    }
  }
  return null;
});

const updatedDate = computed(() => {
  const timestamps = rows.value
    .map(row => Number(row.updatedAt))
    .filter(timestamp => Number.isFinite(timestamp) && timestamp > 0);
  if (!timestamps.length) return "";
  const date = new Date(Math.max(...timestamps));
  if (Number.isNaN(date.getTime())) return "";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
});

/** 桌面端订阅 Client 转发价格目录变化事件；浏览器没有桌面桥时只保留首屏加载。 */
onMounted(async () => {
  const bridge = getDesktopBridge();
  if (typeof bridge?.onEvent === "function") {
    unsubscribePricing = subscribeDesktopEvents(event => {
      if (event.t === "relayPricing.changed") void load();
    });
  }
  await load();
});

onBeforeUnmount(() => {
  loadRequest++;
  unsubscribePricing?.();
  unsubscribePricing = null;
});
</script>

<template>
  <section class="relay-pricing-readonly-panel">
    <header class="relay-pricing-readonly-panel__heading">
      <div class="relay-pricing-readonly-panel__title">
        <div class="relay-pricing-readonly-panel__brandline">
          <span class="relay-pricing-readonly-panel__brand">CodeFlow</span>
          <span v-if="promo" class="relay-pricing-readonly-panel__chip">Token 补贴</span>
        </div>
        <h2>模型 Token 价格</h2>
        <p class="relay-pricing-readonly-panel__sub">CodeFlow 内置模型服务 · 无需自备 Key · 按实际用量计费</p>
      </div>
      <div class="relay-pricing-readonly-panel__heading-side">
        <div v-if="promo" class="relay-pricing-readonly-panel__promo">
          <span class="relay-pricing-readonly-panel__promo-label">{{ promo.label }}</span>
          <span class="relay-pricing-readonly-panel__promo-main">{{ promo.main }}</span>
        </div>
        <div class="relay-pricing-readonly-panel__meta">
          单位：元 / 百万 Token<span v-if="updatedDate"> · 更新于 {{ updatedDate }}</span>
        </div>
      </div>
    </header>

    <a-alert v-if="errorText" type="error" show-icon :message="errorText">
      <template #action><a-button size="small" @click="load">重试</a-button></template>
    </a-alert>
    <div v-else-if="loading" class="relay-pricing-readonly-panel__state">加载中…</div>
    <div v-else class="relay-pricing-readonly-panel__scroll">
      <table v-if="sections.length" class="relay-pricing-readonly-panel__table">
        <thead>
          <tr>
            <th class="relay-pricing-readonly-panel__model-cell">模型 / 价格</th>
            <th>缓存命中输入</th>
            <th>输入（未命中缓存）</th>
            <th>输出</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="section in sections" :key="section.key">
            <tr class="relay-pricing-readonly-panel__group">
              <td colspan="4">
                <div class="relay-pricing-readonly-panel__group-title">{{ section.title }}</div>
                <div v-if="section.subtitle" class="relay-pricing-readonly-panel__group-sub">{{ section.subtitle }}</div>
              </td>
            </tr>
            <tr
              v-for="row in section.rows"
              :key="row.key"
              :class="['relay-pricing-readonly-panel__row', `relay-pricing-readonly-panel__row--${row.kind}`]"
            >
              <td class="relay-pricing-readonly-panel__model-cell">
                <div class="relay-pricing-readonly-panel__row-label">
                  {{ row.label }}<span v-if="row.detail" class="relay-pricing-readonly-panel__row-detail">{{ row.detail }}</span>
                </div>
                <div v-if="row.note" class="relay-pricing-readonly-panel__row-note">{{ row.note }}</div>
              </td>
              <td>{{ formatPrice(row.prices.cached) }}</td>
              <td>{{ formatPrice(row.prices.uncached) }}</td>
              <td>{{ formatPrice(row.prices.output) }}</td>
            </tr>
          </template>
        </tbody>
      </table>
      <div v-else class="relay-pricing-readonly-panel__state">暂无模型价格</div>
    </div>
  </section>
</template>

<style scoped>
.relay-pricing-readonly-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  padding: 16px;
}

.relay-pricing-readonly-panel__heading {
  flex: 0 0 auto;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 12px;
}

.relay-pricing-readonly-panel__brandline {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.relay-pricing-readonly-panel__brand {
  font-size: 13px;
  font-weight: 800;
  color: var(--app-text, #1a140d);
}

.relay-pricing-readonly-panel__chip {
  padding: 2px 8px;
  border: 1px solid rgba(201, 100, 66, 0.3);
  border-radius: 999px;
  background: #fbe6da;
  color: #a84c2c;
  font-size: 11px;
  font-weight: 800;
}

.relay-pricing-readonly-panel__heading h2 {
  margin: 0;
  font-size: 18px;
  line-height: 1.3;
}

.relay-pricing-readonly-panel__sub {
  margin: 5px 0 0;
  color: var(--app-muted, rgba(0, 0, 0, 0.55));
  font-size: 12px;
}

.relay-pricing-readonly-panel__heading-side {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  flex: none;
}

.relay-pricing-readonly-panel__promo {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 8px 18px 7px;
  border-radius: 12px;
  background: linear-gradient(135deg, #e8886a 0%, #d97757 52%, #b85a3b 100%);
  color: #fff;
  box-shadow: 0 8px 18px rgba(180, 85, 50, 0.22);
}

.relay-pricing-readonly-panel__promo-label {
  font-size: 10px;
  font-weight: 700;
  color: #ffe8dc;
}

.relay-pricing-readonly-panel__promo-main {
  font-size: 20px;
  font-weight: 900;
  line-height: 1.2;
  white-space: nowrap;
}

.relay-pricing-readonly-panel__meta {
  color: var(--app-muted, rgba(0, 0, 0, 0.55));
  font-size: 11px;
}

.relay-pricing-readonly-panel > :deep(.ant-alert) {
  flex: 0 0 auto;
  margin-bottom: 12px;
}

.relay-pricing-readonly-panel__scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

.relay-pricing-readonly-panel__table {
  width: 100%;
  min-width: 720px;
  border: 1px solid var(--app-border, rgba(0, 0, 0, 0.08));
  border-collapse: collapse;
  background: var(--app-panel-bg, #fff);
  font-size: 12px;
}

.relay-pricing-readonly-panel__table th,
.relay-pricing-readonly-panel__table td {
  padding: 9px 14px;
  border-bottom: 1px solid var(--app-divider, rgba(0, 0, 0, 0.06));
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.relay-pricing-readonly-panel__table th {
  background: var(--app-bg-subtle, #f8f6f2);
  color: var(--app-muted, rgba(0, 0, 0, 0.55));
  font-size: 11.5px;
  font-weight: 800;
}

.relay-pricing-readonly-panel__table th.relay-pricing-readonly-panel__model-cell,
.relay-pricing-readonly-panel__table td.relay-pricing-readonly-panel__model-cell {
  text-align: left;
}

.relay-pricing-readonly-panel__group td {
  padding: 9px 14px 8px;
  background: var(--app-bg-subtle, #faf8f5);
  text-align: left;
}

.relay-pricing-readonly-panel__group-title {
  color: var(--app-text, #1a140d);
  font-size: 13px;
  font-weight: 900;
}

.relay-pricing-readonly-panel__group-sub {
  margin-top: 2px;
  color: var(--app-muted, rgba(0, 0, 0, 0.55));
  font-size: 11px;
}

.relay-pricing-readonly-panel__row td {
  color: var(--app-text, #1a140d);
  font-size: 13px;
  font-weight: 700;
}

.relay-pricing-readonly-panel__row-label {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-weight: 800;
}

.relay-pricing-readonly-panel__row-detail {
  color: var(--app-muted, rgba(0, 0, 0, 0.55));
  font-size: 11.5px;
  font-weight: 700;
}

.relay-pricing-readonly-panel__row-note {
  margin-top: 2px;
  color: var(--app-muted, rgba(0, 0, 0, 0.55));
  font-size: 11px;
  font-weight: 500;
}

.relay-pricing-readonly-panel__row--official td {
  color: var(--app-muted, rgba(0, 0, 0, 0.62));
  font-size: 12px;
  font-weight: 600;
}

.relay-pricing-readonly-panel__row--subsidized td {
  background: #fff8f4;
  color: #b8502d;
  font-size: 15px;
  font-weight: 900;
}

.relay-pricing-readonly-panel__row--subsidized .relay-pricing-readonly-panel__row-label {
  color: #9f472b;
  font-size: 13px;
}

.relay-pricing-readonly-panel__row--subsidized .relay-pricing-readonly-panel__row-note {
  color: #a97a63;
}

.relay-pricing-readonly-panel__state {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 140px;
  color: var(--app-muted, rgba(0, 0, 0, 0.55));
  font-size: 13px;
}

@media (max-width: 720px) {
  .relay-pricing-readonly-panel__heading {
    flex-direction: column;
  }

  .relay-pricing-readonly-panel__heading-side {
    align-items: flex-start;
  }
}
</style>
