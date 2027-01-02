import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createPinia, setActivePinia } from "pinia";

import {
  isLocalDesktopPanel,
  isPublicPanel,
  LOCAL_DESKTOP_PANELS,
  PUBLIC_PANELS,
  resolveAllowedSystemPanels,
  resolveAvailableSystemPanels,
  resolveFallbackSystemPanel,
  resolveRouteSystemPanel,
  resolveSystemGroupLabels,
  type SystemScope,
} from "../src/features/admin/systemPanelAccess.ts";
import type { AdminPanel } from "../src/store/admin.ts";
import { useConfigStore } from "../src/store/config.ts";

const adminLayoutSource = readFileSync(
  new URL("../src/features/admin/components/admin-layout.vue", import.meta.url),
  "utf8",
);

const SCOPES: SystemScope[] = ["super_admin", "enterprise_admin", "enterprise_member", "personal_user"];

test("system menu removes statistics group and places relay price before relay usage after engine keys", () => {
  setActivePinia(createPinia());

  for (const scope of SCOPES) {
    const labels = resolveSystemGroupLabels(scope);
    assert.equal(Object.values(labels).includes("统计分析"), false);

    const panels = resolveAvailableSystemPanels(scope, {
      relayManagementEnabled: scope === "super_admin",
    });
    const engineIndex = panels.findIndex((panel) => panel.key === "engine-keys");
    const relayPriceIndex = panels.findIndex((panel) => panel.key === "relay-price-config");
    const relayUsageIndex = panels.findIndex((panel) => panel.key === "relay-self-usage");

    assert.ok(engineIndex >= 0, `${scope} 应展示模型配置`);
    assert.equal(relayPriceIndex, engineIndex + 1, `${scope} 的模型价格应紧跟模型配置`);
    assert.equal(relayUsageIndex, relayPriceIndex + 1, `${scope} 的 Token 统计应位于模型价格之后`);
    assert.equal(panels[relayUsageIndex]?.group, "settings");
  }
});

test("模型配置为设置首个菜单，工作区位于 Token 统计之后，其他设置保持最后", () => {
  setActivePinia(createPinia());

  for (const scope of SCOPES) {
    const panels = resolveAvailableSystemPanels(scope);
    const settingsPanels = panels.filter((panel) => panel.group === "settings");
    const workspacesIndex = panels.findIndex((panel) => panel.key === "workspaces");
    const relayUsageIndex = panels.findIndex((panel) => panel.key === "relay-self-usage");

    assert.equal(settingsPanels[0]?.key, "engine-keys", `${scope} 的模型配置应位于基础设置分组首位`);
    assert.equal(panels[workspacesIndex]?.label, "工作区管理");
    assert.equal(panels[workspacesIndex]?.group, "settings");
    assert.equal(workspacesIndex, relayUsageIndex + 1, `${scope} 的工作区应紧跟 Token 统计`);
    assert.equal(settingsPanels.at(-1)?.key, "settings", `${scope} 的其他设置应位于基础设置分组最后`);
    assert.equal(settingsPanels.at(-1)?.label, "其他设置");
  }
});

test("public settings never expose best-practice management", () => { for (const scope of SCOPES) assert.equal(resolveAvailableSystemPanels(scope).some(panel => panel.key === "best-practices"), false); });

test("builtin asset import is absent because the AI asset library is the only product entry", () => {
  setActivePinia(createPinia());

  for (const scope of SCOPES) {
    const panelKeys = resolveAvailableSystemPanels(scope).map((panel) => String(panel.key));
    assert.equal(panelKeys.includes("orchestration-assets"), false);
  }
});

test("platform users and Client management stay outside public settings", () => { for (const scope of SCOPES) { const keys = resolveAllowedSystemPanels(scope); assert.equal(keys.includes("user-management"), false); assert.equal(keys.includes("client-db-devices"), false); } });

// 企业权益页已随人月模式下线，只保留成员与 Token 管理入口。
test("enterprise member and token management use dedicated menus", () => {
  setActivePinia(createPinia());

  for (const scope of SCOPES) {
    const panels = resolveAvailableSystemPanels(scope);
    const memberIndex = panels.findIndex((panel) => panel.key === "enterprise-member-management");
    const enterpriseTokenIndex = panels.findIndex((panel) => panel.key === "enterprise-token");
    const shouldShow = scope === "enterprise_admin";

    assert.equal(panels.some((panel) => String(panel.key) === "enterprise-package-management"), false, `${scope} 不应再展示企业权益菜单`);
    assert.equal(memberIndex >= 0, shouldShow, `${scope} 成员管理菜单可见性不正确`);
    assert.equal(enterpriseTokenIndex >= 0, shouldShow, `${scope} 企业Token菜单可见性不正确`);
    if (shouldShow) {
      assert.equal(enterpriseTokenIndex, memberIndex + 1);
      assert.equal(panels[memberIndex]?.label, "企业成员");
      assert.equal(panels[enterpriseTokenIndex]?.label, "企业流量");
      assert.equal(panels[memberIndex]?.group, "enterprise");
      assert.equal(panels[enterpriseTokenIndex]?.group, "enterprise");
    }
  }
});

test("mobile settings combines notifications for all accounts and H5 only for admins", () => {
  setActivePinia(createPinia());
  for (const scope of SCOPES) {
    const panelKeys = resolveAvailableSystemPanels(scope).map((panel) => String(panel.key));
    assert.equal(panelKeys.includes("message-notifications"), true);
    assert.equal(panelKeys.includes("office-h5"), false);
  }
  assert.match(adminLayoutSource, /AdminMobileSettingsPanel/u);
  assert.match(adminLayoutSource, /resolveRouteSystemPanel/u);
});

test("every public account retains its own orders without platform payment management", () => { for (const scope of SCOPES) { const keys = resolveAllowedSystemPanels(scope); assert.ok(keys.includes("payment-orders")); assert.equal(keys.includes("payment-management"), false); assert.equal(keys.includes("invoice-management"), false); } });

test("legacy panel deep links keep working across account scopes", () => {
  setActivePinia(createPinia());

  const superAdminPanels = resolveAllowedSystemPanels("super_admin");
  assert.equal(resolveRouteSystemPanel("payment-orders", superAdminPanels), "payment-orders");
  assert.equal(resolveRouteSystemPanel("invoice-management", superAdminPanels), null);
  assert.equal(resolveRouteSystemPanel("office-h5", superAdminPanels), "message-notifications");

  for (const scope of ["enterprise_admin", "enterprise_member", "personal_user"] as SystemScope[]) {
    const allowedPanels = resolveAllowedSystemPanels(scope);
    assert.equal(resolveRouteSystemPanel("payment-orders", allowedPanels), "payment-orders", `${scope} 旧支付订单深链应回落原面板`);
    assert.equal(resolveRouteSystemPanel("invoice-management", allowedPanels), null, `${scope} 不应解析出不可见的发票管理面板`);
    assert.equal(resolveRouteSystemPanel("payment-management", allowedPanels), null, `${scope} 不应解析出不可见的支付管理面板`);
  }

  assert.equal(resolveRouteSystemPanel("not-a-panel" as AdminPanel, superAdminPanels), null);
});

test("public settings expose read-only prices without Token pricing management", () => { for (const scope of SCOPES) { const keys = resolveAllowedSystemPanels(scope); assert.ok(keys.includes("relay-price-config")); assert.equal(keys.includes("relay-recharge-pricing"), false); } });

test("已购套餐菜单和面板已移除", () => {
  setActivePinia(createPinia());

  for (const scope of SCOPES) {
    const allowedPanelKeys = resolveAllowedSystemPanels(scope).map(String);
    const visiblePanelKeys = resolveAvailableSystemPanels(scope).map((panel) => String(panel.key));
    assert.equal(allowedPanelKeys.includes("packages"), false, `${scope} 不应再允许已购套餐面板`);
    assert.equal(visiblePanelKeys.includes("packages"), false, `${scope} 不应再展示已购套餐菜单`);
  }
});

test("relay usage stays visible in every scope", () => {
  setActivePinia(createPinia());
  for (const scope of SCOPES) {
    const panels = resolveAvailableSystemPanels(scope, { relayManagementEnabled: scope === "super_admin" });
    assert.ok(panels.some((panel) => panel.key === "relay-self-usage"), `${scope} 应保留 Token 统计入口`);
  }
});

test("personal scope exposes eleven allowed panels while the sidebar keeps metrics in the topbar entry", () => {
  setActivePinia(createPinia());

  const expected = ["engine-keys", "relay-price-config", "relay-self-usage", "workspaces",
    "message-notifications", "scheduled-tasks", "completion-hook", "orchestration-metrics", "settings", "payment-orders", "redemption-vouchers"];
  assert.deepEqual(resolveAllowedSystemPanels("personal_user"), expected);

  const menu = resolveAvailableSystemPanels("personal_user").map((panel) => panel.key);
  assert.deepEqual(menu, expected.filter((panel) => panel !== "orchestration-metrics"));
  assert.equal(menu.includes("client-db-devices"), false);
});

test("流量兑换券位于订单信息分组并紧跟支付订单", () => {
  setActivePinia(createPinia());
  for (const scope of SCOPES) {
    const panels = resolveAvailableSystemPanels(scope);
    const ordersIndex = panels.findIndex((panel) => panel.key === "payment-orders");
    const vouchers = panels[ordersIndex + 1];
    assert.equal(vouchers?.key, "redemption-vouchers", `${scope} 的流量兑换券应紧跟支付订单`);
    assert.equal(vouchers?.label, "流量兑换券");
    assert.equal(vouchers?.group, "platform");
  }
  assert.match(adminLayoutSource, /AccountRedemptionVouchersPanel/u);
  const mobileLayoutSource = readFileSync(new URL("../src/layouts/mobile/mobile-layout.vue", import.meta.url), "utf8");
  assert.match(mobileLayoutSource, /AccountRedemptionVouchersPanel/u);
});

test("local desktop panels cover only server-free settings and tasks", () => {
  assert.deepEqual([...LOCAL_DESKTOP_PANELS], ["settings", "workspaces", "engine-keys", "scheduled-tasks", "completion-hook"]);
  for (const panel of ["settings", "workspaces", "engine-keys", "scheduled-tasks", "completion-hook"] as const) {
    assert.equal(isLocalDesktopPanel(panel), true);
  }
  for (const panel of ["relay-self-usage", "payment-orders", "orchestration-metrics", "marketplace"] as const) {
    assert.equal(isLocalDesktopPanel(panel), false);
  }
  assert.deepEqual([...PUBLIC_PANELS], ["settings", "workspaces", "engine-keys", "scheduled-tasks", "completion-hook", "relay-price-config"]);
  for (const panel of PUBLIC_PANELS) assert.equal(isPublicPanel(panel), true);
  for (const panel of ["relay-self-usage", "payment-orders", "orchestration-metrics", "marketplace"] as const) {
    assert.equal(isPublicPanel(panel), false);
  }
});

test("fallback panel keeps the menu history when a server session exists", () => {
  const menuPanels = ["settings", "workspaces", "engine-keys"] as const;
  assert.equal(resolveFallbackSystemPanel({ menuPanels, allowedPanels: menuPanels, lastMenuPanel: "workspaces",
    activePanel: "settings", hasServerSession: true }), "workspaces");
  assert.equal(resolveFallbackSystemPanel({ menuPanels, allowedPanels: menuPanels, lastMenuPanel: "relay-self-usage",
    activePanel: "engine-keys", hasServerSession: true }), "engine-keys");
});

test("fallback panel without a session lands on a local desktop panel", () => {
  const menuPanels = ["settings", "workspaces", "engine-keys", "relay-self-usage", "scheduled-tasks"] as const;
  assert.equal(resolveFallbackSystemPanel({ menuPanels, allowedPanels: menuPanels, lastMenuPanel: "scheduled-tasks",
    activePanel: "relay-self-usage", hasServerSession: false }), "scheduled-tasks");
  assert.equal(resolveFallbackSystemPanel({ menuPanels, allowedPanels: menuPanels, lastMenuPanel: "relay-self-usage",
    activePanel: "relay-self-usage", hasServerSession: false }), "settings");
});

test("legacy deployment metadata cannot restore platform management", () => { setActivePinia(createPinia()); Object.assign(useConfigStore(), { deployment: { edition: "private" } }); for (const scope of SCOPES) { const keys = resolveAllowedSystemPanels(scope); assert.ok(keys.includes("relay-self-usage")); assert.ok(keys.includes("payment-orders")); assert.equal(keys.includes("packages"), false); for (const key of ["user-management", "relay-recharge-pricing", "best-practices"] as const) assert.equal(keys.includes(key), false); } });
