-- Verification gate for the Slice 0 rollout. Fails (non-zero exit under ON_ERROR_STOP) when:
--   * a linked session has no marker, or
--   * both IDs are present and disagree (these deny project-content access until resolved).
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/sql/chat_session_origin_verify.sql
\echo 'Linked sessions without a marker:'
SELECT id, "projectId" FROM "ChatSession" WHERE "projectId" IS NOT NULL AND "originProjectId" IS NULL;
\echo 'Sessions whose projectId and originProjectId disagree:'
SELECT id, "projectId", "originProjectId" FROM "ChatSession"
WHERE "projectId" IS NOT NULL AND "originProjectId" IS NOT NULL AND "projectId" <> "originProjectId";
\echo 'Historical uncertainty (report confirmed recoveries and unresolved candidates separately):'
-- Candidates are sessions with no project and no marker. Establish the ACTUAL Beta time of the
-- project-link migration before using any cutoff; _prisma_migrations holds it when present.
DO $$
DECLARE applied timestamptz; total bigint; since bigint;
BEGIN
  SELECT count(*) INTO total FROM "ChatSession" WHERE "projectId" IS NULL AND "originProjectId" IS NULL;
  RAISE NOTICE 'null-project, unmarked sessions (all time): %', total;
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    EXECUTE $q$SELECT finished_at FROM _prisma_migrations
               WHERE migration_name = '20260709180000_add_chat_session_project_link'$q$ INTO applied;
    RAISE NOTICE 'project-link migration actually applied at: %', applied;
    IF applied IS NOT NULL THEN
      SELECT count(*) INTO since FROM "ChatSession"
        WHERE "projectId" IS NULL AND "originProjectId" IS NULL AND "createdAt" >= applied;
      RAISE NOTICE 'candidate population (null-project, unmarked, created since that time): %', since;
    END IF;
  ELSE
    RAISE NOTICE '_prisma_migrations not found: establish the Beta migration time before choosing a cutoff';
  END IF;
END $$;
DO $$
DECLARE unmarked int; mismatched int;
BEGIN
  SELECT count(*) INTO unmarked FROM "ChatSession" WHERE "projectId" IS NOT NULL AND "originProjectId" IS NULL;
  SELECT count(*) INTO mismatched FROM "ChatSession"
    WHERE "projectId" IS NOT NULL AND "originProjectId" IS NOT NULL AND "projectId" <> "originProjectId";
  IF unmarked > 0 OR mismatched > 0 THEN
    RAISE EXCEPTION 'origin verification failed: % unmarked, % mismatched', unmarked, mismatched;
  END IF;
END $$;
