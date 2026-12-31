<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { message } from "ant-design-vue";
import type { RedemptionRecordItem } from "@codeflowai/shared";

import { listMyRedemptionRecords, redeemCode } from "../../../api/account";
import { useApiContext } from "../../../composables/useApiContext";
import { useAccountStore } from "../../../store/account";

defineOptions({ name: "AccountRedemptionVouchersPanel" });

const { ctx } = useApiContext();
const account = useAccountStore();
const code = ref("");
const submitting = ref(false);
const loadingRecords = ref(false);
const records = ref<RedemptionRecordItem[]>([]);
const total = ref(0);
const current = ref(1);
const pageSize = ref(5);
const pageSizeOptions = ["5", "10", "20", "50", "100"];

const contentText = {
  title: "流量兑换券",
  description: "输入流量兑换券码兑换 Token，并查看兑换记录",
  codeLabel: "请输入流量兑换券码",
  submit: "立即兑换",
  empty: "暂无兑换记录",
  success: "兑换成功，Token 已更新",
  inputRequired: "请输入流量兑换券码",
} as const;

const columns = [
  { title: "流量兑换券", dataIndex: "codeMasked", key: "codeMasked", width: 140 },
  { title: "兑换内容", dataIndex: "content", key: "content" },
  { title: "兑换时间", dataIndex: "redeemedAt", key: "redeemedAt", width: 170 },
  { title: "兑换后余额", dataIndex: "balance", key: "balance", width: 220 },
];

const canSubmit = computed(() => code.value.trim().length > 0 && !submitting.value);

/** Format timestamp in local time for compact tables. */
function formatTime(value: number | null | undefined): string {
  const ts = Number(value ?? 0);
  if (!Number.isFinite(ts) || ts <= 0) return "-";
  return new Date(ts).toLocaleString();
}

/** Format redeemed content from record deltas. */
function formatContent(record: RedemptionRecordItem): string {
  const owner = record.enterpriseId ? `企业${record.enterpriseName ? `（${record.enterpriseName}）` : ""}` : "个人";
  if (record.redeemedChoice === "ENTERPRISE") return `${owner} 永久企业版`;
  if (record.redeemedChoice === "PACKAGE") return `${owner} ${record.packageDeltaPersonMonths} 人月（历史）`;
  return `${owner} ${record.tokenDeltaAmountYuan} 元 Token`;
}

/** Format post-redemption balance snapshot for user confirmation. */
function formatBalance(record: RedemptionRecordItem): string {
  if (record.redeemedChoice === "ENTERPRISE") return "永久企业版已开通，Token 另计";
  if (record.redeemedChoice === "PACKAGE") {
    return record.after.packageExpiresAt > 0 ? `历史到期时间：${formatTime(record.after.packageExpiresAt)}` : "历史额度已更新";
  }
  const owner = record.enterpriseId ? "企业 Token 池" : "Token 余额";
  return `${owner}：${formatYuanAmount(record.after.tokenQuotaUsd * record.exchangeRateSnapshot)} 元`;
}

/** Format CNY amounts without exposing internal Relay USD quota. */
function formatYuanAmount(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return (Math.round(value * 100) / 100).toString();
}

/** Load personal redemption records with current pagination. */
async function loadRecords(resetPage = false): Promise<void> {
  if (resetPage) current.value = 1;
  loadingRecords.value = true;
  try {
    const result = await listMyRedemptionRecords(ctx.value, { offset: (current.value - 1) * pageSize.value, limit: pageSize.value });
    if (!result.ok) {
      message.error(result.message || "兑换记录加载失败");
      return;
    }
    records.value = result.items;
    total.value = result.total;
  } finally {
    loadingRecords.value = false;
  }
}

/** Update record pagination and reload when values changed. */
async function updatePagination(nextCurrent?: number, nextPageSize?: number, resetToFirstPage = false): Promise<void> {
  const normalizedPageSize = Number(nextPageSize ?? pageSize.value);
  const pageSizeChanged = normalizedPageSize !== pageSize.value;
  const normalizedCurrent = pageSizeChanged || resetToFirstPage ? 1 : Number(nextCurrent ?? current.value);

  if (current.value === normalizedCurrent && pageSize.value === normalizedPageSize) {
    return;
  }

  pageSize.value = normalizedPageSize;
  current.value = normalizedCurrent;
  await loadRecords(false);
}

/** Handle record page changes from the standard pagination component. */
async function handlePaginationChange(page: number, nextPageSize: number): Promise<void> {
  await updatePagination(page, nextPageSize);
}

/** Reset records to first page when page size changes. */
async function handlePageSizeChange(_: number, nextPageSize: number): Promise<void> {
  await updatePagination(1, nextPageSize, true);
}

/** Submit redemption request and refresh balance-related data. */
async function submit(): Promise<void> {
  const text = code.value.trim();
  if (!text) {
    message.warning(contentText.inputRequired);
    return;
  }
  submitting.value = true;
  try {
    const result = await redeemCode(ctx.value, { code: text });
    if (!result.ok) {
      message.error(result.message || "兑换失败");
      return;
    }
    message.success(contentText.success);
    code.value = "";
    current.value = 1;
    await loadRecords(false);
    void account.loadMeSummary(true, { silent: true, background: true });
  } finally {
    submitting.value = false;
  }
}

onMounted(() => {
  void loadRecords(false);
});
</script>

<template>
  <div class="admin-panel account-redemption-vouchers">
    <header class="account-redemption-vouchers__header">
      <div>
        <h2 class="admin-panel__title">{{ contentText.title }}</h2>
        <p class="admin-panel__description">{{ contentText.description }}</p>
      </div>
      <span class="account-redemption-vouchers__summary">共 {{ total }} 条兑换记录</span>
    </header>

    <a-form layout="vertical" class="account-redemption-vouchers__form" @submit.prevent="submit">
      <a-form-item class="account-redemption-vouchers__code-field" :label="contentText.codeLabel">
        <a-input
          v-model:value="code"
          autocomplete="off"
          allow-clear
          :maxlength="40"
          placeholder="请输入 16 位流量兑换券码"
          @press-enter="submit"
        />
      </a-form-item>
      <a-button
        class="account-redemption-vouchers__submit"
        type="primary"
        :loading="submitting"
        :disabled="!canSubmit"
        @click="submit"
       data-analytics-event="redemption_vouchers_panel_submit">
        {{ contentText.submit }}
      </a-button>
    </a-form>

    <a-table
      class="account-redemption-vouchers__table"
      size="small"
      row-key="id"
      :columns="columns"
      :data-source="records"
      :loading="loadingRecords"
      :pagination="false"
      :locale="{ emptyText: contentText.empty }"
      :scroll="{ x: 760, y: '100%' }"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'content'">
          {{ formatContent(record as RedemptionRecordItem) }}
        </template>
        <template v-else-if="column.key === 'redeemedAt'">
          {{ formatTime((record as RedemptionRecordItem).redeemedAt) }}
        </template>
        <template v-else-if="column.key === 'balance'">
          {{ formatBalance(record as RedemptionRecordItem) }}
        </template>
      </template>
    </a-table>

    <div class="account-redemption-vouchers__pagination">
      <div class="account-redemption-vouchers__pagination-total">共 {{ total }} 条记录</div>
      <a-pagination
        :current="current"
        :page-size="pageSize"
        :total="total"
        :show-size-changer="true"
        :show-quick-jumper="total > pageSize"
        :page-size-options="pageSizeOptions"
        :show-less-items="true"
        @change="handlePaginationChange"
        @showSizeChange="handlePageSizeChange"
      >
        <template #buildOptionText="{ value }">
          {{ value }} 条/页
        </template>
      </a-pagination>
    </div>
  </div>
</template>

<style scoped>
.account-redemption-vouchers {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto auto minmax(0, 1fr) auto;
  gap: 14px;
  height: 100%;
  min-width: 0;
  min-height: 0;
}

.account-redemption-vouchers__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  min-width: 0;
}

.admin-panel__title {
  margin: 0;
  font-size: 18px;
}

.admin-panel__description {
  margin: 6px 0 0;
  color: var(--app-muted);
  font-size: 12px;
  line-height: 1.5;
}

.account-redemption-vouchers__summary {
  color: var(--app-muted);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.account-redemption-vouchers__form {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 8px;
  min-width: 0;
}

.account-redemption-vouchers__code-field {
  flex: 0 1 420px;
  min-width: min(100%, 280px);
  margin-bottom: 0;
}

.account-redemption-vouchers__code-field :deep(.ant-form-item-label) {
  padding-bottom: 6px;
}

.account-redemption-vouchers__code-field :deep(.ant-input) {
  font-family: Consolas, "SFMono-Regular", monospace;
  letter-spacing: 0;
}

.account-redemption-vouchers__submit {
  min-width: 96px;
}

.account-redemption-vouchers__table {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.account-redemption-vouchers__table :deep(.ant-spin-nested-loading),
.account-redemption-vouchers__table :deep(.ant-spin-container),
.account-redemption-vouchers__table :deep(.ant-table),
.account-redemption-vouchers__table :deep(.ant-table-container) {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  max-width: 100%;
}

.account-redemption-vouchers__table :deep(.ant-table-content) {
  flex: 1;
  min-width: 0;
  min-height: 0;
  max-width: 100%;
  overflow: auto;
}

.account-redemption-vouchers__table :deep(.ant-table-header) {
  flex: 0 0 auto;
}

.account-redemption-vouchers__table :deep(.ant-table-body) {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto !important;
}

.account-redemption-vouchers__table :deep(.ant-table-thead > tr > th) {
  position: sticky;
  top: 0;
  z-index: 2;
  height: 42px;
  padding: 11px 8px;
  font-size: 12px;
  line-height: 20px;
}

.account-redemption-vouchers__table :deep(.ant-table-tbody > tr > td) {
  padding: 9px 8px;
  vertical-align: middle;
}

.account-redemption-vouchers__pagination {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
}

.account-redemption-vouchers__pagination-total {
  color: var(--app-muted);
  font-size: 12px;
  line-height: 1.3;
}

@media (max-width: 768px) {
  .account-redemption-vouchers__code-field {
    flex-basis: 100%;
    min-width: 0;
  }

  .account-redemption-vouchers__submit {
    width: 100%;
  }

  .account-redemption-vouchers__pagination {
    justify-content: flex-start;
  }
}
</style>
