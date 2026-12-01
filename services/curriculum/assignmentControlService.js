import {resolvePlatformActor,writeAudit} from './curriculumAuthoringService.js';
import {checksumOf} from './chapterFrameworkSchema.js';
import {reserveReceipt,authoringError as fail} from './authoringReceipt.js';

function tenant(value){const id=Number(value);if(!Number.isSafeInteger(id)||id<=0)throw fail(422,'INVALID_SCHOOL','Provide a valid school identifier');return id;}
function diffPins(before=[],after=[],identity){
  const previous=new Map(before.map(item=>[item[identity],item])),next=new Map(after.map(item=>[item[identity],item]));
  return {added:after.filter(item=>!previous.has(item[identity])),removed:before.filter(item=>!next.has(item[identity])),
    changed:after.filter(item=>previous.has(item[identity])&&item.checksum!==previous.get(item[identity]).checksum)};
}
async function assertYear(tx,schoolId,yearId){
  const [year]=await tx`SELECT id FROM public.academic_years WHERE id=${yearId} AND school_id=${schoolId} AND deleted_at IS NULL FOR UPDATE`;
  if(!year)throw fail(404,'ACADEMIC_YEAR_NOT_FOUND','Academic year does not belong to this school');
}
async function targetVersion(tx,productId,versionId){
  const [version]=await tx`SELECT v.id,v.status,v.checksum,m.manifest,m.checksum AS manifest_checksum FROM public.curriculum_versions v
    JOIN public.curriculum_release_manifests m ON m.curriculum_version_id=v.id
    WHERE v.id=${versionId} AND v.curriculum_product_id=${productId} FOR SHARE OF v`;
  if(!version||!['PUBLISHED','SUPERSEDED'].includes(version.status))throw fail(409,'RELEASE_NOT_ASSIGNABLE','Assign a sealed published version of this product');
  if(checksumOf(version.manifest)!==version.manifest_checksum)throw fail(409,'RELEASE_CHECKSUM_INVALID','Release manifest checksum is inconsistent');
  return version;
}
async function overrideTarget(tx,override,targetId){
  if(override.entity_type==='CHAPTER'){
    const [row]=await tx`SELECT ch.id,ch.stable_chapter_id AS stable_id,ch.estimated_periods,ch.difficulty_level
      FROM public.curriculum_master_chapters ch JOIN public.curriculum_master_units u ON u.id=ch.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id
      WHERE o.curriculum_version_id=${targetId} AND ch.stable_chapter_id=COALESCE(${override.stable_master_id}::uuid,(SELECT stable_chapter_id FROM public.curriculum_master_chapters WHERE id=${override.entity_id}))`;return row;
  }
  if(override.entity_type==='UNIT'){
    const [row]=await tx`SELECT u.id,u.stable_unit_id AS stable_id,u.estimated_periods FROM public.curriculum_master_units u JOIN public.curriculum_offerings o ON o.id=u.offering_id
      WHERE o.curriculum_version_id=${targetId} AND u.stable_unit_id=COALESCE(${override.stable_master_id}::uuid,(SELECT stable_unit_id FROM public.curriculum_master_units WHERE id=${override.entity_id}))`;return row;
  }
  if(override.entity_type==='LESSON'){
    const [row]=await tx`SELECT l.id,l.stable_lesson_id AS stable_id,l.estimated_minutes,l.teacher_guidance,l.student_summary,l.is_optional
      FROM public.curriculum_master_lessons l JOIN public.curriculum_master_chapters ch ON ch.id=l.chapter_id
      JOIN public.curriculum_master_units u ON u.id=ch.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id
      WHERE o.curriculum_version_id=${targetId} AND l.stable_lesson_id=COALESCE(${override.stable_master_id}::uuid,(SELECT stable_lesson_id FROM public.curriculum_master_lessons WHERE id=${override.entity_id}))`;return row;
  }
  // Existing shared activity/resource overrides require explicit reconciliation.
  return null;
}
export function createAssignmentControlService(sql){
  async function preview(tx,{schoolId,academicYearId,productId,targetVersionId}){
    const [current]=await tx`SELECT * FROM public.school_curriculum_assignments WHERE school_id=${schoolId} AND academic_year_id=${academicYearId} AND curriculum_product_id=${productId} FOR UPDATE`;
    const target=await targetVersion(tx,productId,targetVersionId);
    const [source]=current?await tx`SELECT manifest FROM public.curriculum_release_manifests WHERE curriculum_version_id=${current.curriculum_version_id}`:[];
    const overrides=await tx`SELECT * FROM public.school_curriculum_overrides WHERE school_id=${schoolId} AND academic_year_id=${academicYearId} AND status IN ('APPROVED','SUBMITTED','DRAFT')
      AND base_curriculum_version_id=${current?.curriculum_version_id||null} ORDER BY id FOR UPDATE`;
    const plans=[];
    for(const override of overrides){
      const next=await overrideTarget(tx,override,targetVersionId),conflicts=[];
      if(!next)conflicts.push({field:'entity',reason:'Missing stable entity or unsupported override type'});
      else for(const [field,local] of Object.entries(override.override_payload)){
        if(!Object.hasOwn(override.base_snapshot,field))continue; // school-only fields have no master counterpart
        if(checksumOf(override.base_snapshot[field])!==checksumOf(next[field]??null)&&checksumOf(local)!==checksumOf(next[field]??null))conflicts.push({field,reason:'Underlying master field changed'});
      }
      plans.push({override_id:override.id,revision:override.revision,entity_type:override.entity_type,source_entity_id:override.entity_id,target_entity_id:next?.id||null,stable_master_id:next?.stable_id||override.stable_master_id||null,conflicts,next_snapshot:next||null});
    }
    const report={assignment_id:current?.id||null,current_revision:current?.revision||0,from_version_id:current?.curriculum_version_id||null,to_version_id:targetVersionId,
      target_checksum:target.manifest_checksum,chapters:diffPins(source?.manifest.chapters,target.manifest.chapters,'stable_chapter_id'),
      books:diffPins(source?.manifest.books,target.manifest.books,'stable_book_id'),questions:diffPins(source?.manifest.questions,target.manifest.questions,'question_id'),
      assets:diffPins(source?.manifest.assets,target.manifest.assets,'asset_id'),overrides:plans,
      override_conflicts:plans.filter(p=>p.conflicts.length).length,legacy_source:!!current&&!source};
    return {current,target,report:{...report,preview_token:checksumOf(report)}};
  }
  return {
    async previewUpgrade(input){const schoolId=tenant(input.schoolId);return sql.begin(async tx=>{await assertYear(tx,schoolId,input.academicYearId);return (await preview(tx,{...input,schoolId})).report;});},
    async change(input){
      const schoolId=tenant(input.schoolId),actor=await resolvePlatformActor(sql,input.actorId);
      if(!['ASSIGN','UPGRADE','WITHDRAW'].includes(input.operation))throw fail(422,'INVALID_ASSIGNMENT_OPERATION','Choose an assignment operation');
      if(typeof input.reason!=='string'||!input.reason.trim())throw fail(422,'ASSIGNMENT_REASON_REQUIRED','Record the deployment reason');
      return sql.begin(async tx=>{
        const receipt=await reserveReceipt(tx,actor.internalUserId,`assignment.${input.operation.toLowerCase()}`,input.idempotencyKey,{...input,actorId:undefined,requestId:undefined,schoolId});if(receipt.replay)return receipt.replay;
        await assertYear(tx,schoolId,input.academicYearId);
        const [existing]=await tx`SELECT * FROM public.school_curriculum_assignments WHERE school_id=${schoolId} AND academic_year_id=${input.academicYearId} AND curriculum_product_id=${input.productId} FOR UPDATE`;
        if(input.expectedRevision!==(existing?.revision||0))throw fail(409,'ASSIGNMENT_CONFLICT','Assignment changed. Refresh the deployment preview.',{revision:existing?.revision||0});
        let updated,report;
        if(input.operation==='WITHDRAW'){
          if(!existing||existing.status!=='ACTIVE')throw fail(409,'ASSIGNMENT_NOT_ACTIVE','No active assignment to withdraw');
          [updated]=await tx`UPDATE public.school_curriculum_assignments SET status='ARCHIVED',revision=revision+1,updated_at=now(),assigned_by_internal_user_id=${actor.internalUserId} WHERE id=${existing.id} RETURNING *`;
        }else{
          const inspected=await preview(tx,{...input,schoolId});report=inspected.report;
          if(input.operation==='ASSIGN'&&existing?.status==='ACTIVE')throw fail(409,'UPGRADE_PREVIEW_REQUIRED','Use the upgrade API to change an active assignment');
          if(input.operation==='UPGRADE'&&(!existing||existing.status!=='ACTIVE'))throw fail(409,'ASSIGNMENT_NOT_ACTIVE','Upgrade an active assignment');
          if(input.operation==='UPGRADE'&&input.previewToken!==report.preview_token)throw fail(409,'UPGRADE_PREVIEW_STALE','Preview the exact current assignment and release before upgrading');
          if(report.override_conflicts)throw fail(409,'OVERRIDE_UPGRADE_CONFLICT','Resolve override conflicts before upgrading',report);
          [updated]=await tx`INSERT INTO public.school_curriculum_assignments(school_id,academic_year_id,curriculum_product_id,curriculum_version_id,status,auto_upgrade_policy,assigned_by_internal_user_id)
            VALUES(${schoolId},${input.academicYearId},${input.productId},${input.targetVersionId},'ACTIVE','MANUAL',${actor.internalUserId})
            ON CONFLICT(school_id,academic_year_id,curriculum_product_id) DO UPDATE SET curriculum_version_id=EXCLUDED.curriculum_version_id,status='ACTIVE',auto_upgrade_policy='MANUAL',revision=school_curriculum_assignments.revision+1,assigned_by_internal_user_id=EXCLUDED.assigned_by_internal_user_id,updated_at=now() RETURNING *`;
          for(const plan of report.overrides){
            const snapshot={...plan.next_snapshot};delete snapshot.id;delete snapshot.stable_id;
            await tx`UPDATE public.school_curriculum_overrides SET entity_id=${plan.target_entity_id},stable_master_id=${plan.stable_master_id},base_curriculum_version_id=${input.targetVersionId},base_snapshot=${tx.json(snapshot)},revision=revision+1,updated_at=now() WHERE id=${plan.override_id} AND school_id=${schoolId}`;
            await writeAudit(tx,{internalUserId:actor.internalUserId,schoolId,action:'CURRICULUM_OVERRIDE_REBASED',entityType:'OVERRIDE',entityId:plan.override_id,afterState:{version_id:input.targetVersionId,entity_id:plan.target_entity_id},requestId:input.requestId});
          }
        }
        await tx`INSERT INTO public.curriculum_assignment_history(school_id,academic_year_id,assignment_id,from_version_id,to_version_id,action,reason,performed_by_internal_user_id,metadata)
          VALUES(${schoolId},${input.academicYearId},${updated.id},${existing?.curriculum_version_id||null},${updated.curriculum_version_id},${input.operation==='WITHDRAW'?'POLICY_CHANGE':input.operation},${input.reason},${actor.internalUserId},${tx.json({operation:input.operation,revision:updated.revision,preview_token:report?.preview_token||null})})`;
        await writeAudit(tx,{internalUserId:actor.internalUserId,schoolId,action:`CURRICULUM_ASSIGNMENT_${input.operation}`,entityType:'ASSIGNMENT',entityId:updated.id,beforeState:existing?{version_id:existing.curriculum_version_id,revision:existing.revision}:null,afterState:{version_id:updated.curriculum_version_id,revision:updated.revision,status:updated.status},requestId:input.requestId});
        return receipt.finish(updated);
      });
    },
  };
}
