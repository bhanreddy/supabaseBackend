import { z } from 'zod';
import { fromZonedTime } from 'date-fns-tz';
import { denied } from '../academicScope.js';
import { checksumOf } from './chapterFrameworkSchema.js';
import { authoringError as fail } from './authoringReceipt.js';

export const weekEnabled=()=>process.env.NEXMAXX_WEEK_CHECK_ENABLED==='true';
const changed=()=>fail(409,'WEEK_CHECK_CHANGED','Refresh the pilot report and check the roster, date and review.');
const selection={class_section_id:z.uuid(),subject_id:z.uuid()};
export const weekOpen=z.strictObject({...selection,deliveryId:z.uuid()});
const answer=z.strictObject({enrollmentId:z.uuid(),value:z.union([z.number().int().min(0).max(99),
  z.enum(['unanswered','absent','unread','assisted'])])});
export const weekReview=weekOpen.extend({
  checkId:z.uuid(),eventId:z.uuid(),reviewedAt:z.iso.datetime(),reviewed:z.literal(true),unseen:z.boolean(),
  baseRevision:z.number().int().min(0).max(2147483646),responses:z.array(answer).min(1).max(250)
}).refine(body=>new Set(body.responses.map(r=>r.enrollmentId)).size===body.responses.length);
const evidence=z.string().regex(/^[a-f0-9]{64}$/);
export const decisionBody=z.strictObject({...selection,group:evidence,evidence,
  baseRevision:z.number().int().min(0).max(2147483646),eventId:z.uuid(),
  outcome:z.enum(['expand','repeat','stop']),checks:z.strictObject({
    field:z.boolean(),records:z.boolean(),access:z.boolean(),privacy:z.boolean(),phone:z.boolean()
  })});

// Frozen free-response items. Never ship the delayed question with the first lesson.
const questions=[[74,46],[81,54],[92,57]].map(([a,b])=>({
  id:'regroup-week-'+a+'-'+b,version:1,a,b,question:a+' − '+b
}));
const addDays=(day,n)=>new Date(Date.parse(day)+n*86400000).toISOString().slice(0,10);
const midnight=(day,n,zone)=>fromZonedTime(addDays(day,n)+'T00:00:00',zone);
const sameIds=(ids,rows)=>ids.length===rows.length && rows.every(r=>ids.includes(r.enrollmentId));

export function weekSummary(source,cohort,body,item) {
  const previous=new Map(source.responses.map(r=>[r.enrollmentId,r]));
  const s={matched:0,firstCorrect:0,freshCorrect:0,weekCorrect:0,remainingWrong:0,
    stillWrong:0,newErrors:0,recovered:0,independent:0,wrong:0,absent:0,unanswered:0,unread:0,assisted:0,
    outsideRoster:source.responses.length-cohort.length,missing:0,unseen:body.unseen,itemVersion:item.version};
  for (const row of body.responses) {
    if (typeof row.value!=='number') {s[row.value]++;continue;}
    const correct=row.value===item.a-item.b;
    s.independent++;
    if (!correct) s.wrong++;
    const {first,fresh}=previous.get(row.enrollmentId);
    if (!body.unseen || first.help!=='independent' || fresh.help!=='independent') continue;
    const outcomes=source.outcomes[row.enrollmentId];
    if (typeof outcomes?.first!=='boolean' || typeof outcomes.fresh!=='boolean') throw changed();
    const freshRight=outcomes.fresh;
    s.matched++;
    if (outcomes.first) s.firstCorrect++;
    if (freshRight) s.freshCorrect++;
    if (correct) {
      s.weekCorrect++;
      if (!freshRight) s.recovered++;
    } else {
      s.remainingWrong++;
      s[freshRight?'newErrors':'stillWrong']++;
    }
  }
  s.missing=source.responses.length-s.matched;
  return s;
}

export async function followUp(tx,scope,body,roster,scheduled) {
  const {schoolId,context,staff,user,year,today,zone,now}=scope;
  const [source]=await tx`SELECT (d.school_date+7)::text AS due,v.revision,v.responses,v.summary
    FROM textbook_deliveries d JOIN textbook_period_grants g ON g.id=d.grant_id
    JOIN LATERAL (SELECT * FROM class_vote_reviews v WHERE v.delivery_id=d.id AND v.school_id=d.school_id
      ORDER BY v.revision DESC LIMIT 1) v ON true
    WHERE d.id=${body.deliveryId} AND d.school_id=${schoolId} AND d.class_section_id=${context.class_section_id}
      AND d.subject_id=${context.subject_id} AND d.user_id=${user.internal_id} AND d.staff_id=${staff.id}
      AND g.academic_year_id=${year.id} FOR UPDATE OF d`;
  if (!source?.summary.pilot) throw denied();
  let [check]=await tx`SELECT * FROM class_vote_week_checks WHERE delivery_id=${body.deliveryId} AND school_id=${schoolId}`;
  const writing=!!body.eventId;
  const hash=checksumOf(body);
  if (writing) {
    if (!check || check.id!==body.checkId) throw changed();
    const [prior]=await tx`SELECT * FROM class_vote_week_reviews WHERE event_id=${body.eventId}`;
    if (prior) {
      if (prior.check_id!==check.id || prior.request_digest!==hash || prior.reviewer_id!==user.internal_id) throw changed();
      return receipt(prior);
    }
  }
  const {due}=source;
  if ((!writing && due!==today) || (check && check.source_revision!==source.revision) ||
      !(await scheduled(tx,scope,due)).length) throw changed();
  const baseline=new Set(source.responses.map(r=>r.enrollmentId));
  const pupils=(await roster(tx,{...scope,today:due})).filter(r=>baseline.has(r.enrollmentId));
  const ids=pupils.map(r=>r.enrollmentId);
  if (!ids.length || ids.length>250 || (check && !sameIds(check.cohort,pupils))) throw changed();
  if (!check) {
    const used=await tx`SELECT item->>'id' AS id FROM class_vote_week_checks
      WHERE school_id=${schoolId} AND cohort && ${ids}::uuid[]`;
    const item=questions.find(q=>!used.some(u=>u.id===q.id));
    if (!item) throw fail(409,'NO_UNSEEN_ITEM','No unused question remains for this group.');
    [check]=await tx`INSERT INTO class_vote_week_checks(delivery_id,source_revision,school_id,due_day,
      issued_at,expires_at,sync_until,item,cohort) VALUES (${body.deliveryId},${source.revision},${schoolId},
      ${due},${now},${midnight(due,1,zone)},${midnight(due,8,zone)},${tx.json(item)},${ids}::uuid[])
      ON CONFLICT DO NOTHING RETURNING *`;
    if (!check) throw changed();
    const reserved=await tx`INSERT INTO class_vote_week_exposures(enrollment_id,item_id,check_id)
      SELECT unnest(${ids}::uuid[]),${item.id},${check.id} ON CONFLICT DO NOTHING RETURNING enrollment_id`;
    if (reserved.length!==ids.length) throw changed();
  }
  const [latest]=await tx`SELECT * FROM class_vote_week_reviews WHERE check_id=${check.id} ORDER BY revision DESC LIMIT 1`;
  if (!writing) return {deliveryId:body.deliveryId,checkId:check.id,due,issuedAt:check.issued_at,
    expiresAt:check.expires_at,question:check.item.question,version:check.item.version,roster:pupils,
    baseRevision:latest?.revision ?? 0,responses:latest?.responses ?? null,unseen:latest?.unseen ?? null};
  const time=new Date(body.reviewedAt);
  if (time>now && time-now<=60000) throw fail(503,'RETRY_CLASSROOM','Retry the same request.');
  if (time>now || time<new Date(latest?.reviewed_at ?? check.issued_at) || time>=new Date(check.expires_at) ||
      now>=new Date(check.sync_until) || (latest?.revision ?? 0)!==body.baseRevision ||
      !sameIds(ids,body.responses) || (latest?.unseen===false && body.unseen)) throw changed();
  // Use the teacher-confirmed scores for the pinned revision, even if the item bank changes.
  const cells=await tx`SELECT enrollment_id,round,correct FROM class_vote_responses
    WHERE delivery_id=${body.deliveryId} AND review_revision=${source.revision}`;
  source.outcomes={};
  for (const cell of cells) {
    source.outcomes[cell.enrollment_id] ??= {};
    source.outcomes[cell.enrollment_id][cell.round]=cell.correct;
  }
  const result=weekSummary(source,ids,body,check.item);
  const [row]=await tx`INSERT INTO class_vote_week_reviews(check_id,revision,reviewer_id,event_id,request_digest,
    reviewed_at,unseen,responses,summary) VALUES (${check.id},${body.baseRevision+1},${user.internal_id},
    ${body.eventId},${hash},${time},${body.unseen},${tx.json(body.responses)},${tx.json(result)})
    ON CONFLICT DO NOTHING RETURNING *`;
  if (!row) throw changed();
  return receipt(row);
}

function receipt(row) {
  return {eventId:row.event_id,checkId:row.check_id,revision:row.revision,summary:row.summary};
}

export async function addWeekResults(tx,scope,reviews) {
  if (!reviews.length) return;
  const rows=await tx`SELECT c.delivery_id,c.source_revision,r.revision,r.summary
    FROM class_vote_week_checks c LEFT JOIN LATERAL
      (SELECT revision,summary FROM class_vote_week_reviews WHERE check_id=c.id ORDER BY revision DESC LIMIT 1) r ON true
    WHERE c.school_id=${scope.schoolId} AND c.delivery_id=ANY(${reviews.map(r=>r.delivery_id)}::uuid[])`;
  const byId=new Map(rows.map(row=>[row.delivery_id,row]));
  for (const row of reviews) {
    const due=addDays(row.day,7);
    const current=byId.get(row.delivery_id);
    const stale=current && current.source_revision!==row.revision;
    const result=stale?null:current?.summary;
    const status=stale?'changed':result?(result.matched?'confirmed':'incomplete'):
      scope.today<due?'scheduled':scope.today===due?'due':'missed';
    row.week={due,status,revision:current?.revision ?? 0,summary:result ?? null,
      ...(!scope.manager && due===scope.today && !stale?{deliveryId:row.delivery_id}:{})};
  }
}

export async function decisions(tx,scope,report) {
  if (!scope.manager || !report.groups.length) return;
  const {schoolId,year,context,user}=scope;
  const ids=report.groups.map(g=>checksumOf([schoolId,year.id,context.class_id,context.subject_id,g.key]));
  const rows=await tx`SELECT DISTINCT ON(group_digest) * FROM class_vote_pilot_decisions
    WHERE school_id=${schoolId} AND group_digest=ANY(${ids}::bpchar[]) ORDER BY group_digest,revision DESC`;
  for (const [index,g] of report.groups.entries()) {
    const group=ids[index];
    const evidence=checksumOf(g.sections);
    const last=rows.find(r=>r.group_digest===group);
    const validSections=g.sections.filter(section=>section.lessons.some(d=>d.week.status==='confirmed')).length;
    const timingIssues=g.sections.flatMap(section=>section.lessons).filter(({metrics:m})=>
      m.interrupted || m.firstMs+m.freshMs+m.reviewMs>=120000).length;
    g.review={group,evidence,validSections,timingIssues,canDecide:!!user.internal_id && user.roles.includes('principal'),
      revision:last?.revision ?? 0,latest:last?decisionReceipt(last):null,stale:!!last && last.evidence_digest!==evidence};
  }
}

function decisionReceipt(row) {
  return {eventId:row.event_id,revision:row.revision,outcome:row.outcome,checks:row.checks,decidedAt:row.decided_at};
}

export async function decide(tx,scope,report,body) {
  const review=report.groups.find(g=>g.review?.group===body.group)?.review;
  if (!review?.canDecide) throw denied();
  const digest=checksumOf(body);
  const [prior]=await tx`SELECT * FROM class_vote_pilot_decisions WHERE event_id=${body.eventId}
    AND school_id=${scope.schoolId} AND principal_id=${scope.user.internal_id}`;
  if (prior) {
    if (prior.request_digest!==digest) throw changed();
    return decisionReceipt(prior);
  }
  if (review.revision!==body.baseRevision || body.evidence!==review.evidence) throw changed();
  if (body.outcome==='expand' && (review.validSections<2 || !Object.values(body.checks).every(Boolean))) {
    throw fail(409,'PILOT_INCOMPLETE','Two valid sections and all field checks are required for expansion.');
  }
  const [row]=await tx`INSERT INTO class_vote_pilot_decisions(school_id,group_digest,evidence_digest,revision,
    principal_id,event_id,request_digest,decided_at,outcome,checks)
    VALUES (${scope.schoolId},${body.group},${review.evidence},${review.revision+1},${scope.user.internal_id},
      ${body.eventId},${digest},${scope.now},${body.outcome},${tx.json(body.checks)}) ON CONFLICT DO NOTHING RETURNING *`;
  if (!row) throw changed();
  return decisionReceipt(row);
}

// Only the existing, permission-checked named Page Replay may fetch individual results.
export async function namedWeek(tx,scope,deliveryId,revision,currentRoster) {
  const [review]=await tx`SELECT w.responses,c.item,w.unseen FROM class_vote_week_checks c
    JOIN class_vote_week_reviews w ON w.check_id=c.id
    WHERE c.delivery_id=${deliveryId} AND c.school_id=${scope.schoolId} AND c.source_revision=${revision}
    ORDER BY w.revision DESC LIMIT 1`;
  if (!review) return;
  const active=new Set(currentRoster.map(p=>p.enrollmentId));
  return Object.fromEntries(review.responses.filter(row=>active.has(row.enrollmentId)).map(({enrollmentId,value})=>
    [enrollmentId,{value,unseen:review.unseen,correct:typeof value==='number'?value===review.item.a-review.item.b:null}]));
}
