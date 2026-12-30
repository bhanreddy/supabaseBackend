import sql from '../../db.js';
import REMEDIATION_RULES from '../../config/remediationRules.js';

/**
 * Prerequisite Graph Service (REM-003, REM-004)
 * Manages competency dependencies, cycle prevention, and graph traversal.
 * Contains NO remediation content logic.
 */
class PrerequisiteGraphService {
  /**
   * Add a dependency relationship between competencies.
   * Prevents self-loops and circular dependencies.
   */
  static async addPrerequisite({
    schoolId,
    competencyId,
    prerequisiteCompetencyId,
    requiredMasteryScore = 60.00,
    dependencyWeight = 1.000,
    dependencyType = 'HARD',
    priority = 1,
    createdBy = null
  }) {
    const numericSchoolId = Number(schoolId);

    // 1. Guard against self-loop: A -> A
    if (competencyId === prerequisiteCompetencyId) {
      const err = new Error('Self-referencing prerequisite is not allowed (A -> A)');
      err.code = 'CIRCULAR_DEPENDENCY_DETECTED';
      err.statusCode = 400;
      throw err;
    }

    // 2. Validate tenant existence and ownership
    const [cTarget] = await sql`
      SELECT id, school_id, code, name FROM public.competencies
      WHERE id = ${competencyId} AND school_id = ${numericSchoolId} AND deleted_at IS NULL
    `;
    const [cPrereq] = await sql`
      SELECT id, school_id, code, name FROM public.competencies
      WHERE id = ${prerequisiteCompetencyId} AND school_id = ${numericSchoolId} AND deleted_at IS NULL
    `;

    if (!cTarget || !cPrereq) {
      const err = new Error('One or both competencies not found in this school tenant');
      err.code = 'COMPETENCY_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    // 3. Cycle Detection: Check if competencyId is reachable from prerequisiteCompetencyId
    const wouldFormCycle = await this.detectCycle({
      schoolId: numericSchoolId,
      competencyId,
      candidatePrereqId: prerequisiteCompetencyId
    });

    if (wouldFormCycle) {
      const err = new Error(`Circular prerequisite detected: adding this relationship would create a cycle involving ${cTarget.name} and ${cPrereq.name}`);
      err.code = 'CIRCULAR_DEPENDENCY_DETECTED';
      err.statusCode = 400;
      throw err;
    }

    // 4. Upsert into competency_prerequisites
    const [inserted] = await sql`
      INSERT INTO public.competency_prerequisites (
        school_id, competency_id, prerequisite_competency_id,
        required_mastery_score, dependency_weight, dependency_type,
        priority, is_active, created_by, updated_at
      ) VALUES (
        ${numericSchoolId}, ${competencyId}, ${prerequisiteCompetencyId},
        ${Number(requiredMasteryScore)}, ${Number(dependencyWeight)}, ${dependencyType},
        ${priority}, true, ${createdBy}, now()
      )
      ON CONFLICT (school_id, competency_id, prerequisite_competency_id) DO UPDATE SET
        required_mastery_score = EXCLUDED.required_mastery_score,
        dependency_weight = EXCLUDED.dependency_weight,
        dependency_type = EXCLUDED.dependency_type,
        priority = EXCLUDED.priority,
        is_active = true,
        updated_at = now()
      RETURNING *
    `;

    return inserted;
  }

  /**
   * Cycle Detection using BFS traversal.
   * If candidatePrereqId can reach competencyId through existing prerequisites,
   * then adding competencyId -> candidatePrereqId creates a cycle.
   */
  static async detectCycle({ schoolId, competencyId, candidatePrereqId }) {
    if (competencyId === candidatePrereqId) return true;

    const visited = new Set();
    const queue = [candidatePrereqId];

    while (queue.length > 0) {
      const current = queue.shift();
      if (visited.has(current)) continue;
      visited.add(current);

      if (current === competencyId) {
        return true; // Cycle detected!
      }

      // Fetch all prerequisites of `current`
      const prereqs = await sql`
        SELECT prerequisite_competency_id
        FROM public.competency_prerequisites
        WHERE school_id = ${schoolId}
          AND competency_id = ${current}
          AND is_active = true
      `;

      for (const row of prereqs) {
        if (!visited.has(row.prerequisite_competency_id)) {
          queue.push(row.prerequisite_competency_id);
        }
      }
    }

    return false;
  }

  /**
   * Get direct active prerequisites for a competency.
   */
  static async getDirectPrerequisites({ schoolId, competencyId, db = sql }) {
    return db`
      SELECT cp.*,
             c.code AS prerequisite_code,
             c.name AS prerequisite_name,
             c.category AS prerequisite_category
      FROM public.competency_prerequisites cp
      JOIN public.competencies c ON c.id = cp.prerequisite_competency_id AND c.school_id = cp.school_id
      WHERE cp.school_id = ${Number(schoolId)}
        AND cp.competency_id = ${competencyId}
        AND cp.is_active = true
        AND c.deleted_at IS NULL
      ORDER BY cp.priority ASC, cp.dependency_weight DESC, cp.prerequisite_competency_id
    `;
  }

  /**
   * Traverse prerequisite tree recursively up to maxPrerequisiteTraversalDepth.
   * Returns a hierarchical graph of dependencies.
   */
  static async getPrerequisiteTree({ schoolId, competencyId, maxDepth = REMEDIATION_RULES.maxPrerequisiteTraversalDepth, db = sql }) {
    const numericSchoolId = Number(schoolId);
    const visited = new Set();

    const buildTree = async (currentId, currentDepth) => {
      if (currentDepth > maxDepth || visited.has(currentId)) {
        return [];
      }

      visited.add(currentId);

      const directs = await this.getDirectPrerequisites({
        schoolId: numericSchoolId,
        competencyId: currentId, db
      });

      const children = [];
      for (const d of directs) {
        const subPrereqs = await buildTree(d.prerequisite_competency_id, currentDepth + 1);
        children.push({
          competency_id: d.prerequisite_competency_id,
          code: d.prerequisite_code,
          name: d.prerequisite_name,
          category: d.prerequisite_category,
          required_mastery_score: Number(d.required_mastery_score),
          dependency_weight: Number(d.dependency_weight),
          dependency_type: d.dependency_type,
          priority: d.priority,
          depth: currentDepth,
          prerequisites: subPrereqs
        });
      }

      return children;
    };

    return buildTree(competencyId, 1);
  }

  /**
   * Calculate longest dependency depth for a competency.
   */
  static async calculateDependencyDepth({ schoolId, competencyId }) {
    const tree = await this.getPrerequisiteTree({ schoolId, competencyId });
    if (!tree || tree.length === 0) return 0;

    const findMaxDepth = (nodes) => {
      let max = 0;
      for (const node of nodes) {
        const sub = node.prerequisites && node.prerequisites.length > 0 ? findMaxDepth(node.prerequisites) : 0;
        max = Math.max(max, 1 + sub);
      }
      return max;
    };

    return findMaxDepth(tree);
  }
}

export default PrerequisiteGraphService;
