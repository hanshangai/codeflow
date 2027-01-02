<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ENGINE_MODEL_PROVIDERS, getEngineModelInfo, resolveEngineModels, type EngineModelProviderId, type RelayModelPriceView, type RelayOfficialPricePeriod, type RelayOfficialPriceReference } from "@codeflowai/shared";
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
  model: string;
  tier: string;
  tierDetail?: string;
  badge?: string;
  subNote?: string;
  prices: PriceValues;
};

type DisplaySection = {
  key: string;
  supplier: string;
  mergeModel: boolean;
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

/** 优先展示模型目录里的中文名，目录缺失或已下线时回退到配置的模型版本；目录 ID 大小写不一致也按目录名展示。 */
function resolveDisplayName(row: RelayModelPriceView): string {
  const engine = row.providerId ? ENGINE_MODEL_PROVIDERS[row.providerId]?.engines[0] : undefined;
  if (!engine) return row.modelVersion;
  const modelId = row.modelVersion.trim();
  const model = getEngineModelInfo(engine, modelId)
    ?? resolveEngineModels(engine).find(item => item.id.toLowerCase() === modelId.toLowerCase());
  const displayName = model?.displayName;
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

/** 官方参考价高峰时段说明（时段下方小字）；时段配置无时间字段，由用户端固定补充展示。 */
const OFFICIAL_PEAK_TIME_NOTE = "工作日 9:00–12:00、14:00–18:00";

/** 仅「高峰」时段附带时段说明，其余时段保持原名称。 */
function officialPeakNote(label: string): string | undefined {
  return label.includes("高峰") ? OFFICIAL_PEAK_TIME_NOTE : undefined;
}

/** 按「官方4折」等折扣标签推算相对官方价的节省百分比；无法解析时不展示徽标。 */
function savingsLabel(discountLabel: string): string | undefined {
  const match = discountLabel.match(/(\d+(?:\.\d+)?)\s*折/u);
  if (!match) return undefined;
  const rate = Number(match[1]);
  const saved = Math.round((1 - rate / 10) * 100);
  return Number.isFinite(rate) && saved > 0 ? `较官方价省 ${saved}%` : undefined;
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
      const modelName = resolveDisplayName(row);
      const vendorName = row.modelVendor.trim() || (row.providerId ? providerLabel(row.providerId) : "待补齐");
      const items: DisplayRow[] = reference.periods.map((period, index) => ({
        key: `${row.id}:official:${index}`,
        kind: "official",
        model: modelName,
        tier: `${vendorName} 官方原价`,
        tierDetail: period.label,
        subNote: officialPeakNote(period.label),
        prices: {
          cached: period.inputCachedPriceMilliYuanPerMillionTokens,
          uncached: period.inputUncachedPriceMilliYuanPerMillionTokens,
          output: period.outputPriceMilliYuanPerMillionTokens,
        },
      }));
      items.push({
        key: `${row.id}:codeflow`,
        kind: "subsidized",
        model: modelName,
        tier: "CodeFlow 补贴价",
        badge: savingsLabel(reference.discountLabel),
        subNote: reference.billingNote || undefined,
        prices: priceValues(row),
      });
      officialSections.push({
        key: `official:${row.id}`,
        supplier: row.providerId ? providerLabel(row.providerId) : row.modelVendor || "待补齐",
        mergeModel: true,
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
    const items: DisplayRow[] = [];
    for (const [priceKey, list] of group.rows) {
      const first = list[0]!;
      items.push({
        key: `${providerKey}:${priceKey}`,
        kind: "regular",
        model: list.map(resolveDisplayName).join(" / "),
        tier: "CodeFlow 补贴价",
        prices: priceValues(first),
      });
    }
    regularSections.push({
      key: providerKey,
      supplier: group.first.providerId ? providerLabel(group.first.providerId) : group.first.modelVendor || "待补齐",
      mergeModel: false,
      rows: items,
    });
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
      </div>
      <div class="relay-pricing-readonly-panel__heading-side">
        <div v-if="promo" class="relay-pricing-readonly-panel__promo">
          <span class="relay-pricing-readonly-panel__promo-label">{{ promo.label }}</span>
          <span class="relay-pricing-readonly-panel__promo-main">{{ promo.main }}</span>
        </div>
        <div v-if="updatedDate" class="relay-pricing-readonly-panel__meta">更新于 {{ updatedDate }}</div>
      </div>
    </header>

    <a-alert v-if="errorText" type="error" show-icon :message="errorText">
      <template #action><a-button size="small" @click="load">重试</a-button></template>
    </a-alert>
    <div v-else-if="loading" class="relay-pricing-readonly-panel__state">加载中…</div>
    <div v-else class="relay-pricing-readonly-panel__scroll">
      <table v-if="sections.length" class="relay-pricing-readonly-panel__table">
        <tbody>
          <template v-for="(section, sectionIndex) in sections" :key="section.key">
            <tr v-if="sectionIndex > 0" class="relay-pricing-readonly-panel__section-gap" aria-hidden="true">
              <td colspan="6"></td>
            </tr>
            <tr class="relay-pricing-readonly-panel__columns">
              <th class="relay-pricing-readonly-panel__supplier-cell">模型厂商</th>
              <th class="relay-pricing-readonly-panel__model-cell">模型ID</th>
              <th class="relay-pricing-readonly-panel__tier-cell">价格</th>
              <th class="relay-pricing-readonly-panel__price-cell relay-pricing-readonly-panel__price-cell--start">输入（缓存命中）<span class="relay-pricing-readonly-panel__price-unit">元 / 百万 Token</span></th>
              <th class="relay-pricing-readonly-panel__price-cell">输入（缓存未命中）<span class="relay-pricing-readonly-panel__price-unit">元 / 百万 Token</span></th>
              <th class="relay-pricing-readonly-panel__price-cell">输出<span class="relay-pricing-readonly-panel__price-unit">元 / 百万 Token</span></th>
            </tr>
            <tr
              v-for="(row, rowIndex) in section.rows"
              :key="row.key"
              :class="['relay-pricing-readonly-panel__row', `relay-pricing-readonly-panel__row--${row.kind}`]"
            >
              <td v-if="rowIndex === 0" :rowspan="section.rows.length" class="relay-pricing-readonly-panel__supplier-cell">{{ section.supplier }}</td>
              <td v-if="rowIndex === 0 || !section.mergeModel" :rowspan="section.mergeModel ? section.rows.length : undefined" class="relay-pricing-readonly-panel__model-cell" :title="row.model">{{ row.model }}</td>
              <td class="relay-pricing-readonly-panel__tier-cell">
                <div class="relay-pricing-readonly-panel__row-label">
                  {{ row.tier }}<span v-if="row.tierDetail" class="relay-pricing-readonly-panel__row-detail">{{ row.tierDetail }}</span><span v-if="row.badge" class="relay-pricing-readonly-panel__row-badge">{{ row.badge }}</span>
                </div>
                <div v-if="row.subNote" class="relay-pricing-readonly-panel__row-note">{{ row.subNote }}</div>
              </td>
              <td class="relay-pricing-readonly-panel__price-cell relay-pricing-readonly-panel__price-cell--start">{{ formatPrice(row.prices.cached) }}</td>
              <td class="relay-pricing-readonly-panel__price-cell">{{ formatPrice(row.prices.uncached) }}</td>
              <td class="relay-pricing-readonly-panel__price-cell">{{ formatPrice(row.prices.output) }}</td>
            </tr>
          </template>
        </tbody>
      </table>
      <div v-else class="relay-pricing-readonly-panel__state relay-pricing-readonly-panel__state--empty">
        <div>暂无模型价格</div>
        <div class="relay-pricing-readonly-panel__state-hint">价格尚未发布，可稍后刷新查看</div>
        <a-button size="small" @click="load">刷新</a-button>
      </div>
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
  padding: 6px 14px 5px;
  border-radius: 10px;
  background: linear-gradient(135deg, #e8886a 0%, #d97757 52%, #b85a3b 100%);
  color: #fff;
  box-shadow: 0 6px 14px rgba(180, 85, 50, 0.2);
}

.relay-pricing-readonly-panel__promo-label {
  font-size: 10px;
  font-weight: 700;
  color: #ffe8dc;
}

.relay-pricing-readonly-panel__promo-main {
  font-size: 17px;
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
  min-width: 880px;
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

/* 表头与内容全部居中显示；左侧信息列收窄，价格列占主要宽度。 */
.relay-pricing-readonly-panel__table th.relay-pricing-readonly-panel__supplier-cell { width: 9%; }
.relay-pricing-readonly-panel__table th.relay-pricing-readonly-panel__model-cell { width: 16%; }
.relay-pricing-readonly-panel__table th.relay-pricing-readonly-panel__tier-cell { width: 20%; }
.relay-pricing-readonly-panel__table th.relay-pricing-readonly-panel__price-cell { width: 18.33%; }

.relay-pricing-readonly-panel__price-unit {
  display: block;
  margin-top: 1px;
  color: var(--app-muted, rgba(0, 0, 0, 0.55));
  font-size: 10px;
  font-weight: 400;
  line-height: 1.4;
  white-space: nowrap;
}

/* 信息区与价格区之间的浅色竖线。 */
.relay-pricing-readonly-panel__table th.relay-pricing-readonly-panel__price-cell--start,
.relay-pricing-readonly-panel__row td.relay-pricing-readonly-panel__price-cell--start {
  border-left: 1px solid var(--app-border, rgba(0, 0, 0, 0.08));
}

.relay-pricing-readonly-panel__section-gap td {
  height: 20px;
  padding: 0;
  background: var(--app-bg-secondary, #f5f4f0);
  border-top: 1px solid var(--app-border, rgba(0, 0, 0, 0.08));
  border-bottom: 1px solid var(--app-border, rgba(0, 0, 0, 0.08));
}

/* 统一数据行高度，两行说明行与单行内容视觉齐整。 */
.relay-pricing-readonly-panel__row { height: 56px; }

.relay-pricing-readonly-panel__row td {
  color: var(--app-text, #1a140d);
  font-size: 13px;
  font-weight: 700;
}

.relay-pricing-readonly-panel__row-label {
  display: flex;
  align-items: baseline;
  justify-content: center;
  font-weight: 800;
}

.relay-pricing-readonly-panel__row-detail {
  margin-left: 8px;
  font-size: 11.5px;
  font-weight: 700;
}

.relay-pricing-readonly-panel__row-badge {
  margin-left: 8px;
  padding: 1px 6px;
  border: 1px solid rgba(201, 100, 66, 0.3);
  border-radius: 999px;
  background: #fff1ea;
  color: #b8502d;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1.5;
}

.relay-pricing-readonly-panel__row-note {
  margin-top: 2px;
  color: var(--app-muted, rgba(0, 0, 0, 0.55));
  font-size: 11px;
  font-weight: 500;
}

.relay-pricing-readonly-panel__row--official td {
  font-size: 13px;
  font-weight: 600;
}

/* 常规模型行的档位同样是 CodeFlow 补贴价，与官方参考价组的补贴价行使用同一底色。 */
.relay-pricing-readonly-panel__row--regular td {
  background: #fff8f4;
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

.relay-pricing-readonly-panel__state--empty {
  flex-direction: column;
  gap: 8px;
}

.relay-pricing-readonly-panel__state-hint {
  color: var(--app-muted, rgba(0, 0, 0, 0.55));
  font-size: 12px;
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
