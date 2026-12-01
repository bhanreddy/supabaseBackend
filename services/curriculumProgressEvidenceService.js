import sql from '../db.js';

/**
 * Curriculum Progress & Evidence Service
 * Implements Sections 14, 15, 16, 17, 18, 19:
 * Progress, Delivery, Outcome Evidence & Remediation
 */
class CurriculumProgressEvidenceService {
  /**
   * Start a lesson delivery.
   */
  static async startLessonDelivery({ schoolId, lessonId, data }) {
    const { class_id, section_id = null, teacher_id, planned_date } = data;

    const [delivery] = await sql`
      INSERT INTO public.lesson_deliveries (
        school_id, lesson_id, class_id, section_id, teacher_id,
        planned_date, status
      ) VALUES (
        ${Number(schoolId)}, ${lessonId}, ${class_id}, ${section_id},
        ${teacher_id}, ${planned_date}, 'in_progress'
      )
      RETURNING *
    `;

    return delivery;
  }

  /**
   * Complete a lesson delivery with outcome coverage evidence.
   */
  static async completeLessonDelivery({ schoolId, deliveryId, data }) {
    const {
      actual_duration_minutes = 45,
      coverage_percentage = 100,
      teacher_notes = null,
      outcomes_covered = []
    } = data;

    const [completed] = await sql`
      UPDATE public.lesson_deliveries
      SET status = 'completed',
          actual_duration_minutes = ${actual_duration_minutes},
          coverage_percentage = ${coverage_percentage},
          teacher_notes = ${teacher_notes},
          outcomes_covered = ${outcomes_covered},
          completed_at = now(),
          updated_at = now()
      WHERE id = ${deliveryId} AND school_id = ${Number(schoolId)}
      RETURNING *
    `;

    if (!completed) {
      const err = new Error('Lesson delivery record not found');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    return completed;
  }

  /**
   * Get class-level curriculum progress rollup.
   */
  static async getClassCurriculumProgress({ schoolId, classId, curriculumId }) {
    const numericSchoolId = Number(schoolId);

    // 1. Total planned lessons vs completed lessons
    const [lessonStats] = await sql`
      SELECT 
        count(DISTINCT n.id)::int AS planned_lessons,
        count(DISTINCT ld.lesson_id) FILTER (WHERE ld.status = 'completed')::int AS completed_lessons
      FROM public.curriculum_nodes n
      LEFT JOIN public.lesson_deliveries ld 
        ON ld.lesson_id = n.id AND ld.class_id = ${classId} AND ld.school_id = ${numericSchoolId}
      WHERE n.curriculum_id = ${curriculumId}
        AND n.type = 'lesson'
        AND n.deleted_at IS NULL
    `;

    const planned = lessonStats ? lessonStats.planned_lessons : 0;
    const completed = lessonStats ? lessonStats.completed_lessons : 0;
    const percentage = planned > 0 ? Number(((completed / planned) * 100).toFixed(1)) : 0;

    // 2. Learning outcomes mastery distribution
    const [masteryStats] = await sql`
      SELECT 
        count(DISTINCT lo.id)::int AS outcomes_total,
        count(DISTINCT sop.outcome_id) FILTER (WHERE sop.status = 'mastered')::int AS mastered,
        count(DISTINCT sop.outcome_id) FILTER (WHERE sop.status IN ('developing', 'proficient'))::int AS developing,
        count(DISTINCT lo.id) - count(DISTINCT sop.outcome_id)::int AS not_started
      FROM public.learning_outcomes lo
      LEFT JOIN public.student_outcome_progress sop 
        ON sop.outcome_id = lo.id AND sop.school_id = ${numericSchoolId}
      WHERE lo.curriculum_id = ${curriculumId}
        AND lo.deleted_at IS NULL
    `;

    return {
      curriculum_id: curriculumId,
      class_id: classId,
      coverage: {
        planned_lessons: planned,
        completed_lessons: completed,
        percentage
      },
      mastery: {
        outcomes_total: masteryStats ? masteryStats.outcomes_total : 0,
        mastered: masteryStats ? masteryStats.mastered : 0,
        developing: masteryStats ? masteryStats.developing : 0,
        not_started: masteryStats ? Math.max(0, masteryStats.not_started) : 0
      }
    };
  }

  /**
   * Get student outcomes progress list.
   */
  static async getStudentOutcomes({ schoolId, studentId }) {
    const numericSchoolId = Number(schoolId);

    const outcomes = await sql`
      SELECT 
        sop.outcome_id,
        sop.status,
        sop.mastery_score,
        sop.confidence,
        sop.evidence_count,
        sop.last_assessed_at,
        lo.code,
        lo.statement,
        lo.domain
      FROM public.student_outcome_progress sop
      JOIN public.learning_outcomes lo ON lo.id = sop.outcome_id
      WHERE sop.student_id = ${studentId}
        AND sop.school_id = ${numericSchoolId}
      ORDER BY sop.last_assessed_at DESC NULLS LAST
    `;

    return {
      student_id: studentId,
      outcomes
    };
  }

  /**
   * Record outcome evidence and deterministically calculate final mastery status.
   */
  static async recordOutcomeEvidence({ schoolId, studentId, outcomeId, evidenceData }) {
    const numericSchoolId = Number(schoolId);
    const {
      source_type,
      source_id = null,
      score,
      max_score = 100,
      ai_generated = false,
      observed_at = new Date()
    } = evidenceData;

    return sql.begin(async (tx) => {
      // 1. Insert progress evidence
      const [evidence] = await tx`
        INSERT INTO public.progress_evidence (
          school_id, student_id, outcome_id, source_type, source_id,
          score, max_score, ai_generated, observed_at
        ) VALUES (
          ${numericSchoolId}, ${studentId}, ${outcomeId}, ${source_type},
          ${source_id || null}, ${score}, ${max_score}, ${Boolean(ai_generated)},
          ${observed_at}
        )
        RETURNING *
      `;

      // 2. Fetch all deterministic non-AI or validated evidence to compute final state
      // Per Section 17: "Do not let AI alone permanently change mastery. AI may recommend, but deterministic evidence calculates final state"
      const allEvidence = await tx`
        SELECT score, max_score, ai_generated 
        FROM public.progress_evidence
        WHERE school_id = ${numericSchoolId}
          AND student_id = ${studentId}
          AND outcome_id = ${outcomeId}
      `;

      let totalPercentage = 0;
      let count = 0;
      for (const ev of allEvidence) {
        if (!ev.ai_generated) {
          totalPercentage += (Number(ev.score) / Number(ev.max_score)) * 100;
          count++;
        }
      }

      const avgScore = count > 0 ? totalPercentage / count : (Number(score) / Number(max_score)) * 100;
      const confidence = Math.min(1.0, 0.4 + (count * 0.15));

      let masteryStatus = 'introduced';
      if (avgScore >= 85 && count >= 2) {
        masteryStatus = 'mastered';
      } else if (avgScore >= 70) {
        masteryStatus = 'proficient';
      } else if (avgScore >= 50) {
        masteryStatus = 'developing';
      } else if (count >= 2) {
        masteryStatus = 'needs_remediation';
      }

      // 3. Upsert student_outcome_progress
      const [progress] = await tx`
        INSERT INTO public.student_outcome_progress (
          school_id, student_id, outcome_id, status, mastery_score,
          confidence, evidence_count, last_assessed_at, updated_at
        ) VALUES (
          ${numericSchoolId}, ${studentId}, ${outcomeId}, ${masteryStatus},
          ${avgScore.toFixed(2)}, ${confidence.toFixed(3)}, ${allEvidence.length},
          now(), now()
        )
        ON CONFLICT (school_id, student_id, outcome_id) DO UPDATE SET
          status = EXCLUDED.status,
          mastery_score = EXCLUDED.mastery_score,
          confidence = EXCLUDED.confidence,
          evidence_count = EXCLUDED.evidence_count,
          last_assessed_at = EXCLUDED.last_assessed_at,
          updated_at = now()
        RETURNING *
      `;

      return {
        evidence,
        outcome_progress: progress
      };
    });
  }

  /**
   * Create remediation plan for student.
   */
  static async createRemediationPlan({ schoolId, studentId, data, userId }) {
    const { outcome_ids = [], reason, strategy, recommended_resources = [] } = data;

    const [plan] = await sql`
      INSERT INTO public.student_remediation_plans (
        school_id, student_id, outcome_ids, reason, strategy,
        recommended_resources, status, created_by
      ) VALUES (
        ${Number(schoolId)}, ${studentId}, ${outcome_ids}, ${reason},
        ${strategy}, ${recommended_resources}, 'active', ${userId || null}
      )
      RETURNING *
    `;

    return plan;
  }
}

export default CurriculumProgressEvidenceService;
