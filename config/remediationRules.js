/**
 * NEXMAXX Deterministic Remediation Engine Rules & Configuration (REM-002)
 * All thresholds and algorithm parameters are centralized here.
 * Never scatter magic numbers across services.
 */

export const REMEDIATION_RULES = {
  algorithmVersion: 'remediation-v1',

  // Evidence Sufficiency Gate
  minimumEvidenceCount: 3,
  minimumConfidence: 0.60,

  // Mastery State Thresholds (0 - 100)
  thresholds: {
    criticalGap: 40,   // 0 - 39: CRITICAL_GAP
    developing: 60,    // 40 - 59: DEVELOPING
    proficient: 80,    // 60 - 79: PROFICIENT
    mastered: 95,      // 80 - 94: MASTERED
    advanced: 100      // 95 - 100: ADVANCED
  },

  // Prerequisite Thresholds
  prerequisiteBlockingThreshold: 60,
  maxPrerequisiteTraversalDepth: 5,

  // Regression Detection
  recentRegressionDelta: 15, // If historical - recent >= 15, trigger REINFORCEMENT

  // Severity Classification
  severity: {
    criticalThreshold: 25, // Score < 25 with sufficient evidence -> CRITICAL
    highThreshold: 40,     // Score < 40 -> HIGH
    mediumThreshold: 60,   // Score 40 - 59 -> MEDIUM
    lowThreshold: 80       // Score 60 - 79 -> LOW
  },

  // Deterministic Decision Types
  decisions: {
    DIAGNOSTIC_REQUIRED: 'DIAGNOSTIC_REQUIRED',
    PREREQUISITE_REMEDIATION: 'PREREQUISITE_REMEDIATION',
    INTENSIVE_REMEDIATION: 'INTENSIVE_REMEDIATION',
    GUIDED_REMEDIATION: 'GUIDED_REMEDIATION',
    TARGETED_PRACTICE: 'TARGETED_PRACTICE',
    REINFORCEMENT: 'REINFORCEMENT',
    REASSESSMENT_REQUIRED: 'REASSESSMENT_REQUIRED',
    CONTINUE_PROGRESSION: 'CONTINUE_PROGRESSION',
    ADVANCED_ENRICHMENT: 'ADVANCED_ENRICHMENT'
  },

  // Reason Codes
  reasonCodes: {
    INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_EVIDENCE',
    LOW_CONFIDENCE: 'LOW_CONFIDENCE',
    TARGET_CRITICAL_GAP: 'TARGET_CRITICAL_GAP',
    TARGET_DEVELOPING: 'TARGET_DEVELOPING',
    BLOCKING_PREREQUISITE: 'BLOCKING_PREREQUISITE',
    MULTIPLE_PREREQUISITE_GAPS: 'MULTIPLE_PREREQUISITE_GAPS',
    ROOT_PREREQUISITE_GAP: 'ROOT_PREREQUISITE_GAP',
    RECENT_REGRESSION: 'RECENT_REGRESSION',
    TARGET_PROFICIENT: 'TARGET_PROFICIENT',
    TARGET_MASTERED: 'TARGET_MASTERED',
    TARGET_ADVANCED: 'TARGET_ADVANCED',
    REASSESSMENT_REQUIRED: 'REASSESSMENT_REQUIRED'
  },

  // Default Standard Pedagogical Intervention Sequences
  recommendedSequences: {
    PREREQUISITE_REMEDIATION: [
      'CONCEPT_REVIEW',
      'WORKED_EXAMPLE',
      'GUIDED_PRACTICE',
      'EASY_PRACTICE',
      'MASTERY_CHECK'
    ],
    INTENSIVE_REMEDIATION: [
      'FOUNDATIONAL_REVIEW',
      'WORKED_EXAMPLE',
      'GUIDED_PRACTICE',
      'EASY_PRACTICE',
      'MEDIUM_PRACTICE',
      'MASTERY_CHECK'
    ],
    GUIDED_REMEDIATION: [
      'CONCEPT_REVIEW',
      'WORKED_EXAMPLE',
      'GUIDED_PRACTICE',
      'EASY_PRACTICE',
      'MEDIUM_PRACTICE',
      'MASTERY_CHECK'
    ],
    TARGETED_PRACTICE: [
      'PRACTICE_MEDIUM',
      'PRACTICE_HARD',
      'MASTERY_CHECK'
    ],
    REINFORCEMENT: [
      'REFRESHER_SUMMARY',
      'TARGETED_PRACTICE',
      'MASTERY_CHECK'
    ],
    DIAGNOSTIC_REQUIRED: [
      'DIAGNOSTIC_ASSESSMENT'
    ],
    CONTINUE_PROGRESSION: [
      'NEXT_CURRICULUM_TOPIC'
    ],
    ADVANCED_ENRICHMENT: [
      'CHALLENGE_PROJECT',
      'ADVANCED_PROBLEM_SET'
    ]
  },

  // Reassessment Question Count Guidelines
  reassessment: {
    minimumQuestions: 3,
    maximumQuestions: 8,
    defaultQuestions: 5,
    passingScore: 60.00 // Required to resolve remediation
  }
};

export default REMEDIATION_RULES;
