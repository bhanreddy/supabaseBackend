import REMEDIATION_RULES from '../../config/remediationRules.js';

/**
 * Mastery Threshold Service (REM-005, REM-006)
 * Handles input contract normalization, evidence sufficiency gating,
 * mastery classification, regression detection, and severity assignment.
 */
class MasteryThresholdService {
  /**
   * Normalize mastery profile or raw input into the canonical decision contract (Phase 1).
   */
  static normalizeInput(raw) {
    if (!raw) {
      throw new Error('Mastery input object is required');
    }

    const schoolId = Number(raw.school_id || raw.schoolId);
    const studentId = raw.student_id || raw.studentId;
    const competencyId = raw.competency_uuid || raw.competency_id || raw.competencyId;

    if (!schoolId || !studentId || !competencyId) {
      const err = new Error('Invalid input contract: school_id, student_id, and competency_id are required');
      err.code = 'INVALID_REMEDIATION_INPUT';
      err.statusCode = 400;
      throw err;
    }

    const masteryScore = Number(raw.mastery_score ?? raw.masteryScore ?? 0);
    if (masteryScore < 0 || masteryScore > 100) {
      const err = new Error(`Mastery score must be between 0 and 100. Received: ${masteryScore}`);
      err.code = 'INVALID_SCORE_RANGE';
      err.statusCode = 400;
      throw err;
    }

    const confidenceScore = Number(raw.confidence_score ?? raw.confidenceScore ?? (raw.confidence ? raw.confidence : 0));
    // Normalize confidence to 0.0 - 1.0 range if provided as 0 - 100
    const normalizedConfidence = confidenceScore > 1.0 ? confidenceScore / 100 : confidenceScore;

    const evidenceCount = parseInt(raw.evidence_count ?? raw.evidenceCount ?? 0, 10);
    const recentScore = raw.recent_score !== undefined ? Number(raw.recent_score) : (raw.recentScore !== undefined ? Number(raw.recentScore) : masteryScore);
    const historicalScore = raw.historical_score !== undefined ? Number(raw.historical_score) : (raw.historicalScore !== undefined ? Number(raw.historicalScore) : masteryScore);

    return {
      school_id: schoolId,
      student_id: String(studentId),
      competency_id: String(competencyId),
      competency_code: raw.competency_code || raw.competency_id || null,
      competency_name: raw.competency_name || raw.name || null,
      mastery_score: Math.round(masteryScore * 100) / 100,
      confidence_score: Math.round(normalizedConfidence * 1000) / 1000,
      evidence_count: Math.max(0, evidenceCount),
      recent_score: Math.round(recentScore * 100) / 100,
      historical_score: Math.round(historicalScore * 100) / 100,
      last_evidence_at: raw.last_evidence_at || raw.last_measured_at || new Date().toISOString(),
      algorithm_version: raw.algorithm_version || REMEDIATION_RULES.algorithmVersion
    };
  }

  /**
   * Evidence Sufficiency Gate (Phase 5).
   * Ensures no student is labeled as "weak" without sufficient evidence.
   */
  static checkEvidenceSufficiency(normalizedInput) {
    const minEvidence = REMEDIATION_RULES.minimumEvidenceCount;
    const minConfidence = REMEDIATION_RULES.minimumConfidence;

    if (normalizedInput.evidence_count < minEvidence) {
      return {
        sufficient: false,
        reason: REMEDIATION_RULES.reasonCodes.INSUFFICIENT_EVIDENCE,
        details: `Evidence count (${normalizedInput.evidence_count}) is below minimum requirement (${minEvidence})`
      };
    }

    if (normalizedInput.confidence_score < minConfidence) {
      return {
        sufficient: false,
        reason: REMEDIATION_RULES.reasonCodes.LOW_CONFIDENCE,
        details: `Confidence score (${normalizedInput.confidence_score.toFixed(2)}) is below minimum requirement (${minConfidence})`
      };
    }

    return {
      sufficient: true
    };
  }

  /**
   * Core Mastery Classification (Phase 6).
   */
  static classifyMasteryState(score, isSufficient = true) {
    if (!isSufficient) {
      return 'UNKNOWN';
    }

    const { criticalGap, developing, proficient, mastered } = REMEDIATION_RULES.thresholds;

    if (score < criticalGap) return 'CRITICAL_GAP';
    if (score < developing) return 'DEVELOPING';
    if (score < proficient) return 'PROFICIENT';
    if (score < mastered) return 'MASTERED';
    return 'ADVANCED';
  }

  /**
   * Regression Detection (Phase 15).
   * Checks whether recent performance is significantly lower than historical performance.
   */
  static detectRegression(historicalScore, recentScore) {
    const delta = Math.round((historicalScore - recentScore) * 100) / 100;
    const isRegression = delta >= REMEDIATION_RULES.recentRegressionDelta;

    return {
      hasRegression: isRegression,
      delta: Math.max(0, delta)
    };
  }

  /**
   * Recommendation Severity Classification (Phase 16).
   */
  static determineSeverity(score, hasBlockingPrereq = false, prereqWeight = 1.0) {
    const { criticalThreshold, highThreshold, mediumThreshold } = REMEDIATION_RULES.severity;

    if (score < criticalThreshold) {
      return 'CRITICAL';
    }
    if (score < highThreshold || (hasBlockingPrereq && prereqWeight >= 1.0)) {
      return 'HIGH';
    }
    if (score < mediumThreshold || hasBlockingPrereq) {
      return 'MEDIUM';
    }
    return 'LOW';
  }
}

export default MasteryThresholdService;
