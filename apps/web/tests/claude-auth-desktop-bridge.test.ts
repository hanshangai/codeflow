import assert from "node:assert/strict";
import test from "node:test";

import { resolveDesktopApiRequest } from "../src/services/desktop";

test("desktop bridge maps claude account auth routes to local desktop methods", () => {
  const workspaceId = "local-client:workspace";
  assert.deepEqual(
    resolveDesktopApiRequest({ method: "GET", path: `/api/engines/claude-auth/status?workspaceId=${encodeURIComponent(workspaceId)}` }, "local-client"),
    { method: "claudeAuth.status", body: { workspaceId } },
  );
  assert.deepEqual(
    resolveDesktopApiRequest({ method: "POST", path: `/api/engines/claude-auth/login/start?workspaceId=${encodeURIComponent(workspaceId)}` }, "local-client"),
    { method: "claudeAuth.login.start", body: { workspaceId } },
  );
  assert.deepEqual(
    resolveDesktopApiRequest({ method: "POST", path: `/api/engines/claude-auth/login/submit?workspaceId=${encodeURIComponent(workspaceId)}`, body: { code: "code#value" } }, "local-client"),
    { method: "claudeAuth.login.submit", body: { workspaceId, code: "code#value" } },
  );
  assert.deepEqual(
    resolveDesktopApiRequest({ method: "POST", path: `/api/engines/claude-auth/login/cancel?workspaceId=${encodeURIComponent(workspaceId)}` }, "local-client"),
    { method: "claudeAuth.login.cancel", body: { workspaceId } },
  );
  assert.deepEqual(
    resolveDesktopApiRequest({ method: "POST", path: `/api/engines/claude-auth/logout?workspaceId=${encodeURIComponent(workspaceId)}`, body: { stopRunningTurns: true } }, "local-client"),
    { method: "claudeAuth.logout", body: { workspaceId, stopRunningTurns: true } },
  );
  assert.equal(
    resolveDesktopApiRequest({ method: "GET", path: `/api/engines/claude-auth/status?workspaceId=${encodeURIComponent("shared:blocked")}` }, "local-client"),
    null,
  );
  assert.equal(
    resolveDesktopApiRequest({ method: "POST", path: `/api/engines/claude-auth/logout?workspaceId=${encodeURIComponent("other-client:workspace")}` }, "local-client"),
    null,
  );
});
