BEGIN;
SET LOCAL lock_timeout='5s';

-- Only new, explicitly bound slots may become readers. Enforce this for
-- Excel imports and older video writers as well as the editorial service.
ALTER TABLE smartqr_placements ADD destination text
  CHECK(destination IN ('VIDEO_LESSON','ENGLISH_FLUENCY'));
CREATE FUNCTION smartqr_pin_destination() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE existing text;
BEGIN
  SELECT destination INTO existing FROM smartqr_placements WHERE id=NEW.placement_id FOR UPDATE;
  IF existing IS DISTINCT FROM COALESCE(NEW.target->>'kind','VIDEO_LESSON') THEN
    IF existing IS NOT NULL THEN
      RAISE EXCEPTION 'Permanent activity type' USING ERRCODE='23514';
    END IF;
    UPDATE smartqr_placements SET destination=COALESCE(NEW.target->>'kind','VIDEO_LESSON')
      WHERE id=NEW.placement_id;
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION smartqr_keep_destination() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.destination IS NOT NULL AND OLD.destination IS DISTINCT FROM NEW.destination THEN
    RAISE EXCEPTION 'Permanent activity type' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
-- Legacy slots and previously exported untyped pages could already be in print.
UPDATE smartqr_placements p SET destination='VIDEO_LESSON'
 WHERE status <> 'ARCHIVED' AND (slot IS NULL OR draft IS NOT NULL OR published_version IS NOT NULL
   OR EXISTS(SELECT 1 FROM smartqr_versions v WHERE v.placement_id=p.id)
   OR EXISTS(SELECT 1 FROM smartqr_releases r WHERE r.pool_id=p.pool_id
      AND r.page_map @> jsonb_build_array(jsonb_build_object('placement_id',p.anchor))));
CREATE TRIGGER smartqr_destination BEFORE INSERT ON public.smartqr_versions
  FOR EACH ROW EXECUTE FUNCTION smartqr_pin_destination();
CREATE TRIGGER smartqr_destination_guard BEFORE UPDATE OF destination ON public.smartqr_placements
  FOR EACH ROW EXECUTE FUNCTION smartqr_keep_destination();

-- Origin challenge stores the verified installation, user, tenant and auth context.
CREATE TABLE public.smartqr_readings (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 challenge_id uuid NOT NULL UNIQUE REFERENCES smartqr_challenges(id),
 learner_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
 placement_id uuid NOT NULL, version int NOT NULL,
 started_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '15 minutes',
 closed_at timestamptz,
 FOREIGN KEY(placement_id,version) REFERENCES smartqr_versions(placement_id,version)
);
CREATE INDEX smartqr_reading_expiry ON smartqr_readings(started_at);
ALTER TABLE smartqr_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE smartqr_readings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON smartqr_readings FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON smartqr_readings TO service_role;
CREATE POLICY reading_server ON smartqr_readings TO service_role USING(true) WITH CHECK(true);
COMMIT;
