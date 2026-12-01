import sql from '../db.js';
import CurriculumAnalyticsEventService from './analytics/curriculumAnalyticsEventService.js';

/**
 * Mastery Aggregation Engine (ASM-010)
 * Reads immutable mastery evidence authoritatively and computes multi-factor
 * student competency mastery profiles with explainability and audit trail.
 */
class MasteryAggregationEngine {
  /**
   * Determine categorical mastery state from continuous score.
   */
  static resolveState(score) {
    const s = Math.max(0, Math.min(100, Number(score) || 0));
    if (s >= 95.0) return 'ADVANCED';
    if (s >= 80.0) return 'MASTERED';
    if (s >= 60.0) return 'PROFICIENT';
    if (s >= 40.0) return 'DEVELOPING';
    return 'NEEDS_SUPPORT';
  }

  /**
   * Recalculates student competency mastery profiles for a list of competencies.
   */
  static async recalculateStudentMastery({
    schoolId,
    studentId,
    competencyIds = [],
    algorithmVersion = 'v1.0',
    tx = sql
  }) {
    const numericSchoolId = Number(schoolId);

    for (const competencyId of competencyIds) {
      // 1. Fetch active evidence rows
      const evidenceRows = await tx`
        SELECT * FROM public.mastery_evidence
        WHERE school_id = ${numericSchoolId}
          AND student_id = ${studentId}
          AND competency_id = ${competencyId}
          AND status = 'ACTIVE'
        ORDER BY recorded_at DESC
      `;

      // 2. Fetch competency definition
      const [compDef] = await tx`
        SELECT c.*
        FROM public.competencies c
        WHERE c.id = ${competencyId}
      `;

      const competencyName = compDef ? compDef.name : 'Curriculum Competency';
      const competencyCode = compDef ? compDef.code : String(competencyId);
      const subjectCode = compDef ? (compDef.category || 'ACADEMIC') : 'ACADEMIC';

      // 3. Compute Multi-Factor Scores from active evidence
      let finalScore = 0;
      let assessmentScore = 0;
      let recentScore = 0;
      let practiceScore = 0;
      let trend = 'STABLE';

      const totalCount = evidenceRows.length;

      if (totalCount > 0) {
        // Formal assessment evidence
        const formalEv = evidenceRows.filter(e => e.evidence_source === 'FORMAL_ASSESSMENT');
        if (formalEv.length > 0) {
          let weightedSum = 0;
          let weightTotal = 0;
          for (const ev of formalEv) {
            const w = Number(ev.evidence_weight || 1.0);
            weightedSum += Number(ev.score_ratio) * 100 * w;
            weightTotal += w;
          }
          assessmentScore = weightTotal > 0 ? weightedSum / weightTotal : 0;
        }

        // Recent performance (within last 14 days)
        const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
        const recentEv = evidenceRows.filter(e => new Date(e.recorded_at) >= fourteenDaysAgo);
        if (recentEv.length > 0) {
          const sumRecent = recentEv.reduce((acc, e) => acc + Number(e.score_ratio) * 100, 0);
          recentScore = sumRecent / recentEv.length;
        } else {
          recentScore = assessmentScore;
        }

        // Practice performance (practice sessions or worksheets)
        const practiceEv = evidenceRows.filter(e => e.evidence_source === 'PRACTICE' || e.evidence_source === 'REMEDIATION_CHECK');
        if (practiceEv.length > 0) {
          const sumPractice = practiceEv.reduce((acc, e) => acc + Number(e.score_ratio) * 100, 0);
          practiceScore = sumPractice / practiceEv.length;
        } else {
          practiceScore = assessmentScore;
        }

        // Trend calculation (last 3 items vs earlier items)
        if (evidenceRows.length >= 4) {
          const latestAvg = (Number(evidenceRows[0].score_ratio) + Number(evidenceRows[1].score_ratio)) / 2;
          const earlierAvg = (Number(evidenceRows[evidenceRows.length - 2].score_ratio) + Number(evidenceRows[evidenceRows.length - 1].score_ratio)) / 2;
          if (latestAvg - earlierAvg >= 0.10) {
            trend = 'IMPROVING';
          } else if (earlierAvg - latestAvg >= 0.10) {
            trend = 'DECLINING';
          }
        }

        // Deterministic multi-factor composite formula
        finalScore = Math.round(
          (assessmentScore * 0.50 + recentScore * 0.30 + practiceScore * 0.20) * 100
        ) / 100;
      }

      const masteryState = this.resolveState(finalScore);
      const confidenceScore = Math.min(95.0, 50.0 + (totalCount * 4.5));
      const lastAssessedAt = evidenceRows.length > 0 ? evidenceRows[0].recorded_at : new Date();

      const evidenceSummary = {
        evidence_count: totalCount,
        formal_assessments_count: evidenceRows.filter(e => e.evidence_source === 'FORMAL_ASSESSMENT').length,
        assessment_average: Number(assessmentScore.toFixed(1)),
        recent_average: Number(recentScore.toFixed(1)),
        trend,
        algorithm_version: algorithmVersion
      };

      // 4. Fetch existing profile for audit diff
      const [existingProfile] = await tx`
        SELECT * FROM public.student_competency_mastery
        WHERE school_id = ${numericSchoolId}
          AND student_id = ${studentId}
          AND (competency_id = ${competencyCode} OR competency_uuid = ${competencyId})
        LIMIT 1
      `;

      // 5. Upsert student_competency_mastery
      const [upserted] = await tx`
        INSERT INTO public.student_competency_mastery (
          school_id, student_id, competency_id, competency_uuid,
          competency_name, subject_code, mastery_score, mastery_state,
          confidence_score, practice_score, assessment_score, recent_score,
          attempt_count, trend, evidence_count, algorithm_version,
          evidence_summary, last_measured_at, updated_at
        ) VALUES (
          ${numericSchoolId}, ${studentId}, ${competencyCode}, ${competencyId},
          ${competencyName}, ${subjectCode}, ${finalScore}, ${masteryState},
          ${confidenceScore}, ${practiceScore}, ${assessmentScore}, ${recentScore},
          ${totalCount}, ${trend}, ${totalCount}, ${algorithmVersion},
          ${tx.json(evidenceSummary)}, ${lastAssessedAt}, now()
        )
        ON CONFLICT (school_id, student_id, competency_id) DO UPDATE SET
          competency_uuid = EXCLUDED.competency_uuid,
          competency_name = EXCLUDED.competency_name,
          mastery_score = EXCLUDED.mastery_score,
          mastery_state = EXCLUDED.mastery_state,
          confidence_score = EXCLUDED.confidence_score,
          practice_score = EXCLUDED.practice_score,
          assessment_score = EXCLUDED.assessment_score,
          recent_score = EXCLUDED.recent_score,
          trend = EXCLUDED.trend,
          evidence_count = EXCLUDED.evidence_count,
          algorithm_version = EXCLUDED.algorithm_version,
          evidence_summary = EXCLUDED.evidence_summary,
          last_measured_at = EXCLUDED.last_measured_at,
          updated_at = now()
        RETURNING *
      `;

      // 6. Record immutable mastery audit history
      await tx`
        INSERT INTO public.student_competency_mastery_history (
          school_id, student_id, competency_id,
          old_mastery_score, new_mastery_score,
          old_state, new_state, trigger_event, reason, recorded_at
        ) VALUES (
          ${numericSchoolId}, ${studentId}, ${competencyCode},
          ${existingProfile?.mastery_score ?? null}, ${finalScore},
          ${existingProfile?.mastery_state ?? null}, ${masteryState},
          'assessment.evaluated',
          ${'Authoritative recalculation from ' + totalCount + ' verified evidence rows'},
          now()
        )
      `;

      // 7. Instrument curriculum.mastery_changed if mastery materially changed
      const oldScore = existingProfile ? Number(existingProfile.mastery_score) : null;
      const oldLevel = existingProfile ? existingProfile.mastery_state : null;
      const levelChanged = !existingProfile || oldLevel !== masteryState;
      const scoreDiff = oldScore !== null ? Math.abs(finalScore - oldScore) : finalScore;
      const MASTERY_SCORE_THRESHOLD = 2.0; // Configurable threshold (>= 2.0 points change)

      if (levelChanged || scoreDiff >= MASTERY_SCORE_THRESHOLD) {
        let changeDirection = 'INITIAL';
        if (oldScore !== null) {
          if (finalScore > oldScore) changeDirection = 'UP';
          else if (finalScore < oldScore) changeDirection = 'DOWN';
          else changeDirection = 'MAINTAINED';
        }

        try {
          await CurriculumAnalyticsEventService.trackMasteryChanged({
            schoolId: numericSchoolId,
            studentId,
            competencyId: String(competencyId),
            previousScore: oldScore,
            newScore: finalScore,
            previousLevel: oldLevel,
            newLevel: masteryState,
            changeDirection,
            reason: `Mastery update: ${oldLevel || 'None'} (${oldScore ?? 0}%) -> ${masteryState} (${finalScore}%) across ${totalCount} evidence items`,
            evidenceIds: evidenceRows.map(e => String(e.id)),
            masteryModelVersion: algorithmVersion,
            correlationId: String(competencyId),
            tx,
            useOutbox: false
          });
        } catch (eventErr) {
          console.error('[ANALYTICS NOTICE] Failed to record mastery_changed event:', eventErr.message);
        }
      }
    }
  }

  /**
   * Get student mastery profile with full explainability trace.
   */
  static async getStudentMasteryProfile({ schoolId, studentId, subjectCode = null }) {
    const numericSchoolId = Number(schoolId);

    const profiles = await sql`
      SELECT m.*,
             c.code AS official_competency_code,
             c.description AS competency_description
      FROM public.student_competency_mastery m
      LEFT JOIN public.competencies c ON c.id = m.competency_uuid
      WHERE m.student_id = ${studentId}
        AND m.school_id = ${numericSchoolId}
        AND (${subjectCode ? sql`m.subject_code = ${subjectCode}` : sql`TRUE`})
      ORDER BY m.mastery_score ASC
    `;

    return profiles;
  }
}

export default MasteryAggregationEngine;
