import { validateBookLinks } from './pageLinks.js';
import crypto from 'node:crypto';
import { checksumOf, parseChapterFramework } from './chapterFrameworkSchema.js';
import { sealRelease } from './releaseManifestService.js';
import { verifyReleaseObjects } from './bookReleaseService.js';


function fail(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

async function resolveActor(sql, actorId) {
  if (!actorId) return { userId: null, internalUserId: null };
  const [user] = await sql`SELECT id FROM public.users WHERE id = ${actorId}`;
  const [internal] = await sql`SELECT id FROM public.internal_users WHERE id = ${actorId} AND status = 'ACTIVE'`;
  return {
    userId: user?.id || null,
    internalUserId: internal?.id || null,
  };
}

export async function resolvePlatformActor(sql, actorId) {
  if (!actorId) throw fail(403, 'PLATFORM_AUTHOR_REQUIRED', 'An active platform workforce user is required');
  const [internal] = await sql`SELECT id FROM public.internal_users WHERE id = ${actorId} AND status = 'ACTIVE'`;
  if (!internal) throw fail(403, 'PLATFORM_AUTHOR_REQUIRED', 'An active platform workforce user is required');
  return { userId: null, internalUserId: internal.id };
}

export async function writeAudit(tx, {
  internalUserId = null,
  userId = null,
  schoolId = null,
  action,
  entityType,
  entityId,
  beforeState = null,
  afterState = null,
  reason = null,
  requestId = null,
}) {
  await tx`
    INSERT INTO public.curriculum_audit_logs (
      actor_id, actor_type, actor_internal_user_id, school_id, action,
      entity_type, entity_id, before_state, after_state, reason, request_id
    ) VALUES (
      ${userId}, ${internalUserId?'SUPER_ADMIN':userId?'USER':'SYSTEM_JOB'}, ${internalUserId}, ${schoolId}, ${action},
      ${entityType}, ${entityId},
      ${beforeState ? tx.json(beforeState) : null},
      ${afterState ? tx.json(afterState) : null},
      ${reason}, ${requestId}
    )
  `;
}

async function assertAssignedReviewer(tx,versionId,actorId){
  const [assignment]=await tx`SELECT reviewer_internal_user_id FROM public.curriculum_review_assignments WHERE curriculum_version_id=${versionId}`;
  if(assignment&&assignment.reviewer_internal_user_id!==actorId)throw fail(403,'ASSIGNED_REVIEWER_REQUIRED','The assigned reviewer must record this decision');
}

export function createCurriculumAuthoringService(sql,{storeFactory}={}) {
  async function assertChapterInVersion(executor, chapterId, versionId) {
    const [row] = await executor`
      SELECT ch.id
      FROM public.curriculum_master_chapters ch
      JOIN public.curriculum_master_units u ON u.id = ch.unit_id
      JOIN public.curriculum_offerings o ON o.id = u.offering_id
      WHERE ch.id = ${chapterId}
        AND o.curriculum_version_id = ${versionId}
    `;
    if (!row) throw fail(404, 'CHAPTER_NOT_IN_VERSION', 'Chapter is not part of that curriculum version');
  }

  async function lockEditableVersion(tx, versionId) {
    const [version] = await tx`
      SELECT status, version_label FROM public.curriculum_versions
      WHERE id = ${versionId} FOR UPDATE
    `;
    if (!version) throw fail(404, 'VERSION_NOT_FOUND', 'Version not found');
    if (!['DRAFT', 'CHANGES_REQUESTED'].includes(version.status)) {
      throw fail(409, 'CURRICULUM_VERSION_IMMUTABLE', `Cannot modify version ${version.version_label}: its status is '${version.status}'`);
    }
  }

  return {
    async listProducts({ offset=0 }={}) {
      const start=Number(offset);
      if (!Number.isSafeInteger(start) || start<0 || start>10000) throw fail(400,'INVALID_PAGE','Invalid library page');
      const items=await sql`SELECT id,code,name,status FROM public.curriculum_products WHERE status<>'ARCHIVED' ORDER BY name,id LIMIT 51 OFFSET ${start}`;
      return { items:items.slice(0,50),next_offset:items.length>50 ? start+50 : null };
    },
    async listVersions(productId,{ offset=0 }={}) {
      const start=Number(offset);
      if (!Number.isSafeInteger(start) || start<0 || start>10000) throw fail(400,'INVALID_PAGE','Invalid library page');
      const items=await sql`SELECT id,version_label,status,release_policy FROM public.curriculum_versions WHERE curriculum_product_id=${productId}
        ORDER BY major DESC,minor DESC,patch DESC,id LIMIT 51 OFFSET ${start}`;
      return { items:items.slice(0,50),next_offset:items.length>50 ? start+50 : null };
    },
    async createProduct({
      code, name, description, board_or_framework, boardOrFramework,
      curriculum_type = 'STANDARD', curriculumType, default_language = 'en', defaultLanguage,
      supported_languages = ['en'], supportedLanguages, userId, user_id, actorId, requestId,
    }) {
      const cleanCode = String(code).trim().toUpperCase();
      const actor = await resolvePlatformActor(sql, actorId || userId || user_id);
      const [existing] = await sql`SELECT id FROM public.curriculum_products WHERE code = ${cleanCode}`;
      if (existing) throw fail(409, 'PRODUCT_CODE_EXISTS', `Curriculum product with code '${cleanCode}' already exists`);

      return sql.begin(async (tx) => {
        const [product] = await tx`
          INSERT INTO public.curriculum_products (
            code, name, description, board_or_framework, curriculum_type,
            default_language, supported_languages, status, created_by
          ) VALUES (
            ${cleanCode}, ${String(name).trim()}, ${description || null},
            ${board_or_framework || boardOrFramework || 'CBSE'},
            ${curriculum_type || curriculumType || 'STANDARD'},
            ${default_language || defaultLanguage || 'en'},
            ${supported_languages || supportedLanguages || ['en']},
            'ACTIVE', ${actor.userId}
          )
          RETURNING *
        `;
        await writeAudit(tx, {
          userId: actor.userId,
          internalUserId: actor.internalUserId,
          action: 'CURRICULUM_PRODUCT_CREATED',
          entityType: 'PRODUCT',
          entityId: product.id,
          afterState: { id: product.id, code: product.code },
          reason: 'Created new master curriculum product',
          requestId,
        });
        return product;
      });
    },

    async createVersion({
      productId, major: reqMajor, minor: reqMinor, patch: reqPatch,
      versionType = 'MINOR', releaseName, releaseNotes, basedOnVersionId, cloneFromVersionId,
      userId, user_id, actorId, requestId,
    }) {
      const actor = await resolvePlatformActor(sql, actorId || userId || user_id);
      return sql.begin(async (tx) => {
      const [product] = await tx`SELECT id FROM public.curriculum_products WHERE id = ${productId} FOR UPDATE`;
      if (!product) throw fail(404, 'PRODUCT_NOT_FOUND', 'Curriculum product not found');
      const parentVersionId = cloneFromVersionId || basedOnVersionId || null;
      let major = reqMajor;
      let minor = reqMinor;
      let patch = reqPatch;
      if (major === undefined || minor === undefined || patch === undefined) {
        const [latest] = await tx`
          SELECT major, minor, patch FROM public.curriculum_versions
          WHERE curriculum_product_id = ${productId}
          ORDER BY major DESC, minor DESC, patch DESC
          LIMIT 1
        `;
        if (latest) {
          if (versionType === 'MAJOR') {
            major = latest.major + 1; minor = 0; patch = 0;
          } else if (versionType === 'MINOR') {
            major = latest.major; minor = latest.minor + 1; patch = 0;
          } else {
            major = latest.major; minor = latest.minor; patch = latest.patch + 1;
          }
        } else {
          major = 1; minor = 0; patch = 0;
        }
      }
      if (![major,minor,patch].every(value=>Number.isSafeInteger(value) && value>=0) || major<1) {
        throw fail(422,'INVALID_VERSION_NUMBER','Version numbers must be nonnegative integers with major at least 1');
      }
      const versionLabel = `${major}.${minor}.${patch}`;
        const [version] = await tx`
          INSERT INTO public.curriculum_versions (
            curriculum_product_id, major, minor, patch, version_label,
            status, based_on_version_id, release_name, release_notes, created_by, release_policy
          ) VALUES (
            ${productId}, ${major}, ${minor}, ${patch}, ${versionLabel},
            'DRAFT', ${parentVersionId},
            ${releaseName || `Release ${versionLabel}`}, ${releaseNotes || null}, ${actor.userId}, 'PINNED'
          )
          RETURNING *
        `;
        if (parentVersionId) {
          const [parent] = await tx`SELECT curriculum_product_id,status FROM public.curriculum_versions WHERE id=${parentVersionId} FOR SHARE`;
          if (!parent || parent.curriculum_product_id !== productId || !['PUBLISHED','SUPERSEDED'].includes(parent.status)) {
            throw fail(422,'INVALID_RELEASE_PARENT','Fork a published version of the same curriculum product');
          }
          await cloneVersionContent(tx, parentVersionId, version.id, actor.internalUserId);
        }
        await writeAudit(tx, {
          userId: actor.userId,
          internalUserId: actor.internalUserId,
          action: 'CURRICULUM_VERSION_CREATED',
          entityType: 'VERSION',
          entityId: version.id,
          afterState: { id: version.id, version_label: version.version_label },
          reason: `Spawned draft version ${versionLabel}`,
          requestId,
        });
        return version;
      });
    },

    async addOffering(input) {
      return this.createOffering(input);
    },

    async createOffering(versionIdOrPayload, maybePayload = {}) {
      const payload = typeof versionIdOrPayload === 'object'
        ? versionIdOrPayload
        : { versionId: versionIdOrPayload, ...maybePayload };
      const {
        versionId, standardGradeLevel, canonicalSubjectCode, canonicalSubjectName, title,
        subjectType = 'CORE', sequence = 1, weeklyPeriods = 5, academicPeriodsPerWeek,
        actorId, userId, requestId,
      } = payload;
      const actor = await resolvePlatformActor(sql, actorId || userId);
      return sql.begin(async (tx) => {
      await lockEditableVersion(tx, versionId);
      const [offering] = await tx`
        INSERT INTO public.curriculum_offerings (
          curriculum_version_id, standard_grade_level, canonical_subject_code,
          canonical_subject_name, subject_type, sequence, weekly_periods
        ) VALUES (
          ${versionId}, ${standardGradeLevel}, ${canonicalSubjectCode},
          ${canonicalSubjectName || title || canonicalSubjectCode},
          ${subjectType}, ${sequence}, ${weeklyPeriods || academicPeriodsPerWeek || 5}
        )
        RETURNING *
      `;
      await writeAudit(tx, {
        userId: actor.userId,
        internalUserId: actor.internalUserId,
        action: 'CURRICULUM_OFFERING_CREATED',
        entityType: 'OFFERING',
        entityId: offering.id,
        afterState: { id: offering.id, code: offering.canonical_subject_code },
        requestId,
      });
      return offering;
      });
    },

    async addUnit(input) { return this.createUnit(input); },

    async createUnit(offeringIdOrPayload, maybePayload = {}) {
      const payload = typeof offeringIdOrPayload === 'object'
        ? offeringIdOrPayload
        : { offeringId: offeringIdOrPayload, ...maybePayload };
      const { offeringId, code, title, description, sequence = 1, estimatedPeriods = 10, actorId, userId, requestId } = payload;
      const actor = await resolvePlatformActor(sql, actorId || userId);
      return sql.begin(async (tx) => {
      const [offering] = await tx`SELECT curriculum_version_id FROM public.curriculum_offerings WHERE id = ${offeringId}`;
      if (!offering) throw fail(404, 'OFFERING_NOT_FOUND', 'Offering not found');
      await lockEditableVersion(tx, offering.curriculum_version_id);
      const [unit] = await tx`
        INSERT INTO public.curriculum_master_units (
          offering_id, code, title, description, sequence, estimated_periods
        ) VALUES (
          ${offeringId}, ${code}, ${title}, ${description || null}, ${sequence}, ${estimatedPeriods}
        )
        RETURNING *
      `;
      await writeAudit(tx, {
        userId: actor.userId,
        internalUserId: actor.internalUserId,
        action: 'CURRICULUM_UNIT_CREATED',
        entityType: 'UNIT',
        entityId: unit.id,
        afterState: { id: unit.id, code: unit.code },
        requestId,
      });
      return unit;
      });
    },

    async addChapter(input) { return this.createChapter(input); },

    async createChapter(unitIdOrPayload, maybePayload = {}) {
      const payload = typeof unitIdOrPayload === 'object'
        ? unitIdOrPayload
        : { unitId: unitIdOrPayload, ...maybePayload };
      const {
        unitId, code, title, description, sequence = 1, estimatedPeriods = 2,
        difficultyLevel = 'MEDIUM', actorId, userId, requestId,
      } = payload;
      const actor = await resolvePlatformActor(sql, actorId || userId);
      return sql.begin(async (tx) => {
      const [unit] = await tx`
        SELECT co.curriculum_version_id
        FROM public.curriculum_master_units u
        JOIN public.curriculum_offerings co ON co.id = u.offering_id
        WHERE u.id = ${unitId}
      `;
      if (!unit) throw fail(404, 'UNIT_NOT_FOUND', 'Unit not found');
      await lockEditableVersion(tx, unit.curriculum_version_id);
      const [chapter] = await tx`
        INSERT INTO public.curriculum_master_chapters (
          unit_id, code, title, description, sequence, estimated_periods, difficulty_level
        ) VALUES (
          ${unitId}, ${code}, ${title}, ${description || null}, ${sequence}, ${estimatedPeriods}, ${difficultyLevel}
        )
        RETURNING *
      `;
      await writeAudit(tx, {
        userId: actor.userId,
        internalUserId: actor.internalUserId,
        action: 'CURRICULUM_CHAPTER_CREATED',
        entityType: 'CHAPTER',
        entityId: chapter.id,
        afterState: { id: chapter.id, code: chapter.code },
        requestId,
      });
      return chapter;
      });
    },

    async addLesson(input) { return this.createLesson(input); },

    async createLesson(chapterIdOrPayload, maybePayload = {}) {
      const payload = typeof chapterIdOrPayload === 'object'
        ? chapterIdOrPayload
        : { chapterId: chapterIdOrPayload, ...maybePayload };
      const {
        chapterId, code, title, description, sequence = 1, lessonType = 'THEORY',
        estimatedMinutes = 45, teacherGuidance, studentSummary, isOptional = false,
        actorId, userId, requestId,
      } = payload;
      const actor = await resolvePlatformActor(sql, actorId || userId);
      return sql.begin(async (tx) => {
      const [chap] = await tx`
        SELECT co.curriculum_version_id
        FROM public.curriculum_master_chapters ch
        JOIN public.curriculum_master_units u ON u.id = ch.unit_id
        JOIN public.curriculum_offerings co ON co.id = u.offering_id
        WHERE ch.id = ${chapterId}
      `;
      if (!chap) throw fail(404, 'CHAPTER_NOT_FOUND', 'Chapter not found');
      await lockEditableVersion(tx, chap.curriculum_version_id);
      const [lesson] = await tx`
        INSERT INTO public.curriculum_master_lessons (
          chapter_id, code, title, description, sequence, lesson_type,
          estimated_minutes, teacher_guidance, student_summary, is_optional
        ) VALUES (
          ${chapterId}, ${code}, ${title}, ${description || null}, ${sequence}, ${lessonType},
          ${estimatedMinutes}, ${teacherGuidance || null}, ${studentSummary || null}, ${Boolean(isOptional)}
        )
        RETURNING *
      `;
      await writeAudit(tx, {
        userId: actor.userId,
        internalUserId: actor.internalUserId,
        action: 'CURRICULUM_LESSON_CREATED',
        entityType: 'LESSON',
        entityId: lesson.id,
        afterState: { id: lesson.id, code: lesson.code },
        requestId,
      });
      return lesson;
      });
    },

    async getVersionTree({ versionId, executor = sql }) {
      return executor`
        SELECT
          co.id AS offering_id,
          co.standard_grade_level,
          co.canonical_subject_code,
          co.canonical_subject_name,
          co.sequence AS offering_sequence,
          COALESCE(
            jsonb_agg(
              jsonb_build_object(
                'id', u.id,
                'code', u.code,
                'title', u.title,
                'sequence', u.sequence,
                'chapters', COALESCE((
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'id', ch.id,
                      'stable_chapter_id', ch.stable_chapter_id,
                      'code', ch.code,
                      'title', ch.title,
                      'sequence', ch.sequence,
                      'lessons', COALESCE((
                        SELECT jsonb_agg(jsonb_build_object('id', l.id, 'code', l.code, 'title', l.title, 'sequence', l.sequence) ORDER BY l.sequence)
                        FROM public.curriculum_master_lessons l
                        WHERE l.chapter_id = ch.id
                      ), '[]'::jsonb)
                    ) ORDER BY ch.sequence
                  )
                  FROM public.curriculum_master_chapters ch
                  WHERE ch.unit_id = u.id
                ), '[]'::jsonb)
              ) ORDER BY u.sequence
            ) FILTER (WHERE u.id IS NOT NULL),
            '[]'::jsonb
          ) AS units
        FROM public.curriculum_offerings co
        LEFT JOIN public.curriculum_master_units u ON u.offering_id = co.id
        WHERE co.curriculum_version_id = ${versionId}
        GROUP BY co.id
        ORDER BY co.sequence
      `;
    },

    async getVersionById(versionId) {
      const [version] = await sql`SELECT * FROM public.curriculum_versions WHERE id = ${versionId}`;
      return version || null;
    },

    async getFullTree(versionId) {
      const version = await this.getVersionById(versionId);
      const offerings = await this.getVersionTree({ versionId });
      return { version, offerings };
    },

    async submitForReview(versionId, userId, requestId) {
      const actor = await resolvePlatformActor(sql, userId);
      return sql.begin(async (tx) => {
      const [version] = await tx`SELECT status, version_label,publication_profile FROM public.curriculum_versions WHERE id = ${versionId} FOR UPDATE`;
      if (!version) throw fail(404, 'VERSION_NOT_FOUND', 'Version not found');
      if (version.status !== 'DRAFT' && version.status !== 'CHANGES_REQUESTED') {
        throw fail(409, 'INVALID_STATUS_TRANSITION', `Cannot submit version ${version.version_label} for review: current status is '${version.status}'`);
      }
      const [updated] = await tx`
        UPDATE public.curriculum_versions
        SET status = 'IN_REVIEW', submitted_by = ${actor.userId},
            submitted_by_internal_user_id = ${actor.internalUserId}, submitted_at = now(), updated_at = now()
        WHERE id = ${versionId}
        RETURNING *
      `;
      await writeAudit(tx, {
        userId: actor.userId,
        internalUserId: actor.internalUserId,
        action: 'CURRICULUM_REVIEW_SUBMITTED',
        entityType: 'VERSION',
        entityId: versionId,
        afterState: { status: 'IN_REVIEW' },
        requestId,
      });
      return updated;
      });
    },

    async reviewState(versionId){
      const version=await this.getVersionById(versionId);if(!version)throw fail(404,'VERSION_NOT_FOUND','Version not found');
      const assignments=await sql`SELECT a.*,u.full_name AS reviewer FROM public.curriculum_review_assignments a JOIN public.internal_users u ON u.id=a.reviewer_internal_user_id WHERE a.curriculum_version_id=${versionId}`;
      const reviews=await sql`SELECT r.*,u.full_name AS reviewer FROM public.curriculum_reviews r LEFT JOIN public.internal_users u ON u.id=r.reviewer_internal_user_id WHERE r.curriculum_version_id=${versionId} ORDER BY r.created_at DESC LIMIT 100`;
      const comments=await sql`SELECT c.*,u.full_name AS author FROM public.curriculum_review_comments c LEFT JOIN public.internal_users u ON u.id=c.created_by_internal_user_id WHERE c.curriculum_version_id=${versionId} ORDER BY c.created_at DESC LIMIT 200`;
      return {status:version.status,assignment:assignments[0]||null,reviews,comments};
    },
    async assignReviewer(versionId,{reviewerId,actorId,requestId}){
      const actor=await resolvePlatformActor(sql,actorId);await resolvePlatformActor(sql,reviewerId);
      return sql.begin(async tx=>{
        const [version]=await tx`SELECT status FROM public.curriculum_versions WHERE id=${versionId} FOR UPDATE`;
        if(!version||!['DRAFT','CHANGES_REQUESTED','IN_REVIEW'].includes(version.status))throw fail(409,'INVALID_STATUS_TRANSITION','Assign a reviewer before approval');
        const [assignment]=await tx`INSERT INTO public.curriculum_review_assignments(curriculum_version_id,reviewer_internal_user_id,assigned_by_internal_user_id)
          VALUES(${versionId},${reviewerId},${actor.internalUserId}) ON CONFLICT(curriculum_version_id) DO UPDATE SET reviewer_internal_user_id=EXCLUDED.reviewer_internal_user_id,assigned_by_internal_user_id=EXCLUDED.assigned_by_internal_user_id,revision=curriculum_review_assignments.revision+1,assigned_at=now() RETURNING *`;
        await writeAudit(tx,{internalUserId:actor.internalUserId,action:'CURRICULUM_REVIEWER_ASSIGNED',entityType:'VERSION',entityId:versionId,afterState:{reviewer_id:reviewerId},requestId});return assignment;
      });
    },
    async requestChanges(versionId,{actorId,reason,requestId}){
      if(typeof reason!=='string'||!reason.trim())throw fail(422,'CHANGE_REASON_REQUIRED','Describe the changes needed');
      const actor=await resolvePlatformActor(sql,actorId);
      return sql.begin(async tx=>{
        const [version]=await tx`SELECT status FROM public.curriculum_versions WHERE id=${versionId} FOR UPDATE`;
        if(version?.status!=='IN_REVIEW')throw fail(409,'INVALID_STATUS_TRANSITION','Request changes on a version in review');
        await assertAssignedReviewer(tx,versionId,actor.internalUserId);
        const [updated]=await tx`UPDATE public.curriculum_versions SET status='CHANGES_REQUESTED',updated_at=now() WHERE id=${versionId} RETURNING *`;
        await tx`UPDATE public.content_documents d SET status='draft',updated_at=now() FROM public.curriculum_master_chapters ch,public.curriculum_master_units u,public.curriculum_offerings o
          WHERE d.master_chapter_id=ch.id AND ch.unit_id=u.id AND u.offering_id=o.id AND o.curriculum_version_id=${versionId} AND d.status IN ('in_review','approved')`;
        await tx`UPDATE public.curriculum_reviews SET status='CHANGES_REQUESTED',completed_at=now(),updated_at=now() WHERE curriculum_version_id=${versionId} AND status IN ('APPROVED','IN_PROGRESS','PENDING')`;
        await writeAudit(tx,{internalUserId:actor.internalUserId,action:'CURRICULUM_CHANGES_REQUESTED',entityType:'VERSION',entityId:versionId,reason,requestId,afterState:{status:'CHANGES_REQUESTED'}});return updated;
      });
    },
    async addReview(versionId, { reviewType, summary, status = 'IN_PROGRESS', reviewerId, requestId }) {
      if(!['ACADEMIC','CONTENT','PEDAGOGY','LANGUAGE','ASSESSMENT','TECHNICAL','LEGAL_IP','FINAL_QA'].includes(reviewType)||!['IN_PROGRESS','APPROVED','CHANGES_REQUESTED','REJECTED'].includes(status))throw fail(422,'INVALID_REVIEW','Choose a valid review type and status');
      const actor = await resolvePlatformActor(sql, reviewerId);
      return sql.begin(async (tx) => {
      const [version] = await tx`SELECT status FROM public.curriculum_versions WHERE id = ${versionId} FOR UPDATE`;
      if (!version) throw fail(404, 'VERSION_NOT_FOUND', 'Version not found');
      if (version.status !== 'IN_REVIEW') throw fail(409, 'INVALID_STATUS_TRANSITION', 'Version must be in review');
      await assertAssignedReviewer(tx,versionId,actor.internalUserId);
      const [review] = await tx`
        INSERT INTO public.curriculum_reviews (
          curriculum_version_id, review_type, reviewer_id, reviewer_internal_user_id,
          status, summary, started_at, completed_at
        ) VALUES (
          ${versionId}, ${reviewType}, ${actor.userId}, ${actor.internalUserId}, ${status}, ${summary || null},
          now(), ${status === 'APPROVED' || status === 'CHANGES_REQUESTED' ? new Date() : null}
        )
        ON CONFLICT(curriculum_version_id,review_type,reviewer_internal_user_id) WHERE reviewer_internal_user_id IS NOT NULL
        DO UPDATE SET status=EXCLUDED.status,summary=EXCLUDED.summary,completed_at=EXCLUDED.completed_at,updated_at=now()
        RETURNING *
      `;
      await writeAudit(tx, {
        userId: actor.userId,
        internalUserId: actor.internalUserId,
        action: 'CURRICULUM_REVIEW_RECORDED',
        entityType: 'REVIEW',
        entityId: review.id,
        afterState: { status, reviewType },
        requestId,
      });
      return review;
      });
    },

    async addComment(versionId, input) {
      const entityType = input.entityType || input.targetEntityType;
      const entityId = input.entityId || input.targetEntityId;
      if(typeof input.comment!=='string'||!input.comment.trim()||input.comment.length>10000||!['INFO','SUGGESTION','REQUIRED_CHANGE','BLOCKER'].includes(input.severity||'REQUIRED_CHANGE'))throw fail(422,'INVALID_REVIEW_COMMENT','Provide a valid review comment and severity');
      const createdBy = input.createdBy || input.authorId;
      const actor = await resolvePlatformActor(sql, createdBy);
      return sql.begin(async (tx) => {
      const [version] = await tx`SELECT status FROM public.curriculum_versions WHERE id = ${versionId} FOR UPDATE`;
      if (!version) throw fail(404, 'VERSION_NOT_FOUND', 'Version not found');
      if (version.status !== 'IN_REVIEW') throw fail(409, 'INVALID_STATUS_TRANSITION', 'Version must be in review');
      if(entityType==='VERSION'&&entityId!==versionId)throw fail(422,'INVALID_COMMENT_TARGET','Comment must belong to this version');
      if(entityType==='CHAPTER')await assertChapterInVersion(tx,entityId,versionId);
      if(input.reviewId){const [review]=await tx`SELECT id FROM public.curriculum_reviews WHERE id=${input.reviewId} AND curriculum_version_id=${versionId}`;if(!review)throw fail(422,'INVALID_COMMENT_TARGET','Review belongs to another version');}
      const [comment] = await tx`
        INSERT INTO public.curriculum_review_comments (
          curriculum_version_id, review_id, entity_type, entity_id, field_path,
          severity, comment, status, created_by, created_by_internal_user_id
        ) VALUES (
          ${versionId}, ${input.reviewId || null}, ${entityType}, ${entityId}, ${input.fieldPath || null},
          ${input.severity || 'REQUIRED_CHANGE'}, ${input.comment}, 'OPEN',
          ${actor.userId}, ${actor.internalUserId}
        )
        RETURNING *
      `;
      await writeAudit(tx, {
        userId: actor.userId,
        internalUserId: actor.internalUserId,
        action: 'CURRICULUM_REVIEW_COMMENT_ADDED',
        entityType: 'REVIEW_COMMENT',
        entityId: comment.id,
        afterState: { severity: comment.severity },
        requestId: input.requestId,
      });
      return comment;
      });
    },

    async resolveComment(commentId, { resolvedBy, resolutionNotes, requestId }) {
      const actor = await resolvePlatformActor(sql, resolvedBy);
      return sql.begin(async (tx) => {
      const [target]=await tx`SELECT curriculum_version_id FROM public.curriculum_review_comments WHERE id=${commentId}`;
      if(!target)throw fail(404,'COMMENT_NOT_FOUND','Review comment not found');
      const [version]=await tx`SELECT status FROM public.curriculum_versions WHERE id=${target.curriculum_version_id} FOR UPDATE`;
      if(!['IN_REVIEW','CHANGES_REQUESTED'].includes(version?.status))throw fail(409,'REVIEW_CLOSED','Resolve comments while the release is in review or changes are requested');
      const [comment] = await tx`
        UPDATE public.curriculum_review_comments
        SET status = 'RESOLVED', resolved_by = ${actor.userId},
            resolved_by_internal_user_id = ${actor.internalUserId}, resolved_at = now(),
            resolution_notes = ${resolutionNotes || 'Resolved'}
        WHERE id = ${commentId} AND status = 'OPEN'
        RETURNING *
      `;
      if (!comment) throw fail(404, 'COMMENT_NOT_FOUND', 'Review comment not found');
      await writeAudit(tx, {
        userId: actor.userId,
        internalUserId: actor.internalUserId,
        action: 'CURRICULUM_REVIEW_COMMENT_RESOLVED',
        entityType: 'REVIEW_COMMENT',
        entityId: comment.id,
        afterState: { status: 'RESOLVED' },
        requestId,
      });
      return comment;
      });
    },

    async preflightVersion(versionId){
      const objectEvidence=await verifyReleaseObjects(sql,versionId,{storeFactory});
      return sql.begin(async tx=>{
        const [version]=await tx`SELECT status,release_policy FROM public.curriculum_versions WHERE id=${versionId} FOR UPDATE`;
        if(!version)throw fail(404,'VERSION_NOT_FOUND','Version not found');
        if(version.release_policy!=='PINNED')throw fail(409,'PINNED_RELEASE_REQUIRED','Preflight is required for new pinned releases');
        const result=await sealRelease(tx,versionId,null,null,null,objectEvidence,{dryRun:true});
        return {validated:true,chapter_count:result.chapterCount,book_count:result.manifest.books?.length||0,asset_count:result.manifest.assets?.length||0,question_count:result.manifest.questions?.length||0,manifest_checksum:result.checksum};
      });
    },
    async approveVersion(versionId, userId, requestId) {
      const evidence=await verifyReleaseObjects(sql,versionId,{storeFactory});
      const actor = await resolvePlatformActor(sql, userId);
      return sql.begin(async (tx) => {
      const [version] = await tx`SELECT status, version_label,publication_profile FROM public.curriculum_versions WHERE id = ${versionId} FOR UPDATE`;
      if (!version) throw fail(404, 'VERSION_NOT_FOUND', 'Version not found');
      if (version.status !== 'IN_REVIEW') {
        throw fail(409, 'INVALID_STATUS_TRANSITION', `Cannot approve version ${version.version_label}: current status is '${version.status}', expected 'IN_REVIEW'`);
      }
      await assertAssignedReviewer(tx,versionId,actor.internalUserId);
      const [blockers] = await tx`
        SELECT count(*)::int AS count
        FROM public.curriculum_review_comments
        WHERE curriculum_version_id = ${versionId} AND status = 'OPEN' AND severity IN ('BLOCKER','REQUIRED_CHANGE')
      `;
      if (blockers.count > 0) {
        throw fail(409, 'CURRICULUM_REVIEW_BLOCKED', `Approval blocked: Version has ${blockers.count} unresolved BLOCKER comment(s)`);
      }
      const [reviews] = await tx`
        SELECT count(*)::int AS count FROM public.curriculum_reviews
        WHERE curriculum_version_id = ${versionId} AND status = 'APPROVED'
      `;
      if (reviews.count === 0) {
        throw fail(409, 'CURRICULUM_REVIEW_REQUIRED', 'At least one approved review is required');
      }
      if(version.publication_profile==='BOOK')await sealRelease(tx,versionId,null,null,null,evidence,{dryRun:true});
      const [updated] = await tx`
        UPDATE public.curriculum_versions
        SET status = 'APPROVED', approved_by = ${actor.userId},
            approved_by_internal_user_id = ${actor.internalUserId}, approved_at = now(), updated_at = now()
        WHERE id = ${versionId}
        RETURNING *
      `;
      await writeAudit(tx, {
        userId: actor.userId,
        internalUserId: actor.internalUserId,
        action: 'CURRICULUM_VERSION_APPROVED',
        entityType: 'VERSION',
        entityId: versionId,
        afterState: { status: 'APPROVED' },
        requestId,
      });
      return updated;
      });
    },

    async publishVersion(versionId, { releaseNotes, publishedBy, requestId } = {}) {
      const actor = await resolvePlatformActor(sql, publishedBy);
      const objectEvidence=await verifyReleaseObjects(sql,versionId,{storeFactory});
      return sql.begin(async (tx) => {
        const [version] = await tx`SELECT * FROM public.curriculum_versions WHERE id = ${versionId} FOR UPDATE`;
        if (!version) throw fail(404, 'VERSION_NOT_FOUND', 'Version not found');
        if (['PUBLISHED','SUPERSEDED'].includes(version.status)) {
          const [publication] = await tx`SELECT * FROM public.curriculum_publications WHERE curriculum_version_id=${versionId} ORDER BY published_at DESC LIMIT 1`;
          if (publication) return { publication, version, checksum: version.checksum, replayed: true };
          throw fail(409, 'ALREADY_PUBLISHED', 'Version is already published and immutable');
        }
        if (version.status !== 'APPROVED') {
          throw fail(409, 'CURRICULUM_PUBLICATION_FAILED', `Version status must be 'APPROVED' before publication. Current: '${version.status}'`);
        }
        const [blockers] = await tx`
          SELECT count(*)::int AS count
          FROM public.curriculum_review_comments
          WHERE curriculum_version_id = ${versionId} AND status = 'OPEN' AND severity IN ('BLOCKER','REQUIRED_CHANGE')
        `;
        if (blockers.count > 0) {
          throw fail(409, 'CURRICULUM_REVIEW_BLOCKED', `Publication halted: Found ${blockers.count} unresolved BLOCKER comment(s)`);
        }
        const [offeringsCount] = await tx`SELECT count(*)::int AS count FROM public.curriculum_offerings WHERE curriculum_version_id = ${versionId}`;
        if (offeringsCount.count === 0) throw fail(422, 'EMPTY_CURRICULUM_VERSION', 'Cannot publish curriculum version with zero offerings');
        const tree = await this.getVersionTree({ versionId, executor: tx });
        const sealed = version.release_policy === 'PINNED'
          ? await sealRelease(tx, versionId, actor, requestId, writeAudit, objectEvidence) : null;
        const checksum = checksumOf(sealed ? { hierarchy: tree, content: sealed.manifest } : tree);
        const [pub] = await tx`
          INSERT INTO public.curriculum_publications (
            curriculum_version_id, published_by, published_by_internal_user_id, published_at, checksum, release_notes
          ) VALUES (
            ${versionId}, ${actor.userId}, ${actor.internalUserId}, now(), ${checksum}, ${releaseNotes || version.release_notes || null}
          )
          RETURNING *
        `;
        await tx`
          INSERT INTO public.curriculum_version_snapshots (
            curriculum_version_id, snapshot_data, entity_count, checksum
          ) VALUES (
            ${versionId}, ${tx.json(tree)}, ${tx.json({ offerings: offeringsCount.count })}, ${checksum}
          )
        `;
        const [publishedVersion] = await tx`
          UPDATE public.curriculum_versions
          SET status = 'PUBLISHED', published_at = now(), published_by = ${actor.userId},
              published_by_internal_user_id = ${actor.internalUserId}, checksum = ${checksum}, updated_at = now()
          WHERE id = ${versionId}
          RETURNING *
        `;
        if (version.based_on_version_id) {
          await tx`
            UPDATE public.curriculum_versions
            SET status = 'SUPERSEDED', superseded_at = now(), updated_at = now()
            WHERE id = ${version.based_on_version_id} AND status = 'PUBLISHED'
          `;
        }
        await writeAudit(tx, {
          userId: actor.userId,
          internalUserId: actor.internalUserId,
          action: 'CURRICULUM_PUBLISHED',
          entityType: 'VERSION',
          entityId: versionId,
          afterState: { version: publishedVersion.version_label, checksum },
          reason: `Published immutable release ${publishedVersion.version_label}`,
          requestId,
        });
        return { publication: pub, version: publishedVersion, checksum, manifest: sealed?.manifest,
          entityCount: { offerings: offeringsCount.count, chapters: sealed?.chapterCount } };
      });
    },

    async withdrawVersion(versionId, { reason, replacementVersionId, withdrawnBy, requestId }) {
      const actor = await resolvePlatformActor(sql, withdrawnBy);
      return sql.begin(async (tx) => {
        const [version] = await tx`SELECT * FROM public.curriculum_versions WHERE id = ${versionId} FOR UPDATE`;
        if (!version) throw fail(404, 'VERSION_NOT_FOUND', 'Version not found');
        if (version.status !== 'PUBLISHED') throw fail(409, 'INVALID_STATUS_TRANSITION', `Only published versions can be withdrawn. Current: '${version.status}'`);
        const [withdrawn] = await tx`
          UPDATE public.curriculum_versions
          SET status = 'WITHDRAWN', withdrawn_at = now(), updated_at = now()
          WHERE id = ${versionId}
          RETURNING *
        `;
        await writeAudit(tx, {
          userId: actor.userId,
          internalUserId: actor.internalUserId,
          action: 'CURRICULUM_WITHDRAWN',
          entityType: 'VERSION',
          entityId: versionId,
          afterState: { status: 'WITHDRAWN' },
          reason,
          requestId,
        });
        return { version: withdrawn, recommendedReplacementId: replacementVersionId || null };
      });
    },

    async saveChapterDocument({ chapterId, curriculumVersionId, document, actorId, requestId, base, idempotencyKey }) {
      const actor = await resolveActor(sql, actorId);
      if (!actor.internalUserId) throw fail(403, 'PLATFORM_AUTHOR_REQUIRED', 'Chapter content must be saved by a platform workforce user');
      const parsed = parseChapterFramework(document);
      if (Object.values(parsed.blocks).some(block=>block.curriculum?.chapterId && block.curriculum.chapterId!==chapterId)) {
        throw fail(422,'INVALID_CHAPTER_REFERENCE','Block chapter references must identify the central chapter being saved');
      }
      const checksum = checksumOf(parsed);
      if (idempotencyKey !== undefined && !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
        throw fail(400, 'INVALID_IDEMPOTENCY_KEY', 'Use an idempotency key of 8–128 letters, numbers or . _ : -');
      }
      const requestHash = checksumOf({ chapterId, curriculumVersionId, document: parsed, base: base || null });
      return sql.begin(async (tx) => {
        if (idempotencyKey) {
          // Reserve the receipt before the chapter lock. Concurrent retries wait on
          // this unique row; the reservation rolls back if the save fails.
          await tx`
            INSERT INTO public.curriculum_authoring_requests
              (actor_internal_user_id, operation, request_key, request_hash, response)
            VALUES (${actor.internalUserId}, 'chapter.save', ${idempotencyKey}, ${requestHash}, '{}'::jsonb)
            ON CONFLICT DO NOTHING
          `;
          const [receipt] = await tx`
            SELECT request_hash, response FROM public.curriculum_authoring_requests
            WHERE actor_internal_user_id = ${actor.internalUserId}
              AND operation = 'chapter.save' AND request_key = ${idempotencyKey} FOR UPDATE
          `;
          if (receipt.request_hash !== requestHash) throw fail(409, 'IDEMPOTENCY_KEY_REUSED', 'This request key was already used for different content');
          if (receipt.response.id) return receipt.response;
        }
        const finish = async (result) => {
          if (idempotencyKey) await tx`
            UPDATE public.curriculum_authoring_requests SET response = ${tx.json(result)}
            WHERE actor_internal_user_id = ${actor.internalUserId}
              AND operation = 'chapter.save' AND request_key = ${idempotencyKey}
          `;
          return result;
        };
        // Version-before-chapter lock order serializes saves with release sealing.
        const [version] = await tx`SELECT status,release_policy FROM public.curriculum_versions WHERE id=${curriculumVersionId} FOR UPDATE`;
        if (version?.release_policy === 'PINNED' && !['DRAFT','CHANGES_REQUESTED'].includes(version.status)) {
          throw fail(409,'CURRICULUM_VERSION_IMMUTABLE','This release is locked for review or publication. Create a new version to edit published content.');
        }
        // Serialize saves even when the chapter has no document rows yet.
        const [chapter] = await tx`
          SELECT id FROM public.curriculum_master_chapters
          WHERE id = ${chapterId} FOR UPDATE
        `;
        if (!chapter) throw fail(404, 'CHAPTER_NOT_FOUND', 'Chapter not found');
        await assertChapterInVersion(tx, chapterId, curriculumVersionId);
        const rows = await tx`
          SELECT * FROM public.content_documents
          WHERE master_chapter_id = ${chapterId}
          ORDER BY revision DESC
          FOR UPDATE
        `;
        const latest = rows[0] || null;
        const current = latest ? {
          revision: latest.revision, edit_version: latest.edit_version, checksum: latest.checksum,
          status: latest.status, updated_at: latest.updated_at,
          updated_by_internal_user_id: latest.updated_by_internal_user_id,
        } : { revision: 0, edit_version: 0, checksum: null };
        if (latest && !base) {
          const error = fail(428, 'CONTENT_PRECONDITION_REQUIRED', 'Reload the central chapter before saving. Your local recovery copy is safe.');
          error.current = current;
          throw error;
        }
        if (base && (!Number.isSafeInteger(base.revision) || !Number.isSafeInteger(base.edit_version)
          || base.revision < 0 || base.edit_version < 0 || !(base.checksum === null || /^[a-f0-9]{64}$/.test(base.checksum)))) {
          throw fail(400, 'INVALID_CONTENT_BASE', 'Base must contain revision, edit_version and checksum from the last central load/save');
        }
        if (base && (base.revision !== current.revision || base.edit_version !== current.edit_version || base.checksum !== current.checksum)) {
          const error = fail(409, 'CONTENT_CONFLICT', 'This chapter was updated by another author. Reload or compare changes. Your local recovery copy is safe.');
          error.current = current;
          throw error;
        }
        const open = rows.find((row) => ['draft', 'in_review', 'approved'].includes(row.status));
        if (open && open.status !== 'draft') {
          throw fail(409, 'REVISION_LOCKED', `Revision ${open.revision} is ${open.status}. Finish review or publish before editing.`);
        }
        if (open && open.status === 'draft') {
          if (open.checksum === checksum) return finish({
            id: open.id, master_chapter_id: open.master_chapter_id, revision: open.revision,
            edit_version: open.edit_version, status: open.status, checksum: open.checksum,
            updated_at: open.updated_at, updated_by_internal_user_id: open.updated_by_internal_user_id,
          });
          const [updated] = await tx`
            UPDATE public.content_documents
            SET document = ${tx.json(parsed)}, checksum = ${checksum}, updated_at = now(),
                edit_version = edit_version + 1, schema_version = ${parsed.schemaVersion},
                updated_by_internal_user_id = ${actor.internalUserId}
            WHERE id = ${open.id}
            RETURNING id, master_chapter_id, revision, edit_version, status, checksum, updated_at, updated_by_internal_user_id
          `;
          await tx`
            INSERT INTO public.content_document_edits
              (content_document_id,edit_version,document,checksum,actor_internal_user_id,request_id)
            VALUES (${updated.id},${updated.edit_version},${tx.json(parsed)},${checksum},${actor.internalUserId},${requestId || null})
          `;
          await writeAudit(tx, {
            internalUserId: actor.internalUserId,
            action: 'CONTENT_DOCUMENT_DRAFT_UPDATED',
            entityType: 'CONTENT_DOCUMENT',
            entityId: updated.id,
            beforeState: { revision: open.revision, checksum: open.checksum },
            afterState: { revision: updated.revision, edit_version: updated.edit_version, checksum: updated.checksum, status: updated.status },
            requestId,
          });
          return finish(updated);
        }
        const revision = latest ? latest.revision + 1 : 1;
        const [created] = await tx`
          INSERT INTO public.content_documents (
            master_chapter_id, revision, status, scope, document, checksum, created_by_internal_user_id,
            updated_by_internal_user_id, schema_version
          ) VALUES (
            ${chapterId}, ${revision}, 'draft', 'platform', ${tx.json(parsed)}, ${checksum}, ${actor.internalUserId},
            ${actor.internalUserId}, ${parsed.schemaVersion}
          )
          RETURNING id, master_chapter_id, revision, edit_version, status, checksum, updated_at, updated_by_internal_user_id
        `;
        await tx`
          INSERT INTO public.content_document_edits
            (content_document_id,edit_version,document,checksum,actor_internal_user_id,request_id)
          VALUES (${created.id},${created.edit_version},${tx.json(parsed)},${checksum},${actor.internalUserId},${requestId || null})
        `;
        await writeAudit(tx, {
          internalUserId: actor.internalUserId,
          action: 'CONTENT_DOCUMENT_DRAFT_CREATED',
          entityType: 'CONTENT_DOCUMENT',
          entityId: created.id,
          afterState: { revision: created.revision, checksum: created.checksum, status: created.status },
          requestId,
        });
        return finish(created);
      });
    },

    async getChapterDocument({ chapterId, revision }) {
      const requestedRevision = revision === undefined ? null : Number(revision);
      if (requestedRevision !== null && (!Number.isSafeInteger(requestedRevision) || requestedRevision <= 0)) {
        throw fail(400, 'INVALID_REVISION', 'Revision must be a positive integer');
      }
      const [row] = requestedRevision !== null
        ? await sql`
            SELECT id, master_chapter_id, revision, edit_version, status, checksum, document, updated_at, updated_by_internal_user_id
            FROM public.content_documents
            WHERE master_chapter_id = ${chapterId} AND revision = ${requestedRevision}
          `
        : await sql`
            SELECT id, master_chapter_id, revision, edit_version, status, checksum, document, updated_at, updated_by_internal_user_id
            FROM public.content_documents
            WHERE master_chapter_id = ${chapterId}
              AND status IN ('draft', 'in_review', 'approved')
            ORDER BY revision DESC
            LIMIT 1
          `;
      if (row) return row;
      if (requestedRevision !== null) return null;
      const [published] = await sql`
        SELECT d.id, d.master_chapter_id, d.revision, d.edit_version, d.status, d.checksum, d.document,
               d.updated_at, d.updated_by_internal_user_id
        FROM public.content_document_publications p
        JOIN public.content_documents d ON d.id = p.content_document_id
        WHERE p.master_chapter_id = ${chapterId} AND p.is_current = true
        LIMIT 1
      `;
      return published || null;
    },

    async transitionChapterRevision({ chapterId, revision, from, to, actorId, requestId, action }) {
      const actor = await resolveActor(sql, actorId);
      if (!actor.internalUserId) throw fail(403, 'PLATFORM_AUTHOR_REQUIRED', 'A platform workforce user is required');
      return sql.begin(async (tx) => {
        const [scope]=await tx`SELECT o.curriculum_version_id FROM public.curriculum_master_chapters ch
          JOIN public.curriculum_master_units u ON u.id=ch.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id WHERE ch.id=${chapterId}`;
        if(!scope)throw fail(404,'CHAPTER_NOT_FOUND','Chapter not found');
        const [version]=await tx`SELECT status,release_policy FROM public.curriculum_versions WHERE id=${scope.curriculum_version_id} FOR UPDATE`;
        if(version?.release_policy!=='LEGACY_STREAM'&&!['DRAFT','CHANGES_REQUESTED','IN_REVIEW'].includes(version?.status))throw fail(409,'REVIEW_CLOSED','Chapter review is closed for this release');
        if(to==='approved'){
          const [assignment]=await tx`SELECT reviewer_internal_user_id FROM public.curriculum_review_assignments WHERE curriculum_version_id=${scope.curriculum_version_id}`;
          if(assignment&&assignment.reviewer_internal_user_id!==actor.internalUserId)throw fail(403,'REVIEWER_ASSIGNMENT_REQUIRED','Only the assigned reviewer may approve this chapter');
        }
        const [row] = await tx`
          SELECT * FROM public.content_documents
          WHERE master_chapter_id = ${chapterId} AND revision = ${Number(revision)}
          FOR UPDATE
        `;
        if (!row) throw fail(404, 'REVISION_NOT_FOUND', 'Chapter revision not found');
        if (row.status !== from) throw fail(409, 'INVALID_STATUS_TRANSITION', `Revision ${revision} is ${row.status}, expected ${from}`);
        const [updated] = await tx`
          UPDATE public.content_documents
          SET status = ${to}, updated_at = now()
          WHERE id = ${row.id}
          RETURNING id, master_chapter_id, revision, status, checksum
        `;
        await writeAudit(tx, {
          internalUserId: actor.internalUserId,
          action,
          entityType: 'CONTENT_DOCUMENT',
          entityId: updated.id,
          beforeState: { revision: row.revision, status: from },
          afterState: { revision: updated.revision, status: to, checksum: updated.checksum },
          requestId,
        });
        return updated;
      });
    },

    async submitChapterRevision(input) {
      return this.transitionChapterRevision({ ...input, from: 'draft', to: 'in_review', action: 'CONTENT_DOCUMENT_SUBMITTED' });
    },

    async approveChapterRevision(input) {
      return this.transitionChapterRevision({ ...input, from: 'in_review', to: 'approved', action: 'CONTENT_DOCUMENT_APPROVED' });
    },

    async publishChapterRevision({ chapterId, revision, curriculumVersionId, actorId, requestId }) {
      const actor = await resolveActor(sql, actorId);
      if (!actor.internalUserId) throw fail(403, 'PLATFORM_AUTHOR_REQUIRED', 'A platform workforce user is required');
      return sql.begin(async (tx) => {
        const [chapter] = await tx`
          SELECT id FROM public.curriculum_master_chapters
          WHERE id = ${chapterId} FOR UPDATE
        `;
        if (!chapter) throw fail(404, 'CHAPTER_NOT_FOUND', 'Chapter not found');
        await assertChapterInVersion(tx, chapterId, curriculumVersionId);
        const [version] = await tx`
          SELECT status,release_policy FROM public.curriculum_versions
          WHERE id = ${curriculumVersionId} FOR UPDATE
        `;
        if (version?.release_policy === 'PINNED') {
          const [existing] = await tx`SELECT p.id AS publication_id,p.revision,p.checksum,p.published_at
            FROM public.curriculum_release_chapters r JOIN public.content_document_publications p
              ON p.curriculum_version_id=r.curriculum_version_id AND p.content_document_id=r.content_document_id
            WHERE r.curriculum_version_id=${curriculumVersionId} AND r.master_chapter_id=${chapterId} AND r.revision=${Number(revision)}`;
          if (existing) return existing;
          throw fail(409,'RELEASE_PUBLICATION_REQUIRED','Approve all chapter candidates, then publish the curriculum version to freeze its exact content.');
        }
        if (version?.status !== 'PUBLISHED') {
          throw fail(409, 'VERSION_NOT_PUBLISHED', 'Chapter revisions can only be published into a published curriculum version');
        }
        const [row] = await tx`
          SELECT * FROM public.content_documents
          WHERE master_chapter_id = ${chapterId} AND revision = ${Number(revision)}
          FOR UPDATE
        `;
        if (!row) throw fail(404, 'REVISION_NOT_FOUND', 'Chapter revision not found');
        if (['published', 'superseded'].includes(row.status)) {
          const [existing] = await tx`
            SELECT id AS publication_id, revision, checksum, published_at FROM public.content_document_publications
            WHERE curriculum_version_id = ${curriculumVersionId} AND content_document_id = ${row.id}
          `;
          if (existing) return existing;
        }
        if (row.status !== 'approved') {
          throw fail(409, 'INVALID_STATUS_TRANSITION', `Only an approved revision can be published. Current status is ${row.status}`);
        }
        await tx`
          UPDATE public.content_document_publications
          SET is_current = false, superseded_at = now()
          WHERE curriculum_version_id = ${curriculumVersionId}
            AND master_chapter_id = ${chapterId}
            AND is_current = true
        `;
        await tx`
          UPDATE public.content_documents
          SET status = 'superseded', updated_at = now()
          WHERE master_chapter_id = ${chapterId}
            AND status = 'published'
            AND id <> ${row.id}
        `;
        const [published] = await tx`
          UPDATE public.content_documents
          SET status = 'published', updated_at = now()
          WHERE id = ${row.id}
          RETURNING id, master_chapter_id, revision, status, checksum
        `;
        const [pointer] = await tx`
          INSERT INTO public.content_document_publications (
            curriculum_version_id, master_chapter_id, content_document_id, revision, checksum,
            published_by_internal_user_id, is_current
          ) VALUES (
            ${curriculumVersionId}, ${chapterId}, ${published.id}, ${published.revision}, ${published.checksum},
            ${actor.internalUserId}, true
          )
          RETURNING id, revision, checksum, published_at
        `;
        const eventId = crypto.randomUUID();
        const payload = {
          event_id: eventId,
          curriculum_version_id: curriculumVersionId,
          chapter_id: chapterId,
          content_document_id: published.id,
          revision: published.revision,
          checksum: published.checksum,
          published_at: pointer.published_at,
        };
        await tx`
          INSERT INTO public.curriculum_platform_outbox (event_id, event_name, event_version, event_data)
          VALUES (${eventId}, 'curriculum.chapter.published', 1, ${tx.json(payload)})
        `;
        await writeAudit(tx, {
          internalUserId: actor.internalUserId,
          action: 'CONTENT_DOCUMENT_PUBLISHED',
          entityType: 'CONTENT_DOCUMENT',
          entityId: published.id,
          beforeState: { revision: row.revision, status: 'approved' },
          afterState: { revision: published.revision, checksum: published.checksum, publication_id: pointer.id },
          requestId,
        });
        return {
          publication_id: pointer.id,
          revision: pointer.revision,
          checksum: pointer.checksum,
          published_at: pointer.published_at,
        };
      });
    },

    async getPublishedChapterForSchool({ schoolId, chapterId, academicYearId = null }) {
      const numericSchoolId = Number(schoolId);
      if (!Number.isSafeInteger(numericSchoolId) || numericSchoolId<=0) return null;
      const [row] = await sql`
        SELECT
          p.master_chapter_id AS chapter_id,
          p.curriculum_version_id,
          p.revision,
          p.checksum,
          p.published_at,
          d.document
        FROM public.content_document_publications p
        JOIN public.content_documents d ON d.id = p.content_document_id
        JOIN public.school_curriculum_assignments a
          ON a.curriculum_version_id = p.curriculum_version_id
         AND a.school_id = ${numericSchoolId}
         AND a.status = 'ACTIVE'
         AND a.effective_from <= CURRENT_DATE
         AND (a.effective_until IS NULL OR a.effective_until >= CURRENT_DATE)
        JOIN public.curriculum_versions v
          ON v.id = p.curriculum_version_id
         AND v.status IN ('PUBLISHED', 'SUPERSEDED')
        LEFT JOIN public.curriculum_release_chapters r
          ON r.curriculum_version_id=p.curriculum_version_id
         AND r.master_chapter_id=p.master_chapter_id
         AND r.content_document_id=p.content_document_id
        JOIN public.academic_years ay
          ON ay.id = a.academic_year_id
         AND ay.school_id = ${numericSchoolId}
         AND ay.deleted_at IS NULL
         AND CURRENT_DATE BETWEEN ay.start_date AND ay.end_date
        WHERE (${academicYearId}::uuid IS NULL OR a.academic_year_id=${academicYearId})
          AND (p.master_chapter_id = ${chapterId} OR r.stable_chapter_id=(
          SELECT stable_chapter_id FROM public.curriculum_master_chapters WHERE id=${chapterId}
        ))
          AND p.is_current = true
          AND (v.release_policy='LEGACY_STREAM' OR r.content_document_id IS NOT NULL)
        ORDER BY ay.start_date DESC
        LIMIT 1
      `;
      return row || null;
    },
  };
}

async function cloneVersionContent(tx, sourceVersionId, targetVersionId, internalUserId) {
  const offeringMap=new Map(),unitMap=new Map(),chapterMap=new Map(),contentMap=new Map();
  const offerings = await tx`SELECT * FROM public.curriculum_offerings WHERE curriculum_version_id = ${sourceVersionId} ORDER BY sequence`;
  for (const off of offerings) {
    const [newOff] = await tx`
      INSERT INTO public.curriculum_offerings (
        curriculum_version_id, standard_grade_level, canonical_subject_code,
        canonical_subject_name, subject_type, sequence, weekly_periods, metadata
      ) VALUES (
        ${targetVersionId}, ${off.standard_grade_level}, ${off.canonical_subject_code},
        ${off.canonical_subject_name}, ${off.subject_type}, ${off.sequence}, ${off.weekly_periods}, ${off.metadata}
      )
      RETURNING id
    `;
    offeringMap.set(off.id,newOff.id);
    const units = await tx`SELECT * FROM public.curriculum_master_units WHERE offering_id = ${off.id} ORDER BY sequence`;
    for (const unit of units) {
      const [newUnit] = await tx`
        INSERT INTO public.curriculum_master_units (
          offering_id, code, title, description, sequence, estimated_periods, metadata,stable_unit_id
        ) VALUES (
          ${newOff.id}, ${unit.code}, ${unit.title}, ${unit.description}, ${unit.sequence}, ${unit.estimated_periods}, ${unit.metadata},${unit.stable_unit_id}
        )
        RETURNING id
      `;
      unitMap.set(unit.id,newUnit.id);
      const chapters = await tx`SELECT * FROM public.curriculum_master_chapters WHERE unit_id = ${unit.id} ORDER BY sequence`;
      for (const chapter of chapters) {
        const [newChapter] = await tx`
          INSERT INTO public.curriculum_master_chapters (
            unit_id, code, title, description, sequence, estimated_periods, difficulty_level, metadata, stable_chapter_id
          ) VALUES (
            ${newUnit.id}, ${chapter.code}, ${chapter.title}, ${chapter.description}, ${chapter.sequence},
            ${chapter.estimated_periods}, ${chapter.difficulty_level}, ${chapter.metadata}, ${chapter.stable_chapter_id}
          )
          RETURNING id
        `;
        chapterMap.set(chapter.id,newChapter.id);
        const [source] = await tx`
          SELECT d.* FROM public.content_documents d JOIN public.content_document_publications p ON p.content_document_id=d.id
          WHERE p.curriculum_version_id=${sourceVersionId} AND p.master_chapter_id=${chapter.id} AND p.is_current=true
          LIMIT 1
        `;
        if (source) {
          const cloned = structuredClone(source.document);
          for (const block of Object.values(cloned.blocks)) {
            if (block.curriculum?.chapterId === chapter.id) block.curriculum.chapterId=newChapter.id;
          }
          for(const content of Object.values(cloned.nativeContent||{})){
            if(content.curriculum?.chapterId===chapter.id)content.curriculum.chapterId=newChapter.id;
          }
          const parsed = parseChapterFramework(cloned);
          const checksum=checksumOf(parsed);
          const [draft] = await tx`INSERT INTO public.content_documents
            (master_chapter_id,revision,status,document,checksum,created_by_internal_user_id,updated_by_internal_user_id,schema_version)
            VALUES (${newChapter.id},1,'draft',${tx.json(parsed)},${checksum},${internalUserId},${internalUserId},${parsed.schemaVersion}) RETURNING id`;
          contentMap.set(chapter.id,{id:draft.id,checksum});
          await tx`INSERT INTO public.content_document_edits(content_document_id,edit_version,document,checksum,actor_internal_user_id)
            VALUES (${draft.id},1,${tx.json(parsed)},${checksum},${internalUserId})`;
        }
        const lessons = await tx`SELECT * FROM public.curriculum_master_lessons WHERE chapter_id = ${chapter.id} ORDER BY sequence`;
        for (const lesson of lessons) {
          const [newLesson] = await tx`
            INSERT INTO public.curriculum_master_lessons (
              chapter_id, code, title, description, sequence, lesson_type,
              estimated_minutes, teacher_guidance, student_summary, prerequisite_notes, is_optional, metadata,stable_lesson_id
            ) VALUES (
              ${newChapter.id}, ${lesson.code}, ${lesson.title}, ${lesson.description}, ${lesson.sequence}, ${lesson.lesson_type},
              ${lesson.estimated_minutes}, ${lesson.teacher_guidance}, ${lesson.student_summary}, ${lesson.prerequisite_notes},
              ${lesson.is_optional}, ${lesson.metadata},${lesson.stable_lesson_id}
            )
            RETURNING id
          `;
          await tx`
            INSERT INTO public.curriculum_lesson_objectives (lesson_id, objective_id)
            SELECT ${newLesson.id}, objective_id FROM public.curriculum_lesson_objectives WHERE lesson_id = ${lesson.id}
          `;
          await tx`
            INSERT INTO public.curriculum_lesson_competencies (lesson_id, competency_id)
            SELECT ${newLesson.id}, competency_id FROM public.curriculum_lesson_competencies WHERE lesson_id = ${lesson.id}
          `;
          await tx`
            INSERT INTO public.curriculum_lesson_activities (lesson_id, activity_id, sequence)
            SELECT ${newLesson.id}, activity_id, sequence FROM public.curriculum_lesson_activities WHERE lesson_id = ${lesson.id}
          `;
          await tx`
            INSERT INTO public.curriculum_lesson_assessments (lesson_id, assessment_id)
            SELECT ${newLesson.id}, assessment_id FROM public.curriculum_lesson_assessments WHERE lesson_id = ${lesson.id}
          `;
          await tx`
            INSERT INTO public.curriculum_lesson_resources (lesson_id, resource_id)
            SELECT ${newLesson.id}, resource_id FROM public.curriculum_lesson_resources WHERE lesson_id = ${lesson.id}
          `;
        }
      }
    }
  }
  const books=await tx`SELECT b.id,b.offering_id,b.stable_book_id,r.document FROM public.curriculum_release_books p
    JOIN public.curriculum_books b ON b.id=p.book_id JOIN public.curriculum_book_revisions r ON r.book_id=p.book_id AND r.revision=p.revision
    WHERE p.curriculum_version_id=${sourceVersionId} ORDER BY b.id`;
  for(const source of books){
    const bookId=crypto.randomUUID(),document=structuredClone(source.document);
    document.chapterIds=document.chapterIds.map(id=>chapterMap.get(id));
    if(document.chapterIds.some(id=>!id))throw fail(409,'BOOK_FORK_INCOMPLETE','Published book references missing chapters');
    for(const chapter of document.settings.chapterIndex||[]){
      if(chapterMap.has(chapter.id))chapter.id=chapterMap.get(chapter.id);
      chapter.centralChapterId=chapterMap.get(chapter.centralChapterId)||chapter.centralChapterId;
      chapter.unitId=unitMap.get(chapter.unitId)||chapter.unitId;
    }
    for(const unit of document.settings.units||[]){unit.id=unitMap.get(unit.id)||unit.id;unit.chapterIds=unit.chapterIds.map(id=>chapterMap.get(id)||id);}
    const checksum=checksumOf(document);
    await tx`INSERT INTO public.curriculum_books(id,curriculum_version_id,offering_id,stable_book_id,title,language,book_type,edition,revision,checksum,document,created_by_internal_user_id)
      VALUES(${bookId},${targetVersionId},${offeringMap.get(source.offering_id)},${source.stable_book_id},${document.title},${document.language},${document.bookType},${document.edition},1,${checksum},${tx.json(document)},${internalUserId})`;
    await tx`INSERT INTO public.curriculum_book_revisions(book_id,revision,document,checksum,actor_internal_user_id) VALUES(${bookId},1,${tx.json(document)},${checksum},${internalUserId})`;
    for(const [sequence,id] of document.chapterIds.entries())await tx`INSERT INTO public.curriculum_book_chapters(book_id,master_chapter_id,sequence) VALUES(${bookId},${id},${sequence})`;
    const layouts=await tx`SELECT l.* FROM public.curriculum_release_layouts p JOIN public.curriculum_layout_revisions l ON l.id=p.layout_revision_id WHERE p.curriculum_version_id=${sourceVersionId} AND p.book_id=${source.id}`;
    for(const original of layouts){
      const layout=structuredClone(original.layout),chapterId=chapterMap.get(original.master_chapter_id),content=contentMap.get(original.master_chapter_id);
      if(!chapterId||!content)throw fail(409,'BOOK_FORK_INCOMPLETE','Published layout has no content checkpoint');
      layout.bookId=bookId;layout.chapterId=chapterId;
      for(const page of layout.pages){if(page.settings?.chapterId===original.master_chapter_id)page.settings.chapterId=chapterId;}
      await tx`INSERT INTO public.curriculum_layout_revisions(book_id,master_chapter_id,revision,layout_schema_version,layout,checksum,content_document_id,content_edit_version,content_checksum,actor_internal_user_id)
        VALUES(${bookId},${chapterId},1,${layout.layoutSchemaVersion},${tx.json(layout)},${checksumOf(layout)},${content.id},1,${content.checksum},${internalUserId})`;
    }
    await validateBookLinks(tx,bookId,document);
  }
  if(books.length)await tx`UPDATE public.curriculum_versions SET publication_profile='BOOK' WHERE id=${targetVersionId}`;

}
