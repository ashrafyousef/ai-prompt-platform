# Slice 0: durable project origin and the project chat access gate

Status: implemented on branch `slice0-project-origin-gate` (cut from `a49879b`). Not deployed.
Slice 1 (context injection) is not part of this change. Nothing here reads a flag: Slice 0 is always active.

## What changed
- `ChatSession.originProjectId` (nullable, no foreign key, indexed). Written with `projectId` by `/api/chat/new`; kept first-write-wins by a database trigger so it survives project deletion and workspace cascade.
- `lib/projectChatGate.ts`: one gate used by send (including regenerate, retry and edit), history reads, session list and search, title, and share creation. The share page looks up the share and the session's project references without selecting messages, refuses project and detached conversations (including existing links), and only then reads messages.
- The send route runs the gate before the edit/retry/regeneration lookups, token-limit checks and image resolution, and passes the issued result into `prepareOrchestrator`, which verifies it belongs to that exact user and session before any insert, history load, summarizer or provider call.
- `editedFromId` is now bound to the session and user.
- Missing, foreign-owned and inaccessible sessions return the same generic 404 (history, send, title); an accessible chat with no messages still returns 200 with an empty list.
- Creating a project chat on an archived project is refused. Reads of archived projects follow the existing archive-view option.

## Truth table
| projectId | originProjectId | Result |
|---|---|---|
| set | null or equal | normal project rules (DB-backed actor, workspace, manager authority, status) |
| set | different | denied and logged until resolved |
| null | set | detached project chat: denied |
| null | null | ordinary quick chat: unchanged |

## Rollout order
1. Establish the actual Beta time of migration `20260709180000_add_chat_session_project_link` (`_prisma_migrations.finished_at`). Do not assume July 9.
2. Apply `20261205120000_add_chat_session_origin_project` to an isolated database first (for example a Neon branch), never the production database, and not through `npm run build`. The migration adds the column and index, backfills only missing markers, and installs the trigger. The file has no explicit BEGIN/COMMIT: single-transaction behavior under the intended migration runner is unverified (the SQL was only applied under `psql -1`).
3. Deploy the application build containing the gate.
4. Drain older instances, then re-run `scripts/sql/chat_session_origin_backfill.sql` (idempotent, fills only missing markers).
5. Run `scripts/sql/chat_session_origin_verify.sql`. It fails on any linked session without a marker or any row where both IDs disagree; resolve those before relying on the gate. It also reports the unresolved candidate population.

### Mixed-version window
The trigger makes the marker correct for old writers and across project deletion, so marker correctness does not depend on a deletion freeze once the migration has committed. The only exposed instant is the migration transaction itself: project or workspace deletions committed immediately before its backfill statement cannot be recovered by it. Project deletion has no application code path, so the deployment owner (the person who can run database administration) should hold manual project and workspace deletions from step 2 until step 5 completes. Who that is must be named in the deployment record.

## Rollback
- Keep rolling back on the Slice 0 build line. The column and trigger stay in place; never drop them as part of a rollback.
- A build that predates Slice 0 ignores the marker and would let detached chats and their share links render again. Before rolling back to such a build, run `scripts/sql/rollback_suspend_project_shares.sql` to remove existing share links to project and detached conversations. This does not stop the chat owner from reading or sending in a detached chat; if that matters, suspend project chat access until the Slice 0 checks return.
- Disabling Slice 1 later must never remove Slice 0 checks. `tests/chatSendRoute.projectGate.test.ts` asserts the gate under every value of `PROJECT_CONTEXT_ENABLED`.

## Historical uncertainty (to be recorded, not resolved by code)
- Sessions with no project and no marker are a candidate population, not a finding: the schema has no trusted record separating a detached project chat from a quick chat.
- Report two numbers separately: confirmed recoveries (for example from a Neon point-in-time branch or deletion records) and unresolved candidates (the verify script prints the count created since the actual link-migration time).
- Treating unresolved candidates as ordinary chats is a residual-risk decision for the deployment owner. Do not treat every null-project session as restricted: that breaks legitimate quick chats.

## Tests
- `tests/projectChatGate.test.ts`: truth table, authority, archived, generic denial, brand check, list filter.
- `tests/chatSendRoute.projectGate.test.ts`: send, regenerate, retry and edit denied before any lookup, provider call or insert; flag independence; foreign edit reference.
- `tests/chatOrchestrator.projectGate.test.ts`: missing, forged, mismatched and read-purpose gate results rejected before any work.
- `tests/projectChatSessionEntryPoints.test.ts`: history, list/search, share, share page, title; quick chats unaffected.
- `tests/chatNewRoute.test.ts`: marker written with the link; archived project refused.
- `scripts/sql/test-chat-session-origin.sh` (needs a Postgres server): backfill, idempotency, old writers, project deletion, workspace cascade, immutability, late linking, mismatch handling, and the rollback share-link exercise.

## Not covered
Authenticated desktop and mobile walkthrough; behavior against live Beta data; the deployed SHA. Message-level binding for retry and regeneration was already session- and user-bound before this change.
