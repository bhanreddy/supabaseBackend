import crypto from 'node:crypto';
import { checksumOf } from '../curriculum/chapterFrameworkSchema.js';
import { validateBankSemantics } from '../questionBank/contracts.js';
import { bankError as fail } from './bankSelector.js';
export function stableId(name){const h=crypto.createHash('sha256').update(name).digest('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;}
/** Operator-only service, never mounted as a school HTTP upload endpoint.
 * Byte staging is outside the transaction; a failed DB commit leaves only
 * content-addressed private objects and can be replayed without new identities. */
export async function importPaperForgeBank({sql,store,bundle,files,operator,schoolIds}){
  if(typeof operator!=='string'||!operator.trim()||!Array.isArray(schoolIds)||!schoolIds.length||schoolIds.some(id=>!Number.isSafeInteger(id)||id<=0))throw fail(422,'PF_IMPORT_SCOPE_REQUIRED','Record an operator and explicit school IDs');
  if(bundle.preview.errors.length||bundle.preview.assetErrors.length||bundle.preview.blocked||bundle.records.length!==bundle.preview.total||bundle.preview.contentVerified!==bundle.records.length)throw fail(422,'PF_BUNDLE_BLOCKED','Fix all question, content and image verification errors before importing');
  const historicalQuestions = bundle.records.filter(record => record.document.metadata.bank.teacherMetadata?.exam_origins).length;
  const bankId=stableId(`paperforge:${bundle.packageId}:${bundle.packageHash}`),assets=new Map();
  for(const a of bundle.assets){
    const id=stableId(`${bankId}:${a.key}:${a.png_sha256}`),key=`${store.prefix}/paperforge/${a.role}/${a.png_sha256}.png`,bytes=files.get(a.bytesPath);
    await store.putImmutable(key,bytes,'image/png');
    const persisted=await store.read(key,a.size);
    if(crypto.createHash('sha256').update(persisted).digest('hex')!==a.png_sha256)throw fail(503,'PF_STORAGE_VERIFICATION_FAILED','Stored figure bytes differ from the validated source');
    assets.set(a.key,{...a,id,storage_key:key,bucket:store.bucket});
  }
  const packageBytes=Buffer.from(JSON.stringify({adapter:bundle.adapter,packageHash:bundle.packageHash,fileHashes:bundle.fileHashes,provenance:bundle.provenance}));
  await store.putImmutable(`${store.prefix}/paperforge/packages/${bundle.packageHash}.json`,packageBytes,'application/json');
  return sql.begin(async tx=>{
    await tx`SELECT pg_advisory_xact_lock(hashtext('paperforge-bank-import'),hashtext(${bankId}))`;
    const active=await tx`SELECT id FROM public.schools WHERE id=ANY(${schoolIds}) AND is_active=true ORDER BY id FOR SHARE`;
    if(active.length!==new Set(schoolIds).size)throw fail(409,'PF_IMPORT_SCHOOL_CHANGED','An intended school is missing or inactive; refresh the school audit');
    const [prior]=await tx`SELECT id FROM public.paperforge_banks WHERE package_id=${bundle.packageId} AND package_hash=${bundle.packageHash}`;
    if(!prior){
      await tx`INSERT INTO public.paperforge_banks(id,package_id,package_hash,board,class_level,subject,language,edition,chapter,source,provenance,import_operator)
        VALUES(${bankId},${bundle.packageId},${bundle.packageHash},${bundle.source.board_or_authority},${String(bundle.source.class)},${bundle.source.subject},${bundle.source.language},${String(bundle.source.edition_evidence||'unknown')},${bundle.source.chapter.title},${tx.json(bundle.source)},${tx.json({adapter:bundle.adapter,fileHashes:bundle.fileHashes,companions:bundle.provenance,selfReviewOnly:true,humanApproval:false})},${operator})`;
      for(const a of assets.values())await tx`INSERT INTO public.paperforge_bank_assets(id,bank_id,logical_key,role,checksum,bucket,storage_key,size_bytes,width_px,height_px)
        VALUES(${a.id},${bankId},${a.key},${a.role},${a.png_sha256},${a.bucket},${a.storage_key},${a.size},${a.width_px},${a.height_px})`;
      const passageIds = new Map();
      for (const passage of bundle.passages ?? []) {
        const id = stableId(`${bankId}:passage:${passage.code}`);
        await tx`INSERT INTO public.paperforge_bank_passages(id,bank_id,external_code,title,kind,body,checksum,provenance)
          VALUES(${id},${bankId},${passage.code},${passage.title},${passage.kind},${passage.body},${passage.checksum},${tx.json(passage.provenance)})`;
        passageIds.set(passage.code, id);
      }
      for(const r of bundle.records){
        const d=structuredClone(r.document);d.assets=[];d.metadata.bank.assetIdentity={};
        for(const key of r.assetKeys){const a=assets.get(key);if(!a)throw fail(422,'PF_ASSET_MISSING','Validated figure missing');
          d.assets.push({assetId:a.id,revision:1,checksum:a.png_sha256,role:a.role,placement:a.placement,order:d.assets.filter(x=>x.role===a.role).length,alt:a.alt_text,printWidthMm:a.print_width_mm,printHeightMm:a.print_height_mm,pairId:`${bundle.packageId}:${a.asset_id}:r${a.revision}`});
          d.metadata.bank.assetIdentity[`${a.id}:1`]=a.asset_id;
        }
        validateBankSemantics(d);
        const id = stableId(`${bankId}:${r.code}`);
        const passageId = passageIds.get(d.metadata.passage_code);
        if (d.metadata.passage_code && !passageId) throw fail(422, 'PF_PASSAGE_MISSING', 'Question refers to an unavailable passage');
        if (passageId) {
          await tx`INSERT INTO public.paperforge_bank_questions(id,bank_id,external_code,pedagogical_type,marks,difficulty,bloom,document,checksum,passage_id)
            VALUES(${id},${bankId},${r.code},${d.metadata.bank.pedagogicalType},${d.marks},${d.metadata.bank.difficulty},${d.metadata.bank.bloom},${tx.json(d)},${checksumOf(d)},${passageId})`;
        } else {
          await tx`INSERT INTO public.paperforge_bank_questions(id,bank_id,external_code,pedagogical_type,marks,difficulty,bloom,document,checksum)
            VALUES(${id},${bankId},${r.code},${d.metadata.bank.pedagogicalType},${d.marks},${d.metadata.bank.difficulty},${d.metadata.bank.bloom},${tx.json(d)},${checksumOf(d)})`;
        }
      }
    }
    for(const schoolId of schoolIds)await tx`INSERT INTO public.paperforge_school_banks(school_id,bank_id,assigned_by) VALUES(${schoolId},${bankId},${operator}) ON CONFLICT(school_id,bank_id) DO NOTHING`;
    const [schema] = await tx`SELECT to_regprocedure('public.paperforge_index_bank_topics(uuid)') IS NOT NULL AS installed`;
    if (historicalQuestions && !schema.installed) {
      throw fail(409, 'PF_TOPIC_SCHEMA_REQUIRED', 'Apply the PaperForge template migration before importing past papers.');
    }
    if (schema.installed) {
      await tx`SELECT public.paperforge_index_bank_topics(${bankId}::uuid)`;
      await tx`SELECT public.paperforge_match_school_banks(${bankId}::uuid)`;
    }
    if (historicalQuestions) {
      const [mapped] = await tx`SELECT count(*)::int AS questions FROM public.paperforge_bank_question_topics topic
        JOIN public.paperforge_bank_questions q ON q.bank_id=topic.bank_id AND q.id=topic.question_id
        WHERE topic.bank_id=${bankId} AND q.document #> '{metadata,bank,teacherMetadata,exam_origins}' IS NOT NULL`;
      if (mapped.questions !== historicalQuestions) {
        throw fail(422, 'PF_HISTORICAL_TOPICS_INCOMPLETE', 'Every past question must be indexed under a chapter topic or subtopic.');
      }
    }
    const [counts]=await tx`SELECT (SELECT count(*)::int FROM public.paperforge_bank_questions WHERE bank_id=${bankId}) AS questions,(SELECT count(*)::int FROM public.paperforge_bank_assets WHERE bank_id=${bankId}) AS assets,(SELECT count(*)::int FROM public.paperforge_school_banks WHERE bank_id=${bankId} AND active) AS schools`;
    if(counts.questions!==bundle.records.length||counts.assets!==bundle.assets.length)throw fail(503,'PF_IMPORT_COUNT_MISMATCH','Stored bank is incomplete');
    let passages = 0;
    if (bundle.passages?.length) {
      const [linked] = await tx`SELECT count(*)::int AS passages, count(q.id)::int AS question_links
        FROM public.paperforge_bank_passages p
        LEFT JOIN public.paperforge_bank_questions q ON q.bank_id=p.bank_id AND q.passage_id=p.id
        WHERE p.bank_id=${bankId}`;
      if (linked.passages !== bundle.passages.length || linked.question_links !== linked.passages) {
        throw fail(503, 'PF_IMPORT_COUNT_MISMATCH', 'Stored reading passages or question links are incomplete');
      }
      passages = linked.passages;
    }
    return {bankId,packageHash:bundle.packageHash,...counts,passages,replayed:!!prior,reviewState:'READY_FOR_REVIEW',humanApproved:0};
  });
}
