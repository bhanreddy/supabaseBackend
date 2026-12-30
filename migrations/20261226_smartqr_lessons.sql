BEGIN;
SET LOCAL lock_timeout = '5s';

-- The printed symbol still has no in-app URL. Library access is an explicit
-- opt-in for a newly bound learning placement, never a change to an old video.
ALTER TABLE smartqr_placements
 DROP CONSTRAINT smartqr_placements_destination_check,
 DROP CONSTRAINT smartqr_placements_access_policy_check,
 ADD CHECK(destination IN ('VIDEO_LESSON','ENGLISH_FLUENCY','LEARNING_ACTIVITY')),
 ADD CONSTRAINT smartqr_learning_policy CHECK(
   CASE WHEN destination='LEARNING_ACTIVITY' THEN
     access_policy='schoolims_scan_and_library' AND slot IS NOT NULL AND subject='eng'
   ELSE access_policy='schoolims_scanner_only' END);
CREATE OR REPLACE FUNCTION smartqr_keep_destination() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.destination IS NOT NULL AND OLD.destination IS DISTINCT FROM NEW.destination THEN
   RAISE EXCEPTION 'Permanent activity type' USING ERRCODE='23514';
 END IF;
 IF OLD.destination IS NULL AND NEW.destination='LEARNING_ACTIVITY' THEN
   NEW.access_policy='schoolims_scan_and_library';
 END IF;
 RETURN NEW;
END $$;

CREATE TABLE smartqr_lesson_templates (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 pool_id uuid NOT NULL REFERENCES smartqr_pools(id),
 book_id text NOT NULL, name text NOT NULL,
 body jsonb NOT NULL, actor_id uuid NOT NULL REFERENCES internal_users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(pool_id,book_id,name)
);
CREATE TABLE smartqr_lesson_sessions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 challenge_id uuid NOT NULL UNIQUE REFERENCES smartqr_challenges(id),
 learner_id uuid REFERENCES students(id) ON DELETE CASCADE,
 placement_id uuid NOT NULL, version int NOT NULL,
 review_digest char(64) REFERENCES smartqr_reviews(digest),
 checked text[] NOT NULL DEFAULT '{}',
 selected text, closed_at timestamptz,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '15 minutes',
 CHECK((review_digest IS NULL)<>(learner_id IS NULL)),
 FOREIGN KEY(placement_id,version) REFERENCES smartqr_versions(placement_id,version)
);
CREATE INDEX smartqr_lesson_expiry ON smartqr_lesson_sessions(expires_at);
CREATE TABLE smartqr_lesson_progress (
 school_id integer NOT NULL REFERENCES schools(id),
 learner_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
 placement_id uuid NOT NULL, version int NOT NULL, element text NOT NULL,
 completed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(school_id,learner_id,placement_id,version,element),
 FOREIGN KEY(placement_id,version) REFERENCES smartqr_versions(placement_id,version)
);
CREATE INDEX smartqr_progress_age ON smartqr_lesson_progress(completed_at);
ALTER TABLE media_playback_sessions ADD lesson_session uuid, ADD lesson_element text;
ALTER TABLE smartqr_readings ADD lesson_element text;
DO $$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['smartqr_lesson_templates','smartqr_lesson_sessions','smartqr_lesson_progress'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC,anon,authenticated',t);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO service_role',t);
    EXECUTE format('CREATE POLICY lessons_service ON %I TO service_role USING(true) WITH CHECK(true)',t);
 END LOOP;
END $$;
COMMIT;
