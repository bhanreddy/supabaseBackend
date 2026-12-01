import { QuestionSchema, createResourceRevisionService } from '../curriculum/resourceRevisionService.js';
import { resolvePlatformActor, writeAudit } from '../curriculum/curriculumAuthoringService.js';
import { authoringError as fail, reserveReceipt, requireBase } from '../curriculum/authoringReceipt.js';
import { BankQuerySchema, DestinationSchema, validateBankSemantics } from './contracts.js';

const normalized=value=>String(value||'').toLowerCase().replace(/[^a-z0-9]/g,'');
export function createQuestionBankService(sql, options={}) {
  const resources=createResourceRevisionService(sql,options);
  async function destinations({search='',versionId=null}={}) {
    if(typeof search!=='string'||search.length>200)throw fail(422,'INVALID_SEARCH','Search must be under 200 characters');
    return sql`SELECT ch.id AS chapter_id,ch.title AS chapter_title,ch.code AS chapter_code,o.id AS offering_id,o.standard_grade_level AS grade,
      o.canonical_subject_name AS subject,v.id AS version_id,v.version_label,v.release_name,v.metadata AS version_metadata,v.status AS version_status,
      p.id AS product_id,p.name AS product,p.board_or_framework AS board,p.default_language AS language
      FROM public.curriculum_master_chapters ch JOIN public.curriculum_master_units u ON u.id=ch.unit_id
      JOIN public.curriculum_offerings o ON o.id=u.offering_id JOIN public.curriculum_versions v ON v.id=o.curriculum_version_id
      JOIN public.curriculum_products p ON p.id=v.curriculum_product_id
      WHERE (${versionId}::uuid IS NULL OR v.id=${versionId}) AND (ch.title ILIKE ${'%'+search+'%'} OR p.name ILIKE ${'%'+search+'%'})
      ORDER BY p.name,v.created_at DESC,o.sequence,ch.sequence LIMIT 100`;
  }
  async function resolveDestination(destination,source,{write=false}={}) {
    const parsed=DestinationSchema.parse(destination),rows=await destinations({versionId:parsed.versionId}),row=rows.find(r=>r.chapter_id===parsed.chapterId);
    if(!row)throw fail(422,'DESTINATION_NOT_FOUND','Choose a chapter in the selected curriculum version');
    if(write&&!['DRAFT','CHANGES_REQUESTED','PUBLISHED','SUPERSEDED'].includes(row.version_status))throw fail(409,'DESTINATION_FROZEN','Choose an editable bank outside an active review or withdrawal');
    if(source){
      const mismatches=[];
      if(!normalized(row.board).includes('telangana')||!normalized(source.board_or_authority).includes('telangana'))mismatches.push('board');
      if(normalized(row.grade).replace(/^(grade|class)/,'')!==String(source.class))mismatches.push('grade');
      if(!normalized(row.subject).includes('biolog')&&!normalized(row.subject).includes('bioscience'))mismatches.push('subject');
      if(normalized(row.chapter_title)!==normalized(source.chapter.title))mismatches.push('chapter');
      if(row.language!==source.language||parsed.language!==source.language)mismatches.push('language/medium');
      const edition=String(row.version_metadata?.edition||row.release_name||'');
      if(!edition.includes('2026-27'))mismatches.push('edition (set version metadata.edition or release name to 2026-27)');
      if(mismatches.length)throw Object.assign(fail(422,'DESTINATION_CONTEXT_MISMATCH','Destination differs from the bundle; choose the matching book and edition'),{details:mismatches});
    }
    return row;
  }
  async function list(input={}) {
    const q=BankQuerySchema.parse(input),rows=await sql`WITH filtered AS (
      SELECT e.question_id AS id,e.external_code AS code,e.chapter_id,e.language,r.revision,r.checksum,r.document->>'title' AS title,
      r.document->>'type' AS type,r.document->>'marks' AS marks,r.document->'metadata'->'bank'->>'pedagogicalType' AS pedagogical_type,
      r.document->'metadata'->'bank'->>'difficulty' AS difficulty,r.document->'metadata'->'bank'->>'bloom' AS bloom,
      COALESCE(rv.action,'draft') AS review_state,jsonb_array_length(COALESCE(r.document->'assets','[]'))>0 AS visual,
      (SELECT count(*)::int FROM public.curriculum_question_asset_links l WHERE l.question_id=e.question_id AND l.question_revision=r.revision AND l.role='student') AS student_assets,
      r.created_at
      FROM public.curriculum_question_bank_entries e JOIN public.curriculum_questions cq ON cq.id=e.question_id AND cq.archived_at IS NULL
      JOIN public.curriculum_master_chapters ch ON ch.id=e.chapter_id JOIN public.curriculum_master_units u ON u.id=ch.unit_id
      JOIN public.curriculum_offerings o ON o.id=u.offering_id JOIN public.curriculum_versions v ON v.id=o.curriculum_version_id JOIN public.curriculum_products p ON p.id=v.curriculum_product_id
      JOIN LATERAL(SELECT * FROM public.curriculum_question_revisions qr WHERE qr.question_id=e.question_id ORDER BY revision DESC LIMIT 1) r ON true
      LEFT JOIN LATERAL(SELECT action FROM public.curriculum_question_reviews WHERE question_id=e.question_id AND revision=r.revision ORDER BY created_at DESC,id DESC LIMIT 1) rv ON true
      WHERE (${q.chapterId||null}::uuid IS NULL OR e.chapter_id=${q.chapterId||null}) AND (${q.versionId||null}::uuid IS NULL OR v.id=${q.versionId||null})
      AND (${q.productId||null}::uuid IS NULL OR p.id=${q.productId||null}) AND (${q.language}='' OR e.language=${q.language})
      AND (${q.board}='' OR p.board_or_framework ILIKE ${'%'+q.board+'%'}) AND (${q.grade}='' OR o.standard_grade_level=${q.grade})
      AND (${q.subject}='' OR o.canonical_subject_name ILIKE ${'%'+q.subject+'%'})
      AND (${q.search}='' OR e.external_code ILIKE ${'%'+q.search+'%'} OR r.document->>'prompt' ILIKE ${'%'+q.search+'%'})
    ), matched AS (SELECT * FROM filtered WHERE
      (${q.pedagogicalType||''}='' OR pedagogical_type=${q.pedagogicalType||''}) AND (${q.difficulty||''}='' OR difficulty=${q.difficulty||''})
      AND (${q.bloom||''}='' OR bloom=${q.bloom||''}) AND (${q.state||''}='' OR review_state=${q.state||''})
      AND (${q.visual||''}='' OR visual=(${q.visual||''}='yes')))
      SELECT *,count(*) OVER()::int AS total,count(*) FILTER(WHERE review_state='draft') OVER()::int AS draft_count,
      count(*) FILTER(WHERE review_state='reviewed') OVER()::int AS reviewed_count,count(*) FILTER(WHERE review_state='approved') OVER()::int AS approved_count,
      count(*) FILTER(WHERE visual) OVER()::int AS visual_count FROM matched ORDER BY code,id LIMIT ${q.limit+1} OFFSET ${q.offset}`;
    const first=rows[0];
    return {items:rows.slice(0,q.limit).map(({total,draft_count,reviewed_count,approved_count,visual_count,...item})=>item),total:first?.total||0,
      summary:{draft:first?.draft_count||0,reviewed:first?.reviewed_count||0,approved:first?.approved_count||0,visual:first?.visual_count||0},next_offset:rows.length>q.limit?q.offset+q.limit:null};
  }
  async function detail(questionId,revision) {
    const [entry]=await sql`SELECT * FROM public.curriculum_question_bank_entries WHERE question_id=${questionId}`;
    if(!entry)throw fail(404,'QUESTION_NOT_FOUND','Question is not in the chapter bank');
    const row=await resources.loadQuestion(questionId,revision);
    const history=await sql`SELECT revision,checksum,created_at,actor_internal_user_id FROM public.curriculum_question_revisions WHERE question_id=${questionId} ORDER BY revision DESC LIMIT 100`;
    const reviews=await sql`SELECT id,revision,action,actor_id,reason,content_checked,assets_checked,created_at FROM public.curriculum_question_reviews WHERE question_id=${questionId} ORDER BY created_at DESC,id DESC LIMIT 100`;
    return {...row,entry,history,reviews,review_state:reviews.find(r=>r.revision===row.revision)?.action||'draft'};
  }
  async function save(input) {
    const current=await detail(input.questionId),parsed=QuestionSchema.parse(input.document);validateBankSemantics(parsed);
    if(parsed.metadata.bank?.externalCode!==current.entry.external_code||parsed.language!==current.entry.language||parsed.metadata.bank?.sourceNamespace!==current.entry.source_namespace)
      throw fail(422,'QUESTION_IDENTITY_IMMUTABLE','Keep the external code, source and language of this question');
    return resources.saveQuestion({...input,document:parsed});
  }
  async function review({questionId,revision,action,reason,contentChecked,assetsChecked,base,actorId,requestId,idempotencyKey}) {
    const actor=await resolvePlatformActor(sql,actorId);
    if(!['reviewed','approved','changes_requested'].includes(action)||typeof reason!=='string'||!reason.trim()||reason.length>2000)throw fail(422,'REVIEW_INVALID','Record the review decision and reason');
    return sql.begin(async tx=>{
      const receipt=await reserveReceipt(tx,actorId,'question.review',idempotencyKey,{questionId,revision,action,reason,contentChecked,assetsChecked,base});if(receipt.replay)return receipt.replay;
      const [latest]=await tx`SELECT r.* FROM public.curriculum_questions q JOIN LATERAL(SELECT * FROM public.curriculum_question_revisions WHERE question_id=q.id ORDER BY revision DESC LIMIT 1) r ON true WHERE q.id=${questionId} FOR UPDATE OF q`;
      if(!latest||latest.revision!==revision)throw fail(409,'REVIEW_REVISION_CHANGED','Review the current revision before recording a decision');requireBase(base,latest,'QUESTION');
      if(action!=='changes_requested'&&(!contentChecked||!assetsChecked))throw fail(422,'REVIEW_CHECKLIST_REQUIRED','Complete the content and asset checks');
      validateBankSemantics(latest.document);
      if(action==='approved'){
        const [previous]=await tx`SELECT action FROM public.curriculum_question_reviews WHERE question_id=${questionId} AND revision=${revision} ORDER BY created_at DESC,id DESC LIMIT 1`;
        if(previous?.action!=='reviewed')throw fail(409,'REVIEW_REQUIRED','Record an independent review before approval');
        if(latest.actor_internal_user_id===actorId)throw fail(403,'INDEPENDENT_APPROVAL_REQUIRED','Another authorized reviewer must approve the author’s revision');
      }
      const [row]=await tx`INSERT INTO public.curriculum_question_reviews(question_id,revision,action,actor_id,reason,content_checked,assets_checked)
        VALUES(${questionId},${revision},${action},${actorId},${reason.trim()},${!!contentChecked},${!!assetsChecked}) RETURNING *`;
      await writeAudit(tx,{internalUserId:actor.internalUserId,action:'CURRICULUM_QUESTION_REVIEW',entityType:'QUESTION',entityId:questionId,afterState:{revision,action},reason,requestId});return receipt.finish(row);
    });
  }
  return {destinations,resolveDestination,list,detail,save,review,resources};
}
