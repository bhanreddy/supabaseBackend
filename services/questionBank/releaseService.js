import { checksumOf } from '../curriculum/chapterFrameworkSchema.js';
import { validateBankSemantics } from './contracts.js';
import { authoringError as fail } from '../curriculum/authoringReceipt.js';

export async function bankReleasePins(sql,versionId) {
  const [schema]=await sql`SELECT to_regclass('public.curriculum_question_bank_entries') AS present`;
  if(!schema.present)return {questions:[],assets:[]};
  const rows=await sql`SELECT e.question_id,e.chapter_id,r.revision,r.checksum,r.document,COALESCE(rv.action,'draft') AS state
    FROM public.curriculum_question_bank_entries e JOIN public.curriculum_master_chapters ch ON ch.id=e.chapter_id
    JOIN public.curriculum_master_units u ON u.id=ch.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id
    JOIN LATERAL(SELECT revision,checksum,document FROM public.curriculum_question_revisions WHERE question_id=e.question_id ORDER BY revision DESC LIMIT 1) r ON true
    LEFT JOIN LATERAL(SELECT action FROM public.curriculum_question_reviews WHERE question_id=e.question_id AND revision=r.revision ORDER BY created_at DESC,id DESC LIMIT 1) rv ON true
    WHERE o.curriculum_version_id=${versionId} ORDER BY e.external_code`;
  const assets=new Map();
  for(const q of rows){
    if(q.state!=='approved')throw fail(422,'QUESTION_APPROVAL_REQUIRED','Every included chapter-bank question requires explicit academic approval');
    if(checksumOf(q.document)!==q.checksum)throw fail(422,'QUESTION_CHECKSUM_INVALID','Question revision failed integrity validation');validateBankSemantics(q.document);
    for(const a of q.document.assets||[])assets.set(`${a.assetId}:${a.revision}:${a.checksum}`,a);
  }
  return {questions:rows.map(q=>({question_id:q.question_id,chapter_id:q.chapter_id,revision:q.revision,checksum:q.checksum})),assets:[...assets.values()]};
}
export async function sealQuestionBank(tx,versionId,evidence,{dryRun=false}={}) {
  const pins=await bankReleasePins(tx,versionId),assets=[];
  for(const pin of pins.assets){
    const verified=evidence?.get(`${pin.assetId}:${pin.revision}:${pin.checksum}`);
    if(!verified||Date.now()-verified.at>120000)throw fail(422,'ASSET_PREFLIGHT_STALE','Recheck the current question figures before publication');
    const [row]=await tx`SELECT bucket,storage_key,mime_type,size_bytes FROM public.curriculum_asset_revisions WHERE asset_id=${pin.assetId} AND revision=${pin.revision} AND checksum=${pin.checksum}`;
    if(!row||row.bucket!==verified.bucket||row.storage_key!==verified.key)throw fail(422,'ASSET_REVISION_UNAVAILABLE','Question figure differs from verified evidence');
    if(!dryRun)await tx`INSERT INTO public.curriculum_release_assets(curriculum_version_id,asset_id,revision,checksum) VALUES(${versionId},${pin.assetId},${pin.revision},${pin.checksum}) ON CONFLICT DO NOTHING`;
    assets.push({asset_id:pin.assetId,revision:pin.revision,checksum:pin.checksum,role:pin.role,...row});
  }
  if(!dryRun)for(const q of pins.questions)await tx`INSERT INTO public.curriculum_release_questions(curriculum_version_id,question_id,revision,checksum) VALUES(${versionId},${q.question_id},${q.revision},${q.checksum}) ON CONFLICT DO NOTHING`;
  return {questions:pins.questions,assets};
}
