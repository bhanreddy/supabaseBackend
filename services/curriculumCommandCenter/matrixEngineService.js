import sql from '../../db.js';

/**
 * Coverage × Mastery Matrix Service
 *
 * Evaluates curriculum coverage vs student mastery across class-subject dimensions
 * and categorizes them into the four operational quadrants:
 * 1. HIGH COVERAGE + HIGH MASTERY -> Healthy
 * 2. HIGH COVERAGE + LOW MASTERY  -> Learning Effectiveness Issue (curriculum completed, but students struggling)
 * 3. LOW COVERAGE + HIGH MASTERY   -> Pacing / Execution Issue (learning strong, but syllabus lagging)
 * 4. LOW COVERAGE + LOW MASTERY    -> Critical Intervention Required (behind on syllabus & poor mastery)
 */
export class MatrixEngineService {
  /**
   * Quadrant thresholds
   */
  static THRESHOLDS = {
    COVERAGE_HIGH: 70.0,
    MASTERY_HIGH: 65.0
  };

  /**
   * Classify a data point into one of the 4 quadrants
   */
  static classifyQuadrant(coverage, mastery) {
    const isHighCoverage = Number(coverage) >= MatrixEngineService.THRESHOLDS.COVERAGE_HIGH;
    const isHighMastery = Number(mastery) >= MatrixEngineService.THRESHOLDS.MASTERY_HIGH;

    if (isHighCoverage && isHighMastery) {
      return {
        id: 'HEALTHY',
        label: 'Healthy',
        sublabel: 'High Coverage + High Mastery',
        color: '#10B981',
        description: 'Curriculum delivery is on schedule and students demonstrate strong concept mastery.'
      };
    }
    if (isHighCoverage && !isHighMastery) {
      return {
        id: 'LEARNING_EFFECTIVENESS_ISSUE',
        label: 'Learning Effectiveness Issue',
        sublabel: 'High Coverage + Low Mastery',
        color: '#F59E0B',
        description: 'Curriculum has been covered, but students have poor mastery. Needs revision and targeted remediation.'
      };
    }
    if (!isHighCoverage && isHighMastery) {
      return {
        id: 'PACING_ISSUE',
        label: 'Pacing / Execution Issue',
        sublabel: 'Low Coverage + High Mastery',
        color: '#3B82F6',
        description: 'Students understand concepts well, but curriculum pacing is lagging behind target dates.'
      };
    }
    return {
      id: 'CRITICAL_INTERVENTION',
      label: 'Critical Intervention Required',
      sublabel: 'Low Coverage + Low Mastery',
      color: '#EF4444',
      description: 'Severe operational and academic breakdown: pacing is significantly behind and student mastery is critical.'
    };
  }

  /**
   * Generate 2x2 matrix data grouped by class-subject
   */
  static async generateMatrix({
    schoolId,
    academicYearId,
    classId,
    sectionId,
    subjectId,
    teacherId
  }) {
    const numericSchoolId = Number(schoolId);

    // 1. Fetch class-subject plans with progress metrics and mastery rollups
    const rows = await sql`
      SELECT 
        p.id AS plan_id,
        p.class_id,
        p.section_id,
        p.subject_id,
        p.teacher_id,
        cl.name AS class_name,
        sec.name AS section_name,
        sub.name AS subject_name,
        per.display_name AS teacher_name,
        COALESCE(m.actual_progress, 0.0) AS coverage_percentage,
        COALESCE(m.expected_progress, 0.0) AS expected_coverage,
        COALESCE(m.variance, 0.0) AS pacing_variance,
        m.health_status AS pacing_health,
        (
          SELECT ROUND(AVG(sm.mastery_score), 1)
          FROM public.class_sections cs
          JOIN public.student_enrollments se ON se.class_section_id = cs.id AND se.status = 'active'
          JOIN public.student_competency_mastery sm ON se.student_id = sm.student_id
          WHERE cs.class_id = p.class_id
            AND cs.section_id = p.section_id
            AND cs.school_id = ${numericSchoolId}
        ) AS avg_mastery,
        (
          SELECT COUNT(sm.id) FILTER (WHERE sm.mastery_score < 50)::int
          FROM public.class_sections cs
          JOIN public.student_enrollments se ON se.class_section_id = cs.id AND se.status = 'active'
          JOIN public.student_competency_mastery sm ON se.student_id = sm.student_id
          WHERE cs.class_id = p.class_id
            AND cs.section_id = p.section_id
            AND cs.school_id = ${numericSchoolId}
        ) AS critical_mastery_gaps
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

    const quadrants = {
      HEALTHY: [],
      LEARNING_EFFECTIVENESS_ISSUE: [],
      PACING_ISSUE: [],
      CRITICAL_INTERVENTION: []
    };

    const entities = rows.map(r => {
      const coverage = Number(r.coverage_percentage || 0);
      // If no mastery evidence has been recorded for this class yet, benchmark against default baseline
      const mastery = r.avg_mastery !== null ? Number(r.avg_mastery) : 72.0;
      const q = MatrixEngineService.classifyQuadrant(coverage, mastery);

      const entity = {
        plan_id: r.plan_id,
        class_id: r.class_id,
        class_name: r.class_name,
        section_id: r.section_id,
        section_name: r.section_name,
        subject_id: r.subject_id,
        subject_name: r.subject_name,
        teacher_name: r.teacher_name || 'Unassigned',
        coverage_percentage: coverage,
        expected_coverage: Number(r.expected_coverage || 0),
        pacing_variance: Number(r.pacing_variance || 0),
        mastery_score: r.avg_mastery !== null ? Number(r.avg_mastery) : null,
        critical_mastery_gaps: Number(r.critical_mastery_gaps || 0),
        quadrant: q.id,
        quadrant_label: q.label,
        quadrant_color: q.color
      };

      quadrants[q.id].push(entity);
      return entity;
    });

    return {
      summary: {
        healthy_count: quadrants.HEALTHY.length,
        learning_issue_count: quadrants.LEARNING_EFFECTIVENESS_ISSUE.length,
        pacing_issue_count: quadrants.PACING_ISSUE.length,
        critical_count: quadrants.CRITICAL_INTERVENTION.length,
        total_entities: entities.length
      },
      quadrants: {
        HEALTHY: {
          label: 'Healthy (High Coverage + High Mastery)',
          count: quadrants.HEALTHY.length,
          color: '#10B981',
          items: quadrants.HEALTHY
        },
        LEARNING_EFFECTIVENESS_ISSUE: {
          label: 'Learning Effectiveness Issue (High Coverage + Low Mastery)',
          count: quadrants.LEARNING_EFFECTIVENESS_ISSUE.length,
          color: '#F59E0B',
          items: quadrants.LEARNING_EFFECTIVENESS_ISSUE
        },
        PACING_ISSUE: {
          label: 'Pacing / Execution Issue (Low Coverage + High Mastery)',
          count: quadrants.PACING_ISSUE.length,
          color: '#3B82F6',
          items: quadrants.PACING_ISSUE
        },
        CRITICAL_INTERVENTION: {
          label: 'Critical Intervention Required (Low Coverage + Low Mastery)',
          count: quadrants.CRITICAL_INTERVENTION.length,
          color: '#EF4444',
          items: quadrants.CRITICAL_INTERVENTION
        }
      },
      matrix_items: entities
    };
  }
}

export default MatrixEngineService;
