BEGIN;
SET LOCAL lock_timeout='5s';

CREATE TABLE public.smartqr_pools (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), grade text NOT NULL, subject text NOT NULL, edition text NOT NULL,
 environment text NOT NULL CHECK(environment IN ('proof','staging','production')),
 capacity int NOT NULL CHECK(capacity>0), revision int NOT NULL DEFAULT 1, frozen boolean NOT NULL DEFAULT false,
 created_by uuid NOT NULL REFERENCES internal_users(id),
 UNIQUE(grade,subject,edition), UNIQUE(id,environment)
);
CREATE UNIQUE INDEX smartqr_pool_namespace ON public.smartqr_pools(lower(grade),lower(subject),lower(edition));
CREATE TABLE public.smartqr_slots (
 pool_id uuid NOT NULL, environment text NOT NULL, ordinal int NOT NULL CHECK(ordinal>0),
 payload text NOT NULL UNIQUE CHECK(octet_length(payload)=39 AND payload COLLATE "C" ~ '^SIMS1[PST]-[0-9A-F]{32}$'
   AND substr(payload,6,1)=CASE environment WHEN 'production' THEN 'P' WHEN 'proof' THEN 'T' ELSE 'S' END),
 issued_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(pool_id,ordinal), UNIQUE(pool_id,ordinal,payload),
 FOREIGN KEY(pool_id,environment) REFERENCES smartqr_pools(id,environment)
);
CREATE TABLE public.smartqr_books (
 pool_id uuid REFERENCES smartqr_pools(id), book_id text, chapter_id text, PRIMARY KEY(pool_id,book_id,chapter_id)
);
CREATE TABLE public.smartqr_grants (
 pool_id uuid REFERENCES smartqr_pools(id), book_id text, actor_id uuid REFERENCES internal_users(id),
 PRIMARY KEY(pool_id,book_id,actor_id)
);
CREATE TABLE public.smartqr_entitlements (
 pool_id uuid REFERENCES smartqr_pools(id), book_id text, school_id int REFERENCES schools(id),
 class_id uuid REFERENCES classes(id), PRIMARY KEY(pool_id,book_id,school_id,class_id)
);
CREATE TABLE public.smartqr_anchors (
 placement_id text PRIMARY KEY, book_id text NOT NULL, chapter_id text NOT NULL, concept_id text NOT NULL,
 created_by uuid NOT NULL REFERENCES internal_users(id), UNIQUE(placement_id,book_id,chapter_id)
);
-- Keep issued URL rows and their original checksums. New artwork belongs to a release, not a draft.
ALTER TABLE smartqr_placements DROP CONSTRAINT smartqr_placements_code_check,
 DROP CONSTRAINT smartqr_placements_edition_placement_key_key,
 ADD pool_id uuid REFERENCES smartqr_pools(id), ADD slot int,
 ADD anchor text REFERENCES smartqr_anchors(placement_id), ADD book_id text, ADD chapter_id text,
 ADD access_policy text NOT NULL DEFAULT 'schoolims_scanner_only' CHECK(access_policy='schoolims_scanner_only'),
 ADD contributor uuid REFERENCES internal_users(id),
 ADD UNIQUE(pool_id,slot), ADD UNIQUE(pool_id,anchor),
 ADD FOREIGN KEY(pool_id,slot,code) REFERENCES smartqr_slots(pool_id,ordinal,payload),
 ADD FOREIGN KEY(pool_id,book_id,chapter_id) REFERENCES smartqr_books(pool_id,book_id,chapter_id),
 ADD FOREIGN KEY(anchor,book_id,chapter_id) REFERENCES smartqr_anchors(placement_id,book_id,chapter_id),
 ADD CHECK ((pool_id IS NULL AND anchor IS NULL AND slot IS NULL AND code ~ '^NX-[TP]-[A-HJ-NP-Z2-9]{10}$')
 OR (pool_id IS NOT NULL AND anchor=placement_key AND anchor IS NOT NULL AND book_id IS NOT NULL AND chapter_id IS NOT NULL AND
 ((slot IS NOT NULL AND origin='' AND svg='') OR (slot IS NULL AND code ~ '^NX-[TP]-[A-HJ-NP-Z2-9]{10}$'))));
CREATE UNIQUE INDEX smartqr_url_identity ON public.smartqr_placements(edition,placement_key) WHERE slot IS NULL;
CREATE FUNCTION public.smartqr_protect_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.pool_id IS NOT NULL AND (OLD.pool_id,OLD.slot,OLD.anchor,OLD.book_id,OLD.chapter_id,OLD.contributor)
 IS DISTINCT FROM (NEW.pool_id,NEW.slot,NEW.anchor,NEW.book_id,NEW.chapter_id,NEW.contributor)
 THEN RAISE EXCEPTION 'Permanent assignment'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER smartqr_binding BEFORE UPDATE ON public.smartqr_placements FOR EACH ROW EXECUTE FUNCTION smartqr_protect_binding();
CREATE FUNCTION public.smartqr_protect_pool() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.capacity<OLD.capacity OR (OLD.grade,OLD.subject,OLD.edition,OLD.environment)
 IS DISTINCT FROM (NEW.grade,NEW.subject,NEW.edition,NEW.environment) THEN RAISE EXCEPTION 'Permanent pool'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER smartqr_pool_identity BEFORE UPDATE ON public.smartqr_pools FOR EACH ROW EXECUTE FUNCTION smartqr_protect_pool();

-- Quarantine existing bindings, including old versions, before deploying any new reader.
ALTER TABLE media_resources ADD access_policy text CHECK(access_policy='schoolims_scanner_only');
ALTER TABLE lms_materials ADD COLUMN IF NOT EXISTS access_policy text;
CREATE TEMP TABLE smartqr_old_targets ON COMMIT DROP AS
 SELECT target FROM smartqr_versions UNION SELECT draft FROM smartqr_placements WHERE draft IS NOT NULL;
UPDATE media_resources SET access_policy='schoolims_scanner_only' WHERE resource_id IN
 (SELECT s.resource_id FROM media_sources s JOIN smartqr_old_targets t ON t.target->>'id'=s.id::text WHERE t.target->>'kind'='media');
UPDATE lms_materials SET access_policy='schoolims_scanner_only' WHERE id::text IN
 (SELECT target->>'id' FROM smartqr_old_targets WHERE target->>'kind'='lms');
-- Cross-reference provider identities as well as the original LMS material UUID.
-- A previously disclosed public copy remains a remediation case.
CREATE FUNCTION public.smartqr_youtube_identity(raw text) RETURNS text
LANGUAGE SQL IMMUTABLE STRICT AS $$
 SELECT encode(sha256(convert_to('{"provider":"youtube","videoId":"'||video||'"}','UTF8')),'hex')
 FROM (SELECT coalesce(substring(trim(raw) FROM '^([A-Za-z0-9_-]{11})$'),
 substring(trim(raw) FROM '(?:[?&]v=|youtu\.be/|/embed/|/live/|/shorts/)([A-Za-z0-9_-]{11})(?:[?&/#]|$)')) video) q
$$;
CREATE TABLE public.smartqr_quarantine (
 source_identity char(64) PRIMARY KEY, placement_id uuid NOT NULL REFERENCES smartqr_placements(id)
);
INSERT INTO smartqr_quarantine
 SELECT DISTINCT ON (identity) identity,id FROM (
 SELECT id, target->>'identity' AS identity FROM
 (SELECT placement_id id,target FROM smartqr_versions UNION ALL SELECT id,draft FROM smartqr_placements) t
 WHERE target->>'kind'='lms'
 UNION ALL
 SELECT x.id,s.source_identity FROM
 (SELECT placement_id id,target FROM smartqr_versions UNION ALL SELECT id,draft FROM smartqr_placements) x
 JOIN media_sources s ON s.id::text=x.target->>'id' WHERE x.target->>'kind'='media'
 UNION ALL
 SELECT x.id,smartqr_youtube_identity(m.content_url) FROM
 (SELECT placement_id id,target FROM smartqr_versions UNION ALL SELECT id,draft FROM smartqr_placements) x
 JOIN lms_materials m ON m.id::text=x.target->>'id' WHERE x.target->>'kind'='lms'
 ) refs WHERE identity ~ '^[0-9a-f]{64}$';
-- Walk the entire connected component. An old revision on a shared resource
-- can itself be another resource's current source. UNION terminates cycles.
WITH RECURSIVE refs(identity,placement_id) AS (
 SELECT source_identity,placement_id FROM smartqr_quarantine
 UNION
 SELECT s.source_identity,q.placement_id FROM refs q JOIN media_sources sibling ON sibling.source_identity=q.identity
 JOIN media_sources s USING(resource_id)
)
INSERT INTO smartqr_quarantine SELECT DISTINCT ON (identity) identity,placement_id FROM refs ORDER BY identity,placement_id
 ON CONFLICT DO NOTHING;
UPDATE media_resources SET access_policy='schoolims_scanner_only' WHERE resource_id IN
 (SELECT s.resource_id FROM media_sources s JOIN smartqr_quarantine q USING(source_identity));
UPDATE lms_materials SET access_policy='schoolims_scanner_only'
 WHERE smartqr_youtube_identity(content_url) IN (SELECT source_identity FROM smartqr_quarantine);
CREATE POLICY smartqr_lms_restrict ON public.lms_materials AS RESTRICTIVE FOR ALL TO anon,authenticated
 USING(access_policy IS DISTINCT FROM 'schoolims_scanner_only') WITH CHECK(access_policy IS NULL);
CREATE FUNCTION public.smartqr_reject_shared() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public AS $$
DECLARE identity_hash text;
BEGIN
 IF TG_TABLE_NAME='lms_materials' THEN identity_hash=public.smartqr_youtube_identity(NEW.content_url);
 ELSE identity_hash=NEW.source_identity; END IF;
 IF EXISTS(SELECT 1 FROM public.smartqr_quarantine WHERE source_identity=identity_hash)
 THEN RAISE EXCEPTION 'Protected source is unavailable'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER smartqr_lms_insert BEFORE INSERT OR UPDATE OF content_url ON public.lms_materials
 FOR EACH ROW EXECUTE FUNCTION public.smartqr_reject_shared();
CREATE TRIGGER smartqr_media_insert BEFORE INSERT ON public.media_sources
 FOR EACH ROW EXECUTE FUNCTION public.smartqr_reject_shared();
UPDATE media_playback_sessions SET expires_at=least(expires_at,now()) WHERE placement_id IS NOT NULL
 OR resource_id IN (SELECT resource_id FROM media_resources WHERE access_policy IS NOT NULL);
UPDATE smartqr_previews SET expires_at=least(expires_at,now());
CREATE FUNCTION public.smartqr_no_downgrade() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.access_policy='schoolims_scanner_only' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'Protected material'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER smartqr_guard_lms BEFORE UPDATE ON public.lms_materials FOR EACH ROW EXECUTE FUNCTION smartqr_no_downgrade();
CREATE TRIGGER smartqr_guard_resource BEFORE UPDATE OF access_policy ON public.media_resources FOR EACH ROW EXECUTE FUNCTION smartqr_no_downgrade();
ALTER TABLE media_sources DROP CONSTRAINT media_sources_provider_check, DROP CONSTRAINT media_sources_playback_mode_check,
 ADD CHECK ((provider='private_drm' AND playback_mode='drm') OR
 (provider IN ('youtube','nexsyrus_cdn','external_secure','hls') AND playback_mode IN ('youtube','mp4','hls')));
-- Only the private ingestion service can insert these rows. No URL, key or master in this table.
CREATE TABLE public.smartqr_assets (
 source_id uuid PRIMARY KEY REFERENCES media_sources(id), asset_id uuid NOT NULL UNIQUE,
 access_policy text NOT NULL CHECK(access_policy='schoolims_scanner_only'),
 rights_evidence char(64) NOT NULL, rights_until timestamptz NOT NULL,
 state text NOT NULL CHECK(state IN ('processing','ready','revoked')), private_origin boolean NOT NULL,
 widevine boolean NOT NULL, fairplay boolean NOT NULL, public_copy boolean NOT NULL DEFAULT true,
 pool_id uuid NOT NULL REFERENCES smartqr_pools(id), book_id text NOT NULL, sequence int NOT NULL CHECK(sequence>0)
);
CREATE FUNCTION public.smartqr_asset_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW.source_id,NEW.asset_id,NEW.pool_id,NEW.book_id) IS DISTINCT FROM (OLD.source_id,OLD.asset_id,OLD.pool_id,OLD.book_id)
 OR OLD.state='revoked' OR NEW.sequence<=OLD.sequence THEN RAISE EXCEPTION 'Permanent protected asset'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER smartqr_asset_binding BEFORE UPDATE ON public.smartqr_assets FOR EACH ROW EXECUTE FUNCTION smartqr_asset_identity();
ALTER TABLE smartqr_versions ADD source_id uuid REFERENCES smartqr_assets(source_id), ADD evidence_hash char(64);
CREATE TABLE public.smartqr_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, pool_id uuid NOT NULL REFERENCES smartqr_pools(id),
 actor_id uuid NOT NULL REFERENCES internal_users(id), action text NOT NULL, change jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.smartqr_releases (
 id uuid PRIMARY KEY, pool_id uuid NOT NULL REFERENCES smartqr_pools(id), book_id text NOT NULL,
 revision int NOT NULL, manifest text NOT NULL, manifest_hash char(64) NOT NULL, pdf_hash char(64) NOT NULL,
 template text NOT NULL, page_map jsonb NOT NULL, actor_id uuid NOT NULL REFERENCES internal_users(id),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.smartqr_approvals (
 release_id uuid PRIMARY KEY REFERENCES smartqr_releases(id), approver uuid NOT NULL REFERENCES internal_users(id),
 test_evidence jsonb NOT NULL, print_date date NOT NULL, approved_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.smartqr_reviewers (
 user_id uuid REFERENCES users(id), school_id int REFERENCES schools(id), enabled boolean NOT NULL DEFAULT true, PRIMARY KEY(user_id,school_id)
);
CREATE TABLE public.smartqr_reviews (
 digest char(64) PRIMARY KEY, placement_id uuid NOT NULL, version int NOT NULL, revision int NOT NULL,
 reviewer uuid NOT NULL, school_id int NOT NULL, issued_by uuid NOT NULL REFERENCES internal_users(id),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '3 minutes', used_at timestamptz, reviewed_at timestamptz,
 FOREIGN KEY(placement_id,version) REFERENCES smartqr_versions(placement_id,version),
 FOREIGN KEY(reviewer,school_id) REFERENCES smartqr_reviewers(user_id,school_id)
);
CREATE TABLE public.smartqr_keys (
 installation text PRIMARY KEY, public_key text NOT NULL, platform text NOT NULL, app text NOT NULL,
 registered_by uuid NOT NULL REFERENCES users(id), counter bigint NOT NULL, revoked boolean NOT NULL DEFAULT false
);
CREATE TABLE public.smartqr_signouts (
 auth_hash char(64) PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), revoked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.smartqr_challenges (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context char(64) NOT NULL, auth_hash char(64) NOT NULL, user_id uuid NOT NULL REFERENCES users(id),
 school_id int NOT NULL REFERENCES schools(id), installation text NOT NULL, platform text NOT NULL, action text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '90 seconds',
 used_at timestamptz
);
CREATE INDEX smartqr_auth ON public.smartqr_challenges(auth_hash);
CREATE INDEX smartqr_expiry ON public.smartqr_challenges(expires_at);
ALTER TABLE media_playback_sessions DROP CONSTRAINT media_playback_sessions_check,
 ADD challenge_id uuid UNIQUE REFERENCES smartqr_challenges(id), ADD review_digest char(64) REFERENCES smartqr_reviews(digest),
 ADD drm_context char(64), ADD licensed_until timestamptz, ADD closed_at timestamptz,
 ADD CHECK ((qr_id IS NOT NULL AND placement_id IS NULL AND challenge_id IS NULL AND review_digest IS NULL)
 OR (qr_id IS NULL AND placement_id IS NOT NULL AND placement_version IS NOT NULL
 AND ((learner_id IS NOT NULL AND review_digest IS NULL) OR
 (learner_id IS NULL AND review_digest IS NOT NULL AND challenge_id IS NOT NULL))));
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['smartqr_quarantine','smartqr_pools','smartqr_slots','smartqr_books','smartqr_anchors','smartqr_grants','smartqr_entitlements',
 'smartqr_assets','smartqr_audit','smartqr_releases','smartqr_approvals','smartqr_reviewers','smartqr_reviews','smartqr_keys','smartqr_signouts','smartqr_challenges'] LOOP
   EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
   EXECUTE format('REVOKE ALL ON public.%I FROM anon,authenticated',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['smartqr_quarantine','smartqr_slots','smartqr_books','smartqr_anchors','smartqr_audit','smartqr_releases','smartqr_approvals'] LOOP
   EXECUTE format('CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.media_immutable_source()',t);
 END LOOP;
END $$;
COMMIT;
