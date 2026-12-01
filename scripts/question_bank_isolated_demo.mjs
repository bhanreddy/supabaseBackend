#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {mock} from 'node:test';
import {fixture,authorId,secondAuthorId,yearId,BUNDLE} from '../tests/questionBank/fixture.js';
import {createQuestionImportService} from '../services/questionBank/importService.js';
import {createQuestionBankService} from '../services/questionBank/bankService.js';
import {createCurriculumAuthoringService} from '../services/curriculum/curriculumAuthoringService.js';
import {createAssignmentControlService} from '../services/curriculum/assignmentControlService.js';
import {createQuestionRuntimeService} from '../services/questionBank/runtimeService.js';
import {toRuntimeQuestion,assertSelection} from '../services/questionBank/serializers.js';
import {renderQuestionPaper,paperAssets} from '../services/questionBank/paperRenderer.js';

const output=path.resolve(process.env.QUESTION_BANK_EVIDENCE_DIR||'docs/question-bank/evidence');
const f=await fixture();let browser,httpServer;
const report={runtime:process.version,database:'PGlite (embedded PostgreSQL WASM), disposable fixture schema',storage:'Temporary disk-backed private HTTP object-store double; real upload/download transport, not Cloudflare R2',
  authoring:'Real curriculum revision/upload/confirmation/publication services',authentication:'Service-level fixture actors; separate acceptance.test.js exercises real workforce JWT/session/override middleware over HTTP',
  productionWrites:0,humanAcademicApproval:false,unperformed:['Native PostgreSQL concurrency and deployed RLS','Cloudflare R2/S3 durability and browser upload CORS','Staging/production migrations and deployment','Independent human academic review','Release-device mobile performance']};
const write=async(name,value)=>{await fs.mkdir(path.dirname(path.join(output,name)),{recursive:true});await fs.writeFile(path.join(output,name),typeof value==='string'||Buffer.isBuffer(value)?value:JSON.stringify(value,null,2));};
try{
  // These names are owned generated outputs in the selected evidence folder.
  for(const name of ['student','teacher','pdf','qa'])await fs.rm(path.join(output,name),{recursive:true,force:true});
  const bytes=await fs.readFile(path.join(BUNDLE,'output/NEXMAXX_Class10_Biology_Chapter1_Nutrition_Review_Bundle.zip')),imports=createQuestionImportService(f.sql,{objectStoreFactory:()=>f.store}),bank=createQuestionBankService(f.sql,{objectStoreFactory:()=>f.store});
  const preview=await imports.preview({bytes,mime:'application/zip',destination:f.destination,actorId:authorId,idempotencyKey:'isolated-demo-preview-v1'});await write('dry-run.json',preview.preview);
  await imports.transition({jobId:preview.id,actorId:authorId,action:'commit',idempotencyKey:'isolated-demo-commit-v1'});const first=await imports.runOne();if(first.status!=='COMPLETED')throw new Error(JSON.stringify(first));
  const imported=await imports.status(preview.id,authorId);await write('draft-import-report.json',imported);
  const replay=await imports.preview({bytes,mime:'application/zip',destination:f.destination,actorId:authorId,idempotencyKey:'isolated-demo-replay-preview-v1'});await imports.transition({jobId:replay.id,actorId:authorId,action:'commit',idempotencyKey:'isolated-demo-replay-commit-v1'});const second=await imports.runOne();await write('replay-report.json',await imports.status(replay.id,authorId));
  const [counts]=await f.sql`SELECT (SELECT count(*)::int FROM curriculum_questions) AS questions,(SELECT count(*)::int FROM curriculum_question_revisions) AS question_revisions,(SELECT count(*)::int FROM curriculum_asset_revisions) AS asset_revisions,(SELECT count(*)::int FROM curriculum_question_reviews) AS approvals`;
  report.draftImport={...first,...counts,allImportedAsDrafts:true,academicApprovalsAtImport:counts.approvals};report.replay={...second,identitiesAdded:counts.questions-100,questionRevisionsAdded:counts.question_revisions-100,assetRevisionsAdded:counts.asset_revisions-20};
  const all=[];for(const r of Object.values(imported.results))all.push(await bank.detail(r.question_id));
  // This next phase deliberately simulates authorized review in a disposable
  // test database. It is never evidence of human approval of this content.
  report.publicationFixture='100 synthetic review/approval pairs in this disposable test DB only; not human academic approval';
  for(const q of all)for(const action of ['reviewed','approved'])await bank.review({questionId:q.question_id,revision:q.revision,base:q,action,reason:'Synthetic integration fixture only; no human academic approval',contentChecked:true,assetsChecked:true,actorId:secondAuthorId,idempotencyKey:`fixture-${action}-${q.question_id}`});
  const authoring=createCurriculumAuthoringService(f.sql,{storeFactory:()=>f.store}),document={version:1,planVersion:2,config:{grade:10,subject:'Biological Science',title:'Nutrition',unit:'Biology',theme:'Nutrition',learningOutcomes:['Interpret nutrition evidence'],concepts:['Nutrition']},
    sections:[{id:'bank-intro',stage:'discover',title:'Nutrition',blockIds:['bank-intro']}],blocks:{'bank-intro':{id:'bank-intro',archetypeId:'explanation',curriculum:{type:'explanation',learningOutcomeIds:[]},semanticContent:{title:'Nutrition',introText:'Question-bank integration fixture. Source: Telangana SCERT Biology Class X, 2026-27, English.'}}}};
  const content=await authoring.saveChapterDocument({chapterId:f.chapter.id,curriculumVersionId:f.version.id,document,base:{revision:0,edit_version:0,checksum:null},actorId:authorId,idempotencyKey:'fixture-real-grade10-content'});
  await authoring.submitChapterRevision({chapterId:f.chapter.id,revision:content.revision,actorId:authorId});await authoring.approveChapterRevision({chapterId:f.chapter.id,revision:content.revision,actorId:secondAuthorId});
  await authoring.submitForReview(f.version.id,authorId);await authoring.addReview(f.version.id,{reviewType:'ACADEMIC',status:'APPROVED',reviewerId:secondAuthorId});await authoring.approveVersion(f.version.id,secondAuthorId);await authoring.publishVersion(f.version.id,{publishedBy:secondAuthorId});
  await createAssignmentControlService(f.sql).change({schoolId:1,academicYearId:yearId,productId:f.product.id,targetVersionId:f.version.id,operation:'ASSIGN',expectedRevision:0,reason:'Synthetic isolated school assignment fixture',actorId:secondAuthorId,idempotencyKey:'fixture-school-assignment'});
  const runtime=createQuestionRuntimeService(f.sql),projections=[];
  for(const q of all)projections.push(await runtime.project({schoolId:1,academicYearId:yearId,versionId:f.version.id,questionId:q.question_id,revision:q.revision}));
  report.runtimeProjected=projections.length;
  mock.module('../db.js',{defaultExport:f.sql});const {default:Snapshot}=await import('../services/assessmentSnapshotService.js');
  const groups=[{name:'sample',codes:[2,31,61,94].map(n=>`Q-TS-BIO-G10-CH01-${String(n).padStart(3,'0')}`)},
    {name:'all-visuals',codes:all.filter(q=>q.document.assets.length).map(q=>q.entry.external_code)}];
  const papers=[];
  for(const group of groups){
    const items=projections.filter(q=>group.codes.includes(q.code)),id=crypto.randomUUID();await f.sql`INSERT INTO curriculum_v1_assessments(id,school_id,title,status) VALUES(${id},1,${`Nutrition ${group.name} fixture`},'draft')`;
    const resolutions=[];try{assertSelection(items.map(q=>({code:q.code,metadata:q.metadata})));}catch(e){if(e.code!=='SELECTION_REVIEW_REQUIRED')throw e;resolutions.push(...e.details.map(g=>({groupId:g.groupId,reason:'Synthetic renderer coverage fixture; intentionally overlapping objectives, not an independently selected exam.'})));}
    const publication=await Snapshot.publishAssessment({schoolId:1,assessmentId:id,questionIds:items.map(q=>q.id),selectionResolutions:resolutions});
    const questions=publication.snapshots.map(s=>({...s.question_snapshot,default_marks:Number(s.marks)}));
    const studentId=crypto.randomUUID();await f.sql`INSERT INTO students(id,school_id,person_id) VALUES(${studentId},1,${crypto.randomUUID()})`;
    await f.sql`INSERT INTO assessment_assignments(school_id,assessment_id,class_id,student_ids,available_from,due_at) VALUES(1,${id},${crypto.randomUUID()},${[studentId]},now()-interval '1 hour',now()+interval '1 hour')`;
    const student=await Snapshot.getAssessmentSnapshots({schoolId:1,assessmentId:id,studentView:true,studentId});await write(`${group.name}-student-payload.json`,student);await write(`${group.name}-teacher-payload.json`,publication.snapshots);
    for(const teacherKey of [false,true]){
      const audience=teacherKey?'teacher':'student',media=new Map(),replacements=[];
      for(const q of questions)for(const a of paperAssets(q,teacherKey)){
        const identity=`${a.assetId}:${a.revision}:${a.checksum}`;if(media.has(identity))continue;
        const signed=await bank.resources.downloadAsset(a.assetId,a.revision),[asset]=await f.sql`SELECT storage_key,size_bytes FROM curriculum_asset_revisions WHERE asset_id=${a.assetId} AND revision=${a.revision}`;
        const filename=`${a.assetId}-r${a.revision}.png`;await write(`${audience}/assets/${filename}`,await f.store.read(asset.storage_key,asset.size_bytes));media.set(identity,signed.url);replacements.push([signed.url,`assets/${filename}`]);
      }
      let html=renderQuestionPaper({title:`Nutrition ${group.name} — isolated integration fixture`,questions,teacherKey,media,draft:true});
      if(group.name==='sample'&&teacherKey)html=html.replace('</main>','<p>Font verification fixture: C₆H₁₂O₆ · CO₂ · → · ± · μm · α</p></main>');
      let portable=html;for(const [url,relative] of replacements)portable=portable.split(url.replace(/&/g,'&amp;')).join(relative);
      portable=portable.replace("img-src https:","img-src 'self' https:");await write(`${audience}/${group.name}.html`,portable);
      papers.push({name:`${group.name}-${audience}`,html,questions:questions.length,figures:questions.flatMap(q=>paperAssets(q,teacherKey)).length});
    }
    report[group.name]={assessmentId:id,questionCount:questions.length,selectionResolutions:resolutions,studentAssets:student.flatMap(s=>s.question_snapshot.assets).length};
  }
  if(process.argv.includes('--pdf')){
    const {chromium}=await import(process.env.QUESTION_BANK_PLAYWRIGHT_MODULE||'playwright');
    browser=await chromium.launch({headless:true,...(process.env.QUESTION_BANK_CHROME?{executablePath:process.env.QUESTION_BANK_CHROME}:{})});
    const page=await browser.newPage({viewport:{width:1100,height:900}});report.rendering={engine:await browser.version(),papers:[]};
    for(const paper of papers){await page.setContent(paper.html,{waitUntil:'networkidle'});await page.evaluate(()=>document.fonts.ready);
      const images=await page.locator('img').evaluateAll(imgs=>imgs.map(i=>({loaded:i.complete&&i.naturalWidth>0,width:i.naturalWidth,height:i.naturalHeight})));if(images.some(i=>!i.loaded)||images.length!==paper.figures)throw new Error(`Image load failed in ${paper.name}`);
      await fs.mkdir(path.join(output,'pdf'),{recursive:true});await page.pdf({path:path.join(output,'pdf',paper.name+'.pdf'),format:'A4',printBackground:true,preferCSSPageSize:true});
      await page.screenshot({path:path.join(output,paper.name+'.png'),fullPage:true});report.rendering.papers.push({name:paper.name,questions:paper.questions,images});
    }
  }
  await write('evidence.json',report);console.log(JSON.stringify({output,draftImport:report.draftImport,replay:report.replay,runtimeProjected:report.runtimeProjected,rendered:report.rendering?.papers.map(p=>p.name),humanAcademicApproval:false},null,2));
}finally{if(browser)await browser.close();if(httpServer)await new Promise(resolve=>httpServer.close(resolve));await f.close();}
