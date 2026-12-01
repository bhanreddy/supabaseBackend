import sql from '../db.js';
import {resolveAssignedEntity} from './curriculum/schoolEntityScope.js';
import {writeAudit} from './curriculum/curriculumAuthoringService.js';

// Strict field whitelist for school overrides per entity type
const ALLOWED_OVERRIDE_FIELDS = {
  LESSON: new Set(['estimated_minutes', 'teacher_guidance', 'student_summary', 'is_optional', 'is_hidden', 'language', 'local_notes']),
  CHAPTER: new Set(['estimated_periods', 'difficulty_level', 'is_hidden', 'local_notes']),
  UNIT: new Set(['estimated_periods', 'is_hidden', 'local_notes']),
  ACTIVITY: new Set(['estimated_minutes', 'instructions', 'materials_required', 'is_hidden'])
};

/**
 * Service managing School-Specific Curriculum Overrides, Whitelist Validation,
 * Base Snapshot Recording, and School Custom Add-on Content.
 */
class CurriculumOverrideService {

  /**
   * List all active overrides for a school and academic year.
   */
  static async listOverrides({ schoolId, academicYearId, entityType }) {
    const numericSchoolId = Number(schoolId);

    return sql`
      SELECT 
        sco.*,
        u.email AS created_by_email
      FROM school_curriculum_overrides sco
      LEFT JOIN auth.users u ON u.id = sco.created_by
      WHERE sco.school_id = ${numericSchoolId}
        AND (${academicYearId ? sql`sco.academic_year_id = ${academicYearId}` : sql`true`})
        ${entityType ? sql`AND sco.entity_type = ${entityType}` : sql``}
      ORDER BY sco.updated_at DESC;
    `;
  }

  /**
   * Create or update a school-level override.
   */
  static async createOverride({ schoolId, academicYearId, entityType, entityId, overrideType = 'MODIFY', payload, reason, userId, expectedRevision }) {
    const numericSchoolId = Number(schoolId);
    const upperType = String(entityType).toUpperCase();

    // 1. Validate payload against field whitelist
    const allowed = ALLOWED_OVERRIDE_FIELDS[upperType];
    if (!allowed) {
      const err = new Error(`Unsupported override entity type: '${entityType}'`);
      err.statusCode = 400;
      throw err;
    }

    const sanitizedPayload = {};
    if(!payload||typeof payload!=='object'||Array.isArray(payload))throw Object.assign(new Error('Override payload must be an object'),{statusCode:422});
    if(!['MODIFY','HIDE','REORDER','REPLACE','EXTEND'].includes(overrideType))throw Object.assign(new Error('Invalid override type'),{statusCode:422});
    for (const [key, value] of Object.entries(payload || {})) {
      if(!allowed.has(key))throw Object.assign(new Error(`Override field is not permitted: ${key}`),{statusCode:422,code:'INVALID_OVERRIDE_FIELDS'});
      if((['is_optional','is_hidden'].includes(key)&&typeof value!=='boolean')||(['estimated_minutes','estimated_periods'].includes(key)&&(!Number.isSafeInteger(value)||value<=0||value>10000))||(!['is_optional','is_hidden','estimated_minutes','estimated_periods','materials_required'].includes(key)&&(typeof value!=='string'||value.length>20000))||(key==='materials_required'&&(!Array.isArray(value)||value.length>100||value.some(v=>typeof v!=='string'||v.length>2000))))throw Object.assign(new Error(`Invalid override value for ${key}`),{statusCode:422,code:'INVALID_OVERRIDE_FIELDS'});
      if (allowed.has(key)) {
        sanitizedPayload[key] = value;
      }
    }

    if (Object.keys(sanitizedPayload).length === 0 && overrideType !== 'HIDE') {
      const err = new Error(`No permitted override fields provided for ${upperType}. Allowed: ${Array.from(allowed).join(', ')}`);
      err.statusCode = 400;
      err.code = 'INVALID_OVERRIDE_FIELDS';
      throw err;
    }

    if (overrideType === 'HIDE') {
      sanitizedPayload.is_hidden = true;
    }

    return sql.begin(async tx=>{
    const resolved=await resolveAssignedEntity(tx,{schoolId:numericSchoolId,academicYearId,entityType:upperType,entityId});
    const baseVersionId=resolved.curriculum_version_id;
    const baseSnapshot=Object.fromEntries(Object.entries(resolved.snapshot).filter(([field])=>allowed.has(field)));
    const [existing]=await tx`SELECT revision FROM public.school_curriculum_overrides WHERE school_id=${numericSchoolId} AND academic_year_id=${academicYearId} AND entity_type=${upperType} AND entity_id=${entityId} FOR UPDATE`;
    if(existing&&expectedRevision===undefined)throw Object.assign(new Error('Refresh the override and supply expected_revision before updating'),{statusCode:428,code:'OVERRIDE_BASE_REQUIRED'});
    if(existing&&expectedRevision!==existing.revision)throw Object.assign(new Error('Override changed; refresh before saving'),{statusCode:409,code:'OVERRIDE_CONFLICT'});

    // 4. Upsert override
    const [override] = await tx`
      INSERT INTO school_curriculum_overrides (
        school_id, academic_year_id, base_curriculum_version_id, entity_type, entity_id, stable_master_id,
        override_type, override_payload, base_snapshot, status, reason, created_by, approved_by, approved_at
      ) VALUES (
        ${numericSchoolId}, ${academicYearId}, ${baseVersionId}, ${upperType}, ${entityId}, ${resolved.stable_id},
        ${overrideType}, ${tx.json(sanitizedPayload)}, ${tx.json(baseSnapshot)},
        'APPROVED', ${reason || null}, ${userId || null}, ${userId || null}, now()
      )
      ON CONFLICT (school_id, academic_year_id, entity_type, entity_id)
      DO UPDATE SET
        base_curriculum_version_id=EXCLUDED.base_curriculum_version_id,
        stable_master_id=EXCLUDED.stable_master_id,
        override_type = EXCLUDED.override_type,
        override_payload = EXCLUDED.override_payload,
        base_snapshot = EXCLUDED.base_snapshot,
        status = 'APPROVED',
        reason = EXCLUDED.reason,
        revision = school_curriculum_overrides.revision + 1,
        approved_at = now(),
        updated_at = now()
      RETURNING *;
    `;

    await writeAudit(tx,{userId,schoolId:numericSchoolId,action:'SCHOOL_CURRICULUM_OVERRIDE_SAVED',entityType:'OVERRIDE',entityId:override.id,afterState:{revision:override.revision,entity_id:entityId,base_version_id:baseVersionId},reason});
    return override;
    });
  }

  /**
   * Create school custom add-on content (local activity, custom worksheet, etc.).
   */
  static async createCustomContent({ schoolId, academicYearId, parentEntityType, parentEntityId, contentType, title, description, contentPayload = {}, sequence = 100, userId }) {
    const numericSchoolId = Number(schoolId);

    return sql.begin(async tx=>{
    await resolveAssignedEntity(tx,{schoolId:numericSchoolId,academicYearId,entityType:parentEntityType,entityId:parentEntityId});
    const [content] = await tx`
      INSERT INTO school_curriculum_content (
        school_id, academic_year_id, parent_entity_type, parent_entity_id,
        content_type, title, description, content_payload, sequence,
        status, created_by, approved_by
      ) VALUES (
        ${numericSchoolId}, ${academicYearId}, ${parentEntityType}, ${parentEntityId},
        ${contentType}, ${title}, ${description || null}, ${tx.json(contentPayload)}, ${sequence},
        'ACTIVE', ${userId || null}, ${userId || null}
      )
      RETURNING *;
    `;

    await writeAudit(tx,{userId,schoolId:numericSchoolId,action:'SCHOOL_CURRICULUM_CONTENT_CREATED',entityType:'CUSTOM_CONTENT',entityId:content.id,afterState:{parent_entity_id:parentEntityId},reason:'School add-on content'});
    return content;
    });
  }

  /**
   * List school custom content.
   */
  static async listCustomContent({ schoolId, academicYearId, parentEntityId }) {
    const numericSchoolId = Number(schoolId);

    return sql`
      SELECT * FROM school_curriculum_content
      WHERE school_id = ${numericSchoolId}
        AND (${academicYearId ? sql`academic_year_id = ${academicYearId}` : sql`true`})
        ${parentEntityId ? sql`AND parent_entity_id = ${parentEntityId}` : sql``}
        AND status = 'ACTIVE'
      ORDER BY sequence ASC;
    `;
  }
}

export default CurriculumOverrideService;
