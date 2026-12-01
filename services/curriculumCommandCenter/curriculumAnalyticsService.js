import sql from '../../db.js';
import CoverageEngineService from './coverageEngineService.js';
import PacingEngineService from './pacingEngineService.js';
import TeacherExecutionService from './teacherExecutionService.js';
import MasteryAggregationService from './masteryAggregationService.js';
import MatrixEngineService from './matrixEngineService.js';
import ExceptionEngineService from './exceptionEngineService.js';
import AcademicPilotService from './academicPilotService.js';

/**
 * Master Curriculum Analytics Service
 *
 * Orchestrates all operational and academic intelligence for the
 * Management Curriculum Command Center.
 */
export class CurriculumAnalyticsService {
  /**
   * Get Cascading Filter Options for the Current School Tenant
   */
  static async getFilterOptions(schoolId) {
    const numericSchoolId = Number(schoolId);

    const [academicYears, terms, classes, sections, subjects, teachers] = await Promise.all([
      sql`
        SELECT id, name, code, status, start_date, end_date
        FROM public.academic_years
        WHERE school_id = ${numericSchoolId}
        ORDER BY start_date DESC
      `,
      sql`
        SELECT id, academic_year_id, name, sequence, status, start_date, end_date
        FROM public.academic_terms
        WHERE school_id = ${numericSchoolId} AND deleted_at IS NULL
        ORDER BY sequence ASC
      `,
      sql`
        SELECT id, name
        FROM public.classes
        WHERE school_id = ${numericSchoolId}
        ORDER BY name ASC
      `,
      sql`
        SELECT id, name
        FROM public.sections
        WHERE school_id = ${numericSchoolId} AND deleted_at IS NULL
        ORDER BY name ASC
      `,
      sql`
        SELECT id, name, code
        FROM public.subjects
        WHERE school_id = ${numericSchoolId}
        ORDER BY name ASC
      `,
      sql`
        SELECT st.id, per.display_name AS name, st.staff_code AS employee_id
        FROM public.staff st
        JOIN public.persons per ON st.person_id = per.id
        WHERE st.school_id = ${numericSchoolId} AND st.deleted_at IS NULL
        ORDER BY per.display_name ASC
      `
    ]);

    // Active defaults
    const activeYear = academicYears.find(y => y.status === 'ACTIVE') || academicYears[0] || null;
    const activeTerm = terms.find(t => t.status === 'ACTIVE') || terms[0] || null;

    return {
      defaults: {
        academic_year_id: activeYear?.id || null,
        term_id: activeTerm?.id || null
      },
      academic_years: academicYears,
      terms: terms,
      classes: classes,
      sections: sections,
      subjects: subjects,
      teachers: teachers
    };
  }

  /**
   * Get Executive Overview & Primary KPI Strip
   */
  static async getExecutiveOverview(params) {
    const { schoolId, academicYearId, termId, classId, sectionId, subjectId, teacherId } = params;

    const [coverage, pacing, teacherExecution, mastery, exceptions] = await Promise.all([
      CoverageEngineService.calculateCoverage(params),
      PacingEngineService.calculatePacing(params),
      TeacherExecutionService.calculateExecution(params),
      MasteryAggregationService.aggregateMastery(params),
      ExceptionEngineService.listExceptions({ schoolId, academicYearId, limit: 10 })
    ]);

    return {
      scope: {
        school_id: Number(schoolId),
        academic_year_id: academicYearId || null,
        term_id: termId || null,
        class_id: classId || null,
        section_id: sectionId || null,
        subject_id: subjectId || null,
        teacher_id: teacherId || null
      },
      coverage: {
        has_data: coverage.has_data !== false,
        actual: coverage.actual,
        expected: coverage.expected,
        variance: coverage.variance,
        status: coverage.status,
        total_lessons: coverage.total_lessons,
        completed_lessons: coverage.completed_lessons,
        total_objectives: coverage.total_objectives,
        completed_objectives: coverage.completed_objectives,
        tooltip: 'Curriculum Coverage is weighted by completed learning objectives, lessons, and chapters against expected teaching calendar.'
      },
      pacing: {
        has_data: pacing.has_data !== false,
        health_score: pacing.health_score,
        classes_behind: pacing.classes_behind,
        distribution: pacing.distribution,
        average_variance: pacing.average_variance,
        tooltip: 'Pacing Health evaluates teaching velocity vs target deadlines, adjusted for holidays and instructional days.'
      },
      teacher_execution: {
        completion_score: teacherExecution.overall_completion_score,
        overdue_lessons: teacherExecution.overdue_lessons_count,
        pending_evaluations: teacherExecution.pending_evaluations_count,
        total_teachers: teacherExecution.total_teachers,
        tooltip: teacherExecution.formula_explanation
      },
      mastery: {
        overall: mastery.overall_mastery,
        band: mastery.mastery_band,
        critical_gaps: mastery.critical_gaps_count,
        has_data: mastery.has_data,
        distribution: mastery.distribution,
        tooltip: 'NEXMAXX Mastery Intelligence combines assessments, practice sessions, teacher observations, and consistency.'
      },
      exceptions: {
        critical: exceptions.counts.critical,
        high: exceptions.counts.high,
        warning: exceptions.counts.warning,
        total_active: exceptions.counts.total_active
      }
    };
  }

  /**
   * Deep Multi-Tier Drill-Down API:
   * School -> Grade -> Section -> Subject -> Teacher -> Chapter -> Lesson -> Learning Objective
   */
  static async getDrilldown(params) {
    const { schoolId, academicYearId, classId, sectionId, subjectId, teacherId } = params;
    const numericSchoolId = Number(schoolId);

    // 1. Fetch class-subject level rows
    const classSubjectRows = await sql`
      SELECT 
        p.id AS plan_id,
        p.class_id,
        p.section_id,
        p.subject_id,
        p.teacher_id,
        p.target_completion_date,
        p.planned_start_date,
        p.planned_end_date,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        per.display_name AS teacher_name,
        COALESCE(m.actual_progress, 0.0) AS coverage_percentage,
        COALESCE(m.expected_progress, 0.0) AS expected_coverage,
        COALESCE(m.variance, 0.0) AS pacing_variance,
        COALESCE(m.current_velocity, 0.0) AS current_velocity,
        COALESCE(m.required_velocity, 0.0) AS required_velocity,
        m.projected_completion_date,
        COALESCE(m.projected_delay_days, 0) AS projected_delay_days,
        COALESCE(m.total_topics, 0) AS total_topics,
        COALESCE(m.completed_topics, 0) AS completed_topics,
        (
          SELECT ROUND(AVG(sm.mastery_score), 1)
          FROM public.class_sections cs
          JOIN public.student_enrollments se ON se.class_section_id = cs.id AND se.status = 'active'
          JOIN public.student_competency_mastery sm ON se.student_id = sm.student_id AND sm.school_id = ${numericSchoolId}
          WHERE cs.class_id = p.class_id AND cs.section_id = p.section_id AND cs.school_id = ${numericSchoolId}
        ) AS mastery_score,
        (
          SELECT COUNT(e.id)::int
          FROM public.management_curriculum_exceptions e
          WHERE e.class_id = p.class_id AND e.subject_id = p.subject_id AND e.school_id = ${numericSchoolId} AND e.status = 'ACTIVE'
        ) AS exception_count
      FROM public.academic_plans p
      JOIN public.classes cl ON p.class_id = cl.id
      JOIN public.sections sec ON p.section_id = sec.id
      JOIN public.subjects sub ON p.subject_id = sub.id
      LEFT JOIN public.staff st ON p.teacher_id = st.id
      LEFT JOIN public.persons per ON st.person_id = per.id
      LEFT JOIN public.academic_plan_metrics m ON p.id = m.academic_plan_id
      WHERE p.school_id = ${numericSchoolId}
        AND p.deleted_at IS NULL
        ${academicYearId ? sql`AND p.academic_year_id = ${academicYearId}` : sql``}
        ${classId ? sql`AND p.class_id = ${classId}` : sql``}
        ${sectionId ? sql`AND p.section_id = ${sectionId}` : sql``}
        ${subjectId ? sql`AND p.subject_id = ${subjectId}` : sql``}
        ${teacherId ? sql`AND p.teacher_id = ${teacherId}` : sql``}
      ORDER BY cl.name ASC, sec.name ASC, sub.name ASC
    `;

    // 2. Fetch chapter and lesson items if a specific class or plan is scoped
    let planDetails = [];
    if (classSubjectRows.length > 0) {
      const planIds = classSubjectRows.map(r => r.plan_id);
      const items = await sql`
        SELECT 
          i.id AS item_id,
          i.academic_plan_id,
          i.sequence,
          i.status,
          i.planned_periods,
          i.actual_periods_consumed,
          i.planned_start_date,
          i.planned_end_date,
          i.completed_at,
          tp.id AS topic_id,
          COALESCE(tp.title, 'Topic') AS topic_title,
          ch.id AS chapter_id,
          COALESCE(ch.title, 'Chapter') AS chapter_title,
          u.id AS unit_id,
          COALESCE(u.title, 'Unit') AS unit_title
        FROM public.academic_plan_items i
        LEFT JOIN public.curriculum_topics tp ON i.curriculum_topic_id = tp.id
        LEFT JOIN public.curriculum_chapters ch ON tp.chapter_id = ch.id
        LEFT JOIN public.curriculum_units u ON ch.unit_id = u.id
        WHERE i.academic_plan_id IN ${sql(planIds)}
          AND i.deleted_at IS NULL
        ORDER BY i.sequence ASC
      `;

      // Group items by plan
      const itemsByPlan = new Map();
      items.forEach(it => {
        if (!itemsByPlan.has(it.academic_plan_id)) {
          itemsByPlan.set(it.academic_plan_id, []);
        }
        itemsByPlan.get(it.academic_plan_id).push(it);
      });

      planDetails = classSubjectRows.map(r => ({
        ...r,
        remaining_topics: Math.max(0, Number(r.total_topics) - Number(r.completed_topics)),
        mastery_score: r.mastery_score !== null ? Number(r.mastery_score) : null,
        items: itemsByPlan.get(r.plan_id) || []
      }));
    }

    return planDetails;
  }
}

export default CurriculumAnalyticsService;
