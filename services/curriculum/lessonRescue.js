import { z } from 'zod';
import { fromZonedTime } from 'date-fns-tz';
import { denied, matchesOffering } from '../academicScope.js';
import { authoringError as fail } from './authoringReceipt.js';
import { checksumOf } from './chapterFrameworkSchema.js';
import { rescueEvidence } from './rescueEvidence.js';

export const rescueEnabled=()=>process.env.NEXMAXX_MISSED_LESSON_RESCUE_ENABLED==='true';
export const rescueAccess=scope=>rescueEnabled() && scope.schoolId===1 &&
  scope.user.permissions?.includes('attendance.view') &&
  matchesOffering(scope.context,{standard_grade_level:'GRADE_3',canonical_subject_code:'MATH'});
const stale=()=>fail(409,'RESCUE_CHANGED','Evidence or follow-up changed. Refresh and review before continuing.');
const base={class_section_id:z.uuid(),subject_id:z.uuid(),enrollmentId:z.uuid(),eventId:z.uuid(),
  token:z.string().regex(/^[a-f0-9]{64}$/)};
const existing={...base,caseId:z.uuid(),revision:z.number().int().positive()};
const source={...base,revision:z.literal(0),deliveryIds:z.array(z.uuid()).min(1).max(100)
  .refine(ids=>new Set(ids).size===ids.length)};
const count=z.number().int().min(0).max(99);
const answer=z.strictObject({kind:z.enum(['independent','assisted']),tens:count,ones:count});
const practice=z.string().trim().min(1).max(500);
export const rescueAction=z.discriminatedUnion('action',[
  z.strictObject({...source,action:z.literal('confirm')}),
  z.strictObject({...source,action:z.literal('skip')}),
  z.strictObject({...existing,action:z.literal('return')}),
  z.strictObject({...existing,action:z.literal('check'),question:z.enum(['pv52-v1','pv74-v1']),
    answer:z.union([answer,z.strictObject({kind:z.enum(['skipped','unanswered'])})])}),
  z.strictObject({...existing,action:z.literal('edit'),practice}),
  z.strictObject({...existing,action:z.literal('approve'),practice}),
  z.strictObject({...existing,action:z.literal('decline')}),
  z.strictObject({...existing,action:z.literal('complete')}),
  z.strictObject({...existing,action:z.literal('recheck'),answer:answer.extend({kind:z.literal('independent')})}),
  z.strictObject({...existing,action:z.literal('dismiss')})
]);

const items={
  'pv52-v1':{number:52,tens:4,ones:12},
  'pv74-v1':{number:74,tens:6,ones:14},
  'pv63-v1':{number:63,tens:5,ones:13}
};
function score(question,answer) {
  const item=items[question];
  const correct=answer.kind==='independent' ? answer.tens===item.tens && answer.ones===item.ones : null;
  return {question,...answer,correct};
}
export async function listRescues(tx,scope) {
  const {items,results,warning}=await rescueEvidence(tx,scope);
  const tomorrow=new Date(Date.parse(scope.today)+86400000).toISOString().slice(0,10);
  return {items,results,warning,schoolDate:scope.today,downloadedAt:scope.now.toISOString(),
    dayExpiresAt:fromZonedTime(tomorrow+'T00:00:00',scope.zone).toISOString()};
}

async function confirm(tx,scope,body,item,evidence) {
  if (item.state!=='candidate' || !body.deliveryIds.every(id=>item.sources.some(s=>s.deliveryId===id))) throw stale();
  const {schoolId,year,user,staff,context}=scope;
  const {studentId}=evidence.pupils.find(p=>p.enrollmentId===body.enrollmentId);
  const {skillId,prerequisiteId}=evidence.link;
  const state=body.action==='skip' ? 'declined':'checking';
  const [row]=await tx`INSERT INTO textbook_lesson_rescues(school_id,academic_year_id,class_section_id,
    subject_id,user_id,staff_id,student_id,enrollment_id,skill_id,prerequisite_id,state)
    VALUES(${schoolId},${year.id},${context.class_section_id},${context.subject_id},${user.internal_id},${staff.id},
      ${studentId},${body.enrollmentId},${skillId},${prerequisiteId},${state}) RETURNING id,revision,state`;
  for (const deliveryId of body.deliveryIds) {
    const source=evidence.sources.find(s=>s.enrollmentId===body.enrollmentId && s.deliveryId===deliveryId);
    await tx`INSERT INTO textbook_lesson_rescue_sources(rescue_id,delivery_id,attendance_id,session)
      VALUES(${row.id},${deliveryId},${source.attendanceId},${source.session})`;
  }
  return row;
}

async function advance(tx,scope,body,item,evidence) {
  const row=evidence.cases.find(r=>r.id===item.id);
  const now=scope.now.toISOString();
  const requireState=(...states)=>{ if (!states.includes(item.state)) throw stale(); };
  let state=row.state, task=row.practice, assessment=row.assessment, recheck=row.recheck;
  let returned=row.day ? {day:row.day,session:row.return_session,manual:row.manual_return}:null;
  let assessed=row.assessed_at, approved=row.approved_at, completed=row.completed_at, rechecked=row.rechecked_at;
  switch (body.action) {
    case 'return':
      requireState('checking');
      if (!item.canConfirmReturn) throw stale();
      returned={day:scope.today,session:evidence.current,manual:true};
      break;
    case 'check':
      requireState('checking');
      if (!item.returned) throw stale();
      returned=item.returned;
      assessment=score(body.question,body.answer);
      if (assessment.correct!==null) {
        assessed=now;
        state=assessment.correct ? 'passed':'draft';
        if (!assessment.correct) task='Use bundles to build '+items[body.question].number+
          '. Exchange one ten for ten ones. Ask the pupil to explain why the total stays the same.';
      }
      break;
    case 'edit':
      requireState('draft');
      task=body.practice;
      break;
    case 'approve':
      requireState('draft');
      if (!item.returned || task!==body.practice || assessment?.kind!=='independent' || assessment.correct!==false) throw stale();
      approved=now;
      state='approved';
      break;
    case 'decline':
      requireState('checking','draft');
      state='declined';
      task=null;
      break;
    case 'complete':
      requireState('approved');
      state='practised';
      completed=now;
      break;
    case 'recheck':
      requireState('practised');
      recheck=score('pv63-v1',body.answer);
      state=recheck.correct ? 'recovered':'support';
      rechecked=now;
      break;
    case 'dismiss':
      requireState('review');
      state='dismissed';
      break;
    default: throw stale();
  }
  const [updated]=await tx`UPDATE textbook_lesson_rescues SET state=${state},revision=revision+1,
    return_day=${returned?.day ?? null},return_session=${returned?.session ?? null},manual_return=${returned?.manual ?? false},
    assessment=${assessment ? tx.json(assessment):null},practice=${task},recheck=${recheck ? tx.json(recheck):null},
    assessed_at=${assessed},approved_at=${approved},completed_at=${completed},rechecked_at=${rechecked},reason=NULL
    WHERE id=${item.id} AND revision=${body.revision} AND user_id=${scope.user.internal_id} AND school_id=${scope.schoolId}
    RETURNING id,revision,state`;
  if (!updated) throw stale();
  return updated;
}

export async function updateRescue(tx,scope,body) {
  const {schoolId,year,context,user,staff}=scope;
  // READ COMMITTED. Serialize a pupil's commands before taking the same delivery
  // lock as vote reviews. Read attendance again after any concurrent writer commits.
  const [pupil]=await tx`SELECT id FROM student_enrollments WHERE id=${body.enrollmentId} AND school_id=${schoolId}
    AND class_section_id=${context.class_section_id} AND academic_year_id=${year.id} AND deleted_at IS NULL
    AND status='active' AND ${scope.today}::date BETWEEN start_date AND COALESCE(end_date,'infinity'::date) FOR UPDATE`;
  if (!pupil) throw denied();
  const hash=checksumOf(body);
  const [prior]=await tx`SELECT e.request_digest,e.detail FROM textbook_lesson_rescue_events e
    JOIN textbook_lesson_rescues r ON r.id=e.rescue_id
    WHERE e.school_id=${schoolId} AND e.actor_id=${user.internal_id} AND e.event_id=${body.eventId}
      AND r.user_id=${user.internal_id} AND r.staff_id=${staff.id} AND r.academic_year_id=${year.id}`;
  if (prior) {
    if (prior.request_digest!==hash) throw stale();
    return prior.detail.receipt;
  }
  await tx`SELECT d.id FROM textbook_deliveries d WHERE d.school_id=${schoolId} AND d.user_id=${user.internal_id}
    AND d.staff_id=${staff.id} AND d.class_section_id=${context.class_section_id} AND d.subject_id=${context.subject_id}
    AND (d.id=ANY(${body.deliveryIds || []}::uuid[]) OR EXISTS(SELECT FROM textbook_lesson_rescue_sources s
      WHERE s.rescue_id=${body.caseId || null} AND s.delivery_id=d.id)) ORDER BY d.id FOR UPDATE`;
  await tx`SELECT id FROM daily_attendance WHERE school_id=${schoolId} AND student_enrollment_id=${pupil.id}
      AND attendance_date<=${scope.today} ORDER BY attendance_date FOR SHARE`;
  const evidence=await rescueEvidence(tx,scope,pupil.id);
  if (!evidence.pupils.length) throw denied();
  const item=evidence.items.find(i=>i.id===body.caseId && i.token===body.token && i.revision===body.revision);
  if (!item) throw stale();
  const row=body.caseId ? await advance(tx,scope,body,item,evidence) : await confirm(tx,scope,body,item,evidence);
  const receipt={caseId:row.id,eventId:body.eventId,revision:row.revision,state:row.state};
  const detail={request:body,receipt};
  if (body.action==='check') detail.assessment=score(body.question,body.answer);
  if (body.action==='recheck') detail.assessment=score('pv63-v1',body.answer);
  if (body.action==='return') detail.returned={day:scope.today,session:evidence.current,manual:true};
  await tx`INSERT INTO textbook_lesson_rescue_events(rescue_id,school_id,revision,actor_id,event_id,request_digest,action,detail,recorded_at)
    VALUES(${row.id},${schoolId},${row.revision},${user.internal_id},${body.eventId},${hash},${body.action},${tx.json(detail)},${scope.now.toISOString()})`;
  return receipt;
}
