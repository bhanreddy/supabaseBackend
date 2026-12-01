import sql from '../db.js';

/**
 * Domain Service for the NexSyrus / SchoolIMS Curriculum Platform Architecture.
 * Handles frameworks, versions, offerings, units, chapters, lessons,
 * learning outcomes (objectives/competencies), experiences (activities),
 * assessments, and resources with strict multi-tenancy and zero N+1 queries.
 */
class CurriculumDomainService {

  // ══════════════════════════════════════════════════════════════════════════════
  // 1. CURRICULUM ROOT & VERSIONING
  // ══════════════════════════════════════════════════════════════════════════════

  /**
   * List curriculum frameworks accessible to this school (both global master and school custom).
   */
  static async listCurricula({ schoolId, board, curriculumType, status = 'ACTIVE' }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql`
      SELECT 
        c.id,
        c.school_id,
        c.code,
        c.name,
        c.description,
        c.curriculum_type,
        c.board_or_framework,
        c.default_language,
        c.status,
        c.created_at,
        c.updated_at,
        CASE WHEN c.school_id IS NULL THEN true ELSE false END AS is_global_master,
        COUNT(DISTINCT cv.id)::int AS versions_count,
        MAX(cv.version_number)::int AS latest_version_number
      FROM public.curricula c
      LEFT JOIN curriculum_version cv ON cv.curriculum_id = c.id AND cv.deleted_at IS NULL
      WHERE c.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR c.school_id IS NULL OR c.school_id = ${numericSchoolId})
        ${board ? sql`AND c.board_or_framework = ${board}` : sql``}
        ${curriculumType ? sql`AND c.curriculum_type = ${curriculumType}` : sql``}
        ${status ? sql`AND c.status = ${status}` : sql``}
      GROUP BY c.id
      ORDER BY is_global_master DESC, c.name ASC;
    `;
  }

  /**
   * Get single curriculum framework with its versions list.
   */
  static async getCurriculumById({ schoolId, curriculumId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [curriculum] = await sql`
      SELECT 
        c.*,
        CASE WHEN c.school_id IS NULL THEN true ELSE false END AS is_global_master
      FROM public.curricula c
      WHERE c.id = ${curriculumId}
        AND c.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR c.school_id IS NULL OR c.school_id = ${numericSchoolId});
    `;

    if (!curriculum) return null;

    const versions = await sql`
      SELECT 
        cv.id,
        cv.curriculum_id,
        cv.version_number,
        cv.version_label,
        cv.status,
        cv.effective_from,
        cv.effective_to,
        cv.published_at,
        cv.change_summary,
        cv.created_at,
        cv.updated_at,
        COUNT(DISTINCT gs.id)::int AS offerings_count
      FROM curriculum_version cv
      LEFT JOIN grade_subject gs ON gs.curriculum_version_id = cv.id AND gs.deleted_at IS NULL
      WHERE cv.curriculum_id = ${curriculumId}
        AND cv.deleted_at IS NULL
      GROUP BY cv.id
      ORDER BY cv.version_number DESC;
    `;

    return {
      ...curriculum,
      versions
    };
  }

  /**
   * Create a new curriculum framework.
   * Only super admins can create global master (school_id = NULL).
   */
  static async createCurriculum({ schoolId, isGlobal = false, data, userId }) {
    const targetSchoolId = isGlobal ? null : Number(schoolId);

    const [created] = await sql`
      INSERT INTO public.curricula (
        school_id, code, name, description, curriculum_type,
        board_or_framework, default_language, status, metadata, created_by
      ) VALUES (
        ${targetSchoolId},
        ${data.code.trim().toUpperCase()},
        ${data.name.trim()},
        ${data.description || null},
        ${data.curriculum_type || (isGlobal ? 'MASTER' : 'SCHOOL_CUSTOM')},
        ${data.board_or_framework || null},
        ${data.default_language || 'en'},
        ${data.status || 'DRAFT'},
        ${sql.json(data.metadata || {})},
        ${userId || null}
      )
      RETURNING *;
    `;

    return created;
  }

  /**
   * Create a new draft curriculum version.
   */
  static async createVersion({ schoolId, curriculumId, data, userId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    // Verify curriculum exists and is accessible
    const [curr] = await sql`
      SELECT id, school_id FROM public.curricula
      WHERE id = ${curriculumId} AND deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR school_id IS NULL OR school_id = ${numericSchoolId});
    `;
    if (!curr) throw new Error('Curriculum not found or access denied');

    // Resolve next version number
    const [latest] = await sql`
      SELECT COALESCE(MAX(version_number), 0) AS max_ver
      FROM curriculum_version
      WHERE curriculum_id = ${curriculumId} AND deleted_at IS NULL;
    `;
    const nextVersionNumber = (latest?.max_ver || 0) + 1;

    const [version] = await sql`
      INSERT INTO curriculum_version (
        curriculum_id, version_number, version_label, status,
        effective_from, effective_to, created_from_version_id,
        change_summary, metadata, created_by
      ) VALUES (
        ${curriculumId},
        ${nextVersionNumber},
        ${data.version_label || `v${nextVersionNumber}.0.0`},
        'DRAFT',
        ${data.effective_from || null},
        ${data.effective_to || null},
        ${data.created_from_version_id || null},
        ${data.change_summary || null},
        ${sql.json(data.metadata || {})},
        ${userId || null}
      )
      RETURNING *;
    `;

    return version;
  }

  /**
   * Publish a curriculum version (making it immutable).
   */
  static async publishVersion({ schoolId, versionId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    const [version] = await sql`
      SELECT cv.*, c.school_id AS curr_school_id
      FROM curriculum_version cv
      JOIN curriculum c ON cv.curriculum_id = c.id
      WHERE cv.id = ${versionId} AND cv.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR c.school_id IS NULL OR c.school_id = ${numericSchoolId});
    `;

    if (!version) throw new Error('Curriculum version not found or access denied');
    if (version.status === 'PUBLISHED') throw new Error('Curriculum version is already published');

    const [published] = await sql`
      UPDATE curriculum_version
      SET status = 'PUBLISHED',
          published_at = now(),
          updated_at = now()
      WHERE id = ${versionId}
      RETURNING *;
    `;

    return published;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 2. GRADES & SUBJECTS
  // ══════════════════════════════════════════════════════════════════════════════

  /**
   * List standardized grades (Nursery to Grade 12).
   */
  static async listGrades({ schoolId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql`
      SELECT 
        g.*,
        CASE WHEN g.school_id IS NULL THEN true ELSE false END AS is_global
      FROM grade g
      WHERE g.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR g.school_id IS NULL OR g.school_id = ${numericSchoolId})
      ORDER BY g.sequence ASC;
    `;
  }

  /**
   * List standardized subjects.
   */
  static async listSubjects({ schoolId, subjectType }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql`
      SELECT 
        s.*,
        CASE WHEN s.school_id IS NULL THEN true ELSE false END AS is_global
      FROM subject s
      WHERE s.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR s.school_id IS NULL OR s.school_id = ${numericSchoolId})
        ${subjectType ? sql`AND s.subject_type = ${subjectType}` : sql``}
      ORDER BY s.name ASC;
    `;
  }

  /**
   * List curriculum offerings (GradeSubject).
   */
  static async listOfferings({ schoolId, curriculumVersionId, gradeId, subjectId }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql`
      SELECT 
        gs.*,
        g.code AS grade_code,
        g.name AS grade_name,
        g.sequence AS grade_sequence,
        s.code AS subject_code,
        s.name AS subject_name,
        s.subject_type,
        cv.version_label,
        c.name AS curriculum_name,
        COUNT(DISTINCT u.id)::int AS units_count
      FROM grade_subject gs
      JOIN grade g ON gs.grade_id = g.id
      JOIN subject s ON gs.subject_id = s.id
      JOIN curriculum_version cv ON gs.curriculum_version_id = cv.id
      JOIN curriculum c ON cv.curriculum_id = c.id
      LEFT JOIN unit u ON u.grade_subject_id = gs.id AND u.deleted_at IS NULL
      WHERE gs.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR gs.school_id IS NULL OR gs.school_id = ${numericSchoolId})
        ${curriculumVersionId ? sql`AND gs.curriculum_version_id = ${curriculumVersionId}` : sql``}
        ${gradeId ? sql`AND gs.grade_id = ${gradeId}` : sql``}
        ${subjectId ? sql`AND gs.subject_id = ${subjectId}` : sql``}
      GROUP BY gs.id, g.id, s.id, cv.id, c.id
      ORDER BY g.sequence ASC, gs.sequence ASC, s.name ASC;
    `;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 3. OPTIMIZED HIERARCHICAL TREE QUERY (Grade -> Subject -> Unit -> Chapter -> Lesson)
  // ══════════════════════════════════════════════════════════════════════════════

  /**
   * High-speed hierarchical curriculum tree extraction.
   * Executes in a bounded, batched pipeline (zero N+1 queries).
   */
  static async getCurriculumTree({
    schoolId,
    curriculumVersionId,
    gradeId = null,
    subjectId = null,
    includeOutcomes = false,
    includeActivities = false,
    includeResources = false
  }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    // 1. Fetch Offerings (GradeSubject + Grade + Subject)
    const offerings = await sql`
      SELECT 
        gs.id AS offering_id,
        gs.curriculum_version_id,
        gs.weekly_periods,
        gs.estimated_total_minutes,
        gs.sequence AS offering_sequence,
        g.id AS grade_id,
        g.code AS grade_code,
        g.name AS grade_name,
        g.sequence AS grade_sequence,
        s.id AS subject_id,
        s.code AS subject_code,
        s.name AS subject_name,
        s.subject_type,
        s.icon_key
      FROM grade_subject gs
      JOIN grade g ON gs.grade_id = g.id
      JOIN subject s ON gs.subject_id = s.id
      WHERE gs.curriculum_version_id = ${curriculumVersionId}
        AND gs.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR gs.school_id IS NULL OR gs.school_id = ${numericSchoolId})
        ${gradeId ? sql`AND gs.grade_id = ${gradeId}` : sql``}
        ${subjectId ? sql`AND gs.subject_id = ${subjectId}` : sql``}
      ORDER BY g.sequence ASC, gs.sequence ASC, s.name ASC;
    `;

    if (offerings.length === 0) {
      return { grades: [] };
    }

    const offeringIds = offerings.map(o => o.offering_id);

    // 2. Fetch Units for all offerings in one query
    const units = await sql`
      SELECT 
        u.id,
        u.grade_subject_id,
        u.code,
        u.title,
        u.description,
        u.sequence,
        u.estimated_periods,
        u.estimated_minutes,
        u.status
      FROM unit u
      WHERE u.grade_subject_id IN ${sql(offeringIds)}
        AND u.deleted_at IS NULL
      ORDER BY u.sequence ASC, u.created_at ASC;
    `;

    const unitIds = units.map(u => u.id);

    // 3. Fetch Chapters for all units in one query
    let chapters = [];
    if (unitIds.length > 0) {
      chapters = await sql`
        SELECT 
          ch.id,
          ch.unit_id,
          ch.code,
          ch.title,
          ch.description,
          ch.sequence,
          ch.estimated_periods,
          ch.estimated_minutes,
          ch.difficulty_level,
          ch.status
        FROM chapter ch
        WHERE ch.unit_id IN ${sql(unitIds)}
          AND ch.deleted_at IS NULL
        ORDER BY ch.sequence ASC, ch.created_at ASC;
      `;
    }

    const chapterIds = chapters.map(ch => ch.id);

    // 4. Fetch Lessons for all chapters in one query
    let lessons = [];
    if (chapterIds.length > 0) {
      lessons = await sql`
        SELECT 
          l.id,
          l.chapter_id,
          l.code,
          l.title,
          l.description,
          l.sequence,
          l.lesson_type,
          l.estimated_minutes,
          l.difficulty_level,
          l.teacher_guidance,
          l.student_summary,
          l.prerequisite_notes,
          l.status
        FROM lesson l
        WHERE l.chapter_id IN ${sql(chapterIds)}
          AND l.deleted_at IS NULL
        ORDER BY l.sequence ASC, l.created_at ASC;
      `;
    }

    const lessonIds = lessons.map(l => l.id);

    // 5. Optional Outcome Enrichment (Objectives & Competencies)
    let objectivesMap = new Map();
    let competenciesMap = new Map();
    if (includeOutcomes && lessonIds.length > 0) {
      const lessonObjectives = await sql`
        SELECT 
          lo.lesson_id,
          lo.priority,
          lo.expected_mastery_percentage,
          o.id,
          o.code,
          o.statement,
          o.domain,
          o.bloom_level,
          o.difficulty_level
        FROM lesson_objective lo
        JOIN objective o ON lo.objective_id = o.id
        WHERE lo.lesson_id IN ${sql(lessonIds)}
          AND o.deleted_at IS NULL
        ORDER BY lo.sequence ASC;
      `;

      for (const row of lessonObjectives) {
        if (!objectivesMap.has(row.lesson_id)) objectivesMap.set(row.lesson_id, []);
        objectivesMap.get(row.lesson_id).push(row);
      }

      const lessonCompetencies = await sql`
        SELECT 
          lc.lesson_id,
          lc.contribution_weight,
          c.id,
          c.code,
          c.name,
          c.domain,
          c.progression_stage
        FROM lesson_competency lc
        JOIN competency c ON lc.competency_id = c.id
        WHERE lc.lesson_id IN ${sql(lessonIds)}
          AND c.deleted_at IS NULL;
      `;

      for (const row of lessonCompetencies) {
        if (!competenciesMap.has(row.lesson_id)) competenciesMap.set(row.lesson_id, []);
        competenciesMap.get(row.lesson_id).push(row);
      }
    }

    // 6. Optional Activities Enrichment
    let activitiesMap = new Map();
    if (includeActivities && lessonIds.length > 0) {
      const lessonActivities = await sql`
        SELECT 
          la.lesson_id,
          la.sequence,
          la.is_mandatory,
          a.id,
          a.title,
          a.description,
          a.activity_type,
          a.estimated_minutes,
          a.difficulty_level
        FROM lesson_activity la
        JOIN activity a ON la.activity_id = a.id
        WHERE la.lesson_id IN ${sql(lessonIds)}
          AND a.deleted_at IS NULL
        ORDER BY la.sequence ASC;
      `;

      for (const row of lessonActivities) {
        if (!activitiesMap.has(row.lesson_id)) activitiesMap.set(row.lesson_id, []);
        activitiesMap.get(row.lesson_id).push(row);
      }
    }

    // 7. Optional Resources Enrichment
    let resourcesMap = new Map();
    if (includeResources && lessonIds.length > 0) {
      const lessonResources = await sql`
        SELECT 
          lr.lesson_id,
          lr.sequence,
          lr.is_required,
          r.id,
          r.title,
          r.resource_type,
          r.external_url,
          r.storage_provider
        FROM lesson_resource lr
        JOIN resource r ON lr.resource_id = r.id
        WHERE lr.lesson_id IN ${sql(lessonIds)}
          AND r.deleted_at IS NULL
        ORDER BY lr.sequence ASC;
      `;

      for (const row of lessonResources) {
        if (!resourcesMap.has(row.lesson_id)) resourcesMap.set(row.lesson_id, []);
        resourcesMap.get(row.lesson_id).push(row);
      }
    }

    // 8. Stitch Tree in Memory (O(N) assembly)
    const lessonsByChapter = new Map();
    for (const l of lessons) {
      if (includeOutcomes) {
        l.objectives = objectivesMap.get(l.id) || [];
        l.competencies = competenciesMap.get(l.id) || [];
      }
      if (includeActivities) {
        l.activities = activitiesMap.get(l.id) || [];
      }
      if (includeResources) {
        l.resources = resourcesMap.get(l.id) || [];
      }

      if (!lessonsByChapter.has(l.chapter_id)) lessonsByChapter.set(l.chapter_id, []);
      lessonsByChapter.get(l.chapter_id).push(l);
    }

    const chaptersByUnit = new Map();
    for (const ch of chapters) {
      ch.lessons = lessonsByChapter.get(ch.id) || [];
      if (!chaptersByUnit.has(ch.unit_id)) chaptersByUnit.set(ch.unit_id, []);
      chaptersByUnit.get(ch.unit_id).push(ch);
    }

    const unitsByOffering = new Map();
    for (const u of units) {
      u.chapters = chaptersByUnit.get(u.id) || [];
      if (!unitsByOffering.has(u.grade_subject_id)) unitsByOffering.set(u.grade_subject_id, []);
      unitsByOffering.get(u.grade_subject_id).push(u);
    }

    // Group Offerings by Grade
    const gradeMap = new Map();
    for (const o of offerings) {
      if (!gradeMap.has(o.grade_id)) {
        gradeMap.set(o.grade_id, {
          grade: {
            id: o.grade_id,
            code: o.grade_code,
            name: o.grade_name,
            sequence: o.grade_sequence
          },
          subjects: []
        });
      }

      const gradeObj = gradeMap.get(o.grade_id);
      gradeObj.subjects.push({
        offering_id: o.offering_id,
        weekly_periods: o.weekly_periods,
        estimated_total_minutes: o.estimated_total_minutes,
        subject: {
          id: o.subject_id,
          code: o.subject_code,
          name: o.subject_name,
          subject_type: o.subject_type,
          icon_key: o.icon_key
        },
        units: unitsByOffering.get(o.offering_id) || []
      });
    }

    return {
      curriculum_version_id: curriculumVersionId,
      grades: Array.from(gradeMap.values())
    };
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 4. LEARNING OUTCOMES (Objectives & Competencies)
  // ══════════════════════════════════════════════════════════════════════════════

  static async listObjectives({ schoolId, domain, bloomLevel }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql`
      SELECT o.*,
        CASE WHEN o.school_id IS NULL THEN true ELSE false END AS is_global,
        COUNT(DISTINCT lo.lesson_id)::int AS linked_lessons_count
      FROM objective o
      LEFT JOIN lesson_objective lo ON lo.objective_id = o.id
      WHERE o.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR o.school_id IS NULL OR o.school_id = ${numericSchoolId})
        ${domain ? sql`AND o.domain = ${domain}` : sql``}
        ${bloomLevel ? sql`AND o.bloom_level = ${bloomLevel}` : sql``}
      GROUP BY o.id
      ORDER BY o.code ASC;
    `;
  }

  static async listCompetencies({ schoolId, progressionStage, domain }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql`
      SELECT c.*,
        CASE WHEN c.school_id IS NULL THEN true ELSE false END AS is_global,
        COUNT(DISTINCT lc.lesson_id)::int AS linked_lessons_count
      FROM competency c
      LEFT JOIN lesson_competency lc ON lc.competency_id = c.id
      WHERE c.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR c.school_id IS NULL OR c.school_id = ${numericSchoolId})
        ${progressionStage ? sql`AND c.progression_stage = ${progressionStage}` : sql``}
        ${domain ? sql`AND c.domain = ${domain}` : sql``}
      GROUP BY c.id
      ORDER BY c.code ASC;
    `;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 5. ACTIVITIES, ASSESSMENTS, & RESOURCES
  // ══════════════════════════════════════════════════════════════════════════════

  static async listActivities({ schoolId, activityType }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql`
      SELECT a.*,
        CASE WHEN a.school_id IS NULL THEN true ELSE false END AS is_global
      FROM activity a
      WHERE a.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR a.school_id IS NULL OR a.school_id = ${numericSchoolId})
        ${activityType ? sql`AND a.activity_type = ${activityType}` : sql``}
      ORDER BY a.title ASC;
    `;
  }

  static async listAssessments({ schoolId, assessmentType, scopeType }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql`
      SELECT a.*,
        CASE WHEN a.school_id IS NULL THEN true ELSE false END AS is_global
      FROM assessment a
      WHERE a.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR a.school_id IS NULL OR a.school_id = ${numericSchoolId})
        ${assessmentType ? sql`AND a.assessment_type = ${assessmentType}` : sql``}
        ${scopeType ? sql`AND a.scope_type = ${scopeType}` : sql``}
      ORDER BY a.title ASC;
    `;
  }

  static async listResources({ schoolId, resourceType, languageCode }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql`
      SELECT r.*,
        CASE WHEN r.school_id IS NULL THEN true ELSE false END AS is_global
      FROM resource r
      WHERE r.deleted_at IS NULL
        AND (${numericSchoolId}::int IS NULL OR r.school_id IS NULL OR r.school_id = ${numericSchoolId})
        ${resourceType ? sql`AND r.resource_type = ${resourceType}` : sql``}
        ${languageCode ? sql`AND r.language_code = ${languageCode}` : sql``}
      ORDER BY r.title ASC;
    `;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // 6. ADAPTER LOOKUP (Legacy classes/subjects bridge)
  // ══════════════════════════════════════════════════════════════════════════════

  static async getLegacyClassGradeMappings(schoolId) {
    const numericSchoolId = Number(schoolId);
    return sql`
      SELECT * FROM public.v_curriculum_class_mapping
      WHERE school_id = ${numericSchoolId}
      ORDER BY grade_sequence ASC, class_name ASC;
    `;
  }

  static async getLegacySubjectMappings(schoolId) {
    const numericSchoolId = Number(schoolId);
    return sql`
      SELECT * FROM public.v_curriculum_subject_mapping
      WHERE school_id = ${numericSchoolId}
      ORDER BY legacy_subject_name ASC;
    `;
  }
}

export default CurriculumDomainService;
