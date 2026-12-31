import test from "node:test";
import assert from "node:assert/strict";

import {
  buildRelayRechargePresetAmounts,
  calculateRelayRechargeGiftAmountFen,
  calculateRelayRechargePricingQuote,
  DEFAULT_RELAY_RECHARGE_PRICING_TIERS,
  formatRelayRechargeGiftLabel,
  toRelayRechargePricingTierViews,
  validateRelayRechargePricingDraft,
} from "../../packages/shared/src/index.ts";

test("默认充值档位生成固定基础档和五级赠送配置", () => {
  assert.deepEqual(buildRelayRechargePresetAmounts(DEFAULT_RELAY_RECHARGE_PRICING_TIERS), [
    1_000,
    5_000,
    10_000,
    20_000,
    50_000,
    100_000,
  ]);
  assert.deepEqual(toRelayRechargePricingTierViews(DEFAULT_RELAY_RECHARGE_PRICING_TIERS).map((tier) => tier.giftLabel), [
    "赠1元",
    "赠5元",
    "赠16元",
    "赠50元",
    "赠120元",
  ]);
});

test("充值赠送按最高命中门槛计算，实付保持充值本金", () => {
  assert.deepEqual(calculateRelayRechargePricingQuote(26_800, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true), {
    balanceAmountFen: 26_800,
    paidAmountFen: 26_800,
    giftPercent: 8,
    giftAmountFen: 2_144,
    giftLabel: "赠21.44元",
    giftThresholdAmountFen: 20_000,
    totalCreditAmountFen: 28_944,
  });
  assert.equal(calculateRelayRechargePricingQuote(49_900, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true).giftPercent, 8);
  assert.equal(calculateRelayRechargePricingQuote(50_000, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true).giftPercent, 10);
  assert.equal(calculateRelayRechargePricingQuote(100_000, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true).giftAmountFen, 12_000);
});

test("充值赠送覆盖面额上下限和每档前一元及门槛", () => {
  assert.equal(calculateRelayRechargePricingQuote(100, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true).giftAmountFen, 0);
  assert.equal(calculateRelayRechargePricingQuote(1_000_000, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true).giftAmountFen, 120_000);
  for (const [index, tier] of DEFAULT_RELAY_RECHARGE_PRICING_TIERS.entries()) {
    const before = calculateRelayRechargePricingQuote(tier.thresholdAmountFen - 100, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true);
    const at = calculateRelayRechargePricingQuote(tier.thresholdAmountFen, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true);
    assert.equal(before.giftPercent, index === 0 ? 0 : DEFAULT_RELAY_RECHARGE_PRICING_TIERS[index - 1]?.giftPercent);
    assert.equal(at.giftPercent, tier.giftPercent);
  }
});

test("首档以下金额保持无赠送", () => {
  const quote = calculateRelayRechargePricingQuote(2_000, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true);
  assert.equal(quote.giftAmountFen, 0);
  assert.equal(quote.totalCreditAmountFen, 2_000);
  assert.equal(quote.paidAmountFen, 2_000);
  assert.equal(quote.giftLabel, "");
  assert.equal(quote.giftThresholdAmountFen, null);
});

test("关闭赠送后任意面额按本金到账且不命中任何档位", () => {
  for (const amountFen of [100, 5_000, 26_800, 1_000_000]) {
    assert.deepEqual(calculateRelayRechargePricingQuote(amountFen, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, false), {
      balanceAmountFen: amountFen,
      paidAmountFen: amountFen,
      giftPercent: 0,
      giftAmountFen: 0,
      giftLabel: "",
      giftThresholdAmountFen: null,
      totalCreditAmountFen: amountFen,
    });
  }
});

test("漏传赠送开关时失败方向是不赠送", () => {
  // @ts-expect-error 第三参必填；此处刻意漏传，锁定"忘记传参"的失败方向。
  const quote = calculateRelayRechargePricingQuote(26_800, DEFAULT_RELAY_RECHARGE_PRICING_TIERS);
  assert.equal(quote.giftAmountFen, 0);
  assert.equal(quote.totalCreditAmountFen, 26_800);
});

test("关闭赠送仍显式拒绝非法阶梯配置", () => {
  assert.throws(() => calculateRelayRechargePricingQuote(10_000, [], false), /赠送阶梯配置无效/u);
  assert.throws(() => calculateRelayRechargePricingQuote(10_000, DEFAULT_RELAY_RECHARGE_PRICING_TIERS.map((tier, index) => ({
    ...tier,
    giftPercent: index === 0 ? 101 : tier.giftPercent,
  })), false), /赠送阶梯配置无效/u);
});

test("赠送标签按金额展示，零赠送不展示", () => {
  assert.equal(formatRelayRechargeGiftLabel(0), "");
  assert.equal(formatRelayRechargeGiftLabel(1_000), "赠10元");
  assert.equal(formatRelayRechargeGiftLabel(5_050), "赠50.50元");
  assert.equal(calculateRelayRechargeGiftAmountFen(10_000, 100), 10_000);
  assert.throws(() => formatRelayRechargeGiftLabel(-1), /赠送金额/u);
  assert.throws(() => calculateRelayRechargeGiftAmountFen(10_000, 101), /赠送比例/u);
});

test("配置校验规范化活动文案并保留合法档位顺序", () => {
  const result = validateRelayRechargePricingDraft({
    giftEnabled: true,
    activityEnabled: true,
    activityText: " 818活动特价 ",
    tiers: DEFAULT_RELAY_RECHARGE_PRICING_TIERS.map((tier) => ({ ...tier })),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.giftEnabled, true);
  assert.equal(result.value.activityText, "818活动特价");
  assert.deepEqual(result.value.tiers, DEFAULT_RELAY_RECHARGE_PRICING_TIERS);
});

test("配置校验要求赠送开关为布尔值", () => {
  const result = validateRelayRechargePricingDraft({
    activityEnabled: false,
    activityText: "",
    tiers: DEFAULT_RELAY_RECHARGE_PRICING_TIERS.map((tier) => ({ ...tier })),
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.issues, [{ code: "GIFT_ENABLED_INVALID", message: "赠送开关必须是布尔值", field: "giftEnabled" }]);
});

test("配置校验拒绝档位数量、门槛顺序和活动文案错误", () => {
  const result = validateRelayRechargePricingDraft({
    giftEnabled: true,
    activityEnabled: true,
    activityText: "第一行\n第二行",
    tiers: [
      { thresholdAmountFen: 5_000, giftPercent: 98 },
      { thresholdAmountFen: 5_000, giftPercent: 98 },
    ],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(new Set(result.issues.map((issue) => issue.code)), new Set([
    "ACTIVITY_TEXT_LINE_BREAK",
    "TIER_COUNT_INVALID",
    "TIER_THRESHOLD_ORDER_INVALID",
  ]));
});

test("赠送比例允许 0 到 100 任意整数且不要求逐档递减", () => {
  const tiers = [
    { thresholdAmountFen: 5_000, giftPercent: 100 },
    { thresholdAmountFen: 10_000, giftPercent: 100 },
    { thresholdAmountFen: 20_000, giftPercent: 80 },
    { thresholdAmountFen: 50_000, giftPercent: 90 },
    { thresholdAmountFen: 100_000, giftPercent: 0 },
  ];
  const valid = validateRelayRechargePricingDraft({
    giftEnabled: true,
    activityEnabled: false,
    activityText: "",
    tiers,
  });
  assert.equal(valid.ok, true);
  if (!valid.ok) return;
  assert.deepEqual(valid.value.tiers, tiers);
  assert.equal(calculateRelayRechargePricingQuote(10_000, tiers, true).giftAmountFen, 10_000);
  assert.equal(calculateRelayRechargePricingQuote(50_000, tiers, true).giftAmountFen, 45_000);
  assert.equal(calculateRelayRechargePricingQuote(100_000, tiers, true).giftAmountFen, 0);
});

test("配置校验覆盖赠送比例和活动文案长度边界", () => {
  const valid = validateRelayRechargePricingDraft({
    giftEnabled: true,
    activityEnabled: true,
    activityText: "活".repeat(20),
    tiers: [
      { thresholdAmountFen: 5_000, giftPercent: 0 },
      { thresholdAmountFen: 10_000, giftPercent: 100 },
      { thresholdAmountFen: 20_000, giftPercent: 50 },
      { thresholdAmountFen: 50_000, giftPercent: 25 },
      { thresholdAmountFen: 100_000, giftPercent: 1 },
    ],
  });
  assert.equal(valid.ok, true);

  for (const invalidPercent of [-1, 101, 99.5]) {
    const invalid = validateRelayRechargePricingDraft({
      giftEnabled: true,
      activityEnabled: true,
      activityText: "活".repeat(21),
      tiers: DEFAULT_RELAY_RECHARGE_PRICING_TIERS.map((tier, index) => ({
        ...tier,
        giftPercent: index === 0 ? invalidPercent : tier.giftPercent,
      })),
    });
    assert.equal(invalid.ok, false);
    if (invalid.ok) continue;
    assert.equal(invalid.issues.some((issue) => issue.code === "ACTIVITY_TEXT_TOO_LONG"), true);
    assert.equal(invalid.issues.some((issue) => issue.code === "TIER_GIFT_PERCENT_INVALID"), true);
  }
});

test("充值报价拒绝空、乱序和非法赠送比例阶梯", () => {
  assert.throws(() => calculateRelayRechargePricingQuote(10_000, [], true), /赠送阶梯配置无效/u);
  assert.throws(() => calculateRelayRechargePricingQuote(10_000, [
    ...DEFAULT_RELAY_RECHARGE_PRICING_TIERS.slice(0, 2).reverse(),
    ...DEFAULT_RELAY_RECHARGE_PRICING_TIERS.slice(2),
  ], true), /赠送阶梯配置无效/u);
  assert.throws(() => calculateRelayRechargePricingQuote(10_000, DEFAULT_RELAY_RECHARGE_PRICING_TIERS.map((tier, index) => ({
    ...tier,
    giftPercent: index === 0 ? 101 : tier.giftPercent,
  })), true), /赠送阶梯配置无效/u);
});

test("充值报价拒绝非整元和越界金额", () => {
  assert.throws(() => calculateRelayRechargePricingQuote(1_050, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true), /整元分值/u);
  assert.throws(() => calculateRelayRechargePricingQuote(1_000_100, DEFAULT_RELAY_RECHARGE_PRICING_TIERS, true), /整元分值/u);
});
