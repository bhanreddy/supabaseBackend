import { inflateRawSync } from 'node:zlib';
import { readFile, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { QuestionSchema } from '../curriculum/resourceRevisionService.js';
import { authoringError as fail } from '../curriculum/authoringReceipt.js';
import { conceptKeys, examOriginSchema, validateExamOrigins } from './examOrigins.js';

export const ADAPTER = 'telangana-review-bundle/v1';
export const MAX_PACKAGE_BYTES = 60 * 1024 * 1024;
const MAX_EXPANDED = 120 * 1024 * 1024;
const jsonNames = ['draft/questions.json','teacher/question_metadata.json','teacher/selection_constraints.json',
  'teacher/diagram_specifications.json','student/text_alternatives.json','source_manifest.json','asset_manifest.json',
  'concept_map.json','figure_inventory.json','blueprint.json','coverage_report.json','source_issues.json','progress.json','reading_passages.json'];
const allowed = name => jsonNames.includes(name) || /^assets\/(student|teacher)\/v\d{2}-r\d+\.(png|svg)$/.test(name);
export const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
export function safeBundlePath(name) {
  if (typeof name!=='string' || !name || name.length>400 || /[\x00-\x1f\x7f\\:]/.test(name) || name.startsWith('/') || name.split('/').some(v=>v==='.'||v==='..'||!v))
    throw fail(422,'UNSAFE_BUNDLE_PATH','Bundle contains an unsafe path');
  return name.normalize('NFC');
}
const crcTable = Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
const crc32 = bytes => {let n=0xffffffff;for(const b of bytes)n=crcTable[(n^b)&255]^(n>>>8);return (n^0xffffffff)>>>0;};

/** Bounded central-directory ZIP reader. Never extracts or executes anything.
 * All paths (including skipped review PDFs/tools) are checked before allowlisting.
 * Multi-disk, ZIP64, encryption, links and overlapping file ranges are rejected. */
export function readBundleZip(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length<22 || bytes.length>MAX_PACKAGE_BYTES) throw fail(413,'BUNDLE_SIZE_INVALID','Choose a ZIP under 60 MB');
  let end=-1;
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--)if(bytes.readUInt32LE(i)===0x06054b50 && i+22+bytes.readUInt16LE(i+20)===bytes.length){end=i;break;}
  if(end<0)throw fail(422,'ZIP_INVALID','ZIP directory is missing');
  const count=bytes.readUInt16LE(end+10),size=bytes.readUInt32LE(end+12),offset=bytes.readUInt32LE(end+16);
  if(bytes.readUInt16LE(end+4)||bytes.readUInt16LE(end+6)||bytes.readUInt16LE(end+8)!==count||count>1200||count===65535||offset+size!==end)
    throw fail(422,'ZIP_LIMIT_INVALID','Unsupported ZIP format or too many files');
  const entries=[],seen=new Set(),ranges=[];let cursor=offset,total=0;
  for(let i=0;i<count;i++){
    if(cursor+46>end||bytes.readUInt32LE(cursor)!==0x02014b50)throw fail(422,'ZIP_INVALID','Invalid ZIP entry');
    const flags=bytes.readUInt16LE(cursor+8),method=bytes.readUInt16LE(cursor+10),crc=bytes.readUInt32LE(cursor+16),packed=bytes.readUInt32LE(cursor+20),expanded=bytes.readUInt32LE(cursor+24);
    const nl=bytes.readUInt16LE(cursor+28),el=bytes.readUInt16LE(cursor+30),cl=bytes.readUInt16LE(cursor+32),mode=bytes.readUInt32LE(cursor+38)>>>16,local=bytes.readUInt32LE(cursor+42);
    if(cursor+46+nl+el+cl>end)throw fail(422,'ZIP_INVALID','Truncated ZIP entry');
    const raw=bytes.subarray(cursor+46,cursor+46+nl).toString('utf8'),dir=raw.endsWith('/'),name=safeBundlePath(dir?raw.slice(0,-1):raw),fold=name.toLowerCase();
    if(seen.has(fold))throw fail(422,'ZIP_DUPLICATE_PATH','Duplicate normalized ZIP path');seen.add(fold);
    if((mode&0xf000)===0xa000 || (!dir&&(mode&0o111)!==0) || ((mode&0xf000)!==0 && (mode&0xf000)!==0x8000 && (mode&0xf000)!==0x4000) || flags&1 || ![0,8].includes(method) || /\.(exe|dll|com|bat|cmd|scr|app|dmg|sh|ps1|so|dylib)$/i.test(name))
      throw fail(422,'ZIP_ENTRY_REJECTED','ZIP links, executables, encryption or unsupported compression are not allowed');
    total+=expanded;
    if(total>MAX_EXPANDED||expanded>25*1024*1024||expanded>Math.max(1024*1024,packed*200)||packed===0&&expanded>0)throw fail(413,'ZIP_EXPANSION_LIMIT','ZIP expanded size or compression ratio exceeds limits');
    if(local+30>offset||bytes.readUInt32LE(local)!==0x04034b50)throw fail(422,'ZIP_INVALID','ZIP local header is invalid');
    const ln=bytes.readUInt16LE(local+26),le=bytes.readUInt16LE(local+28),start=local+30+ln+le,stop=start+packed;
    if(stop>offset||bytes.subarray(local+30,local+30+ln).toString('utf8')!==raw||bytes.readUInt16LE(local+8)!==method||bytes.readUInt16LE(local+6)!==flags)
      throw fail(422,'ZIP_HEADER_MISMATCH','ZIP entry headers disagree');
    ranges.push([local,stop]);entries.push({name,dir,method,crc,packed,expanded,start,stop});cursor+=46+nl+el+cl;
  }
  if(cursor!==end)throw fail(422,'ZIP_INVALID','ZIP directory length disagrees');
  ranges.sort((a,b)=>a[0]-b[0]);if(ranges.some((r,i)=>i&&r[0]<ranges[i-1][1]))throw fail(422,'ZIP_OVERLAP','Overlapping ZIP entries');
  // A review ZIP may have a single enclosing directory. Accept only an observed
  // common root, never manifest-supplied paths or URLs.
  let root='';if(!entries.some(e=>e.name==='draft/questions.json')){
    const candidate=entries.find(e=>e.name.endsWith('/draft/questions.json'));if(candidate)root=candidate.name.slice(0,-'draft/questions.json'.length);
  }
  const files=new Map();
  for(const entry of entries){
    if(root&&!entry.name.startsWith(root))continue;
    const name=entry.name.slice(root.length);if(entry.dir||!allowed(name))continue;
    const packed=bytes.subarray(entry.start,entry.stop),data=entry.method===0?Buffer.from(packed):inflateRawSync(packed,{maxOutputLength:Math.min(entry.expanded+1,25*1024*1024)});
    if(data.length!==entry.expanded||crc32(data)!==entry.crc)throw fail(422,'ZIP_CHECKSUM_INVALID','ZIP entry failed its length/CRC check');
    files.set(name,data);
  }
  return files;
}

/** Local CLI only: trusted operator-selected root, no paths read from manifests. */
export async function readBundleDirectory(directory) {
  const root=await realpath(directory),files=new Map();
  const names=[...jsonNames];
  for(const role of ['student','teacher'])for(let n=1;n<=99;n++)for(const ext of ['png','svg'])names.push(`assets/${role}/v${String(n).padStart(2,'0')}-r1.${ext}`);
  let total=0;
  for(const name of names){
    const file=path.join(root,name);let stat;try{stat=await lstat(file);}catch(e){if(e.code==='ENOENT')continue;throw e;}
    if(!stat.isFile()||stat.isSymbolicLink()||!(await realpath(file)).startsWith(root+path.sep))throw fail(422,'BUNDLE_LINK_REJECTED','Bundle files must be regular files within the selected directory');
    total+=stat.size;if(stat.size>25*1024*1024||total>MAX_EXPANDED)throw fail(413,'BUNDLE_SIZE_INVALID','Bundle exceeds size limits');files.set(name,await readFile(file));
  }
  return files;
}

const QuestionInput=z.object({curriculum_node_id:z.null(),code:z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),title:z.string().min(1).max(300),
 question_text:z.string().min(1).max(20000),question_type:z.enum(['mcq','short_answer','long_answer']),difficulty:z.enum(['easy','medium','hard']),
 bloom_level:z.enum(['remember','understand','apply','analyze','evaluate','create']),default_marks:z.number().positive().max(1000),
 options:z.array(z.object({id:z.string().min(1).max(50),text:z.string().min(1)}).strict()).nullable(),correct_answer:z.union([z.string().min(1),z.array(z.string()).length(1)]),
 rubric:z.object({criteria:z.array(z.object({criterion:z.string().min(1),marks:z.number().positive()}).strict()).min(1),partial_credit:z.string(),accepted_alternatives:z.array(z.string()),marking_mode:z.enum(['teacher','single_correct_option'])}).strict(),
 metadata:z.record(z.string(),z.unknown()),status:z.literal('draft'),competencies:z.array(z.never()),outcomes:z.array(z.never())}).strict();
const AssetInput=z.object({asset_id:z.string().regex(/^V\d{2}$/),revision:z.number().int().positive(),question_codes:z.array(z.string()).min(1),role:z.enum(['student','teacher']),
 placement:z.literal('below_question'),mime_type:z.literal('image/svg+xml'),width_px:z.number().int().positive(),height_px:z.number().int().positive(),
 print_width_mm:z.number().positive().max(180),print_height_mm:z.number().positive().max(240),path:z.string(),png_fallback_path:z.string(),
 sha256:z.string().regex(/^[a-f0-9]{64}$/),png_sha256:z.string().regex(/^[a-f0-9]{64}$/),alt_text:z.string().min(1)}).passthrough();
const MetadataInput=z.object({slot_id:z.string(),pedagogical_type:z.enum(['MCQ','VSA','SA','LA']),primary_concept:z.string(),secondary_concepts:z.array(z.string()),
 exam_origins:z.array(examOriginSchema).min(1).max(100).optional(),
 source_references:z.array(z.object({source_id:z.string(),printed_page:z.number().int().positive(),pdf_page_1_based:z.number().int().positive()}).strict()).min(1),
 skill_tested:z.string(),semantic_signature:z.string(),scenario_data:z.string().nullable(),asset_ids:z.array(z.string()),distractor_review:z.record(z.string(),z.string()).nullable(),
 model_answer:z.string(),accepted_equivalents:z.array(z.string()),essential_answer_elements:z.array(z.string()),content_verification:z.string(),asset_verification:z.string(),
 human_review:z.literal('not_performed'),integration_testing:z.string(),logical_state:z.string(),application_status:z.literal('draft'),blocker:z.string().nullable()}).strict();

const passageCode = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/);
const passageInput = z.object({
  code: passageCode,
  title: z.string().trim().min(1).max(300),
  kind: z.enum(['seen_prose', 'seen_poetry', 'unseen_prose', 'unseen_poetry', 'data', 'grammar', 'editing', 'cloze', 'vocabulary']),
  body: z.string().min(1).max(16000).refine(body => body === body.trim()),
  provenance: z.record(z.string(), z.unknown()),
}).strict();

export async function adaptBundle(files) {
  const parse=name=>{if(!files.has(name))throw fail(422,'BUNDLE_FILE_MISSING',`Required file missing: ${name}`);try{return JSON.parse(files.get(name).toString('utf8'));}catch{throw fail(422,'BUNDLE_JSON_INVALID',`Invalid JSON: ${name}`);}};
  const questions=z.array(z.unknown()).min(1).max(500).parse(parse('draft/questions.json'));
  const metadata=parse('teacher/question_metadata.json'),source=parse('source_manifest.json'),constraints=parse('teacher/selection_constraints.json'),manifest=parse('asset_manifest.json');
  const alternatives=parse('student/text_alternatives.json'),specifications=parse('teacher/diagram_specifications.json'),progress=parse('progress.json');
  z.object({groups:z.array(z.object({group_id:z.string(),question_codes:z.array(z.string()).min(1),rule:z.string(),reason:z.string()}).strict()),
    additional_incompatible_sets:z.array(z.object({codes:z.array(z.string()).min(2),reason:z.string()}).strict()),consumer_enforces_constraints:z.boolean(),sample_preview:z.string()}).strict().parse(constraints);
  const provenance=Object.fromEntries(['concept_map.json','figure_inventory.json','blueprint.json','coverage_report.json','source_issues.json'].map(name=>[name,parse(name)]));
  const concepts=conceptKeys(provenance['concept_map.json']);
  const passages = new Map();
  const passageChecksums = new Set();
  if (files.has('reading_passages.json')) {
    const entries = z.array(passageInput).min(1).max(500).parse(parse('reading_passages.json'));
    for (const passage of entries) {
      const checksum = sha256(passage.body);
      if (passages.has(passage.code) || passageChecksums.has(checksum)) {
        throw fail(422, 'PASSAGE_DUPLICATE', 'Passage codes and bodies must be unique within a bank revision');
      }
      passages.set(passage.code, { ...passage, checksum });
      passageChecksums.add(checksum);
    }
  }
  const referencedPassages = new Set();

  const seenExamQuestions=new Set(), examYears=new Map();
  if(!source.source_id||!source.sha256||!source.chapter?.title||!source.language)throw fail(422,'SOURCE_CONTEXT_INVALID','Source identity, checksum, language and chapter are required');
  const sourceNamespace=String(source.source_id),packageId=`${sourceNamespace}:ch${source.chapter.number}`,packageVersion=String(progress.completed_local_date||progress.created_local_date||'1');
  const fileHashes=[...files].filter(([name])=>allowed(name)).map(([name,data])=>({path:name,sha256:sha256(data)})).sort((a,b)=>a.path.localeCompare(b.path));
  const packageHash=sha256(Buffer.from(JSON.stringify(fileHashes))),assets=[],assetErrors=[],seenAssets=new Set();
  for(const [index,raw] of (manifest.asset_versions||[]).entries()){
    try{
      const a=AssetInput.parse(raw),key=`${a.asset_id}:${a.role}`;if(seenAssets.has(key))throw new Error('Duplicate logical asset role');seenAssets.add(key);
      for(const [file,hash] of [[a.path,a.sha256],[a.png_fallback_path,a.png_sha256]]){
        const safe=safeBundlePath(file);if(!allowed(safe)||!safe.startsWith(`assets/${a.role}/`))throw new Error('Asset role/path mismatch');
        if(!files.has(safe))throw new Error(`Missing representation: ${safe}`);if(sha256(files.get(safe))!==hash)throw new Error(`Checksum mismatch: ${safe}`);
      }
      const bytes=files.get(a.png_fallback_path);if(!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('PNG signature mismatch');
      const decoded=await sharp(bytes,{limitInputPixels:64000000}).raw().toBuffer({resolveWithObject:true});
      // This envelope declares the SVG canvas dimensions; its PNG fallback is
      // deliberately rasterized at 2x. Validate the representation scale/aspect
      // and record actual decoded pixels rather than calling SVG units PNG pixels.
      const scale=decoded.info.width/a.width_px;
      if(!Number.isInteger(scale)||scale<1||scale>8||decoded.info.height!==a.height_px*scale)throw new Error('PNG representation aspect ratio/scale disagrees with SVG canvas');
      assets.push({...a,manifestDimensions:{width:a.width_px,height:a.height_px},width_px:decoded.info.width,height_px:decoded.info.height,key,bytesPath:a.png_fallback_path,size:bytes.length});
    }catch(e){assetErrors.push({index,asset_id:raw.asset_id,role:raw.role,question_codes:raw.question_codes||[],field:`asset_manifest.asset_versions[${index}]`,message:e.message});}
  }
  const records=[],errors=[],codes=new Set(),counts={MCQ:0,VSA:0,SA:0,LA:0};
  for(const [index,raw] of questions.entries()){
    const code=raw?.code;
    try{
      const q=QuestionInput.parse(raw),m=MetadataInput.parse(metadata[q.code]);if(codes.has(q.code))throw new Error('Duplicate external question code');codes.add(q.code);
      const examKeys=validateExamOrigins(m.exam_origins, { grade:Number(source.class), primaryConcept:m.primary_concept, concepts, seen:seenExamQuestions });
      if(!m||!['MCQ','VSA','SA','LA'].includes(m.pedagogical_type))throw new Error('Missing pedagogical metadata');
      if(Math.abs(q.rubric.criteria.reduce((s,c)=>s+c.marks,0)-q.default_marks)>0.001)throw new Error('Rubric marks do not total default_marks');
      const optionIds=q.options?.map(o=>o.id)||[];let answer=q.correct_answer;
      if(q.question_type==='mcq'){
        if(!Array.isArray(answer)||optionIds.length<2||new Set(optionIds).size!==optionIds.length||!optionIds.includes(answer[0]))throw new Error('MCQ requires exactly one existing option ID');
        answer=optionIds.indexOf(answer[0]);
      }else if(typeof answer!=='string')throw new Error('Subjective model answer must be text');
      const related=assets.filter(a=>a.question_codes.includes(q.code));
      const missing=(m.asset_ids||[]).filter(id=>!related.some(a=>a.asset_id===id&&a.role==='student'));
      const blocked=assetErrors.filter(a=>a.question_codes.includes(q.code)).map(a=>({field:a.field,message:a.message}));
      missing.forEach(id=>blocked.push({field:'assets',message:`Required student image ${id} is missing or unverified`}));
      const groups=[...(constraints.groups||[]).filter(g=>g.question_codes.includes(q.code)).map(g=>({...g,group_id:`${packageId}:${g.group_id}`})),
        ...(constraints.additional_incompatible_sets||[]).map((g,index)=>({...g,group_id:`${packageId}:incompatible-${index+1}`,question_codes:g.codes,rule:'At most one unless the teacher explicitly reviews independence.'})).filter(g=>g.codes.includes(q.code))];
      const passageCodeValue = q.metadata.passage_code;
      const passage = passages.get(passageCodeValue);
      if (passageCodeValue !== undefined && (!passage || !q.question_text.startsWith(passage.body + '\n\n')
          || !q.question_text.slice(passage.body.length).trim())) {
        throw new Error('Passage-linked question must include the exact standalone passage and a question');
      }
      if (passage && referencedPassages.has(passage.code)) {
        throw new Error('Combine questions sharing a passage into one selectable bank entry');
      }
      const doc=QuestionSchema.parse({schemaVersion:1,title:q.title,type:q.question_type,prompt:q.question_text,options:q.options?.map(o=>o.text),answer,marks:q.default_marks,language:source.language,learningOutcomeIds:[],assets:[],
        metadata:{...q.metadata,...(passage && { passage_checksum: passage.checksum }),bank:{adapter:ADAPTER,externalCode:q.code,packageId,packageVersion,sourceNamespace,pedagogicalType:m.pedagogical_type,difficulty:q.difficulty,bloom:q.bloom_level,
          optionIds,rubric:q.rubric,teacherMetadata:m,sourceReferences:m.source_references,sourceManifest:source,concepts:[m.primary_concept,...(m.secondary_concepts||[])].map(id=>`${sourceNamespace}:${id}`),
          selectionConstraints:groups,textAlternative:alternatives[q.code]||null,diagramSpecifications:specifications.filter(s=>s.question_codes.includes(q.code)),
          originalRecord:q,assetProvenance:related,representationHashes:related.map(a=>({key:a.key,revision:a.revision,png:a.png_sha256,svg:a.sha256})),requiredStudentAssets:m.asset_ids||[],assetIdentity:{},verification:{content:m.content_verification,assets:blocked.length?'blocked':related.length?'bundle_bytes_verified':'not_required',humanApproval:false,integration:'authoring_adapter_v1'}}}});
      counts[m.pedagogical_type]++;records.push({code:q.code,document:doc,assetKeys:related.map(a=>a.key),blocked});
      if (passage) referencedPassages.add(passage.code);
      examKeys.forEach(key=>seenExamQuestions.add(key));
      for(const origin of m.exam_origins ?? []){
        const year=origin.exam_date.slice(0,4);
        examYears.set(year,(examYears.get(year) ?? 0)+1);
      }
    }catch(e){errors.push({code,index,field:e instanceof z.ZodError?e.issues[0]?.path.join('.'):'record',message:e instanceof z.ZodError?e.issues.map(v=>`${v.path.join('.')}: ${v.message}`).join('; '):e.message});}
  }
  for(const a of assets)if(a.question_codes.some(code=>!codes.has(code)))errors.push({field:'asset_manifest.question_codes',message:`${a.key} references an unknown question`});
  for(const code of Object.keys(metadata))if(!codes.has(code))errors.push({code,field:'teacher_metadata',message:'Metadata has no matching valid question'});
  for (const code of passages.keys()) {
    if (!referencedPassages.has(code)) errors.push({ code, field: 'reading_passages', message: 'Passage has no matching valid question' });
  }
  return {adapter:ADAPTER,packageId,packageVersion,packageHash,sourceNamespace,source,provenance,fileHashes,assets,records,passages:[...passages.values()],
    preview:{adapter:ADAPTER,packageId,packageVersion,packageHash,total:questions.length,valid:records.length,passages:passages.size,distribution:counts,visual:records.filter(r=>r.document.metadata.bank.requiredStudentAssets.length).length,
      ...(examYears.size ? { historicalOccurrencesByYear:Object.fromEntries(examYears) } : {}),
      logicalAssets:manifest.asset_versions?.length||0,verifiedAssets:assets.length,contentVerified:records.filter(r=>r.document.metadata.bank.teacherMetadata.content_verification?.startsWith('author self-review passed')).length,
      drafted:0,assetReady:records.filter(r=>!r.blocked.length).length,reviewed:0,approved:0,blocked:records.filter(r=>r.blocked.length).length,imported:0,errors,assetErrors,
      rows:records.map(r=>({code:r.code,pedagogicalType:r.document.metadata.bank.pedagogicalType,blocked:r.blocked})),source:{board:source.board_or_authority,grade:source.class,subject:source.subject,medium:source.medium,edition:source.edition_evidence,chapter:source.chapter,language:source.language}}};
}
