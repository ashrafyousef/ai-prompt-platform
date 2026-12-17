#!/usr/bin/env bash
# Database persistence test for the Slice 0 origin marker (migration 20261205120000).
# Needs a Postgres server and a role that can create databases. It builds a throwaway
# database, applies all migrations before the origin migration, seeds LEGACY rows, applies
# the origin migration, then asserts the invariants. It never touches an existing database.
#   PGHOST/PGUSER/PGPASSWORD as usual; optional TEST_DB (default slice0_origin_test)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DB="${TEST_DB:-slice0_origin_test}"
MIG="$ROOT/prisma/migrations"
NEW="20261205120000_add_chat_session_origin_project"
P() { psql -X -q -v ON_ERROR_STOP=1 -d "$DB" "$@"; }

psql -X -q -d postgres -c "DROP DATABASE IF EXISTS \"$DB\"" -c "CREATE DATABASE \"$DB\""
trap 'psql -X -q -d postgres -c "DROP DATABASE IF EXISTS \"$DB\"" >/dev/null' EXIT

for d in $(ls "$MIG" | grep -v lock | sort); do
  [ "$d" = "$NEW" ] && continue
  P -f "$MIG/$d/migration.sql" >/dev/null
done

# Legacy state: linked, quick, and a session whose project is deleted later.
P <<'SQL'
INSERT INTO "User"(id,email,"updatedAt") VALUES ('u1','u1@example.test',now());
INSERT INTO "Workspace"(id,name,slug,"updatedAt") VALUES ('ws1','W1','w1',now()),('ws2','W2','w2',now());
INSERT INTO "Project"(id,"workspaceId",name,slug,"updatedAt") VALUES
  ('p1','ws1','P1','p1',now()),('p2','ws1','P2','p2',now()),('p3','ws2','P3','p3',now());
INSERT INTO "ChatSession"(id,"userId","projectId","updatedAt") VALUES
  ('s_linked','u1','p1',now()),('s_quick','u1',NULL,now()),('s_del','u1','p2',now()),('s_ws','u1','p3',now());
SQL

P -f "$MIG/$NEW/migration.sql" >/dev/null

P <<'SQL'
DO $$ BEGIN
  -- A1 backfill fills linked rows, leaves quick chats unmarked
  IF (SELECT "originProjectId" FROM "ChatSession" WHERE id='s_linked') IS DISTINCT FROM 'p1' THEN RAISE EXCEPTION 'A1 linked not backfilled'; END IF;
  IF (SELECT "originProjectId" FROM "ChatSession" WHERE id='s_quick') IS NOT NULL THEN RAISE EXCEPTION 'A1 quick chat was marked'; END IF;
END $$;
SQL

# A2 backfill is idempotent (state checksum unchanged after two re-runs)
BEFORE=$(P -tAc "SELECT md5(string_agg(id||coalesce(\"originProjectId\",'~'),',' ORDER BY id)) FROM \"ChatSession\"")
P -f "$ROOT/scripts/sql/chat_session_origin_backfill.sql"
P -f "$ROOT/scripts/sql/chat_session_origin_backfill.sql"
AFTER=$(P -tAc "SELECT md5(string_agg(id||coalesce(\"originProjectId\",'~'),',' ORDER BY id)) FROM \"ChatSession\"")
[ "$BEFORE" = "$AFTER" ] || { echo "A2 backfill not idempotent"; exit 1; }

# Verification passes on a consistent state
P -f "$ROOT/scripts/sql/chat_session_origin_verify.sql" >/dev/null || { echo "verify should pass on clean state"; exit 1; }

P <<'SQL'
DO $$ BEGIN
  -- A4 old writer: insert with projectId only still gets the marker
  INSERT INTO "ChatSession"(id,"userId","projectId","updatedAt") VALUES ('s_old','u1','p1',now());
  IF (SELECT "originProjectId" FROM "ChatSession" WHERE id='s_old') IS DISTINCT FROM 'p1' THEN RAISE EXCEPTION 'A4 old writer unmarked'; END IF;

  -- A5 project deletion: SET NULL on projectId must not clear the marker
  DELETE FROM "Project" WHERE id='p2';
  IF (SELECT "projectId" FROM "ChatSession" WHERE id='s_del') IS NOT NULL THEN RAISE EXCEPTION 'A5 projectId not nulled'; END IF;
  IF (SELECT "originProjectId" FROM "ChatSession" WHERE id='s_del') IS DISTINCT FROM 'p2' THEN RAISE EXCEPTION 'A5 marker lost on project deletion'; END IF;

  -- A8 workspace cascade (deletes the project) also preserves the marker
  DELETE FROM "Workspace" WHERE id='ws2';
  IF (SELECT "originProjectId" FROM "ChatSession" WHERE id='s_ws') IS DISTINCT FROM 'p3' THEN RAISE EXCEPTION 'A8 marker lost on workspace cascade'; END IF;

  -- A6 marker is immutable: cannot be cleared or rewritten
  UPDATE "ChatSession" SET "originProjectId" = NULL WHERE id='s_linked';
  UPDATE "ChatSession" SET "originProjectId" = 'other' WHERE id='s_linked';
  IF (SELECT "originProjectId" FROM "ChatSession" WHERE id='s_linked') IS DISTINCT FROM 'p1' THEN RAISE EXCEPTION 'A6 marker mutated'; END IF;

  -- A7 ordinary quick chat stays unmarked across updates
  UPDATE "ChatSession" SET title='renamed' WHERE id='s_quick';
  IF (SELECT "originProjectId" FROM "ChatSession" WHERE id='s_quick') IS NOT NULL THEN RAISE EXCEPTION 'A7 quick chat marked'; END IF;

  -- A9 late linking sets the marker once; a later re-link keeps the first origin
  UPDATE "ChatSession" SET "projectId"='p1' WHERE id='s_quick';
  IF (SELECT "originProjectId" FROM "ChatSession" WHERE id='s_quick') IS DISTINCT FROM 'p1' THEN RAISE EXCEPTION 'A9 late link unmarked'; END IF;
  INSERT INTO "Project"(id,"workspaceId",name,slug,"updatedAt") VALUES ('p9','ws1','P9','p9',now());
  UPDATE "ChatSession" SET "projectId"='p9' WHERE id='s_quick';
  IF (SELECT "originProjectId" FROM "ChatSession" WHERE id='s_quick') IS DISTINCT FROM 'p1' THEN RAISE EXCEPTION 'A9 first origin not preserved'; END IF;
END $$;
SQL

# A3 backfill never overwrites; verify flags the disagreement (s_quick: projectId p9 vs origin p1)
P -f "$ROOT/scripts/sql/chat_session_origin_backfill.sql"
if P -f "$ROOT/scripts/sql/chat_session_origin_verify.sql" >/dev/null 2>&1; then
  echo "A3 verify should fail on a mismatched row"; exit 1
fi
[ "$(P -tAc "SELECT \"originProjectId\" FROM \"ChatSession\" WHERE id='s_quick'")" = "p1" ] || { echo "A3 backfill overwrote"; exit 1; }
# Rollback exercise: existing public share links on a detached project chat, a linked project
# chat and an ordinary quick chat. Suspension must remove the first two and keep the third.
P <<'SQL'
INSERT INTO "ChatSession"(id,"userId","projectId","originProjectId","updatedAt") VALUES ('s_gone','u1',NULL,'p_deleted',now());
INSERT INTO "ChatSession"(id,"userId","updatedAt") VALUES ('s_plain','u1',now());
INSERT INTO "SharedChat"(id,"sessionId",token) VALUES
  ('sh_detached','s_gone','t1'),('sh_linked','s_old','t2'),('sh_quick','s_plain','t3');
SQL
P -f "$ROOT/scripts/sql/rollback_suspend_project_shares.sql"
P <<'SQL'
DO $$ BEGIN
  IF (SELECT count(*) FROM "SharedChat" WHERE id IN ('sh_detached','sh_linked')) <> 0 THEN
    RAISE EXCEPTION 'rollback: project share links survived suspension';
  END IF;
  IF (SELECT count(*) FROM "SharedChat" WHERE id = 'sh_quick') <> 1 THEN
    RAISE EXCEPTION 'rollback: quick chat share was removed';
  END IF;
END $$;
SQL
echo "chat_session origin persistence tests: PASS"
