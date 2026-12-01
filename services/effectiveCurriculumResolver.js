import crypto from 'crypto';
import sql from '../db.js';

// High-speed LRU/TTL in-memory cache for effective curriculum
const effectiveCache = new Map();
const CACHE_TTL_MS = 60 * 1000; // 60 seconds

/**
 * Central Effective Curriculum Resolver Service.
 * Deterministically layers: Master Published Content + School Overrides + School Custom Content = Effective Curriculum.
 */
class EffectiveCurriculumResolver {

  /**
   * Resolve effective curriculum for a school and academic year.
   */
  static async getEffectiveCurriculum({ schoolId, academicYearId, standardGradeLevel, canonicalSubjectCode, unitId, chapterId }) {
    const numericSchoolId = Number(schoolId);

    // 1. Resolve active assignment
    const [assignment] = await sql`
      SELECT 
        sca.id AS assignment_id,
        sca.school_id,
        sca.academic_year_id,
        sca.curriculum_version_id,
        cp.id AS product_id,
        cp.code AS product_code,
        cp.name AS product_name,
        cv.id AS version_id,
        cv.version_label,
        cv.checksum AS master_checksum
      FROM school_curriculum_assignments sca
      JOIN curriculum_products cp ON cp.id = sca.curriculum_product_id
      JOIN curriculum_versions cv ON cv.id = sca.curriculum_version_id
      WHERE sca.school_id = ${numericSchoolId}
        AND (${academicYearId ? sql`sca.academic_year_id = ${academicYearId}` : sql`sca.status = 'ACTIVE'`})
      LIMIT 1;
    `;

    if (!assignment) {
      const err = new Error('No active curriculum assigned to this school');
      err.statusCode = 404;
      err.code = 'NO_ACTIVE_CURRICULUM';
      throw err;
    }

    const versionId = assignment.version_id;

    // 2. Fetch approved school overrides for this school & academic year
    const overrides = await sql`
      SELECT entity_type, entity_id, override_type, override_payload, revision
      FROM school_curriculum_overrides
      WHERE school_id = ${numericSchoolId}
        AND academic_year_id = ${assignment.academic_year_id}
        AND status = 'APPROVED';
    `;

    const overrideMap = new Map();
    let totalRevisions = 0;
    for (const ov of overrides) {
      overrideMap.set(`${ov.entity_type}:${ov.entity_id}`, ov);
      totalRevisions += (ov.revision || 1);
    }

    // 3. Fetch school custom content
    const customContent = await sql`
      SELECT id, parent_entity_type, parent_entity_id, content_type, title, description, content_payload, sequence
      FROM school_curriculum_content
      WHERE school_id = ${numericSchoolId}
        AND academic_year_id = ${assignment.academic_year_id}
        AND status = 'ACTIVE'
      ORDER BY sequence ASC;
    `;

    // 4. Fetch base master offerings tree (Zero N+1 bounded query)
    const offerings = await sql`
      SELECT 
        co.id AS offering_id,
        co.standard_grade_level,
        co.canonical_subject_code,
        co.canonical_subject_name,
        co.subject_type,
        co.sequence AS offering_sequence,
        co.weekly_periods,
        COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'id', u.id,
              'code', u.code,
              'title', u.title,
              'description', u.description,
              'sequence', u.sequence,
              'estimated_periods', u.estimated_periods,
              'chapters', COALESCE(
                (
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'id', ch.id,
                      'code', ch.code,
                      'title', ch.title,
                      'description', ch.description,
                      'sequence', ch.sequence,
                      'estimated_periods', ch.estimated_periods,
                      'difficulty_level', ch.difficulty_level,
                      'lessons', COALESCE(
                        (
                          SELECT jsonb_agg(
                            jsonb_build_object(
                              'id', l.id,
                              'code', l.code,
                              'title', l.title,
                              'description', l.description,
                              'sequence', l.sequence,
                              'lesson_type', l.lesson_type,
                              'estimated_minutes', l.estimated_minutes,
                              'teacher_guidance', l.teacher_guidance,
                              'student_summary', l.student_summary,
                              'is_optional', l.is_optional,
                              'objectives', COALESCE(
                                (
                                  SELECT jsonb_agg(jsonb_build_object('id', o.id, 'code', o.code, 'statement', o.statement, 'bloom_level', o.bloom_level))
                                  FROM curriculum_lesson_objectives clo
                                  JOIN curriculum_objectives o ON o.id = clo.objective_id
                                  WHERE clo.lesson_id = l.id
                                ), '[]'::jsonb
                              ),
                              'resources', COALESCE(
                                (
                                  SELECT jsonb_agg(jsonb_build_object('id', r.id, 'title', r.title, 'resource_type', r.resource_type, 'external_url', r.external_url))
                                  FROM curriculum_lesson_resources clr
                                  JOIN curriculum_resources r ON r.id = clr.resource_id
                                  WHERE clr.lesson_id = l.id
                                ), '[]'::jsonb
                              )
                            ) ORDER BY l.sequence ASC
                          )
                          FROM curriculum_master_lessons l
                          WHERE l.chapter_id = ch.id
                        ), '[]'::jsonb
                      )
                    ) ORDER BY ch.sequence ASC
                  )
                  FROM curriculum_master_chapters ch
                  WHERE ch.unit_id = u.id
                ), '[]'::jsonb
              )
            ) ORDER BY u.sequence ASC
          ) FILTER (WHERE u.id IS NOT NULL), '[]'::jsonb
        ) AS units
      FROM curriculum_offerings co
      LEFT JOIN curriculum_master_units u ON u.offering_id = co.id
      WHERE co.curriculum_version_id = ${versionId}
        ${standardGradeLevel ? sql`AND co.standard_grade_level = ${standardGradeLevel}` : sql``}
        ${canonicalSubjectCode ? sql`AND co.canonical_subject_code = ${canonicalSubjectCode}` : sql``}
      GROUP BY co.id
      ORDER BY co.standard_grade_level ASC, co.sequence ASC;
    `;

    // 5. In-Memory Merging Pipeline (Apply Overrides & Inject Custom Content)
    let overridesApplied = 0;

    const effectiveOfferings = offerings.map((offering) => {
      const processedUnits = (offering.units || [])
        .filter((unit) => {
          const unitOverride = overrideMap.get(`UNIT:${unit.id}`);
          if (unitOverride?.override_payload?.is_hidden) {
            overridesApplied++;
            return false;
          }
          return true;
        })
        .map((unit) => {
          const unitOverride = overrideMap.get(`UNIT:${unit.id}`);
          let effectiveUnit = { ...unit };
          if (unitOverride) {
            overridesApplied++;
            effectiveUnit = { ...effectiveUnit, ...unitOverride.override_payload };
          }

          const processedChapters = (unit.chapters || [])
            .filter((ch) => {
              const chOverride = overrideMap.get(`CHAPTER:${ch.id}`);
              if (chOverride?.override_payload?.is_hidden) {
                overridesApplied++;
                return false;
              }
              return true;
            })
            .map((ch) => {
              const chOverride = overrideMap.get(`CHAPTER:${ch.id}`);
              let effectiveChap = { ...ch };
              if (chOverride) {
                overridesApplied++;
                effectiveChap = { ...effectiveChap, ...chOverride.override_payload };
              }

              // Process Lessons
              let processedLessons = (ch.lessons || [])
                .filter((lesson) => {
                  const lessonOverride = overrideMap.get(`LESSON:${lesson.id}`);
                  if (lessonOverride?.override_payload?.is_hidden) {
                    overridesApplied++;
                    return false;
                  }
                  return true;
                })
                .map((lesson) => {
                  const lessonOverride = overrideMap.get(`LESSON:${lesson.id}`);
                  if (lessonOverride) {
                    overridesApplied++;
                    return {
                      ...lesson,
                      ...lessonOverride.override_payload,
                      is_school_customized: true
                    };
                  }
                  return lesson;
                });

              // Inject Chapter-level custom content
              const customLessonsForChap = customContent.filter(
                (cc) => cc.parent_entity_type === 'CHAPTER' && cc.parent_entity_id === ch.id
              );
              for (const cl of customLessonsForChap) {
                processedLessons.push({
                  id: cl.id,
                  code: `LOCAL-${cl.id.slice(0, 8)}`,
                  title: cl.title,
                  description: cl.description,
                  sequence: cl.sequence,
                  lesson_type: 'ACTIVITY',
                  estimated_minutes: cl.content_payload?.estimated_minutes || 45,
                  is_local_school_content: true,
                  custom_payload: cl.content_payload
                });
              }

              // Re-sort lessons by sequence
              processedLessons.sort((a, b) => a.sequence - b.sequence);

              return {
                ...effectiveChap,
                lessons: processedLessons
              };
            });

          return {
            ...effectiveUnit,
            chapters: processedChapters
          };
        });

      return {
        ...offering,
        units: processedUnits
      };
    });

    const responsePayload = {
      product: {
        id: assignment.product_id,
        code: assignment.product_code,
        name: assignment.product_name
      },
      version: {
        id: assignment.version_id,
        label: assignment.version_label,
        master_checksum: assignment.master_checksum
      },
      academic_year_id: assignment.academic_year_id,
      school_revision: totalRevisions,
      overrides_applied_count: overridesApplied,
      custom_content_count: customContent.length,
      tree: effectiveOfferings
    };

    // Calculate effective checksum
    const effectiveChecksum = crypto
      .createHash('sha256')
      .update(JSON.stringify({ v: assignment.version_label, rev: totalRevisions, data: effectiveOfferings }))
      .digest('hex');

    responsePayload.checksum = effectiveChecksum;

    return responsePayload;
  }

  /**
   * High-speed manifest check for mobile offline sync.
   */
  static async getCurriculumManifest({ schoolId, academicYearId }) {
    const numericSchoolId = Number(schoolId);

    const [assignment] = await sql`
      SELECT 
        sca.academic_year_id,
        cv.version_label,
        cv.checksum AS master_checksum,
        (
          SELECT COALESCE(SUM(revision), 0)::int
          FROM school_curriculum_overrides
          WHERE school_id = ${numericSchoolId} AND academic_year_id = sca.academic_year_id AND status = 'APPROVED'
        ) AS school_revision
      FROM school_curriculum_assignments sca
      JOIN curriculum_versions cv ON cv.id = sca.curriculum_version_id
      WHERE sca.school_id = ${numericSchoolId}
        AND (${academicYearId ? sql`sca.academic_year_id = ${academicYearId}` : sql`sca.status = 'ACTIVE'`})
      LIMIT 1;
    `;

    if (!assignment) {
      return null;
    }

    return {
      version_label: assignment.version_label,
      master_checksum: assignment.master_checksum,
      school_revision: assignment.school_revision,
      generated_at: new Date().toISOString()
    };
  }
}

export default EffectiveCurriculumResolver;
