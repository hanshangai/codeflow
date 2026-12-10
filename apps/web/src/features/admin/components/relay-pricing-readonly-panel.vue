<script setup lang="ts">
import { onMounted, ref } from "vue";
import { ENGINE_MODEL_PROVIDERS, type EngineModelProviderId, type RelayModelPriceView } from "@codeflowai/shared";
import { getPublicRelayPricingCurrent } from "../../../api/relay-pricing";
import { createApiResultError, isApiResultError, isCancelledRequestError } from "../../../api/request";
import { useApiContext } from "../../../composables/useApiContext";
import { createBrowserUuid } from "../../../utils/browserUuid";

const { ctx } = useApiContext();
const rows = ref<RelayModelPriceView[]>([]);
const loading = ref(false);
const errorText = ref("");

/** 刷新前清除旧价；失败持久展示并抛给 Vue 边界，下一次刷新可重试。 */
async function load(): Promise<void> {
  const requestId = createBrowserUuid();
  loading.value = true;
  rows.value = [];
  errorText.value = "";
  try {
    const result = await getPublicRelayPricingCurrent(ctx.value);
    if (!result.ok) throw createApiResultError(result);
    rows.value = result.rows;
  } catch (error) {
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
    loading.value = false;
  }
}

/** 将稳定供应商标识映射为原公开名称，旧数据缺失时保留明确占位。 */
function providerLabel(value: unknown): string {
  return ENGINE_MODEL_PROVIDERS[String(value ?? "") as EngineModelProviderId]?.providerLabel ?? "待补齐";
}

onMounted(async () => { await load(); });
</script>

<template>
  <section class="relay-pricing-readonly-panel">
    <div class="relay-pricing-readonly-panel__heading">
      <h2>模型价格<span class="relay-pricing-readonly-panel__unit">（计价单位 RMB：元 / 百万 Token）</span></h2>
    </div>
    <a-alert v-if="errorText" type="error" show-icon :message="errorText">
      <template #action><a-button size="small" @click="load">重试</a-button></template>
    </a-alert>
    <a-table v-else :loading="loading" :data-source="rows" row-key="id" :pagination="false" :scroll="{ x: 1294 }" size="small">
      <a-table-column title="模型供应商" :width="140">
        <template #default="{ record }">{{ providerLabel(record.providerId) }}</template>
      </a-table-column>
      <a-table-column title="供应商" data-index="supplier" :width="110" />
      <a-table-column title="模型版本" data-index="modelVersion" :width="160" />
      <a-table-column title="多模态" :width="90">
        <template #default="{ record }">{{ record.multimodal ? "是" : "否" }}</template>
      </a-table-column>
      <a-table-column title="输入命中缓存" :width="130">
        <template #default="{ record }">{{ (record.inputCachedPriceMilliYuanPerMillionTokens / 1000).toFixed(3) }}</template>
      </a-table-column>
      <a-table-column title="输入未命中缓存" :width="150">
        <template #default="{ record }">{{ (record.inputUncachedPriceMilliYuanPerMillionTokens / 1000).toFixed(3) }}</template>
      </a-table-column>
      <a-table-column title="输出" :width="90">
        <template #default="{ record }">{{ (record.outputPriceMilliYuanPerMillionTokens / 1000).toFixed(3) }}</template>
      </a-table-column>
      <a-table-column title="备注" data-index="remark" />
    </a-table>
  </section>
</template>

<style scoped>
.relay-pricing-readonly-panel { min-height: 0; padding: 16px; overflow: auto; }
.relay-pricing-readonly-panel__heading { display: flex; align-items: center; margin-bottom: 12px; }
.relay-pricing-readonly-panel__heading h2 { margin: 0; font-size: 18px; }
.relay-pricing-readonly-panel__unit {
  margin-left: 6px;
  color: var(--app-muted);
  font-size: 12px;
  font-weight: 400;
}
</style>
