# Remove Client Event Output Redaction

## Intent

Keep conversation event and raw engine event payloads exactly as produced by the local Client. Do not rewrite previously stored events during startup. This removes the multi-minute startup backfill and preserves full tool outputs for replay and local use.

## Approaches

- **Remove only startup backfill:** prevents historical rewrites but still alters new event payloads. This does not meet the requested behavior.
- **Remove event payload redaction and backfill together (chosen):** remove transformations at the Client send/persistence boundary, remove the startup backfill and its progress protocol, and leave old stored rows untouched. This removes the feature across both existing and future event data.
- **Remove every redaction in CodeFlow:** this would remove credential and error-log protections, contrary to repository rules requiring logs to exclude credentials. It is outside the allowed scope.

## Scope and behavior

- Stop clipping or replacing tool output, raw engine output, Codex Skill paths, and injected Skill instructions in conversation and raw engine event payloads.
- Remove the startup backfill, its persisted cursor/completion handling, the `CODEFLOWAI_DEBUG_FULL_EVENT_OUTPUT` switch, and the shell's backfill-progress timeout extension.
- Keep credential, key, URL, and error-log filtering outside the event payload pipeline.
- Do not restore already rewritten rows and do not add a database migration. Existing backfill metadata becomes inert.
- Windows and macOS use the same Client event path and shell readiness helper; no platform-specific event behavior is intended.

## Verification

- Add a desktop Client startup regression that seeds an already-omitted historical event and verifies startup leaves it unchanged.
- Verify conversation and raw event payloads pass through Client persistence and relay without content rewriting, including the existing knowledge-record output case.
- Remove obsolete backfill and redaction tests; remove shell tests and code that only existed to extend readiness for backfill progress.
- Run Client and desktop runtime tests, type checks, bundle build, UTF-8 check, and diff review. Confirm both Windows and macOS package entry points still include the shared Client and shell runtime changes. Do not publish or install a production build.

## Existing workspace changes

Preserve unrelated uncommitted changes in both checkouts. The existing knowledge-record output exemption is superseded by retaining every event payload; its regression intent will be covered by the no-rewriting tests. Update the existing desktop lifecycle documentation change in place to describe the new startup behavior.
