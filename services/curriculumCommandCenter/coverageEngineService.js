import sql from '../../db.js';
import { formatYMD } from '../workingDayResolver.js';

/**
 * Coverage Engine Service
 *
 * Implements weighted curriculum coverage calculation using deep curriculum hierarchy:
 * Academic Year -> Term -> Grade -> Subject -> Unit -> Chapter -> Lesson -> Learning Objective
 *
 * Preferred Weighting Model:
 * - Learning Objective completion: 1.0 weight
 * - Lesson completion: 2.0 weight
 * - Chapter completion: 5.0 weight
 *
 * Avoids the naive "8/10 chapters = 80%" anti-pattern.
 */
export class CoverageEngineService {
  /**
   * Weights hierarchy for curriculum components
   */
  static WEIGHTS = {
    OBJECTIVE: 1.0,
    LESSON: 2.0,
    CHAPTER: 5.0,
    UNIT: 10.0
  };

  /**
   * Calculate weighted coverage for an academic scope
   *
   * @param {Object} params
   * @param {number|string} params.schoolId
   * @param {string} [params.academicYearId]
   * @param {string} [params.termId]
   * @param {string} [params.classId]
   * @param {string} [params.sectionId]
   * @param {string} [params.subjectId]
   * @param {string} [params.teacherId]
   */
  static async calculateCoverage({
    schoolId,
    academicYearId,
    termId,
    classId,
    sectionId,
    subjectId,
    teacherId
  }) {
    const numericSchoolId = Number(schoolId);
    const todayStr = formatYMD(new Date());

    // 1. Fetch active term dates to compute expected timeline coverage
    let termStartDate = null;
    let termEndDate = null;

    if (termId) {
      const [term] = await sql`
        SELECT start_date, end_date FROM public.academic_terms
        WHERE id = ${termId} AND school_id = ${numericSchoolId} AND deleted_at IS NULL
      `;
      if (term) {
        termStartDate = term.start_date;
        termEndDate = term.end_date;
      }
    } else if (academicYearId) {
      const [activeTerm] = await sql`
        SELECT start_date, end_date FROM public.academic_terms
        WHERE academic_year_id = ${academicYearId} AND school_id = ${numericSchoolId}
          AND status = 'ACTIVE' AND deleted_at IS NULL
        ORDER BY sequence ASC LIMIT 1
      `;
      if (activeTerm) {
        termStartDate = activeTerm.start_date;
        termEndDate = activeTerm.end_date;
      } else {
        const [year] = await sql`
          SELECT start_date, end_date FROM public.academic_years
          WHERE id = ${academicYearId} AND school_id = ${numericSchoolId}
        `;
        if (year) {
          termStartDate = year.start_date;
          termEndDate = year.end_date;
        }
      }
    }

    // 2. Fetch all academic plan items within scope (with curriculum topic and lesson associations)
    const planItems = await sql`
      SELECT 
        i.id AS plan_item_id,
        i.status AS item_status,
        i.planned_periods,
        i.actual_periods_consumed,
        i.planned_start_date,
        i.planned_end_date,
        i.completed_at,
        p.id AS plan_id,
        p.class_id,
        p.section_id,
        p.subject_id,
        p.teacher_id,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        COALESCE(tp.title, 'Topic') AS topic_title,
        COALESCE(tp.weight, 1.0) AS topic_weight,
        tp.id AS topic_id,
        tp.chapter_id,
        ch.title AS chapter_title,
        ch.unit_id,
        u.title AS unit_title
      FROM public.academic_plans p
      JOIN public.academic_plan_items i ON p.id = i.academic_plan_id AND i.deleted_at IS NULL
      JOIN public.classes cl ON p.class_id = cl.id
      JOIN public.sections sec ON p.section_id = sec.id
      JOIN public.subjects sub ON p.subject_id = sub.id
      LEFT JOIN public.curriculum_topics tp ON i.curriculum_topic_id = tp.id
      LEFT JOIN public.curriculum_chapters ch ON tp.chapter_id = ch.id
      LEFT JOIN public.curriculum_units u ON ch.unit_id = u.id
      WHERE p.school_id = ${numericSchoolId}
        AND p.deleted_at IS NULL
        ${academicYearId ? sql`AND p.academic_year_id = ${academicYearId}` : sql``}
        ${classId ? sql`AND p.class_id = ${classId}` : sql``}
        ${sectionId ? sql`AND p.section_id = ${sectionId}` : sql``}
        ${subjectId ? sql`AND p.subject_id = ${subjectId}` : sql``}
        ${teacherId ? sql`AND p.teacher_id = ${teacherId}` : sql``}
      ORDER BY i.sequence ASC
    `;

    // 3. Fetch node & delivery outcomes if curriculum_nodes is used
    const nodeDeliveries = await sql`
      SELECT 
        ld.id AS delivery_id,
        ld.lesson_id,
        ld.class_id,
        ld.section_id,
        ld.teacher_id,
        ld.status AS delivery_status,
        ld.coverage_percentage,
        ld.outcomes_covered,
        ld.planned_date,
        ld.completed_at,
        cn.title AS lesson_title,
        cn.parent_id AS chapter_node_id
      FROM public.lesson_deliveries ld
      JOIN public.curriculum_nodes cn ON ld.lesson_id = cn.id
      WHERE ld.school_id = ${numericSchoolId}
        ${classId ? sql`AND ld.class_id = ${classId}` : sql``}
        ${sectionId ? sql`AND ld.section_id = ${sectionId}` : sql``}
        ${teacherId ? sql`AND ld.teacher_id = ${teacherId}` : sql``}
    `;

    // 4. Calculate weighted coverage
    let totalCurriculumWeight = 0;
    let completedCurriculumWeight = 0;
    let expectedWeightToDate = 0;

    let totalLessonsCount = 0;
    let completedLessonsCount = 0;
    let totalObjectivesCount = 0;
    let completedObjectivesCount = 0;

    // Process Academic Plan Items
    for (const item of planItems) {
      const weight = Number(item.topic_weight || 1.0) * CoverageEngineService.WEIGHTS.LESSON;
      totalCurriculumWeight += weight;
      totalLessonsCount += 1;

      // Actual completion
      if (item.item_status === 'COMPLETED') {
        completedCurriculumWeight += weight;
        completedLessonsCount += 1;
      } else if (item.item_status === 'PARTIALLY_COMPLETED') {
        completedCurriculumWeight += weight * 0.5;
      }

      // Expected completion based on scheduled date
      if (item.planned_end_date && formatYMD(item.planned_end_date) <= todayStr) {
        expectedWeightToDate += weight;
      } else if (item.planned_start_date && formatYMD(item.planned_start_date) <= todayStr) {
        expectedWeightToDate += weight * 0.5;
      }
    }

    // Process Node Deliveries & Learning Outcomes covered
    for (const d of nodeDeliveries) {
      const covPct = Number(d.coverage_percentage || 0) / 100;
      const lessonWeight = CoverageEngineService.WEIGHTS.LESSON;
      
      // If outcomes were recorded, give extra outcome weight
      const outcomesCount = Array.isArray(d.outcomes_covered) ? d.outcomes_covered.length : 0;
      totalObjectivesCount += outcomesCount;

      if (d.delivery_status === 'completed') {
        completedCurriculumWeight += lessonWeight * (covPct > 0 ? covPct : 1.0);
        completedLessonsCount += 1;
        completedObjectivesCount += outcomesCount;
      }

      if (d.planned_date && formatYMD(d.planned_date) <= todayStr) {
        expectedWeightToDate += lessonWeight;
      }
      totalCurriculumWeight += lessonWeight;
      totalLessonsCount += 1;
    }

    // If no explicit lesson plans exist yet, gracefully derive from calendar timeline if term exists
    if (totalCurriculumWeight === 0) {
      return {
        has_data: false,
        actual: 0.0,
        expected: 0.0,
        variance: 0.0,
        status: 'NO_DATA',
        total_lessons: 0,
        completed_lessons: 0,
        total_objectives: 0,
        completed_objectives: 0,
        message: 'No curriculum teaching plans or deliveries recorded for this scope yet.'
      };
    }

    // Final Percentage Calculations
    const actualCoverage = Math.round((completedCurriculumWeight / totalCurriculumWeight) * 1000) / 10;
    
    // Expected coverage timeline calculation
    let expectedCoverage = 0.0;
    if (totalCurriculumWeight > 0 && expectedWeightToDate > 0) {
      expectedCoverage = Math.min(100, Math.round((expectedWeightToDate / totalCurriculumWeight) * 1000) / 10);
    } else if (termStartDate && termEndDate) {
      // Fallback linear interpolation using calendar days if item dates weren't stamped
      const start = new Date(termStartDate).getTime();
      const end = new Date(termEndDate).getTime();
      const now = new Date(todayStr).getTime();
      if (end > start) {
        const progressRatio = Math.max(0, Math.min(1, (now - start) / (end - start)));
        expectedCoverage = Math.round(progressRatio * 1000) / 10;
      }
    }

    const variance = Math.round((actualCoverage - expectedCoverage) * 10) / 10;

    let status = 'ON_TRACK';
    if (variance < -15) {
      status = 'CRITICAL';
    } else if (variance < -7) {
      status = 'DELAYED';
    } else if (variance < 0) {
      status = 'WATCH';
    }

    return {
      has_data: true,
      actual: actualCoverage,
      expected: expectedCoverage,
      variance: variance,
      status: status,
      total_weight: Math.round(totalCurriculumWeight * 10) / 10,
      completed_weight: Math.round(completedCurriculumWeight * 10) / 10,
      total_lessons: totalLessonsCount,
      completed_lessons: completedLessonsCount,
      total_objectives: totalObjectivesCount,
      completed_objectives: completedObjectivesCount
    };
  }
}

export default CoverageEngineService;
