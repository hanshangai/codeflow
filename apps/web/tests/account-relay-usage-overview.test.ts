import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { effectScope, ref } from "vue";
import type { RelaySelfBalancesResponseBody } from "@codeflowai/shared";
import { resolveEnterpriseBalanceText, useRelayUsageOverview, type RelayUsageOverview } from "../src/features/admin/useRelayUsageOverview";

/** 只提供余额卡片使用的字段。 */
function overview(remainingUsdUnits: string): RelayUsageOverview {
  return { status: { state: "disabled" }, item: null, balances: {
    personal: null, enterprise: { enterpriseId: "company", remainingUsdUnits },
  } } as RelayUsageOverview;
}

test("企业成员无分配额度显示零，非成员有独立文案", () => {
  assert.equal(resolveEnterpriseBalanceText(null, null), "未加入企业");
  assert.equal(resolveEnterpriseBalanceText("company", null), "—");
  assert.equal(resolveEnterpriseBalanceText("company", { enterprise: null } as RelaySelfBalancesResponseBody), "￥0.00");
  assert.match(resolveEnterpriseBalanceText("company", overview("100000000").balances), /^￥[1-9]/u);
});

test("进入页面先显示同账号缓存，后台失败保留余额，换账号隔离迟到响应", async () => {
  const key = ref<string | null>("test-server/user/company");
  const firstScope = effectScope();
  const first = firstScope.run(() => useRelayUsageOverview(() => key.value, async () => overview("100000000")))!;
  await first.refresh();
  firstScope.stop();

  const nextScope = effectScope();
  let complete!: (result: RelayUsageOverview) => void;
  let fail!: (error: Error) => void;
  const next = nextScope.run(() => useRelayUsageOverview(() => key.value, () => new Promise((resolve, reject) => {
    complete = resolve;
    fail = reject;
  })))!;
  try {
    assert.equal(next.overview.value?.balances.enterprise?.remainingUsdUnits, "100000000");
    const refreshing = next.refresh();
    assert.equal(next.loading.value, true);
    assert.equal(next.overview.value?.balances.enterprise?.remainingUsdUnits, "100000000");
    fail(new Error("网络断开"));
    await refreshing;
    assert.equal(next.error.value, "网络断开");
    assert.equal(next.overview.value?.balances.enterprise?.remainingUsdUnits, "100000000");

    const stale = next.refresh();
    key.value = "test-server/other-user/other-company";
    // 经本地变量断言，避免 strict assert 把属性收窄为 null 影响后续读取类型。
    const staleOverview: RelayUsageOverview | null = next.overview.value;
    assert.equal(staleOverview, null);
    complete(overview("200000000"));
    await stale;
    const afterStale: RelayUsageOverview | null = next.overview.value;
    assert.equal(afterStale, null);
    const fresh = next.refresh();
    complete(overview("300000000"));
    await fresh;
    assert.equal(next.overview.value?.balances.enterprise?.remainingUsdUnits, "300000000");
  } finally {
    nextScope.stop();
  }
});

test("企业区常驻，手动刷新在页首工具栏", () => {
  const source = readFileSync(new URL("../src/features/admin/components/account-relay-usage-panel.vue", import.meta.url), "utf8");
  const toolbar = source.split('class="relay-self-usage__toolbar"')[1]?.split("</a-button>")[0] ?? "";
  assert.match(toolbar, /@click="refreshAll"/u);
  assert.match(toolbar, /RelayBalancePackPurchaseButton[\s\S]*label="充值"[\s\S]*@click="refreshAll"/u);
  assert.match(source, /企业 Token 余额（人民币）/u);
  assert.doesNotMatch(source, /v-if="balances\?\.enterprise"/u);
  assert.doesNotMatch(source, /relay-self-usage__balance-actions/u);
});

test("未加入企业按提示样式展示", () => {
  const source = readFileSync(new URL("../src/features/admin/components/account-relay-usage-panel.vue", import.meta.url), "utf8");
  assert.match(source, /enterpriseBalancePlaceholder/u);
  assert.match(source, /relay-self-usage__balance-placeholder/u);
});
