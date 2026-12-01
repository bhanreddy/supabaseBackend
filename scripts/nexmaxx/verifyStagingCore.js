import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import postgres from 'postgres';
import { performance } from 'node:perf_hooks';
import { loadStagingConfig,assertStagingMarker } from './stagingConfig.js';
import {createAssignmentControlService} from '../../services/curriculum/assignmentControlService.js';
import { createCurriculumAuthoringService } from '../../services/curriculum/curriculumAuthoringService.js';

const token=row=>({ revision:row.revision,edit_version:row.edit_version,checksum:row.checksum });
function document(chapter,index) {
  const ids=Array.from({ length:12 },()=>crypto.randomUUID());
  return { version:1,schemaVersion:1,planVersion:2,
    config:{ grade:4,subject:'Mathematics',title:`Synthetic chapter ${index}`,unit:'Numbers',theme:'Staging verification',learningOutcomes:['Explain place value'],concepts:['Place value'] },
    sections:[{ id:crypto.randomUUID(),stage:'learn',title:'Learn',blockIds:ids }],
    blocks:Object.fromEntries(ids.map((id,i)=>[id,{ id,archetypeId:'concept-explanation',subject:'mathematics',gradeBand:'primary-upper',curriculum:{ type:'concept-explorer',frameworkStage:'learn',grade:4,subjectLabel:'Mathematics',chapterId:chapter.id,learningOutcomeIds:['outcome-1'],difficulty:'build',hierarchy:'secondary' },semanticContent:{ title:`Place value ${i}`,introText:'Synthetic staging content. No school personal data.' } }])) };
}
async function main() {
  const config=loadStagingConfig(process.argv[2]);
  const authorA=config.NEXMAXX_STAGING_AUTHOR_A_ID,authorB=config.NEXMAXX_STAGING_AUTHOR_B_ID;
  const schoolId=Number(config.NEXMAXX_STAGING_SCHOOL_ID),yearId=config.NEXMAXX_STAGING_ACADEMIC_YEAR_ID;
  const secondSchoolId=Number(config.NEXMAXX_STAGING_SECOND_SCHOOL_ID),secondYearId=config.NEXMAXX_STAGING_SECOND_ACADEMIC_YEAR_ID;
  if (!authorA || !authorB || authorA===authorB || !yearId || !Number.isSafeInteger(schoolId) || schoolId<=0 || !secondYearId || !Number.isSafeInteger(secondSchoolId) || secondSchoolId<=0 || secondSchoolId===schoolId) throw new Error('Two active workforce identities and two distinct schools with current academic years are required');
  dns.setDefaultResultOrder('ipv4first');
  const sql=postgres(config.NEXMAXX_STAGING_DATABASE_URL,{ ssl:'verify-full',max:4,max_pipeline:1,prepare:false,connect_timeout:10 });
  const report={ environment:'staging',scope:'PostgreSQL service core; HTTP/RBAC/browser/storage/backup are separate gates',startedAt:new Date().toISOString(),passed:false,checks:[],latencies:{},unverified:['HTTP workforce login/RBAC','browser and device restart','durable assets and replacements','database and object restore','full scale simulation'] };
  const samples={ save:[],load:[],publish:[] };
  const measured=async (operation,work)=>{ const start=performance.now();try{return await work();}finally{samples[operation].push(performance.now()-start);} };
  try {
    await assertStagingMarker(sql,config);
    const authors=await sql`SELECT id FROM public.internal_users WHERE id IN (${authorA},${authorB}) AND status='ACTIVE'`;
    assert.equal(authors.length,2,'Both staging workforce identities must be active');
    const [year]=await sql`SELECT id FROM public.academic_years WHERE id=${yearId} AND school_id=${schoolId} AND deleted_at IS NULL AND CURRENT_DATE BETWEEN start_date AND end_date`;
    assert.ok(year,'A current staging school academic year is required');
    const [secondYear]=await sql`SELECT id FROM public.academic_years WHERE id=${secondYearId} AND school_id=${secondSchoolId} AND deleted_at IS NULL AND CURRENT_DATE BETWEEN start_date AND end_date`;assert.ok(secondYear,'The second school requires its own current academic year');
    if (!process.argv.includes('--run')) { console.log('Staging identity and academic-year preflight passed. Use --run to create synthetic curriculum records.');return; }
    const service=createCurriculumAuthoringService(sql),deployment=createAssignmentControlService(sql);
    const runId=crypto.randomUUID();
    const product=await service.createProduct({ code:`NXTEST-${runId}`,name:`Synthetic acceptance ${runId}`,boardOrFramework:'CBSE',actorId:authorA });
    report.productId=product.id;
    const version=await service.createVersion({ productId:product.id,major:1,minor:0,patch:0,actorId:authorA });
    const offering=await service.createOffering(version.id,{ standardGradeLevel:'GRADE_4',canonicalSubjectCode:'MATH',canonicalSubjectName:'Mathematics',actorId:authorA });
    const unit=await service.createUnit(offering.id,{ code:'U1',title:'Synthetic numbers',actorId:authorA });
    const chapters=[];
    for (let i=1;i<=10;i++) {
      const chapter=await service.createChapter(unit.id,{ code:`C${i}`,title:`Synthetic chapter ${i}`,sequence:i,actorId:authorA });
      const input=document(chapter,i);
      const saved=await measured('save',()=>service.saveChapterDocument({ chapterId:chapter.id,curriculumVersionId:version.id,document:input,base:{revision:0,edit_version:0,checksum:null},actorId:authorA,idempotencyKey:`${runId}-create-${i}` }));
      const loaded=await measured('load',()=>service.getChapterDocument({ chapterId:chapter.id }));
      assert.equal(loaded.checksum,saved.checksum);
      chapters.push({ chapter,input,saved });
    }
    report.checks.push('10 chapters / 120 blocks created, saved and reloaded');
    const target=chapters[0];
    const edits=[authorA,authorB].map((actorId,i)=>{
      const changed=structuredClone(target.input);changed.config.title=`Concurrent author ${i}`;
      return service.saveChapterDocument({ chapterId:target.chapter.id,curriculumVersionId:version.id,document:changed,actorId,base:token(target.saved),idempotencyKey:`${runId}-concurrent-${i}` });
    });
    const concurrent=await Promise.allSettled(edits);
    assert.equal(concurrent.filter(result=>result.status==='fulfilled').length,1);
    assert.equal(concurrent.filter(result=>result.status==='rejected' && result.reason.code==='CONTENT_CONFLICT').length,1);
    report.checks.push('Two real PostgreSQL sessions: one save accepted, one stale save rejected');
    const committed=await service.getChapterDocument({ chapterId:target.chapter.id });
    const retryDocument=structuredClone(committed.document);retryDocument.config.title='Committed response retry';
    const replayInput={ chapterId:target.chapter.id,curriculumVersionId:version.id,document:retryDocument,actorId:authorA,base:token(committed),idempotencyKey:`${runId}-lost-response` };
    const acknowledged=await service.saveChapterDocument(replayInput);
    assert.deepEqual(await service.saveChapterDocument(replayInput),acknowledged);
    report.checks.push('Committed save replay returns the same revision and edit generation');
    const approve=async (chapterId)=>{
      const row=await service.getChapterDocument({ chapterId });
      await service.submitChapterRevision({ chapterId,revision:row.revision,actorId:authorA });
      await service.approveChapterRevision({ chapterId,revision:row.revision,actorId:authorB });
    };
    const release=async (id)=>{
      await service.submitForReview(id,authorA);
      await service.addReview(id,{ reviewType:'ACADEMIC',status:'APPROVED',reviewerId:authorB });
      await service.approveVersion(id,authorB);
      return measured('publish',()=>service.publishVersion(id,{ publishedBy:authorA,requestId:runId }));
    };
    for (const entry of chapters) await approve(entry.chapter.id);
    const firstRelease=await release(version.id);
    assert.equal(firstRelease.manifest.chapters.length,10);
    const assignment=await deployment.change({schoolId,academicYearId:yearId,productId:product.id,targetVersionId:version.id,operation:'ASSIGN',expectedRevision:0,reason:'Synthetic staging deployment',actorId:authorA,idempotencyKey:`${runId}-assign-a`});
    await deployment.change({schoolId:secondSchoolId,academicYearId:secondYearId,productId:product.id,targetVersionId:version.id,operation:'ASSIGN',expectedRevision:0,reason:'Synthetic second-school deployment',actorId:authorA,idempotencyKey:`${runId}-assign-b`});
    const oldRead=await service.getPublishedChapterForSchool({ schoolId,chapterId:target.chapter.id });
    assert.equal(oldRead.checksum,acknowledged.checksum);
    const next=await service.createVersion({ productId:product.id,major:1,minor:1,patch:0,cloneFromVersionId:version.id,actorId:authorA });
    const cloned=await sql`SELECT ch.* FROM public.curriculum_master_chapters ch JOIN public.curriculum_master_units u ON u.id=ch.unit_id
      JOIN public.curriculum_offerings o ON o.id=u.offering_id WHERE o.curriculum_version_id=${next.id} ORDER BY ch.sequence`;
    assert.equal(cloned.length,10);
    for (const chapter of cloned) {
      const row=await service.getChapterDocument({ chapterId:chapter.id });
      if (chapter.sequence<=3) {
        const changed=structuredClone(row.document);changed.config.title+=' v1.1';
        await measured('save',()=>service.saveChapterDocument({ chapterId:chapter.id,curriculumVersionId:next.id,document:changed,actorId:authorA,base:token(row),idempotencyKey:`${runId}-fork-save-${chapter.id}` }));
      }
      await approve(chapter.id);
    }
    await release(next.id);
    assert.equal((await service.getPublishedChapterForSchool({ schoolId,chapterId:target.chapter.id })).checksum,oldRead.checksum);
    const preview=await deployment.previewUpgrade({schoolId,academicYearId:yearId,productId:product.id,targetVersionId:next.id});
    await deployment.change({schoolId,academicYearId:yearId,productId:product.id,targetVersionId:next.id,operation:'UPGRADE',expectedRevision:assignment.revision,previewToken:preview.preview_token,reason:'Synthetic upgrade acceptance',actorId:authorA,idempotencyKey:`${runId}-upgrade-a`});
    assert.equal((await service.getPublishedChapterForSchool({schoolId:secondSchoolId,chapterId:target.chapter.id})).curriculum_version_id,version.id);
    const upgraded=await service.getPublishedChapterForSchool({ schoolId,chapterId:target.chapter.id });
    assert.equal(upgraded.curriculum_version_id,next.id);assert.notEqual(upgraded.checksum,oldRead.checksum);
    const [audit]=await sql`SELECT count(*)::int AS count FROM public.curriculum_audit_logs WHERE request_id=${runId}`;
    assert.ok(audit.count>=20);
    report.checks.push('v1.0 stays pinned after v1.1 publication; explicit assignment upgrade reads v1.1 through stable chapter lineage');
    report.passed=true;
  } finally {
    for (const [operation,values] of Object.entries(samples)) {
      values.sort((a,b)=>a-b);
      report.latencies[operation]={ samples:values.length,...Object.fromEntries([50,95,99].map(percent=>[`p${percent}_ms`,values.length ? Number(values[Math.max(0,Math.ceil(values.length*percent/100)-1)].toFixed(2)) : null])) };
    }
    report.finishedAt=new Date().toISOString();
    if (process.argv.includes('--run')) fs.writeFileSync(new URL(`../../nexmaxx-staging-core-report.json`,import.meta.url),JSON.stringify(report,null,2));
    await sql.end({ timeout:5 });
  }
  console.log(JSON.stringify(report,null,2));
}
main().catch(error=>{ console.error(error.code ? `Staging core verification failed (${error.code})` : error.message);process.exitCode=1; });
