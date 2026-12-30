import sql from '../../db.js';
import MasteryThresholdService from './masteryThresholdService.js';
import PrerequisiteGraphService from './prerequisiteGraphService.js';
import REMEDIATION_RULES from '../../config/remediationRules.js';

/**
 * Root Gap Detection Service (REM-007)
 * Recursively resolves prerequisite chains to identify the true root knowledge gap
 * rather than superficially remediating downstream symptoms.
 */
class RootGapDetectionService {
  /**
   * Find blocking prerequisites and resolve the root knowledge gap.
   * 
   * @param {Object} params
   * @param {number} params.schoolId
   * @param {string} params.studentId
   * @param {string} params.targetCompetencyId
   * @param {Map<string, Object>} [params.studentMasteryMap] Optional in-memory map of competency_id -> mastery object
   */
  static async findRootKnowledgeGap({
    schoolId,
    studentId,
    targetCompetencyId,
    studentMasteryMap = null, db = sql
  }) {
    const numericSchoolId = Number(schoolId);

    // 1. Fetch prerequisite tree for the target competency
    const tree = await PrerequisiteGraphService.getPrerequisiteTree({
      schoolId: numericSchoolId,
      competencyId: targetCompetencyId,
      db, maxDepth: REMEDIATION_RULES.maxPrerequisiteTraversalDepth
    });

    if (!tree || tree.length === 0) {
      return {
        has_blocking_prerequisites: false,
        blocking_prerequisites: [],
        root_gap: null,
        unknown_prerequisites: [], all_prerequisite_gaps: []
      };
    }

    // 2. Resolve student mastery map if not supplied
    const masteryLookup = studentMasteryMap || await this.loadStudentMasteryMap({
      schoolId: numericSchoolId,
      studentId, db
    });

    // 3. Traverse tree and identify all gaps
    const allGaps = [];
    const directBlockers = [];
    const unknown = [];

    const inspectNode = (node, isDirect = false) => {
      const studentProfile = masteryLookup.get(node.competency_id) || masteryLookup.get(node.code) || null;
      const profile = MasteryThresholdService.normalizeInput({
        ...studentProfile, student_id: studentId, school_id: numericSchoolId, competency_id: node.competency_id
      }, { confidenceInPercent: !studentMasteryMap });
      const check = MasteryThresholdService.checkEvidenceSufficiency(profile);
      const currentMastery = profile.mastery_score;
      const confidence = profile.confidence_score;
      const requiredMastery = Number(node.required_mastery_score ?? REMEDIATION_RULES.prerequisiteBlockingThreshold);
      const isGap = check.sufficient && currentMastery < requiredMastery;
      const isBlocking = isGap && node.dependency_type === 'HARD';
      if (!check.sufficient && node.dependency_type === 'HARD') {
        unknown.push({ competency_id: node.competency_id, name: node.name, reason: check.reason,
          evidence_count: profile.evidence_count, confidence_score: confidence, mastery_score: currentMastery });
      }

      const gapRecord = {
        competency_id: node.competency_id,
        code: node.code,
        name: node.name,
        category: node.category,
        current_mastery: currentMastery,
        required_mastery: requiredMastery,
        mastery_deficit: !check.sufficient ? null : Math.max(0, Math.round((requiredMastery - currentMastery) * 100) / 100),
        depth: node.depth,
        dependency_type: node.dependency_type,
        dependency_weight: Number(node.dependency_weight || 1.0),
        priority: node.priority,
        confidence_score: confidence,
        evidence_count: profile.evidence_count,
        is_direct: isDirect,
        is_blocking: isBlocking,
        child_blockers_count: 0
      };

      if (isBlocking && isDirect) {
        directBlockers.push(gapRecord);
      }

      // Recursively inspect children prerequisites
      let subBlockersCount = 0;
      if (node.prerequisites && node.prerequisites.length > 0) {
        for (const child of node.prerequisites) {
          const childGap = inspectNode(child, false);
          if (childGap && childGap.is_blocking) {
            subBlockersCount++;
          }
        }
      }

      gapRecord.child_blockers_count = subBlockersCount;

      if (isGap) {
        // Calculate deterministic priority score (Section 13)
        // priority_score = mastery_deficit * dependency_weight * confidence_factor * depth_factor
        // Deeper gaps receive a depth boost because foundational math/concepts must be cured first.
        const depthFactor = 1.0 + (node.depth * 0.25);
        const confidenceFactor = Math.max(0.5, Math.min(1.0, confidence));
        const priorityScore = Math.round(
          (gapRecord.mastery_deficit * gapRecord.dependency_weight * confidenceFactor * depthFactor) * 100
        ) / 100;

        gapRecord.priority_score = priorityScore;
        allGaps.push(gapRecord);
      }

      return gapRecord;
    };

    for (const direct of tree) {
      inspectNode(direct, true);
    }

    // Filter only blocking gaps (HARD dependencies)
    const blockingGaps = allGaps.filter(g => g.is_blocking);

    if (blockingGaps.length === 0) {
      return {
        has_blocking_prerequisites: false,
        blocking_prerequisites: [],
        root_gap: null,
        unknown_prerequisites: unknown, all_prerequisite_gaps: allGaps
      };
    }

    // Determine the true Root Gap:
    // A root gap is a foundational leaf in the gap tree (child_blockers_count === 0)
    // with the highest priority score.
    const foundationalGaps = blockingGaps.filter(g => g.child_blockers_count === 0);
    const candidatePool = foundationalGaps.length > 0 ? foundationalGaps : blockingGaps;

    // Sort candidates deterministically:
    // 1. Highest priority score
    // 2. Deepest depth
    // 3. Lowest current mastery
    candidatePool.sort((a, b) => {
      if (b.priority_score !== a.priority_score) return b.priority_score - a.priority_score;
      if (b.depth !== a.depth) return b.depth - a.depth;
      return a.current_mastery - b.current_mastery;
    });

    const rootGap = candidatePool[0];

    return {
      has_blocking_prerequisites: true,
      blocking_prerequisites: directBlockers,
      root_gap: rootGap,
      unknown_prerequisites: unknown, all_prerequisite_gaps: blockingGaps
    };
  }

  /**
   * Helper to load all student mastery records into an in-memory Map for O(1) lookups.
   */
  static async loadStudentMasteryMap({ schoolId, studentId, db = sql }) {
    const rows = await db`
      SELECT scm.*, c.code AS comp_code, c.name AS comp_name
      FROM public.student_competency_mastery scm
      LEFT JOIN public.competencies c ON c.id = scm.competency_uuid AND c.school_id = scm.school_id
      WHERE scm.school_id = ${Number(schoolId)}
        AND scm.student_id = ${studentId}
    `;

    const map = new Map();
    for (const r of rows) {
      if (r.competency_uuid) map.set(r.competency_uuid, r);
      if (r.competency_id) map.set(r.competency_id, r);
      if (r.comp_code) map.set(r.comp_code, r);
    }
    return map;
  }
}

export default RootGapDetectionService;
