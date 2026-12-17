-- Idempotent re-run of the origin backfill. Run after old application instances have drained.
-- Fills ONLY missing markers; never overwrites an existing one.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/sql/chat_session_origin_backfill.sql
UPDATE "ChatSession"
SET "originProjectId" = "projectId"
WHERE "projectId" IS NOT NULL
  AND "originProjectId" IS NULL;
