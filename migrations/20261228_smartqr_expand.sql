BEGIN;
SET LOCAL lock_timeout='5s';

-- An old standalone slot may acquire a lesson, but never library access.
-- No existing rows are rewritten. The origin retains the original audience.
ALTER TABLE public.smartqr_placements
 ADD COLUMN scanner_origin text CHECK (scanner_origin IN ('VIDEO_LESSON','ENGLISH_FLUENCY')),
 DROP CONSTRAINT smartqr_learning_policy,
 ADD CONSTRAINT smartqr_learning_policy CHECK (
   CASE WHEN destination='LEARNING_ACTIVITY' THEN
     slot IS NOT NULL AND pool_id IS NOT NULL AND
     access_policy=CASE WHEN scanner_origin IS NULL THEN 'schoolims_scan_and_library'
       ELSE 'schoolims_scanner_only' END
   ELSE scanner_origin IS NULL AND access_policy='schoolims_scanner_only' END);

CREATE OR REPLACE FUNCTION public.smartqr_pin_destination() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p public.smartqr_placements%ROWTYPE;
  k text := COALESCE(NEW.target->>'kind','VIDEO_LESSON');
BEGIN
  SELECT * INTO STRICT p FROM public.smartqr_placements WHERE id=NEW.placement_id FOR UPDATE;
  IF p.destination IS NULL THEN
    UPDATE public.smartqr_placements SET destination=k WHERE id=NEW.placement_id;
  ELSIF k='LEARNING_ACTIVITY' AND p.destination IN ('VIDEO_LESSON','ENGLISH_FLUENCY')
    AND p.slot IS NOT NULL AND p.access_policy='schoolims_scanner_only'
    AND NEW.source_id IS NULL AND NEW.target->>'schema'='1'
    AND jsonb_typeof(NEW.target->'elements')='array' THEN
    -- A staged lesson is private to the reviewer. Ordinary scans still see the original.
    RETURN NEW;
  ELSIF p.destination<>k OR (p.draft->>'kind'='LEARNING_ACTIVITY' AND k<>'LEARNING_ACTIVITY') THEN
    RAISE EXCEPTION 'Incompatible activity type' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.smartqr_keep_destination() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.scanner_origin IS DISTINCT FROM OLD.scanner_origin OR
     NEW.access_policy IS DISTINCT FROM OLD.access_policy THEN
    RAISE EXCEPTION 'Permanent access policy' USING ERRCODE='23514';
  END IF;
  IF OLD.destination IS NULL AND NEW.destination='LEARNING_ACTIVITY' THEN
    NEW.access_policy='schoolims_scan_and_library';
  ELSIF OLD.destination IS NOT NULL AND OLD.destination IS DISTINCT FROM NEW.destination THEN
    IF OLD.destination IN ('VIDEO_LESSON','ENGLISH_FLUENCY') AND NEW.destination='LEARNING_ACTIVITY'
      AND OLD.slot IS NOT NULL AND OLD.draft->>'kind'='LEARNING_ACTIVITY'
      AND NEW.draft IS NULL AND NEW.published_version=(OLD.draft->>'version')::int
      AND NEW.status='ACTIVE' AND NEW.revision=OLD.revision+1
      AND EXISTS (
        SELECT 1 FROM public.smartqr_reviews r
        JOIN public.smartqr_reviewers rv ON rv.user_id=r.reviewer AND rv.school_id=r.school_id AND rv.enabled
        JOIN public.smartqr_versions v ON v.placement_id=r.placement_id AND v.version=r.version
        WHERE r.placement_id=OLD.id AND r.version=NEW.published_version AND r.revision=OLD.revision
          AND r.reviewed_at IS NOT NULL AND v.target=OLD.draft-'version'
      ) THEN
      NEW.scanner_origin=OLD.destination;
    ELSE
      RAISE EXCEPTION 'Reviewed lesson required' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.published_version IS DISTINCT FROM OLD.published_version AND NEW.published_version IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.smartqr_versions v WHERE v.placement_id=OLD.id
        AND v.version=NEW.published_version
        AND coalesce(v.target->>'kind','VIDEO_LESSON')=NEW.destination
    ) THEN
    RAISE EXCEPTION 'Wrong published activity type' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER smartqr_destination_guard ON public.smartqr_placements;
CREATE TRIGGER smartqr_destination_guard BEFORE UPDATE OF destination,scanner_origin,access_policy,published_version
 ON public.smartqr_placements FOR EACH ROW EXECUTE FUNCTION public.smartqr_keep_destination();
COMMIT;
