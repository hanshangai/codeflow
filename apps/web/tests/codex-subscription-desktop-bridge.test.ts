import assert from "node:assert/strict";
import test from "node:test";

import { resolveDesktopApiRequest } from "../src/services/desktop";

test("desktop bridge maps codex subscription routes to local desktop methods", () => {
  const workspaceId = "local-client:workspace";
  assert.deepEqual(
    resolveDesktopApiRequest({ method: "GET", path: `/api/engines/codex-subscription/status?workspaceId=${encodeURIComponent(workspaceId)}` }, "local-client"),
    { method: "codexSubscription.status", body: { workspaceId } },
  );
  assert.deepEqual(
    resolveDesktopApiRequest({ method: "POST", path: `/api/engines/codex-subscription/login/start?workspaceId=${encodeURIComponent(workspaceId)}` }, "local-client"),
    { method: "codexSubscription.login.start", body: { workspaceId } },
  );
  assert.deepEqual(
    resolveDesktopApiRequest({ method: "POST", path: `/api/engines/codex-subscription/select?workspaceId=${encodeURIComponent(workspaceId)}`, body: { stopRunningTurns: true } }, "local-client"),
    { method: "codexSubscription.select", body: { workspaceId, stopRunningTurns: true } },
  );
  assert.equal(
    resolveDesktopApiRequest({ method: "GET", path: `/api/engines/codex-subscription/status?workspaceId=${encodeURIComponent("shared:blocked")}` }, "local-client"),
    null,
  );
  assert.equal(
    resolveDesktopApiRequest({ method: "POST", path: `/api/engines/codex-subscription/logout?workspaceId=${encodeURIComponent("other-client:workspace")}` }, "local-client"),
    null,
  );
});
