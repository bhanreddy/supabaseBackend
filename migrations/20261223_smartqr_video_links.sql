BEGIN;
SET LOCAL lock_timeout = '5s';

-- URL lessons and private masters use the same immutable sources and placement
-- versions. A link is never a rights-cleared DRM master, even when signed.
ALTER TABLE public.media_sources DROP CONSTRAINT media_sources_check,
 ADD CONSTRAINT media_source_mode CHECK (
   (provider='private_drm' AND playback_mode='drm') OR
   (provider IN ('youtube','nexsyrus_cdn','external_secure','hls') AND playback_mode IN ('youtube','mp4','hls')) OR
   (provider='direct_url' AND playback_mode IN ('mp4','hls','dash'))
 );
ALTER TABLE public.smartqr_assets
 ADD COLUMN delivery text NOT NULL DEFAULT 'private_drm',
 ALTER COLUMN rights_evidence DROP NOT NULL, ALTER COLUMN rights_until DROP NOT NULL,
 ADD CONSTRAINT smartqr_asset_delivery CHECK (
   (delivery='private_drm' AND rights_evidence IS NOT NULL AND rights_until IS NOT NULL) OR
   (delivery='linked' AND rights_evidence IS NULL AND rights_until IS NULL AND
    NOT private_origin AND NOT widevine AND NOT fairplay AND public_copy)
 );
CREATE INDEX smartqr_assets_by_book ON public.smartqr_assets(pool_id,book_id);
CREATE INDEX smartqr_reviewed_version ON public.smartqr_reviews(placement_id,version,revision)
 WHERE reviewed_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.smartqr_asset_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW.source_id,NEW.asset_id,NEW.pool_id,NEW.book_id,NEW.delivery) IS DISTINCT FROM
    (OLD.source_id,OLD.asset_id,OLD.pool_id,OLD.book_id,OLD.delivery)
 OR OLD.state='revoked' OR NEW.sequence<=OLD.sequence THEN RAISE EXCEPTION 'Permanent SmartQR asset'; END IF;
 RETURN NEW;
END $$;

-- Allow a quarantined YouTube ID to be submitted as a new scanner-only
-- revision. Keep its original generic bindings and public alias routes blocked.
CREATE OR REPLACE FUNCTION public.smartqr_reject_shared() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public AS $$
DECLARE identity_hash text;
BEGIN
 IF TG_TABLE_NAME='lms_materials' THEN
   identity_hash=public.smartqr_youtube_identity(NEW.content_url);
 ELSE
   IF NEW.provider IN ('youtube','direct_url') AND EXISTS (
     SELECT 1 FROM public.media_resources WHERE resource_id=NEW.resource_id AND access_policy='schoolims_scanner_only'
   ) THEN RETURN NEW; END IF;
   identity_hash=NEW.source_identity;
 END IF;
 IF EXISTS(SELECT 1 FROM public.smartqr_quarantine WHERE source_identity=identity_hash)
 THEN RAISE EXCEPTION 'Protected source is unavailable'; END IF;
 RETURN NEW;
END $$;
COMMIT;
