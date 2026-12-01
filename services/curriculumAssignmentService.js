import sql from '../db.js';

/**
 * Service managing School Curriculum Assignments, Deployment Policies, and Non-Destructive Rollbacks.
 */
class CurriculumAssignmentService {

  /**
   * Get active curriculum assignment for a given school and academic year.
   */
  static async getSchoolAssignment({ schoolId, academicYearId }) {
    const numericSchoolId = Number(schoolId);

    const [assignment] = await sql`
      SELECT 
        sca.*,
        cp.code AS product_code,
        cp.name AS product_name,
        cp.board_or_framework,
        cv.version_label,
        cv.status AS version_status,
        cv.checksum AS version_checksum,
        cv.published_at AS version_published_at,
        (
          SELECT jsonb_agg(jsonb_build_object(
            'id', av.id,
            'version_label', av.version_label,
            'major', av.major,
            'minor', av.minor,
            'patch', av.patch,
            'published_at', av.published_at
          ) ORDER BY av.major DESC, av.minor DESC, av.patch DESC)
          FROM curriculum_versions av
          WHERE av.curriculum_product_id = sca.curriculum_product_id
            AND av.status = 'PUBLISHED'
        ) AS available_published_versions
      FROM school_curriculum_assignments sca
      JOIN curriculum_products cp ON cp.id = sca.curriculum_product_id
      JOIN curriculum_versions cv ON cv.id = sca.curriculum_version_id
      WHERE sca.school_id = ${numericSchoolId}
        AND (${academicYearId ? sql`sca.academic_year_id = ${academicYearId}` : sql`sca.status = 'ACTIVE'`})
      ORDER BY sca.assigned_at DESC
      LIMIT 1;
    `;

    return assignment || null;
  }

  /**
   * Assign or update curriculum version for a school.
   */
  static async assignCurriculum({ schoolId, academicYearId, productId, versionId, policy = 'MANUAL', assignedBy, reason = 'Initial deployment' }) {
    const numericSchoolId = Number(schoolId);
    if (!Number.isSafeInteger(numericSchoolId) || numericSchoolId <= 0) throw Object.assign(new Error('Authenticated school required'),{statusCode:403,code:'TENANT_VIOLATION'});
    if (!['MANUAL','PATCH_AUTO','MANAGED'].includes(policy)) throw Object.assign(new Error('Invalid deployment policy'),{statusCode:422});
    return sql.begin(async tx=>{
      const [year]=await tx`SELECT id FROM public.academic_years WHERE id=${academicYearId} AND school_id=${numericSchoolId} AND deleted_at IS NULL FOR UPDATE`;
      if(!year)throw Object.assign(new Error('Academic year belongs to another school or is unavailable'),{statusCode:404,code:'ACADEMIC_YEAR_NOT_FOUND'});
      const [version]=await tx`SELECT id,status,release_policy FROM public.curriculum_versions WHERE id=${versionId} AND curriculum_product_id=${productId} FOR SHARE`;
      if(!version||version.status!=='PUBLISHED')throw Object.assign(new Error('Assign a published version of this product'),{statusCode:409,code:'VERSION_NOT_PUBLISHED'});
      if(version.release_policy==='PINNED'){
        const [release]=await tx`SELECT curriculum_version_id FROM public.curriculum_release_manifests WHERE curriculum_version_id=${versionId}`;
        if(!release)throw Object.assign(new Error('Published release has no sealed manifest'),{statusCode:409,code:'RELEASE_NOT_ASSIGNABLE'});
        if(policy!=='MANUAL')throw Object.assign(new Error('Pinned books require explicit upgrade previews and manual deployment'),{statusCode:409,code:'UPGRADE_PREVIEW_REQUIRED'});
      }
      const [existing]=await tx`SELECT * FROM public.school_curriculum_assignments WHERE school_id=${numericSchoolId} AND academic_year_id=${academicYearId} AND curriculum_product_id=${productId} FOR UPDATE`;
      if(existing?.status==='ACTIVE'){
        if(existing.curriculum_version_id===versionId&&existing.auto_upgrade_policy===policy)return existing;
        throw Object.assign(new Error('Use the canonical assignment preview and upgrade API to change an active deployment'),{statusCode:409,code:'UPGRADE_PREVIEW_REQUIRED'});
      }
      const [assignment]=await tx`INSERT INTO public.school_curriculum_assignments(school_id,academic_year_id,curriculum_product_id,curriculum_version_id,status,auto_upgrade_policy,assigned_by)
        VALUES(${numericSchoolId},${academicYearId},${productId},${versionId},'ACTIVE',${policy},${assignedBy||null})
        ON CONFLICT(school_id,academic_year_id,curriculum_product_id) DO UPDATE SET curriculum_version_id=EXCLUDED.curriculum_version_id,auto_upgrade_policy=EXCLUDED.auto_upgrade_policy,status='ACTIVE',revision=school_curriculum_assignments.revision+1,assigned_by=EXCLUDED.assigned_by,updated_at=now() RETURNING *`;
      await tx`INSERT INTO public.curriculum_assignment_history(school_id,academic_year_id,assignment_id,from_version_id,to_version_id,action,reason,performed_by)
        VALUES(${numericSchoolId},${academicYearId},${assignment.id},${existing?.curriculum_version_id||null},${versionId},'ASSIGN',${reason||'Initial deployment'},${assignedBy||null})`;
      return assignment;
    });
  }

  /**
   * Non-destructive rollback: Reverts active assignment pointer to a prior version.
   * Historical teaching progress records remain permanently tied to the version under which they were recorded.
   */
  static async rollbackAssignment({ schoolId, academicYearId, targetVersionId, reason, performedBy }) {
    const numericSchoolId = Number(schoolId);
    if (!Number.isSafeInteger(numericSchoolId)||numericSchoolId<=0)throw Object.assign(new Error('Authenticated school required'),{statusCode:403});
    return sql.begin(async tx=>{
      const [year]=await tx`SELECT id FROM public.academic_years WHERE id=${academicYearId} AND school_id=${numericSchoolId} AND deleted_at IS NULL FOR UPDATE`;
      if(!year)throw Object.assign(new Error('Academic year does not belong to this school'),{statusCode:404});
      const [target]=await tx`SELECT id,curriculum_product_id,version_label,status,release_policy FROM public.curriculum_versions WHERE id=${targetVersionId} FOR SHARE`;
      if(!target||!['PUBLISHED','SUPERSEDED'].includes(target.status))throw Object.assign(new Error('Rollback target must be a published release'),{statusCode:409});
      const [current]=await tx`SELECT * FROM public.school_curriculum_assignments WHERE school_id=${numericSchoolId} AND academic_year_id=${academicYearId} AND curriculum_product_id=${target.curriculum_product_id} AND status='ACTIVE' FOR UPDATE`;
      if(!current)throw Object.assign(new Error('No active assignment for this product and school year'),{statusCode:404});
      const [source]=await tx`SELECT release_policy FROM public.curriculum_versions WHERE id=${current.curriculum_version_id}`;
      if(source?.release_policy==='PINNED'||target.release_policy==='PINNED')throw Object.assign(new Error('Use the canonical preview and upgrade API so overrides are reconciled before moving a pinned release'),{statusCode:409,code:'UPGRADE_PREVIEW_REQUIRED'});
      if(current.curriculum_version_id===targetVersionId)return {assignment:current,previous_version_id:current.curriculum_version_id,active_version_label:target.version_label};
      const [updated]=await tx`UPDATE public.school_curriculum_assignments SET curriculum_version_id=${targetVersionId},revision=revision+1,updated_at=now() WHERE id=${current.id} RETURNING *`;
      await tx`INSERT INTO public.curriculum_assignment_history(school_id,academic_year_id,assignment_id,from_version_id,to_version_id,action,reason,performed_by)
        VALUES(${numericSchoolId},${academicYearId},${current.id},${current.curriculum_version_id},${targetVersionId},'ROLLBACK',${reason||'Rollback to earlier release'},${performedBy||null})`;
      return {assignment:updated,previous_version_id:current.curriculum_version_id,active_version_label:target.version_label};
    });
  }

  /**
   * Get assignment history log for school.
   */
  static async getAssignmentHistory({ schoolId, academicYearId }) {
    const numericSchoolId = Number(schoolId);
    return sql`
      SELECT 
        cah.*,
        v_from.version_label AS from_version_label,
        v_to.version_label AS to_version_label,
        u.email AS performed_by_email
      FROM curriculum_assignment_history cah
      LEFT JOIN curriculum_versions v_from ON v_from.id = cah.from_version_id
      JOIN curriculum_versions v_to ON v_to.id = cah.to_version_id
      LEFT JOIN auth.users u ON u.id = cah.performed_by
      WHERE cah.school_id = ${numericSchoolId}
        ${academicYearId ? sql`AND cah.academic_year_id = ${academicYearId}` : sql``}
      ORDER BY cah.performed_at DESC;
    `;
  }
}

export default CurriculumAssignmentService;
