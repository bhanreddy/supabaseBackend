import {readFileSync} from 'node:fs';
import { VERSION, fail, gradeOf, hash, extractPassages, sessionSchema, customSchema } from './contracts.js';

const ASSESSMENT_CONFIG=JSON.parse(readFileSync(new URL('./assessmentConfig.json',import.meta.url),'utf8'));
if(ASSESSMENT_CONFIG.version!==VERSION)throw new Error('Fluency configuration version mismatch');

export function createFluencyService(sql, { publishedChapter, clock = () => Date.now() } = {}) {
  async function access(scope, requireFluency = true) {
    const {schoolId,ownerId,studentId} = scope;
    const [row] = await sql`SELECT s.id,c.name AS class_name,c.code AS class_code,se.academic_year_id,
      EXISTS(SELECT 1 FROM parents p JOIN student_parents sp ON sp.parent_id=p.id AND sp.deleted_at IS NULL
        WHERE p.person_id=u.person_id AND p.school_id=${schoolId} AND p.deleted_at IS NULL
        AND sp.student_id=s.id AND sp.school_id=s.school_id
        AND (sp.valid_from IS NULL OR sp.valid_from<=CURRENT_DATE)
        AND (sp.valid_to IS NULL OR sp.valid_to>=CURRENT_DATE)) AS guardian
      FROM students s JOIN users u ON u.id=${ownerId} AND u.school_id=s.school_id AND u.deleted_at IS NULL
      JOIN student_enrollments se ON se.student_id=s.id AND se.school_id=s.school_id AND se.status='active' AND se.deleted_at IS NULL
        AND se.start_date<=CURRENT_DATE AND (se.end_date IS NULL OR se.end_date>=CURRENT_DATE)
      JOIN academic_years y ON y.id=se.academic_year_id AND y.school_id=s.school_id AND y.deleted_at IS NULL AND CURRENT_DATE BETWEEN y.start_date AND y.end_date
      JOIN class_sections cs ON cs.id=se.class_section_id AND cs.school_id=s.school_id AND cs.academic_year_id=se.academic_year_id AND cs.deleted_at IS NULL
      JOIN classes c ON c.id=cs.class_id AND c.school_id=s.school_id AND c.deleted_at IS NULL
      WHERE s.school_id=${schoolId} AND s.id=${studentId} AND s.deleted_at IS NULL AND s.status_id=1
      AND (s.person_id=u.person_id OR EXISTS(SELECT 1 FROM parents p JOIN student_parents sp ON sp.parent_id=p.id AND sp.deleted_at IS NULL
        WHERE p.person_id=u.person_id AND p.school_id=${schoolId} AND p.deleted_at IS NULL
        AND sp.student_id=s.id AND sp.school_id=s.school_id
        AND (sp.valid_from IS NULL OR sp.valid_from<=CURRENT_DATE)
        AND (sp.valid_to IS NULL OR sp.valid_to>=CURRENT_DATE))) LIMIT 1`;
    if (!row) throw fail(403,'CHILD_ACCESS_DENIED','This child is not accessible to this account');
    const grade = gradeOf(row.class_code) ?? gradeOf(row.class_name);
    if (!grade) throw fail(422,'UNSUPPORTED_GRADE','Fluency supports Nursery through Class 5');
    const [enabled] = await sql`SELECT enabled FROM school_feature_flags WHERE school_id=${schoolId} AND role='student' AND feature_key='fluency_improver' LIMIT 1`;
    if (requireFluency && enabled?.enabled !== true) throw fail(403,'FEATURE_DISABLED','Fluency practice is not enabled for this school');
    return {...row, grade};
  }
  async function passages(scope, chapterId) {
    const child = await access(scope);
    const row = await publishedChapter({schoolId:scope.schoolId,chapterId,academicYearId:child.academic_year_id});
    if (!row || (gradeOf(row.document?.config?.grade) !== child.grade)) throw fail(404,'PASSAGE_UNAVAILABLE','No authorized passage is available for this child');
    if (hash(row.document) !== row.checksum) throw fail(503,'CONTENT_INTEGRITY_FAILED','Published passage failed its integrity check');
    return extractPassages(row.document, {chapterId:row.chapter_id, version:row.checksum, revision:row.revision,
      curriculumVersionId:row.curriculum_version_id, subject:row.document.config.subject, grade:child.grade, title:row.document.config.title});
  }
  return {
    access, passages,
    async configuration(scope) {await access(scope);return ASSESSMENT_CONFIG;},
    async bootstrap(scope) {
      const child = await access(scope);
      // Discover real chapter identifiers only; full documents are fetched individually with integrity checks.
      const chapters = await sql`SELECT DISTINCT p.master_chapter_id AS id,ch.title,o.canonical_subject_name AS subject
        FROM content_document_publications p JOIN curriculum_versions v ON v.id=p.curriculum_version_id AND v.status IN ('PUBLISHED','SUPERSEDED')
        LEFT JOIN curriculum_release_chapters r ON r.curriculum_version_id=p.curriculum_version_id AND r.master_chapter_id=p.master_chapter_id AND r.content_document_id=p.content_document_id
        JOIN curriculum_master_chapters ch ON ch.id=p.master_chapter_id
        JOIN curriculum_master_units u ON u.id=ch.unit_id JOIN curriculum_offerings o ON o.id=u.offering_id
        JOIN school_curriculum_assignments a ON a.curriculum_version_id=p.curriculum_version_id AND a.school_id=${scope.schoolId}
        JOIN academic_years y ON y.id=a.academic_year_id AND y.school_id=a.school_id AND y.deleted_at IS NULL
        WHERE p.is_current=true AND (v.release_policy='LEGACY_STREAM' OR r.content_document_id IS NOT NULL) AND a.academic_year_id=${child.academic_year_id} AND a.status='ACTIVE' AND a.effective_from<=CURRENT_DATE
        AND (a.effective_until IS NULL OR a.effective_until>=CURRENT_DATE) AND CURRENT_DATE BETWEEN y.start_date AND y.end_date
        AND (o.standard_grade_level=${child.grade} OR o.standard_grade_level=${child.grade.startsWith('C') ? 'GRADE_'+child.grade.slice(1) : child.grade})
        ORDER BY ch.title,p.master_chapter_id LIMIT 100`;
      const [consent]=await sql`SELECT id,version FROM fluency_consents WHERE school_id=${scope.schoolId} AND owner_id=${scope.ownerId}
        AND student_id=${scope.studentId} AND revoked_at IS NULL ORDER BY granted_at DESC,id DESC LIMIT 1`;
      return {studentId:scope.studentId, schoolId:scope.schoolId, grade:child.grade, configVersion:VERSION, configuration:ASSESSMENT_CONFIG,
        leaseExpiresAt:new Date(clock()+24*60*60*1000).toISOString(), chapters, consent:consent??null, microphoneConsentEligible:child.guardian===true};
    },
    async consent(scope) {
      const child = await access(scope);
      if (!child.guardian) throw fail(403,'PARENT_REQUIRED','A linked parent must grant microphone consent');
      const [row] = await sql`INSERT INTO fluency_consents(school_id,owner_id,student_id,version)
        VALUES(${scope.schoolId},${scope.ownerId},${scope.studentId},'parent-microphone-1') RETURNING id,version,granted_at`;
      return row;
    },
    async revokeConsent(scope) {
      await access(scope);
      await sql.begin(async tx => {
        await tx`UPDATE fluency_consents SET revoked_at=now() WHERE school_id=${scope.schoolId} AND owner_id=${scope.ownerId} AND student_id=${scope.studentId} AND revoked_at IS NULL`;
        await tx`UPDATE fluency_sessions SET deleted_at=now(),result='{}'::jsonb WHERE school_id=${scope.schoolId} AND owner_id=${scope.ownerId} AND student_id=${scope.studentId}`;
      });
    },
    async submit(scope, body) {
      const child = await access(scope), result=sessionSchema.parse(body);
      if (result.grade!==child.grade) throw fail(422,'GRADE_MISMATCH','Grade does not match child enrollment');
      if (Date.parse(result.endedAt)>clock()+5*60*1000) throw fail(422,'INVALID_SESSION_TIME','Session time is in the future');
      if (result.mode==='textbook'||(result.contentId && !result.contentId.startsWith('custom:'))) {
        const [chapterId] = result.contentId.split(':');
        const authorized=await passages(scope,chapterId);
        if (!authorized.some(p=>p.id===result.contentId && p.version===result.contentVersion)) throw fail(403,'CONTENT_ACCESS_DENIED','Passage is no longer authorized');
      }
      return sql.begin(async tx=> {
        if (result.mode!=='tap') {
          const [consent]=await tx`SELECT id FROM fluency_consents WHERE school_id=${scope.schoolId} AND owner_id=${scope.ownerId}
            AND student_id=${scope.studentId} AND id=${result.consentId} AND revoked_at IS NULL FOR SHARE`;
          if (!consent) throw fail(403,'CONSENT_REQUIRED','Current parental microphone consent required');
        }
        return savePractice(tx,scope,result);
      });
    },
    async history(scope, before, limit=20) {
      await access(scope);
      const rows=await sql`SELECT client_session_id,created_at,result FROM fluency_sessions
        WHERE school_id=${scope.schoolId} AND owner_id=${scope.ownerId} AND student_id=${scope.studentId}
        AND deleted_at IS NULL AND expires_at>now() AND (${before?.at ?? null}::timestamptz IS NULL OR (created_at,client_session_id)<(${before?.at ?? null}::timestamptz,${before?.id ?? null}::uuid))
        ORDER BY created_at DESC,client_session_id DESC LIMIT ${limit+1}`;
      const items=rows.slice(0,limit),last=items.at(-1);
      return {items,next:rows.length>limit ? {at:last.created_at,id:last.client_session_id}:null};
    },
    async removeSession(scope,sessionId) {
      await access(scope);
      // A tombstone also blocks a result queued before deletion from creating a fresh row.
      await sql`INSERT INTO fluency_sessions(school_id,owner_id,student_id,client_session_id,payload_hash,result,deleted_at)
        VALUES(${scope.schoolId},${scope.ownerId},${scope.studentId},${sessionId},${'0'.repeat(64)},'{}'::jsonb,now())
        ON CONFLICT(school_id,owner_id,student_id,client_session_id) DO UPDATE SET result='{}'::jsonb,deleted_at=now()`;
    },
    async saveText(scope,body) {
      await access(scope);const value=customSchema.parse(body);
      const rows=await sql`INSERT INTO fluency_custom_texts(school_id,owner_id,student_id,id,text_content)
        VALUES(${scope.schoolId},${scope.ownerId},${scope.studentId},${value.id},${value.text})
        ON CONFLICT(school_id,owner_id,student_id,id) DO UPDATE SET text_content=EXCLUDED.text_content,updated_at=now()
        WHERE fluency_custom_texts.deleted_at IS NULL RETURNING id,updated_at`;
      if (!rows.length) throw fail(410,'TEXT_DELETED','Use a new ID to save a deleted text');return rows[0];
    },
    async texts(scope,before,limit=20) {
      await access(scope);
      const rows=await sql`SELECT id,text_content,updated_at FROM fluency_custom_texts WHERE school_id=${scope.schoolId}
        AND owner_id=${scope.ownerId} AND student_id=${scope.studentId} AND deleted_at IS NULL
        AND (${before?.at??null}::timestamptz IS NULL OR (updated_at,id)<(${before?.at??null}::timestamptz,${before?.id??null}::uuid))
        ORDER BY updated_at DESC,id DESC LIMIT ${limit+1}`;
      const items=rows.slice(0,limit),last=items.at(-1);
      return {items,next:rows.length>limit?{at:last.updated_at,id:last.id}:null};
    },
    async removeText(scope,textId) {
      await access(scope);
      await sql`INSERT INTO fluency_custom_texts(school_id,owner_id,student_id,id,text_content,deleted_at)
        VALUES(${scope.schoolId},${scope.ownerId},${scope.studentId},${textId},NULL,now())
        ON CONFLICT(school_id,owner_id,student_id,id) DO UPDATE SET text_content=NULL,deleted_at=now(),updated_at=now()`;
    },
  };
}

export async function savePractice(tx,scope,result) {
  const digest=hash(result);
  const [inserted]=await tx`INSERT INTO fluency_sessions(school_id,owner_id,student_id,client_session_id,payload_hash,result)
    VALUES(${scope.schoolId},${scope.ownerId},${scope.studentId},${result.clientSessionId},${digest},${tx.json(result)})
    ON CONFLICT DO NOTHING RETURNING client_session_id,created_at`;
  const [row]=inserted ? [inserted] : await tx`SELECT client_session_id,created_at,payload_hash,deleted_at FROM fluency_sessions
    WHERE school_id=${scope.schoolId} AND owner_id=${scope.ownerId} AND student_id=${scope.studentId} AND client_session_id=${result.clientSessionId}`;
  if (row.deleted_at) throw fail(410,'SESSION_DELETED','Deleted sessions cannot be replayed');
  if (!inserted && row.payload_hash!==digest) throw fail(409,'IDEMPOTENCY_CONFLICT','Session ID already has a different result');
  return {...row,payload_hash:undefined,clientReported:true};
}
