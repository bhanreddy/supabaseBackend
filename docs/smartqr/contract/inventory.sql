-- Run before 20261222, after 20261221, on an isolated read-only restore.
BEGIN READ ONLY;
SELECT status,count(*) AS pages,count(*) FILTER (WHERE draft IS NOT NULL) AS drafts FROM smartqr_placements GROUP BY status;
WITH refs AS (
 SELECT id, 'draft' AS kind, draft AS target FROM smartqr_placements WHERE draft IS NOT NULL
 UNION ALL SELECT placement_id,'version '||version,target FROM smartqr_versions
)
SELECT refs.id,kind,target->>'kind' AS adapter,coalesce(s.provider,target->>'provider') AS provider,
       m.id AS lms_id,s.resource_id,count(q.qr_id) AS shared_qr_bindings,
       'quarantine and check prior disclosures' AS remediation
FROM refs LEFT JOIN lms_materials m ON target->>'kind'='lms' AND m.id::text=target->>'id'
LEFT JOIN media_sources s ON target->>'kind'='media' AND s.id::text=target->>'id'
LEFT JOIN media_qr_bindings q ON q.resource_id=s.resource_id
GROUP BY refs.id,kind,target,s.provider,m.id,s.resource_id;
SELECT count(*) AS open_grants FROM media_playback_sessions WHERE placement_id IS NOT NULL AND expires_at>now();
SELECT count(*) AS live_previews FROM smartqr_previews WHERE expires_at>now();
SELECT count(*) AS printed_status_unknown FROM smartqr_placements WHERE code LIKE 'NX-P-%';
ROLLBACK;
