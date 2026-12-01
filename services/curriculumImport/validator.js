import { ResearchPackageContractSchema, SUPPORTED_SCHEMA_VERSIONS } from './schema.js';

export const MAX_ENTITY_COUNT = 5000;
export const MAX_NESTING_DEPTH = 10;
export const MAX_ERROR_COUNT = 100;

export class ValidationError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = 'ValidationError';
    this.code = 'CURRICULUM_VALIDATION_ERROR';
    this.statusCode = 400;
    this.errors = errors;
  }
}

/**
 * Format structured, actionable validation error object
 */
export function formatError({ code, entityType, externalKey, fieldPath, explanation, guidance }) {
  return {
    code: code || 'VALIDATION_FAILED',
    entity_type: entityType || 'package',
    external_key: externalKey || null,
    field_path: fieldPath || null,
    explanation,
    guidance: guidance || 'Review the research package contract specification.'
  };
}

/**
 * Pure, in-memory package validator (No DB calls required).
 * Supports dependency injection for custom constraints and limits.
 */
export function validatePackage(packageData, options = {}) {
  const errors = [];
  const maxEntities = options.maxEntities || MAX_ENTITY_COUNT;
  const maxErrors = options.maxErrors || MAX_ERROR_COUNT;

  // 1. Basic Type & Null Guard
  if (!packageData || typeof packageData !== 'object' || Array.isArray(packageData)) {
    return {
      valid: false,
      errors: [formatError({
        code: 'INVALID_PACKAGE_FORMAT',
        explanation: 'Package data must be a valid JSON object.',
        guidance: 'Provide a valid JSON payload conforming to the research package contract.'
      })]
    };
  }

  const schoolId = options.schoolId ?? packageData.school_id;
  if (!Number.isSafeInteger(schoolId) || schoolId <= 0) {
    return { valid: false, errors: [formatError({code: 'TENANT_VIOLATION', fieldPath: 'school_id', explanation: 'A positive integer school ID is required.'})] };
  }

  // 2. Strict Tenant Guard at Root Level
  if (packageData.school_id !== undefined && packageData.school_id !== schoolId) {
    errors.push(formatError({
      code: 'TENANT_VIOLATION',
      entityType: 'package',
      fieldPath: 'school_id',
      explanation: `Package declared school_id ${packageData.school_id} conflicts with the authoritative tenant (school_id === ${schoolId}).`,
      guidance: `Set school_id to numeric ${schoolId}. Cross-tenant imports are strictly rejected.`
    }));
  }

  // 3. Schema Version Guard
  if (packageData.schema_version && !SUPPORTED_SCHEMA_VERSIONS.includes(packageData.schema_version)) {
    errors.push(formatError({
      code: 'UNSUPPORTED_SCHEMA_VERSION',
      entityType: 'package',
      fieldPath: 'schema_version',
      explanation: `Schema version '${packageData.schema_version}' is not supported. Supported versions: ${SUPPORTED_SCHEMA_VERSIONS.join(', ')}.`,
      guidance: `Upgrade or migrate the package to contract schema version ${SUPPORTED_SCHEMA_VERSIONS[0]}.`
    }));
  }

  // 4. Zod Structural Validation
  const zodResult = ResearchPackageContractSchema.safeParse(packageData);
  if (!zodResult.success) {
    for (const issue of zodResult.error.issues) {
      if (errors.length >= maxErrors) break;
      const path = issue.path.join('.');
      
      // Determine entity type and external key from path if possible
      let entityType = 'package';
      let externalKey = null;
      if (issue.path[0] === 'entities' && issue.path[1]) {
        entityType = String(issue.path[1]).replace(/s$/, '');
        const index = issue.path[2];
        if (typeof index === 'number' && packageData.entities?.[issue.path[1]]?.[index]) {
          externalKey = packageData.entities[issue.path[1]][index].external_key || null;
        }
      }

      const isTenantIssue = path.endsWith('school_id');
      errors.push(formatError({
        code: isTenantIssue ? 'TENANT_VIOLATION' : 'SCHEMA_VALIDATION_ERROR',
        entityType,
        externalKey,
        fieldPath: path,
        explanation: isTenantIssue 
          ? `${path} must equal numeric ${schoolId}.` 
          : `${path}: ${issue.message}`,
        guidance: isTenantIssue
          ? `Ensure all entities specify school_id ${schoolId} or omit it to inherit tenant scope.`
          : `Correct field at path '${path}' to match expected type and format.`
      }));
    }
  }

  // If initial schema checks already failed excessively, return early
  if (errors.length >= maxErrors) {
    return { valid: false, errors };
  }

  const pkg = zodResult.success ? zodResult.data : packageData;
  const entities = pkg.entities || {};

  // 5. Total Entity Count Limit
  const totalCount =
    (entities.nodes?.length || 0) +
    (entities.competencies?.length || 0) +
    (entities.learning_outcomes?.length || 0) +
    (entities.lesson_plans?.length || 0) +
    (entities.assessments?.length || 0) +
    (entities.resources?.length || 0);

  if (totalCount > maxEntities) {
    errors.push(formatError({
      code: 'ENTITY_LIMIT_EXCEEDED',
      explanation: `Package contains ${totalCount} entities, exceeding maximum permitted of ${maxEntities}.`,
      guidance: `Split curriculum into smaller modular packages or contact administrator.`
    }));
    return { valid: false, errors };
  }

  // 6. Deep Tenant Scan Across All Collections
  const checkTenantInList = (list = [], typeName) => {
    list.forEach((item, idx) => {
      if (item && item.school_id !== undefined && item.school_id !== schoolId) {
        errors.push(formatError({
          code: 'TENANT_VIOLATION',
          entityType: typeName,
          externalKey: item.external_key || null,
          fieldPath: `entities.${typeName}s[${idx}].school_id`,
          explanation: `${typeName} '${item.external_key || idx}' declares school_id ${item.school_id}, violating mandatory tenant isolation.`,
          guidance: `All entities must belong exclusively to school ${schoolId}.`
        }));
      }
    });
  };

  checkTenantInList(entities.nodes, 'node');
  checkTenantInList(entities.competencies, 'competency');
  checkTenantInList(entities.learning_outcomes, 'learning_outcome');
  checkTenantInList(entities.lesson_plans, 'lesson_plan');
  checkTenantInList(entities.assessments, 'assessment');
  checkTenantInList(entities.resources, 'resource');

  // 7. Duplicate External Key Detection Per Collection
  const checkUniqueKeys = (list = [], typeName) => {
    const seen = new Map();
    list.forEach((item, idx) => {
      const key = item.external_key;
      if (!key) return;
      if (seen.has(key)) {
        errors.push(formatError({
          code: 'DUPLICATE_EXTERNAL_KEY',
          entityType: typeName,
          externalKey: key,
          fieldPath: `entities.${typeName}s[${idx}].external_key`,
          explanation: `Duplicate external_key '${key}' found in ${typeName}s (first at index ${seen.get(key)}, again at index ${idx}).`,
          guidance: `Ensure every ${typeName} has a globally unique external_key within the package.`
        }));
      } else {
        seen.set(key, idx);
      }
    });
    return seen;
  };

  const nodeKeyMap = checkUniqueKeys(entities.nodes, 'node');
  const compKeyMap = checkUniqueKeys(entities.competencies, 'competency');
  const outcomeKeyMap = checkUniqueKeys(entities.learning_outcomes, 'learning_outcome');
  const lpKeyMap = checkUniqueKeys(entities.lesson_plans, 'lesson_plan');
  const assessKeyMap = checkUniqueKeys(entities.assessments, 'assessment');
  const resKeyMap = checkUniqueKeys(entities.resources, 'resource');

  // 8. Hierarchy Validation (Units -> Chapters -> Lessons)
  const nodes = entities.nodes || [];
  const nodeByType = new Map(); // key -> type
  const nodeChildren = new Map(); // key -> [child_keys]
  const nodeParents = new Map(); // key -> parent_key

  nodes.forEach((n) => {
    if (n.external_key) {
      nodeByType.set(n.external_key, n.type);
      nodeChildren.set(n.external_key, []);
      if (n.parent_key) {
        nodeParents.set(n.external_key, n.parent_key);
      }
    }
  });

  nodes.forEach((n, idx) => {
    const key = n.external_key;
    const parentKey = n.parent_key;

    // Unit must not have a parent
    if (n.type === 'unit') {
      if (parentKey) {
        errors.push(formatError({
          code: 'INVALID_HIERARCHY_TRANSITION',
          entityType: 'node',
          externalKey: key,
          fieldPath: `entities.nodes[${idx}].parent_key`,
          explanation: `Unit node '${key}' cannot have a parent_key ('${parentKey}'). Units must be top-level.`,
          guidance: 'Set parent_key to null for units.'
        }));
      }
    }

    // Chapter parent must be a unit
    if (n.type === 'chapter') {
      if (!parentKey) {
        errors.push(formatError({
          code: 'MISSING_PARENT_REFERENCE',
          entityType: 'node',
          externalKey: key,
          fieldPath: `entities.nodes[${idx}].parent_key`,
          explanation: `Chapter node '${key}' requires a parent_key pointing to a unit.`,
          guidance: 'Specify the external_key of the owning unit in parent_key.'
        }));
      } else if (!nodeByType.has(parentKey)) {
        errors.push(formatError({
          code: 'MISSING_PARENT_REFERENCE',
          entityType: 'node',
          externalKey: key,
          fieldPath: `entities.nodes[${idx}].parent_key`,
          explanation: `Chapter '${key}' references non-existent parent_key '${parentKey}'.`,
          guidance: `Verify the parent unit exists in nodes array with external_key '${parentKey}'.`
        }));
      } else if (nodeByType.get(parentKey) !== 'unit') {
        errors.push(formatError({
          code: 'INVALID_HIERARCHY_TRANSITION',
          entityType: 'node',
          externalKey: key,
          fieldPath: `entities.nodes[${idx}].parent_key`,
          explanation: `Chapter '${key}' has parent '${parentKey}' of type '${nodeByType.get(parentKey)}'. Expected parent type 'unit'.`,
          guidance: 'Chapters must belong directly to units.'
        }));
      } else {
        nodeChildren.get(parentKey)?.push(key);
      }
    }

    // Lesson parent must be a chapter
    if (n.type === 'lesson') {
      if (!parentKey) {
        errors.push(formatError({
          code: 'MISSING_PARENT_REFERENCE',
          entityType: 'node',
          externalKey: key,
          fieldPath: `entities.nodes[${idx}].parent_key`,
          explanation: `Lesson node '${key}' requires a parent_key pointing to a chapter.`,
          guidance: 'Specify the external_key of the owning chapter in parent_key.'
        }));
      } else if (!nodeByType.has(parentKey)) {
        errors.push(formatError({
          code: 'MISSING_PARENT_REFERENCE',
          entityType: 'node',
          externalKey: key,
          fieldPath: `entities.nodes[${idx}].parent_key`,
          explanation: `Lesson '${key}' references non-existent parent_key '${parentKey}'.`,
          guidance: `Verify the parent chapter exists in nodes array with external_key '${parentKey}'.`
        }));
      } else if (nodeByType.get(parentKey) !== 'chapter') {
        errors.push(formatError({
          code: 'INVALID_HIERARCHY_TRANSITION',
          entityType: 'node',
          externalKey: key,
          fieldPath: `entities.nodes[${idx}].parent_key`,
          explanation: `Lesson '${key}' has parent '${parentKey}' of type '${nodeByType.get(parentKey)}'. Expected parent type 'chapter'.`,
          guidance: 'Lessons must belong directly to chapters.'
        }));
      } else {
        nodeChildren.get(parentKey)?.push(key);
      }
    }
  });

  // Cycle detection in node hierarchy
  const visited = new Set();
  const recursionStack = new Set();

  function detectCycle(currentKey, path = []) {
    visited.add(currentKey);
    recursionStack.add(currentKey);
    path.push(currentKey);

    const children = nodeChildren.get(currentKey) || [];
    for (const childKey of children) {
      if (!visited.has(childKey)) {
        if (detectCycle(childKey, [...path])) return true;
      } else if (recursionStack.has(childKey)) {
        errors.push(formatError({
          code: 'CYCLIC_HIERARCHY_DETECTED',
          entityType: 'node',
          externalKey: childKey,
          fieldPath: 'entities.nodes',
          explanation: `Cyclic hierarchy detected: ${path.join(' -> ')} -> ${childKey}.`,
          guidance: 'Ensure nodes form a strict directed acyclic tree.'
        }));
        return true;
      }
    }

    recursionStack.delete(currentKey);
    return false;
  }

  for (const [key, type] of nodeByType.entries()) {
    if (type === 'unit' && !visited.has(key)) {
      detectCycle(key);
    }
  }

  // Check for orphan cycles where no node is a unit
  for (const key of nodeByType.keys()) {
    if (!visited.has(key)) {
      detectCycle(key);
    }
  }

  // 9. Referential Integrity Across Connected Entities
  // Learning outcomes -> node_key must exist, competency_key must exist if provided
  (entities.learning_outcomes || []).forEach((lo, idx) => {
    if (lo.node_key && !nodeByType.has(lo.node_key)) {
      errors.push(formatError({
        code: 'BROKEN_REFERENCE',
        entityType: 'learning_outcome',
        externalKey: lo.external_key,
        fieldPath: `entities.learning_outcomes[${idx}].node_key`,
        explanation: `Learning outcome '${lo.external_key}' references non-existent node_key '${lo.node_key}'.`,
        guidance: `Ensure node with external_key '${lo.node_key}' exists in nodes array.`
      }));
    }
    if (lo.competency_key && !compKeyMap.has(lo.competency_key)) {
      errors.push(formatError({
        code: 'BROKEN_REFERENCE',
        entityType: 'learning_outcome',
        externalKey: lo.external_key,
        fieldPath: `entities.learning_outcomes[${idx}].competency_key`,
        explanation: `Learning outcome '${lo.external_key}' references non-existent competency_key '${lo.competency_key}'.`,
        guidance: `Ensure competency with external_key '${lo.competency_key}' exists in competencies array.`
      }));
    }
  });

  // Lesson plans -> lesson_key must point to a node with type = 'lesson', outcome_keys must exist
  (entities.lesson_plans || []).forEach((lp, idx) => {
    if (lp.lesson_key) {
      if (!nodeByType.has(lp.lesson_key)) {
        errors.push(formatError({
          code: 'BROKEN_REFERENCE',
          entityType: 'lesson_plan',
          externalKey: lp.external_key,
          fieldPath: `entities.lesson_plans[${idx}].lesson_key`,
          explanation: `Lesson plan '${lp.external_key}' references non-existent lesson_key '${lp.lesson_key}'.`,
          guidance: `Ensure node with external_key '${lp.lesson_key}' exists.`
        }));
      } else if (nodeByType.get(lp.lesson_key) !== 'lesson') {
        errors.push(formatError({
          code: 'INVALID_ENTITY_TARGET',
          entityType: 'lesson_plan',
          externalKey: lp.external_key,
          fieldPath: `entities.lesson_plans[${idx}].lesson_key`,
          explanation: `Lesson plan '${lp.external_key}' references node '${lp.lesson_key}' which is of type '${nodeByType.get(lp.lesson_key)}', not 'lesson'.`,
          guidance: 'Lesson plans can only be attached to lesson nodes.'
        }));
      }
    }

    (lp.outcome_keys || []).forEach((ok, oIdx) => {
      if (!outcomeKeyMap.has(ok)) {
        errors.push(formatError({
          code: 'BROKEN_REFERENCE',
          entityType: 'lesson_plan',
          externalKey: lp.external_key,
          fieldPath: `entities.lesson_plans[${idx}].outcome_keys[${oIdx}]`,
          explanation: `Lesson plan '${lp.external_key}' references non-existent learning outcome '${ok}'.`,
          guidance: `Ensure learning outcome '${ok}' exists in learning_outcomes array.`
        }));
      }
    });
  });

  // Assessments -> node_key must exist, outcome_keys must exist, question outcome_keys must exist
  (entities.assessments || []).forEach((a, idx) => {
    if (a.node_key && !nodeByType.has(a.node_key)) {
      errors.push(formatError({
        code: 'BROKEN_REFERENCE',
        entityType: 'assessment',
        externalKey: a.external_key,
        fieldPath: `entities.assessments[${idx}].node_key`,
        explanation: `Assessment '${a.external_key}' references non-existent node_key '${a.node_key}'.`,
        guidance: `Ensure node with external_key '${a.node_key}' exists in nodes array.`
      }));
    }

    (a.outcome_keys || []).forEach((ok, oIdx) => {
      if (!outcomeKeyMap.has(ok)) {
        errors.push(formatError({
          code: 'BROKEN_REFERENCE',
          entityType: 'assessment',
          externalKey: a.external_key,
          fieldPath: `entities.assessments[${idx}].outcome_keys[${oIdx}]`,
          explanation: `Assessment '${a.external_key}' references non-existent outcome '${ok}'.`,
          guidance: `Ensure learning outcome '${ok}' exists in learning_outcomes array.`
        }));
      }
    });

    (a.questions || []).forEach((q, qIdx) => {
      (q.outcome_keys || []).forEach((qOk, qoIdx) => {
        if (!outcomeKeyMap.has(qOk)) {
          errors.push(formatError({
            code: 'BROKEN_REFERENCE',
            entityType: 'assessment',
            externalKey: a.external_key,
            fieldPath: `entities.assessments[${idx}].questions[${qIdx}].outcome_keys[${qoIdx}]`,
            explanation: `Assessment question in '${a.external_key}' references non-existent outcome '${qOk}'.`,
            guidance: `Ensure learning outcome '${qOk}' exists in learning_outcomes array.`
          }));
        }
      });
    });
  });

  // Resources -> attachments must reference existing entities
  (entities.resources || []).forEach((r, idx) => {
    (r.attachments || []).forEach((att, attIdx) => {
      const eType = att.entity_type;
      const eKey = att.entity_key;
      let exists = false;
      if (eType === 'curriculum') exists = true; // Attached to the package curriculum
      else if (['unit', 'chapter', 'lesson', 'node'].includes(eType)) exists = nodeByType.has(eKey);
      else if (eType === 'outcome') exists = outcomeKeyMap.has(eKey);
      else if (eType === 'lesson_plan') exists = lpKeyMap.has(eKey);
      else if (eType === 'assessment') exists = assessKeyMap.has(eKey);

      if (!exists) {
        errors.push(formatError({
          code: 'BROKEN_ATTACHMENT_REFERENCE',
          entityType: 'resource',
          externalKey: r.external_key,
          fieldPath: `entities.resources[${idx}].attachments[${attIdx}].entity_key`,
          explanation: `Resource '${r.external_key}' attachment targets non-existent ${eType} with key '${eKey}'.`,
          guidance: `Ensure the target ${eType} '${eKey}' exists in the package.`
        }));
      }
    });
  });

  return {
    valid: errors.length === 0,
    errors
  };
}
