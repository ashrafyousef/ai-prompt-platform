-- Run BEFORE rolling back to any build that predates the Slice 0 access and sharing checks.
-- A legacy build ignores the origin marker, so public share links to project (and detached
-- project) conversations would render again. This removes them independently of the build.
-- It does NOT restore read/send protection for the owner of a detached chat: if that matters,
-- keep the rollback on the Slice 0 build line, or suspend project chat access until it returns.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/sql/rollback_suspend_project_shares.sql
DELETE FROM "SharedChat"
WHERE "sessionId" IN (
  SELECT id FROM "ChatSession"
  WHERE "projectId" IS NOT NULL OR "originProjectId" IS NOT NULL
);
