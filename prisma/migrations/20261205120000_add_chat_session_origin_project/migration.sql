-- Slice 0: durable project origin for chat sessions.
-- Additive and rollback-safe: older application builds ignore the column. The trigger keeps
-- the marker correct for old writers during a mixed-version rollout and across project
-- deletion (ChatSession.projectId is ON DELETE SET NULL).

ALTER TABLE "ChatSession" ADD COLUMN "originProjectId" TEXT;

CREATE INDEX "ChatSession_originProjectId_idx" ON "ChatSession"("originProjectId");

-- Backfill: fill only MISSING markers for currently linked sessions. Never overwrites.
UPDATE "ChatSession"
SET "originProjectId" = "projectId"
WHERE "projectId" IS NOT NULL
  AND "originProjectId" IS NULL;

-- First-write-wins. Once a marker is set it is never changed or cleared, including by the
-- referential SET NULL action on project deletion (which fires this trigger as an UPDATE).
CREATE OR REPLACE FUNCTION chat_session_preserve_origin_project() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."originProjectId" IS NULL AND NEW."projectId" IS NOT NULL THEN
      NEW."originProjectId" := NEW."projectId";
    END IF;
  ELSE
    IF OLD."originProjectId" IS NOT NULL THEN
      NEW."originProjectId" := OLD."originProjectId";
    ELSIF NEW."originProjectId" IS NULL AND NEW."projectId" IS NOT NULL THEN
      NEW."originProjectId" := NEW."projectId";
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ChatSession_preserve_origin_project"
BEFORE INSERT OR UPDATE ON "ChatSession"
FOR EACH ROW
EXECUTE FUNCTION chat_session_preserve_origin_project();
