import sql from '../../db.js';
import rules from '../../config/remediationRules.js';

// Current evidence is a review signal, never proof of what was known historically.
export async function integrityReport({ schoolId, limit = 25, offset = 0, db = sql }) {
  limit = Number(limit);
  offset = Number(offset);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
    throw Object.assign(new Error('Invalid page'), { statusCode: 422, code: 'INVALID_PAGE' });
  }
  const rows = await db`
    WITH flags AS (
      SELECT r.id, r.status, r.created_at, r.recommendation_type,
        array_remove(ARRAY[
          CASE WHEN r.algorithm_version = 'remediation-v1' AND r.confidence_at_creation = 0.8
            AND r.evidence_count_at_creation = 5 THEN 'POSSIBLE_LEGACY_DEFAULTS' END,
          CASE WHEN r.algorithm_version = 'remediation-v1' AND r.root_gap_competency_id IS NOT NULL
            THEN 'LEGACY_PREREQUISITE_REVIEW' END,
          CASE WHEN r.evidence_count_at_creation < ${rules.minimumEvidenceCount}
            OR r.confidence_at_creation < ${rules.minimumConfidence} OR r.mastery_score_at_creation IS NULL
            THEN 'INSUFFICIENT_AT_CREATION' END,
          CASE WHEN m.mastery_score IS NULL OR COALESCE(m.evidence_count,0) < ${rules.minimumEvidenceCount}
            OR COALESCE(m.confidence_score,0) / 100.0
              < ${rules.minimumConfidence} THEN 'INSUFFICIENT_NOW' END
        ],NULL) AS reasons
      FROM remediation_recommendations r
      LEFT JOIN student_competency_mastery m ON m.school_id=r.school_id AND m.student_id=r.student_id
        AND m.competency_uuid=COALESCE(r.root_gap_competency_id,r.target_competency_id)
      WHERE r.school_id=${schoolId}
    ) SELECT * FROM flags WHERE cardinality(reasons)>0
      ORDER BY created_at DESC, id LIMIT ${limit+1} OFFSET ${offset}`;
  return { items: rows.slice(0, limit), next_offset: rows.length > limit ? offset + limit : null };
}
