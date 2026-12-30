-- Diff the complete output against an independent last-issued inventory, not just a recent backup.
BEGIN READ ONLY;
SELECT pool.id,pool.environment,pool.grade,pool.subject,pool.edition,pool.revision,pool.capacity,pool.excel_through,
       count(s.payload) AS issued, count(p.id) AS assigned,
       count(s.payload)=pool.capacity AND min(s.ordinal)=1 AND max(s.ordinal)=pool.capacity AS contiguous
FROM smartqr_pools pool LEFT JOIN smartqr_slots s ON s.pool_id=pool.id
LEFT JOIN smartqr_placements p ON p.pool_id=s.pool_id AND p.slot=s.ordinal GROUP BY pool.id ORDER BY pool.id;
SELECT s.pool_id,s.ordinal,encode(sha256(convert_to(s.payload,'UTF8')),'hex') AS payload_digest,
 p.id,p.anchor,p.book_id,p.chapter_id,p.revision,p.published_version,p.status
FROM smartqr_slots s LEFT JOIN smartqr_placements p ON p.code=s.payload ORDER BY s.pool_id,s.ordinal;
SELECT id,encode(sha256(convert_to(origin||'/q/'||code,'UTF8')),'hex') AS alias_digest
FROM smartqr_placements WHERE slot IS NULL ORDER BY id;
SELECT id,manifest_hash,pdf_hash FROM smartqr_releases ORDER BY id;
ROLLBACK;
