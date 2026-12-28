# Slice 0: durable project origin and the project chat access gate

Status: released to live Beta at `72a2a70` on 28 December 2026. Main Production remains at `9147f5c`.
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

## Historical uncertainty
- Sessions with no project and no marker are a candidate population, not a finding: the schema has no trusted record separating a detached project chat from a quick chat.
- Report two numbers separately: confirmed recoveries (for example from a Neon point-in-time branch or deletion records) and unresolved candidates (the verify script prints the count created since the actual link-migration time).
- Treating unresolved candidates as ordinary chats is a residual-risk decision for the deployment owner. Do not treat every null-project session as restricted: that breaks legitimate quick chats.

On live Beta the actual project-link migration finished at `2026-07-09 18:16:06.425872 UTC`. After the Slice 0 migration, verify reported 0 confirmed recoveries and **12 unresolved candidates**. None of the 12 had a share link. Available evidence was consistent with ordinary quick chats; historical project links could not be verified. The release owner accepted that residual risk on 28 December 2026 and left the 12 records unchanged. If any of those 12 is actually a former project chat, its owner can still read and send in it. The six currently linked sessions passed marker verification: 0 missing markers, 0 mismatches.

## Tests
- `tests/projectChatGate.test.ts`: truth table, authority, archived, generic denial, brand check, list filter.
- `tests/chatSendRoute.projectGate.test.ts`: send, regenerate, retry and edit denied before any lookup, provider call or insert; flag independence; foreign edit reference.
- `tests/chatOrchestrator.projectGate.test.ts`: missing, forged, mismatched and read-purpose gate results rejected before any work.
- `tests/projectChatSessionEntryPoints.test.ts`: history, list/search, share, share page, title; quick chats unaffected.
- `tests/chatNewRoute.test.ts`: marker written with the link; archived project refused.
- `scripts/sql/test-chat-session-origin.sh` (needs a Postgres server): backfill, idempotency, old writers, project deletion, workspace cascade, immutability, late linking, mismatch handling, and the rollback share-link exercise.

## Live Beta release record (28 December 2026)

| Surface | Mapping |
|---|---|
| Deployed SHA | `72a2a70109501414858aa2e16acb429b15e98ce1` on live Beta `next/beta-1.2`. Slice 0 Preview was deployed at the same SHA. |
| Live Beta | `ai-workspace-beta-1-2`, production `dpl_9auMfxCUS9rwRhEHwiBkXXN8cmqh`, `https://ai-workspace-beta-1-2.vercel.app/` |
| Slice 0 Preview | consolidated branch URL `https://ai-workspace-beta-1-2-git-codex-b-cbb24b-ashrafyousefs-projects.vercel.app/`, Ready Preview `dpl_816keCn9WoGXABzwcS46UfCYFJ9J` |
| Main Production | `ai-prompt-platform`, production `dpl_6StX2dYymV6Fo2M92VKwt7YCX5PX` at `9147f5c`, `https://app.aiworkspace.ashrafyousef.com/` |

The deployed build remains `72a2a70`. Later documentation commits on this branch are not part of that deployed SHA.

Live Beta Neon `red-term-50057283` branch `production` / `br-lively-sea-a2vws2uh` (compute `ep-super-lake-a27auead`) is the Beta database, distinct from Main Production. It received only migration `20261205120000_add_chat_session_origin_project`, applied in one `psql` transaction. The column, index, trigger, and function were present. The migration finished at `2026-12-28 18:38:09.663865+00`. The migration backfill marked the 6 currently linked sessions. Verify exited 0 after migration and again after deploy: 24 sessions, 6 linked and marked, 0 unmarked linked, 0 mismatches, 0 shares, and 12 unresolved candidates. A separate post-deploy run of `scripts/sql/chat_session_origin_backfill.sql` is not recorded here. This record also does not name a separate deletion-hold owner for the mixed-version window. `next/beta-1.2` was then fast-forwarded to `72a2a70`. The Ready build ran `npx --no-install prisma generate && npx --no-install next build`. Live Beta and Main Production `/api/health` reported `status: ok`, `database: connected`, and `openai: reachable`.

The dedicated Preview project `ai-workspace-beta-preview` was retired after consolidation. Current Slice 0 Preview reads the isolated Neon `beta-preview` branch. Signed-out Preview requests return HTTP 302 to Vercel sign-in.

### Preview acceptance
Earlier dedicated Preview `dpl_GgLFAHnKCbWFXAnhuiPkpZoAdUoN` at `72a2a70` passed runtime isolation against Neon `beta-preview` and this API matrix: manager create/reopen of a project chat, empty history 200, archived read/send restrictions, missing/foreign/detached denial, live access revocation, existing and new project share restrictions, ordinary quick-chat sharing, and the Vercel signed-out gate. Post-test markers were 0 missing and 0 mismatched. Successful AI generation and browser UI acceptance were outside that API matrix.

After consolidation, signed-out Preview access still redirected to Vercel sign-in. Synthetic Preview fixtures then passed the remaining live-gap checks at `72a2a70`:
- Member-owned project chat was omitted from list and search. Direct history returned generic 404 `This conversation is unavailable.` / `project_chat_unavailable` and did not expose the synthetic marker.
- The detached chat was omitted from the manager list. Direct history returned the same generic 404.
- The existing project share link returned 404 and did not expose the synthetic marker.
- Synthetic login confirmed Preview was reading Neon `beta-preview`. Fixture cleanup restored baseline counts of 4 users, 32 sessions, and 4 shares.

### Live Beta acceptance
Signed-out live Beta `/chat` returned 307 to `/sign-in`. Unauthenticated chat, project, model, and agent APIs returned 401. A missing share page returned 404.

Signed-in workspace owner:
- Session list returned 200 with 23 owner sessions: 17 quick chats and 6 linked project chats. Linked chats kept matching `projectId` / `originProjectId`.
- Search returned the linked project chat. Owner quick-chat and linked-project history returned 200 with messages, and the linked chat reopened in `/chat`.
- Missing history, title, and send returned the generic 404.
- Sharing a linked project chat returned 403 `Project conversations can't be shared.` Share count stayed 0. Session count stayed 24.
- Signed-in `/chat` at 390×844 opened linked and quick chats. Sidebar overlay opened and closed with no leftover scrim. Composer, attach, send, and model selector stayed reachable. Long URLs wrapped and image preview stayed inside the bubble. Dark-mode contrast held.

Signed-in workspace member:
- History list returned 200 with only the member's own quick chat, which also returned 200.
- Search for the owner's project-chat title returned 0 sessions. The sidebar listed only the member chat.
- Opening the owner's linked project chat did not load that conversation.
- Direct history for the owner's linked project chats and the owner's quick chat returned the same generic 404 as a missing session.

Live Beta had no detached sessions and no share rows. Preview fixtures covered detached-chat denial and existing-share refusal. Allowed send and title writes, failed-response retry UI, and real-device keyboard or safe-area behavior were left unexercised on live chats.

### Protection-bypass cleanup
`vercel curl` created an automation protection-bypass secret on `ai-workspace-beta-1-2`. That secret was revoked. Project protection status then listed no remaining bypass secrets. SSO stayed at `all_except_custom_domains`. Both Slice 0 Preview URLs still returned HTTP 302 to Vercel sign-in. Live Beta and Main Production stayed on the deployments above.

## Not covered after this release
Successful live send and title writes; failed-response retry UI; real-device keyboard and safe-area behavior. Message-level binding for retry and regeneration was already session- and user-bound before this change. Main Production remains outside this Slice 0 release.
