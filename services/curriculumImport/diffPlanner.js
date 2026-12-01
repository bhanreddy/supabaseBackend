import crypto from 'node:crypto';
import { formatError } from './validator.js';

/**
 * Computes deterministic SHA-256 hash of any JavaScript object or value,
 * with keys sorted recursively and volatile execution metadata stripped.
 */
export function computeDeterministicHash(obj) {
  const normalize = (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(normalize);

    const sortedKeys = Object.keys(value).sort();
    const result = {};
    for (const key of sortedKeys) {
      // Exclude volatile fields
      if (['created_at', 'updated_at', 'deleted_at', 'run_id', 'id', 'school_id'].includes(key)) {
        continue;
      }
      result[key] = normalize(value[key]);
    }
    return result;
  };

  const normalized = normalize(obj);
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * Computes overall package checksum (ignoring volatile execution metadata)
 */
export function computePackageChecksum(pkg) {
  const payloadToHash = {
    schema_version: pkg.schema_version,
    package_key: pkg.package_key,
    package_version: pkg.package_version,
    school_id: pkg.school_id,
    curriculum: pkg.curriculum,
    entities: pkg.entities,
    provenance: pkg.provenance
  };
  return computeDeterministicHash(payloadToHash);
}

/**
 * DiffPlanner produces a complete dry-run execution plan without mutating the database.
 */
export class DiffPlanner {
  /**
   * @param {import('postgres').Sql} db
   */
  constructor(db) {
    this.db = db;
  }

  /**
   * Plan diff between incoming package and database state for the authoritative school
   */
  async planDiff(packageData, resolution) {
    const schoolId = resolution.schoolId;
    if (!Number.isSafeInteger(schoolId) || schoolId <= 0 || packageData.school_id !== schoolId) throw new Error('Authoritative school scope is required for diff planning');
    const conflicts = [];
    const entityDiffs = [];
    const counts = {
      creates: 0,
      updates: 0,
      unchanged: 0,
      conflicts: 0,
      retained: 0
    };

    const packageChecksum = computePackageChecksum(packageData);
    const existingCurriculum = resolution.curriculum;
    const existingVersion = resolution.releaseVersion;

    // 1. Guard Published Version Immutability
    if (existingVersion && existingVersion.status === 'published') {
      conflicts.push(formatError({
        code: 'PUBLISHED_CONTENT_PROTECTED',
        entityType: 'curriculum_release_version',
        externalKey: existingVersion.version_number,
        explanation: `Curriculum release version '${existingVersion.version_number}' is already published and immutable.`,
        guidance: 'Bump package_version and intended_release_version to a new draft version.'
      }));
    }

    // 2. Fetch existing mappings for this version if version exists
    let existingMappings = [];
    if (existingVersion?.id) {
      existingMappings = await this.db`
        SELECT external_key, entity_type, entity_id, content_hash, package_version
        FROM public.curriculum_import_entity_mappings
        WHERE school_id = ${schoolId}
          AND curriculum_version_id = ${existingVersion.id}
      `;
    }

    const mappingMap = new Map(); // `${type}:${external_key}` -> mapping
    existingMappings.forEach((m) => {
      mappingMap.set(`${m.entity_type}:${m.external_key}`, m);
    });

    // 3. Process entities by collection
    const processCollection = (list = [], typeName) => {
      for (const item of list) {
        const extKey = item.external_key;
        const currentHash = computeDeterministicHash(item);
        const mapKey = `${typeName}:${extKey}`;
        const mapping = mappingMap.get(mapKey);

        if (!mapping) {
          // Brand new entity in this version
          counts.creates++;
          entityDiffs.push({
            entity_type: typeName,
            external_key: extKey,
            action: 'create',
            content_hash: currentHash,
            explanation: `New ${typeName} '${extKey}' will be created.`
          });
        } else if (mapping.content_hash === currentHash) {
          // Identical content hash
          counts.unchanged++;
          entityDiffs.push({
            entity_type: typeName,
            external_key: extKey,
            action: 'unchanged',
            entity_id: mapping.entity_id,
            content_hash: currentHash,
            explanation: `${typeName} '${extKey}' is identical to previously imported record.`
          });
        } else {
          // Content has changed!
          // Check for immutable package drift: if same package_version declared different content
          if (mapping.package_version === packageData.package_version) {
            counts.conflicts++;
            const err = formatError({
              code: 'IMMUTABLE_PACKAGE_DRIFT',
              entityType: typeName,
              externalKey: extKey,
              explanation: `Content for ${typeName} '${extKey}' has changed under existing package_version '${packageData.package_version}'.`,
              guidance: 'Package versions are immutable once imported. Bump package_version in package JSON to introduce changes.'
            });
            conflicts.push(err);
            entityDiffs.push({
              entity_type: typeName,
              external_key: extKey,
              action: 'conflict',
              entity_id: mapping.entity_id,
              content_hash: currentHash,
              explanation: err.explanation
            });
          } else {
            // New package version updating a draft release
            counts.updates++;
            entityDiffs.push({
              entity_type: typeName,
              external_key: extKey,
              action: 'update',
              entity_id: mapping.entity_id,
              content_hash: currentHash,
              explanation: `${typeName} '${extKey}' has updated content for new package version '${packageData.package_version}'.`
            });
          }
        }
      }
    };

    const entities = packageData.entities || {};
    processCollection(entities.nodes, 'node');
    processCollection(entities.competencies, 'competency');
    processCollection(entities.learning_outcomes, 'outcome');
    processCollection(entities.lesson_plans, 'lesson_plan');
    processCollection(entities.assessments, 'assessment');
    processCollection(entities.resources, 'resource');

    // 4. Check for retained entities (entities in DB mapping not present in incoming package)
    const incomingKeys = new Set();
    const addKeys = (list = [], typeName) => list.forEach(i => incomingKeys.add(`${typeName}:${i.external_key}`));
    addKeys(entities.nodes, 'node');
    addKeys(entities.competencies, 'competency');
    addKeys(entities.learning_outcomes, 'outcome');
    addKeys(entities.lesson_plans, 'lesson_plan');
    addKeys(entities.assessments, 'assessment');
    addKeys(entities.resources, 'resource');

    for (const [mapKey, mapping] of mappingMap.entries()) {
      if (!incomingKeys.has(mapKey)) {
        counts.retained++;
        entityDiffs.push({
          entity_type: mapping.entity_type,
          external_key: mapping.external_key,
          action: 'retain',
          entity_id: mapping.entity_id,
          explanation: `Existing entity '${mapping.external_key}' is not in incoming package and will be retained.`
        });
      }
    }

    // 5. Compute Deterministic Plan Fingerprint
    // Sort all entityDiffs by type, external_key, action, content_hash
    const sortedTokens = entityDiffs
      .map(d => `${d.entity_type}:${d.external_key}:${d.action}:${d.content_hash || ''}`)
      .sort();
    const planFingerprint = crypto.createHash('sha256').update(JSON.stringify({schoolId,packageChecksum,curriculumId:existingCurriculum?.id||null,versionId:existingVersion?.id||null,versionStatus:existingVersion?.status||null,tokens:sortedTokens})).digest('hex');

    return {
      package_checksum: packageChecksum,
      target_school_id: schoolId,
      curriculum: {
        code: packageData.curriculum.code,
        name: packageData.curriculum.name,
        academic_year: resolution.academicYear?.code || packageData.curriculum.academic_year,
        class_name: resolution.class?.name || packageData.curriculum.grade,
        subject_name: resolution.subject?.name || packageData.curriculum.subject,
        status: existingCurriculum?.status || 'draft',
        exists: Boolean(existingCurriculum)
      },
      release_version: {
        version_number: packageData.curriculum.intended_release_version || '1.0.0',
        status: existingVersion?.status || 'draft',
        exists: Boolean(existingVersion)
      },
      counts,
      entity_diffs: entityDiffs,
      conflicts,
      plan_fingerprint: planFingerprint,
      valid_for_apply: conflicts.length === 0
    };
  }
}
