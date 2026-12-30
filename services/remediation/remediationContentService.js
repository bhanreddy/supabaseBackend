import sql from '../../db.js';
import REMEDIATION_RULES from '../../config/remediationRules.js';

/**
 * Remediation Content Service (Phase 11, Section 21)
 * Maps recommendation decisions into structured, concrete learning activity sequences
 * and connects with question bank items for reassessment.
 */
class RemediationContentService {
  /**
   * Build the structured pedagogical activity sequence for a recommendation.
   */
  static async buildActivitySequence({ schoolId, competencyId, recommendationType, competencyName = null, db = sql }) {
    const numericSchoolId = Number(schoolId);

    // Resolve competency details if not passed
    let compTitle = competencyName;
    if (!compTitle) {
      const [comp] = await db`
        SELECT name, code FROM public.competencies
        WHERE id = ${competencyId} AND school_id = ${numericSchoolId}
      `;
      compTitle = comp ? comp.name : 'Core Competency';
    }

    const sequenceTokens = REMEDIATION_RULES.recommendedSequences[recommendationType] ||
      REMEDIATION_RULES.recommendedSequences.GUIDED_REMEDIATION;

    return sequenceTokens.map((token, index) => {
      const stepNumber = index + 1;
      let title = '';
      let description = '';
      let estimatedMinutes = 3;

      switch (token) {
        case 'CONCEPT_REVIEW':
        case 'FOUNDATIONAL_REVIEW':
          title = `Concept Overview: ${compTitle}`;
          description = `Visual guide and core principles explaining ${compTitle}.`;
          estimatedMinutes = 3;
          break;
        case 'WORKED_EXAMPLE':
          title = `Worked Example: Step-by-Step Breakdown`;
          description = `Walk through a fully solved model problem step-by-step.`;
          estimatedMinutes = 4;
          break;
        case 'GUIDED_PRACTICE':
          title = `Guided Practice with Hints`;
          description = `Interactive problem solving with hint assistance.`;
          estimatedMinutes = 5;
          break;
        case 'EASY_PRACTICE':
          title = `Foundation Practice Problems`;
          description = `Solve 3 foundation-level questions to establish confidence.`;
          estimatedMinutes = 5;
          break;
        case 'MEDIUM_PRACTICE':
        case 'PRACTICE_MEDIUM':
          title = `Proficiency Practice Problems`;
          description = `Standard difficulty problems testing core application.`;
          estimatedMinutes = 6;
          break;
        case 'PRACTICE_HARD':
          title = `Advanced Application Problems`;
          description = `Complex multi-step problems to consolidate mastery.`;
          estimatedMinutes = 7;
          break;
        case 'REFRESHER_SUMMARY':
          title = `Refresher Summary: Key Points`;
          description = `Quick reminder of core formulas and rules.`;
          estimatedMinutes = 2;
          break;
        case 'MASTERY_CHECK':
          title = `Mandatory Mastery Reassessment`;
          description = `Targeted assessment to generate verified mastery evidence.`;
          estimatedMinutes = 6;
          break;
        case 'DIAGNOSTIC_ASSESSMENT':
          title = `Diagnostic Baseline Assessment`;
          description = `Diagnostic check to measure baseline capability.`;
          estimatedMinutes = 10;
          break;
        case 'CHALLENGE_PROJECT':
        case 'ADVANCED_PROBLEM_SET':
          title = `Advanced Extension Challenge`;
          description = `Higher-order creative and analytical challenge problem.`;
          estimatedMinutes = 15;
          break;
        default:
          title = `Learning Activity: ${token}`;
          description = `Structured academic intervention step.`;
          estimatedMinutes = 5;
      }

      return {
        step_number: stepNumber,
        activity_type: token,
        title,
        description,
        estimated_minutes: estimatedMinutes,
        status: stepNumber === 1 ? 'IN_PROGRESS' : 'PENDING',
        completed: false
      };
    });
  }

  /**
   * Find suitable question bank items for a mastery check reassessment.
   */
  static async findMasteryCheckQuestions({ schoolId, competencyId, limit = 5 }) {
    const numericSchoolId = Number(schoolId);

    // Query questions directly mapped to this competency from question_bank_items
    return sql`
      SELECT qbi.*, qcm.weight AS competency_weight
      FROM public.question_bank_items qbi
      JOIN public.question_competency_mappings qcm ON qcm.question_id = qbi.id
      WHERE qbi.school_id = ${numericSchoolId}
        AND qcm.competency_id = ${competencyId}
        AND qbi.status = 'ACTIVE'
      ORDER BY 
        CASE qbi.difficulty 
          WHEN 'easy' THEN 1 
          WHEN 'medium' THEN 2 
          WHEN 'hard' THEN 3 
          ELSE 4 
        END ASC,
        qbi.created_at DESC
      LIMIT ${limit}
    `;
  }
}

export default RemediationContentService;
