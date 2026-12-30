BEGIN;
SET LOCAL lock_timeout='5s';

-- All newly bound subjects may opt into the lesson library. Preserve the
-- separate scanner-only policy and the existing immutable destination trigger.
ALTER TABLE public.smartqr_placements DROP CONSTRAINT smartqr_learning_policy,
 ADD CONSTRAINT smartqr_learning_policy CHECK (
   CASE WHEN destination='LEARNING_ACTIVITY' THEN
     access_policy='schoolims_scan_and_library' AND slot IS NOT NULL AND pool_id IS NOT NULL
   ELSE access_policy='schoolims_scanner_only' END);

COMMIT;
