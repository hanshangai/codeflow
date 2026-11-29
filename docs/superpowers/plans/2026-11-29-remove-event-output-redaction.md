# Remove Client Event Output Redaction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Preserve complete conversation and raw engine event payloads and remove startup historical-event rewriting.

**Architecture:** The Client will persist and relay event messages as provided by engines. The startup path will stop invoking the historical backfill, and the shell will stop recognizing progress messages that only served that backfill. Credential and diagnostic log filtering remains in its existing boundaries.

**Tech Stack:** TypeScript, Node.js test runner, pnpm workspace, SQLite Client tests.

**Spec:** `docs/superpowers/specs/2026-11-29-remove-event-output-redaction.md`

## Global Constraints

- Preserve full conversation and raw engine event payloads without content rewriting.
- Do not run startup event-output backfill or restore already modified history.
- Retain credential and error-log filtering outside event payload handling.
- Keep Windows and macOS behavior aligned through their shared Client and runtime paths.
- Do not stage or commit files; do not publish or install a production build.

## Review Focus

- A stored preexisting backfill row must remain unchanged through actual Client startup.
- Both conversation and raw event payloads must stay intact at persistence and send boundaries.
- Removing progress messages must not weaken normal ready timeout, held startup, or candidate readiness behavior.
- Existing workspace event handling and the knowledge-record output exemption must not regress.
- Independent credential and diagnostic redaction behavior must remain in place.

---

### Task 1: Remove event payload rewriting and startup backfill

**Files:**
- Modify `apps/desktop/client/src/index.ts`
- Modify `apps/desktop/client/src/engines/claude/claudeThreadSession.ts`
- Modify `packages/shared/src/types/engineCall.ts`
- Delete `apps/desktop/client/src/diagnostics/eventOutputPolicy.ts`
- Delete `apps/desktop/client/src/diagnostics/eventOutputBackfill.ts`
- Modify `apps/desktop/src/clientRuntime.ts`
- Modify `apps/desktop/client/tests/desktop-startup.test.ts`
- Modify `apps/desktop/client/tests/claude-starting-turn-interrupt.test.ts`
- Modify `apps/desktop/client/tests/desktop-host-offline-events.test.ts`
- Modify `apps/desktop/client/tests/local-event-relay.test.ts`
- Modify `tests/client/claude-thread-session.test.ts`
- Modify `apps/desktop/client/tests/workspace-core-background.test.ts`
- Modify `apps/desktop/tests/client-runtime.test.ts`
- Delete `apps/desktop/client/tests/event-output-policy.test.ts`
- Delete `tests/client/event-output-backfill.test.ts`
- Delete `tests/integration/event-output-policy.test.ts`
- Modify `../codeflow-server/codeflow-docs/desktop-lifecycle.md`

**Interfaces:**
- Client event send must persist and relay the original `ClientToServerMessage` payload unchanged.
- Startup must reach workspace/API initialization without scanning or updating historical event rows.
- Shell readiness remains gated only by the matching `desktop.ready` message, health checks, process exit, and its existing timeout rules.

- [x] **Step 1: Add failing regressions**
  - Change event policy tests to assert conversation and raw payload objects remain unchanged, including tool output, Codex Skill path/instructions, and raw event strings.
  - Extend real desktop startup to seed both an ordinary event and a legacy already-omitted event, then assert startup leaves both rows unchanged and creates no event-backfill metadata.
  - Update send-boundary tests to assert persistence and relay receive the original payload.
  - Remove progress-only readiness extension tests and add a test that a progress-shaped message cannot extend readiness.
- [x] **Step 2: Run focused tests and confirm expected failures**
  - Run the affected Client and desktop runtime test files; expected failures must show payload changes, backfill metadata/rewrites, or progress extending readiness.
- [x] **Step 3: Implement the minimal change**
  - Make event policy a pass-through for conversation/raw event content while retaining any unrelated credential handling only where it is not part of event content.
  - Remove backfill imports, startup calls, environment flag plumbing, module and obsolete tests.
  - Remove backfill-only progress recognition and its progress-based timeout extension, preserving the existing normal and explicit candidate deadlines.
  - Update the lifecycle documentation to state that startup no longer rewrites event history.
- [x] **Step 4: Run focused tests**
  - Run the Client event, startup, persistence, and desktop runtime regression files; expected result is all passing.
- [x] **Step 5: Verify build and boundaries**
  - Client, shared, and desktop type checks pass. Shared and Client builds pass after building shared first; desktop build passes. UTF-8 checks pass for changed source/docs, and the lifecycle document is valid UTF-8. Windows and macOS packaging scripts both include `client/dist/index.cjs` from the shared prepared resource tree. Active-source scan finds no event-output policy/backfill/progress references. `git diff --check` passes.
- Client, shared, desktop, and web production type checks pass. Shared and Client builds pass after building shared first; desktop build passes. UTF-8 checks pass for changed source/docs, and the lifecycle document is valid UTF-8. Windows and macOS packaging scripts both include `client/dist/index.cjs` from the shared prepared resource tree. Active-source scan finds no event-output policy/backfill/progress references. `git diff --check` passes.
- Focused verification passes: host send-boundary (3), local relay (58), Claude startup/input (13), Client runtime (49), workspace background (32), and the startup history regression (1). A prior full startup-file run had one failure in `desktop ready 后首次 tick 执行持久本机任务，ER01 automatic 坏配置后独立 API 可用`: shutdown timed out after repeated successful API responses; the new history regression passes alone. `pnpm typecheck:tests` still reports unrelated existing errors across other Client, integration, and web tests; the changed test files have no reported errors.

**Verification note:** `apps/desktop/client/tests/desktop-execution-context.test.ts` remains an existing baseline failure and is excluded from this change; do not alter its fixtures as part of this task.

**SQLite startup blocking audit:** Existing one-time schema upgrades are a separate conditional risk, not introduced by this change. `migrateClientDb` runs synchronously while opening the database. Upgrades from schema `<80` run `applyV80` in one transaction, including an unbounded per-instance summary backfill, all-workspace intake projection rebuild, and validation. Upgrades from `<28` migrate all legacy requirement sessions/messages inside one transaction; upgrades from `<34` read all threads and update them in one migration batch. Large legacy databases can therefore block startup and hold the SQLite writer lock until these upgrades finish. By comparison, conversation presentation rebuild reads at most 256 events per transaction and yields between batches, while cleanup and raw-event retention also use bounded batches. Fixing the old schema-upgrade path needs a separately designed resumable migration/checkpoint strategy and cold-upgrade tests; it was left unchanged here.
