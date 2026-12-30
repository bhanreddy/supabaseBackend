import MasteryThresholdService from './masteryThresholdService.js';
import RootGapDetectionService from './rootGapDetectionService.js';
import REMEDIATION_RULES from '../../config/remediationRules.js';
import sql from '../../db.js';

/**
 * Deterministic Remediation Decision Engine (REM-008)
 * Evaluates student competency mastery and prerequisite graphs to produce
 * reproducible, explainable, rule-based academic decisions.
 * Rule-based, NOT LLM-controlled.
 */
class RemediationDecisionEngine {
  /**
   * Evaluate a student against a target competency.
   * 
   * @param {Object} params
   * @param {number} params.schoolId
   * @param {string} params.studentId
   * @param {string} params.targetCompetencyId
   * @param {Object} [params.masteryInput] Optional normalized or raw mastery record
   * @param {Map<string, Object>} [params.studentMasteryMap] Optional in-memory map of student competencies
   */
  static async evaluateCompetency({
    schoolId,
    studentId,
    targetCompetencyId,
    masteryInput = null,
    studentMasteryMap = null, db = sql
  }) {
    const numericSchoolId = Number(schoolId);

    // 1. Fetch or normalize target competency mastery input
    let rawInput = masteryInput;
    if (!rawInput) {
      const [student] = await db`SELECT id FROM students WHERE school_id=${numericSchoolId}
        AND id=${studentId} AND deleted_at IS NULL`;
      if (!student) throw Object.assign(new Error('Student not found'), {statusCode:404,code:'STUDENT_NOT_FOUND'});
      const [profile] = await db`
        SELECT scm.*, c.name AS competency_name, c.code AS competency_code
        FROM public.student_competency_mastery scm
        JOIN public.competencies c ON c.id = scm.competency_uuid AND c.school_id = scm.school_id AND c.deleted_at IS NULL
        WHERE scm.school_id = ${numericSchoolId}
          AND scm.student_id = ${studentId}
          AND scm.competency_uuid = ${targetCompetencyId}
      `;

      if (!profile) {
        // Fallback: check if competency exists
        const [comp] = await db`
          SELECT id, code, name FROM public.competencies
          WHERE id = ${targetCompetencyId} AND school_id = ${numericSchoolId} AND deleted_at IS NULL
        `;
        if (!comp) {
          const err = new Error(`Competency ${targetCompetencyId} not found for school ${numericSchoolId}`);
          err.code = 'COMPETENCY_NOT_FOUND';
          err.statusCode = 404;
          throw err;
        }

        // Student has zero evidence for this competency yet
        rawInput = {
          school_id: numericSchoolId,
          student_id: studentId,
          competency_id: comp.id,
          competency_code: comp.code,
          competency_name: comp.name,
          mastery_score: null,
          confidence_score: 0,
          evidence_count: 0,
          recent_score: null,
          historical_score: null
        };
      } else {
        rawInput = profile;
      }
    }

    const input = MasteryThresholdService.normalizeInput(rawInput, { confidenceInPercent: !masteryInput });

    // 2. Evidence Sufficiency Gate (Phase 5)
    const sufficiency = MasteryThresholdService.checkEvidenceSufficiency(input);
    if (!sufficiency.sufficient) {
      return {
        student_id: input.student_id,
        target_competency_id: input.competency_id,
        target_competency_name: input.competency_name,
        target_competency_code: input.competency_code,
        target_mastery_score: input.mastery_score,
        evidence_count: input.evidence_count,
        confidence_score: input.confidence_score,
        unknown_prerequisites: [],
        mastery_state: 'UNKNOWN',
        decision: REMEDIATION_RULES.decisions.DIAGNOSTIC_REQUIRED,
        severity: 'MEDIUM',
        root_gap: null,
        blocking_prerequisites: [],
        recommended_sequence: REMEDIATION_RULES.recommendedSequences.DIAGNOSTIC_REQUIRED,
        reason_codes: [sufficiency.reason],
        explainability: `Student has insufficient mastery evidence for ${input.competency_name || 'this competency'} (${sufficiency.details}). A diagnostic assessment is required before prescribing academic intervention.`,
        algorithm_version: REMEDIATION_RULES.algorithmVersion
      };
    }

    // 3. Classify target competency mastery state
    const targetState = MasteryThresholdService.classifyMasteryState(input.mastery_score, true);

    // 4. Prerequisite & Root Gap Analysis (Phase 7)
    const rootGapAnalysis = await RootGapDetectionService.findRootKnowledgeGap({
      schoolId: numericSchoolId,
      studentId: input.student_id,
      targetCompetencyId: input.competency_id,
      studentMasteryMap, db
    });

    // 5. Apply Deterministic Decision Logic (Phase 8)
    let decision = null;
    let severity = 'LOW';
    let reasonCodes = [];
    let recommendedSequence = [];
    let explainability = '';

    if (rootGapAnalysis.has_blocking_prerequisites && rootGapAnalysis.root_gap) {
      // RULE: Prerequisite Gap Overrides Target Remediation
      const root = rootGapAnalysis.root_gap;
      decision = REMEDIATION_RULES.decisions.PREREQUISITE_REMEDIATION;
      
      reasonCodes.push(REMEDIATION_RULES.reasonCodes.BLOCKING_PREREQUISITE);
      if (root.depth > 1) {
        reasonCodes.push(REMEDIATION_RULES.reasonCodes.ROOT_PREREQUISITE_GAP);
      }
      if (rootGapAnalysis.blocking_prerequisites.length > 1) {
        reasonCodes.push(REMEDIATION_RULES.reasonCodes.MULTIPLE_PREREQUISITE_GAPS);
      }

      if (targetState === 'DEVELOPING') {
        reasonCodes.push(REMEDIATION_RULES.reasonCodes.TARGET_DEVELOPING);
      } else if (targetState === 'CRITICAL_GAP') {
        reasonCodes.push(REMEDIATION_RULES.reasonCodes.TARGET_CRITICAL_GAP);
      }

      severity = MasteryThresholdService.determineSeverity(root.current_mastery, true, root.dependency_weight);
      recommendedSequence = REMEDIATION_RULES.recommendedSequences.PREREQUISITE_REMEDIATION;

      explainability = `${input.competency_name || 'Target competency'} has ${input.mastery_score}% mastery (${targetState}). ` +
        `The system identified ${root.name} as a blocking prerequisite (${root.current_mastery}% mastery vs ${root.required_mastery}% required at depth ${root.depth}). ` +
        `Remediating ${root.name} is required before progress on ${input.competency_name || 'the target'} can be sustained.`;

    } else if (rootGapAnalysis.unknown_prerequisites.length) {
      decision = REMEDIATION_RULES.decisions.DIAGNOSTIC_REQUIRED;
      severity = 'MEDIUM';
      reasonCodes = [...new Set(rootGapAnalysis.unknown_prerequisites.map(item => item.reason))];
      recommendedSequence = REMEDIATION_RULES.recommendedSequences.DIAGNOSTIC_REQUIRED;
      explainability = 'Check the unobserved prerequisite skills before assigning extra work.';
    } else {
      // Direct Remediation Path (No Blocking Prerequisites)
      if (input.mastery_score < REMEDIATION_RULES.thresholds.criticalGap) {
        // Critical Gap (0 - 39)
        decision = REMEDIATION_RULES.decisions.INTENSIVE_REMEDIATION;
        reasonCodes.push(REMEDIATION_RULES.reasonCodes.TARGET_CRITICAL_GAP);
        severity = MasteryThresholdService.determineSeverity(input.mastery_score);
        recommendedSequence = REMEDIATION_RULES.recommendedSequences.INTENSIVE_REMEDIATION;
        explainability = `Critical gap detected in ${input.competency_name || 'competency'} (${input.mastery_score}% mastery). Intensive foundational remediation with step-by-step scaffolding is required.`;

      } else if (input.mastery_score < REMEDIATION_RULES.thresholds.developing) {
        // Developing (40 - 59)
        decision = REMEDIATION_RULES.decisions.GUIDED_REMEDIATION;
        reasonCodes.push(REMEDIATION_RULES.reasonCodes.TARGET_DEVELOPING);
        severity = MasteryThresholdService.determineSeverity(input.mastery_score);
        recommendedSequence = REMEDIATION_RULES.recommendedSequences.GUIDED_REMEDIATION;
        explainability = `Student shows developing proficiency in ${input.competency_name || 'competency'} (${input.mastery_score}% mastery). Guided practice with worked examples is recommended.`;

      } else if (input.mastery_score < REMEDIATION_RULES.thresholds.proficient) {
        // Proficient (60 - 79)
        decision = REMEDIATION_RULES.decisions.TARGETED_PRACTICE;
        reasonCodes.push(REMEDIATION_RULES.reasonCodes.TARGET_PROFICIENT);
        severity = 'LOW';
        recommendedSequence = REMEDIATION_RULES.recommendedSequences.TARGETED_PRACTICE;
        explainability = `Student is approaching mastery in ${input.competency_name || 'competency'} (${input.mastery_score}% mastery). Targeted medium/hard practice problems are recommended.`;

      } else if (input.mastery_score < REMEDIATION_RULES.thresholds.mastered) {
        // Mastered (80 - 94) - Check for Regression
        const regressionCheck = MasteryThresholdService.detectRegression(input.historical_score, input.recent_score);

        if (regressionCheck.hasRegression) {
          decision = REMEDIATION_RULES.decisions.REINFORCEMENT;
          reasonCodes.push(REMEDIATION_RULES.reasonCodes.RECENT_REGRESSION);
          severity = 'MEDIUM';
          recommendedSequence = REMEDIATION_RULES.recommendedSequences.REINFORCEMENT;
          explainability = `Recent regression detected in ${input.competency_name || 'competency'} (recent: ${input.recent_score}%, historical: ${input.historical_score}%, delta: ${regressionCheck.delta}%). Concept refresher is required to restore mastery.`;
        } else {
          decision = REMEDIATION_RULES.decisions.CONTINUE_PROGRESSION;
          reasonCodes.push(REMEDIATION_RULES.reasonCodes.TARGET_MASTERED);
          severity = 'LOW';
          recommendedSequence = REMEDIATION_RULES.recommendedSequences.CONTINUE_PROGRESSION;
          explainability = `Competency ${input.competency_name || ''} is solidly mastered at ${input.mastery_score}%. Ready to continue progression to the next curriculum unit.`;
        }

      } else {
        // Advanced (95 - 100)
        decision = REMEDIATION_RULES.decisions.ADVANCED_ENRICHMENT;
        reasonCodes.push(REMEDIATION_RULES.reasonCodes.TARGET_ADVANCED);
        severity = 'LOW';
        recommendedSequence = REMEDIATION_RULES.recommendedSequences.ADVANCED_ENRICHMENT;
        explainability = `Exceptional mastery demonstrated in ${input.competency_name || 'competency'} (${input.mastery_score}%). Advanced challenge project or enrichment extension is recommended.`;
      }
    }

    return {
      student_id: input.student_id,
      target_competency_id: input.competency_id,
      target_competency_name: input.competency_name,
      target_competency_code: input.competency_code,
      target_mastery_score: input.mastery_score,
      evidence_count: input.evidence_count,
      confidence_score: input.confidence_score,
      mastery_state: targetState,
      unknown_prerequisites: rootGapAnalysis.unknown_prerequisites,
      diagnostic_competency_id: decision === REMEDIATION_RULES.decisions.DIAGNOSTIC_REQUIRED
        ? rootGapAnalysis.unknown_prerequisites[0].competency_id : null,
      decision,
      severity,
      root_gap: rootGapAnalysis.root_gap ? {
        competency_id: rootGapAnalysis.root_gap.competency_id,
        code: rootGapAnalysis.root_gap.code,
        name: rootGapAnalysis.root_gap.name,
        mastery_score: rootGapAnalysis.root_gap.current_mastery,
        required_mastery: rootGapAnalysis.root_gap.required_mastery,
        mastery_deficit: rootGapAnalysis.root_gap.mastery_deficit,
        depth: rootGapAnalysis.root_gap.depth,
        confidence_score: rootGapAnalysis.root_gap.confidence_score,
        evidence_count: rootGapAnalysis.root_gap.evidence_count,
        priority_score: rootGapAnalysis.root_gap.priority_score
      } : null,
      blocking_prerequisites: rootGapAnalysis.blocking_prerequisites.map(b => ({
        competency_id: b.competency_id,
        code: b.code,
        name: b.name,
        mastery_score: b.current_mastery,
        evidence_count: b.evidence_count,
        confidence_score: b.confidence_score,
        required_mastery: b.required_mastery
      })),
      recommended_sequence: recommendedSequence,
      reason_codes: reasonCodes,
      explainability,
      algorithm_version: REMEDIATION_RULES.algorithmVersion
    };
  }
}

export default RemediationDecisionEngine;
