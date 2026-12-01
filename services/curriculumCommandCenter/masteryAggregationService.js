import sql from '../../db.js';

/**
 * Mastery Aggregation Service
 *
 * Integrates with NEXMAXX Mastery Intelligence Engine.
 * Aggregates student competency mastery scores across:
 * Student -> Learning Objective -> Competency -> Lesson -> Chapter -> Subject -> Grade/Class
 *
 * Standard Management Mastery Bands:
 * >= 80%  : MASTERED
 * 65 - 79%: DEVELOPING
 * 50 - 64%: NEEDS_INTERVENTION
 * < 50%   : CRITICAL
 */
export class MasteryAggregationService {
  /**
   * Mastery status bands
   */
  static BANDS = {
    MASTERED: { min: 80, label: 'Mastered', color: '#10B981' },
    DEVELOPING: { min: 65, max: 79.99, label: 'Developing', color: '#3B82F6' },
    NEEDS_INTERVENTION: { min: 50, max: 64.99, label: 'Needs Intervention', color: '#F59E0B' },
    CRITICAL: { min: 0, max: 49.99, label: 'Critical', color: '#EF4444' }
  };

  /**
   * Classify score into a management band
   */
  static classifyBand(score) {
    if (score === null || score === undefined) return 'NO_DATA';
    const s = Number(score);
    if (s >= 80) return 'MASTERED';
    if (s >= 65) return 'DEVELOPING';
    if (s >= 50) return 'NEEDS_INTERVENTION';
    return 'CRITICAL';
  }

  /**
   * Aggregate mastery intelligence for the given scope
   */
  static async aggregateMastery({
    schoolId,
    academicYearId,
    classId,
    sectionId,
    subjectId,
    teacherId
  }) {
    const numericSchoolId = Number(schoolId);

    // 1. Fetch raw competency mastery records joined with student enrollment and class hierarchy
    const rows = await sql`
      SELECT 
        m.id AS mastery_id,
        m.student_id,
        m.competency_id,
        m.competency_name,
        m.subject_code,
        m.mastery_score,
        m.mastery_state,
        m.confidence_score,
        m.practice_score,
        m.assessment_score,
        m.attempt_count,
        m.remediation_count,
        m.last_measured_at,
        cs.class_id,
        cs.section_id,
        cl.name AS class_name,
        sec.name AS section_name,
        per.display_name AS student_name,
        sub.id AS subject_id,
        sub.name AS subject_name,
        p.teacher_id,
        t_per.display_name AS teacher_name
      FROM public.student_competency_mastery m
      LEFT JOIN public.student_enrollments se ON m.student_id = se.student_id AND se.school_id = ${numericSchoolId} AND se.deleted_at IS NULL
      LEFT JOIN public.class_sections cs ON se.class_section_id = cs.id
      LEFT JOIN public.classes cl ON cs.class_id = cl.id
      LEFT JOIN public.sections sec ON cs.section_id = sec.id
      LEFT JOIN public.students s ON m.student_id = s.id AND s.deleted_at IS NULL
      LEFT JOIN public.persons per ON s.person_id = per.id
      LEFT JOIN public.subjects sub ON LOWER(sub.code) = LOWER(m.subject_code) OR LOWER(sub.name) = LOWER(m.subject_code)
      LEFT JOIN public.academic_plans p ON p.class_id = cs.class_id AND p.section_id = cs.section_id AND (sub.id IS NULL OR p.subject_id = sub.id) AND p.deleted_at IS NULL
      LEFT JOIN public.staff st ON p.teacher_id = st.id
      LEFT JOIN public.persons t_per ON st.person_id = t_per.id
      WHERE m.school_id = ${numericSchoolId}
        ${classId ? sql`AND cs.class_id = ${classId}` : sql``}
        ${sectionId ? sql`AND cs.section_id = ${sectionId}` : sql``}
        ${subjectId ? sql`AND sub.id = ${subjectId}` : sql``}
        ${teacherId ? sql`AND p.teacher_id = ${teacherId}` : sql``}
      ORDER BY cl.name ASC, sec.name ASC, m.competency_name ASC
    `;

    // 2. Handle true NO DATA state (never default to 0%)
    if (rows.length === 0) {
      return {
        has_data: false,
        overall_mastery: null,
        mastery_band: 'NO_DATA',
        critical_gaps_count: 0,
        distribution: {
          mastered: 0,
          developing: 0,
          needs_intervention: 0,
          critical: 0,
          total_assessed: 0
        },
        critical_gaps: [],
        competencies: [],
        subject_breakdown: [],
        message: 'No mastery evidence has been recorded for this scope yet.'
      };
    }

    // 3. Compute distribution and gaps
    let totalScoreSum = 0;
    let masteredCount = 0;
    let developingCount = 0;
    let interventionCount = 0;
    let criticalCount = 0;

    const criticalGaps = [];
    const compMap = new Map();
    const subjMap = new Map();

    for (const r of rows) {
      const score = Number(r.mastery_score || 0);
      totalScoreSum += score;

      const band = MasteryAggregationService.classifyBand(score);
      if (band === 'MASTERED') masteredCount++;
      else if (band === 'DEVELOPING') developingCount++;
      else if (band === 'NEEDS_INTERVENTION') interventionCount++;
      else {
        criticalCount++;
        criticalGaps.push({
          student_id: r.student_id,
          student_name: r.student_name,
          class_name: r.class_name,
          section_name: r.section_name,
          competency_id: r.competency_id,
          competency_name: r.competency_name,
          score: score,
          subject_name: r.subject_name || r.subject_code,
          remediation_count: Number(r.remediation_count || 0)
        });
      }

      // Group by competency
      if (!compMap.has(r.competency_id)) {
        compMap.set(r.competency_id, {
          competency_id: r.competency_id,
          competency_name: r.competency_name,
          subject_code: r.subject_code,
          subject_name: r.subject_name || r.subject_code,
          scores: []
        });
      }
      compMap.get(r.competency_id).scores.push(score);

      // Group by subject
      const subKey = r.subject_name || r.subject_code || 'General';
      if (!subjMap.has(subKey)) {
        subjMap.set(subKey, {
          subject_name: subKey,
          scores: []
        });
      }
      subjMap.get(subKey).scores.push(score);
    }

    const overallMastery = Math.round((totalScoreSum / rows.length) * 10) / 10;

    // Summarize competencies
    const competencyBreakdown = Array.from(compMap.values()).map(c => {
      const avg = Math.round((c.scores.reduce((a, b) => a + b, 0) / c.scores.length) * 10) / 10;
      return {
        competency_id: c.competency_id,
        competency_name: c.competency_name,
        subject_name: c.subject_name,
        average_score: avg,
        band: MasteryAggregationService.classifyBand(avg),
        students_evaluated: c.scores.length,
        critical_count: c.scores.filter(s => s < 50).length
      };
    });

    // Summarize subjects
    const subjectBreakdown = Array.from(subjMap.values()).map(s => {
      const avg = Math.round((s.scores.reduce((a, b) => a + b, 0) / s.scores.length) * 10) / 10;
      return {
        subject_name: s.subject_name,
        average_score: avg,
        band: MasteryAggregationService.classifyBand(avg),
        total_evaluations: s.scores.length
      };
    });

    return {
      has_data: true,
      overall_mastery: overallMastery,
      mastery_band: MasteryAggregationService.classifyBand(overallMastery),
      critical_gaps_count: criticalCount,
      distribution: {
        mastered: masteredCount,
        developing: developingCount,
        needs_intervention: interventionCount,
        critical: criticalCount,
        total_assessed: rows.length
      },
      critical_gaps: criticalGaps.slice(0, 50),
      competencies: competencyBreakdown,
      subject_breakdown: subjectBreakdown
    };
  }
}

export default MasteryAggregationService;
