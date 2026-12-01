import sql from '../db.js';

/**
 * Lesson Plan Service
 * Implements Section 6: Lesson Plan Contract (What vs How)
 */
class LessonPlanService {
  /**
   * Create a new lesson plan for a lesson node.
   */
  static async createLessonPlan({ schoolId, lessonId, data, userId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const {
      title,
      duration_minutes = 45,
      teaching_mode = 'classroom',
      objectives = [],
      prerequisites = [],
      materials = [],
      introduction = null,
      activities = [],
      explanation = [],
      guided_practice = null,
      independent_practice = null,
      assessment_strategy = null,
      differentiation = null,
      remediation = null,
      extension = null,
      homework = null,
      teacher_notes = null,
      ai_metadata = null
    } = data;

    // 1. Verify lesson node
    const [lesson] = await sql`
      SELECT id, curriculum_id, curriculum_version_id, type 
      FROM public.curriculum_nodes
      WHERE id = ${lessonId} AND deleted_at IS NULL
    `;

    if (!lesson) {
      const err = new Error('Lesson node not found');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    if (lesson.type !== 'lesson') {
      const err = new Error('Target node is not of type "lesson"');
      err.code = 'INVALID_PARENT_TYPE';
      err.statusCode = 400;
      throw err;
    }

    // 2. Insert lesson plan
    const [plan] = await sql`
      INSERT INTO public.curriculum_lesson_plans (
        school_id, curriculum_id, curriculum_version_id, lesson_id,
        title, duration_minutes, teaching_mode, objectives,
        prerequisites, materials, introduction, activities,
        explanation, guided_practice, independent_practice,
        assessment_strategy, differentiation, remediation,
        extension, homework, teacher_notes, ai_metadata,
        status, version, created_by, updated_by
      ) VALUES (
        ${numericSchoolId}, ${lesson.curriculum_id}, ${lesson.curriculum_version_id}, ${lessonId},
        ${title}, ${duration_minutes}, ${teaching_mode}, ${objectives},
        ${prerequisites}, ${materials}, ${introduction ? sql.json(introduction) : null},
        ${sql.json(activities)}, ${sql.json(explanation)},
        ${guided_practice ? sql.json(guided_practice) : null},
        ${independent_practice ? sql.json(independent_practice) : null},
        ${assessment_strategy}, ${differentiation ? sql.json(differentiation) : null},
        ${remediation ? sql.json(remediation) : null}, ${extension ? sql.json(extension) : null},
        ${homework ? sql.json(homework) : null}, ${teacher_notes},
        ${ai_metadata ? sql.json(ai_metadata) : null},
        'draft', 1, ${userId || null}, ${userId || null}
      )
      RETURNING *
    `;

    return plan;
  }

  /**
   * Get lesson plan by ID.
   */
  static async getLessonPlanById({ schoolId, lessonPlanId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [plan] = await sql`
      SELECT lp.*,
             n.title AS lesson_title,
             n.code AS lesson_code
      FROM public.curriculum_lesson_plans lp
      JOIN public.curriculum_nodes n ON n.id = lp.lesson_id
      WHERE lp.id = ${lessonPlanId}
        AND lp.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR lp.school_id IS NULL OR lp.school_id = ${numericSchoolId})
    `;

    return plan || null;
  }

  /**
   * Update lesson plan. Rejects edits if published.
   */
  static async updateLessonPlan({ schoolId, lessonPlanId, data, userId, ifMatch }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql.begin(async (tx) => {
      const [existing] = await tx`
        SELECT * FROM public.curriculum_lesson_plans
        WHERE id = ${lessonPlanId}
          AND deleted_at IS NULL
          AND (${numericSchoolId}::int IS NULL OR school_id IS NULL OR school_id = ${numericSchoolId})
        FOR UPDATE
      `;

      if (!existing) {
        const err = new Error('Lesson plan not found');
        err.code = 'CURRICULUM_NOT_FOUND';
        err.statusCode = 404;
        throw err;
      }

      // Check Section 6 Rule: Reject edits when status = published
      if (existing.status === 'published') {
        const err = new Error('Cannot modify a published lesson plan directly. Create a draft version instead.');
        err.code = 'ENTITY_ALREADY_PUBLISHED';
        err.statusCode = 409;
        throw err;
      }

      // Concurrency check
      if (ifMatch) {
        const cleanHeader = String(ifMatch).replace(/^"|"$/g, '').trim();
        if (String(existing.version) !== cleanHeader) {
          const err = new Error('This resource has changed since it was loaded.');
          err.code = 'VERSION_CONFLICT';
          err.statusCode = 409;
          throw err;
        }
      }

      const [updated] = await tx`
        UPDATE public.curriculum_lesson_plans
        SET title = COALESCE(${data.title}, title),
            duration_minutes = COALESCE(${data.duration_minutes}, duration_minutes),
            teaching_mode = COALESCE(${data.teaching_mode}, teaching_mode),
            objectives = COALESCE(${data.objectives}, objectives),
            prerequisites = COALESCE(${data.prerequisites}, prerequisites),
            materials = COALESCE(${data.materials}, materials),
            introduction = ${data.introduction !== undefined ? sql.json(data.introduction) : existing.introduction ? sql.json(existing.introduction) : null},
            activities = ${data.activities !== undefined ? sql.json(data.activities) : sql.json(existing.activities)},
            explanation = ${data.explanation !== undefined ? sql.json(data.explanation) : sql.json(existing.explanation)},
            guided_practice = ${data.guided_practice !== undefined ? sql.json(data.guided_practice) : existing.guided_practice ? sql.json(existing.guided_practice) : null},
            independent_practice = ${data.independent_practice !== undefined ? sql.json(data.independent_practice) : existing.independent_practice ? sql.json(existing.independent_practice) : null},
            assessment_strategy = COALESCE(${data.assessment_strategy}, assessment_strategy),
            differentiation = ${data.differentiation !== undefined ? sql.json(data.differentiation) : existing.differentiation ? sql.json(existing.differentiation) : null},
            remediation = ${data.remediation !== undefined ? sql.json(data.remediation) : existing.remediation ? sql.json(existing.remediation) : null},
            extension = ${data.extension !== undefined ? sql.json(data.extension) : existing.extension ? sql.json(existing.extension) : null},
            homework = ${data.homework !== undefined ? sql.json(data.homework) : existing.homework ? sql.json(existing.homework) : null},
            teacher_notes = COALESCE(${data.teacher_notes}, teacher_notes),
            ai_metadata = ${data.ai_metadata !== undefined ? sql.json(data.ai_metadata) : existing.ai_metadata ? sql.json(existing.ai_metadata) : null},
            status = COALESCE(${data.status}, status),
            version = version + 1,
            updated_by = ${userId || null},
            updated_at = now()
        WHERE id = ${lessonPlanId}
        RETURNING *
      `;

      return updated;
    });
  }

  /**
   * Clone a lesson plan for another lesson, school, or curriculum version.
   */
  static async cloneLessonPlan({ schoolId, lessonPlanId, targetLessonId = null, userId }) {
    const [existing] = await sql`
      SELECT * FROM public.curriculum_lesson_plans
      WHERE id = ${lessonPlanId} AND deleted_at IS NULL
    `;

    if (!existing) {
      const err = new Error('Source lesson plan not found');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    const destLessonId = targetLessonId || existing.lesson_id;

    const [cloned] = await sql`
      INSERT INTO public.curriculum_lesson_plans (
        school_id, curriculum_id, curriculum_version_id, lesson_id,
        title, duration_minutes, teaching_mode, objectives,
        prerequisites, materials, introduction, activities,
        explanation, guided_practice, independent_practice,
        assessment_strategy, differentiation, remediation,
        extension, homework, teacher_notes, ai_metadata,
        status, version, created_by, updated_by
      ) VALUES (
        ${schoolId ? Number(schoolId) : existing.school_id},
        ${existing.curriculum_id}, ${existing.curriculum_version_id}, ${destLessonId},
        ${existing.title + ' (Copy)'}, ${existing.duration_minutes}, ${existing.teaching_mode},
        ${existing.objectives}, ${existing.prerequisites}, ${existing.materials},
        ${existing.introduction ? sql.json(existing.introduction) : null},
        ${sql.json(existing.activities)}, ${sql.json(existing.explanation)},
        ${existing.guided_practice ? sql.json(existing.guided_practice) : null},
        ${existing.independent_practice ? sql.json(existing.independent_practice) : null},
        ${existing.assessment_strategy},
        ${existing.differentiation ? sql.json(existing.differentiation) : null},
        ${existing.remediation ? sql.json(existing.remediation) : null},
        ${existing.extension ? sql.json(existing.extension) : null},
        ${existing.homework ? sql.json(existing.homework) : null},
        ${existing.teacher_notes},
        ${existing.ai_metadata ? sql.json(existing.ai_metadata) : null},
        'draft', 1, ${userId || null}, ${userId || null}
      )
      RETURNING *
    `;

    return cloned;
  }
}

export default LessonPlanService;
