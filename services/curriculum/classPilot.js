import { weekEnabled, addWeekResults, decisions } from './weekCheck.js';
import { z } from 'zod';
import { matchesOffering, denied } from '../academicScope.js';
import { authoringError as fail } from './authoringReceipt.js';

export const pilotGrade=scope=>scope.schoolId===1 &&
  matchesOffering(scope.context,{standard_grade_level:'GRADE_3',canonical_subject_code:'MATH'});
export const cardQaEnabled=()=>process.env.NEXMAXX_CARD_QA_ENABLED==='true';

const duration=z.number().int().min(0).max(86400000);
const letter=z.enum(['A','B','C','D']);
const observation=z.strictObject({
  enrollmentId:z.uuid(),round:z.enum(['first','fresh']),manual:letter,
  read:z.enum(['A','B','C','D','unread','rejected'])
});
export const pilotInput=z.strictObject({
  usualPrepSeconds:z.number().int().min(0).max(86400),
  lessonPrepSeconds:z.number().int().min(0).max(86400),
  firstMs:duration,freshMs:duration,reviewMs:duration,
  entryCorrections:z.number().int().min(0).max(100000).default(0),
  interrupted:z.boolean().default(false),feedback:z.enum(['use-again','adjust','stop']),
  issue:z.enum(['none','preparation','entry','cards','device','sync','content']),
  observations:z.array(observation).max(500)
}).refine(p=>new Set(p.observations.map(o=>o.enrollmentId+o.round)).size===p.observations.length);

// Only aggregate QA counts enter the immutable review. Scans cannot set a response,
// supply an answer key, change a score or add a second attempt.
export function pilotSummary(scope,body,last,delivery) {
  if (body.pilot && (!pilotGrade(scope) || last)) {
    throw fail(422,'INVALID_PILOT','Record pilot measurements on the original Class 3 Maths review.');
  }
  if (last?.summary.pilot) {
    const old=new Map(last.responses.map(row=>[row.enrollmentId,row]));
    let changed=0;
    for (const row of body.responses) for (const round of ['first','fresh']) {
      const previous=old.get(row.enrollmentId)[round];
      if (previous.value!==row[round].value || previous.help!==row[round].help) changed++;
    }
    return {...last.summary.pilot,corrections:last.summary.pilot.corrections+changed};
  }
  if (!body.pilot) return;
  const {observations,...timing}=body.pilot;
  const elapsed=Date.parse(body.reviewedAt)-new Date(delivery.confirmed_at).getTime();
  if (timing.firstMs+timing.freshMs+timing.reviewMs>elapsed+1000) {
    throw fail(422,'INVALID_PILOT_TIME','Check the duration of this lesson.');
  }
  const rows=new Map(body.responses.map(r=>[r.enrollmentId,r]));
  const counts=()=>({opportunities:0,accepted:0,misread:0,unread:0,rejected:0,changed:0});
  const scans={first:counts(),fresh:counts()};
  for (const {round,enrollmentId,manual,read} of observations) {
    const reference=rows.get(enrollmentId)?.[round];
    if (!reference) throw fail(422,'INVALID_CARD_REFERENCE','Check the selected pupil and round.');
    const s=scans[round];
    s.opportunities++;
    if (reference.value!==manual) s.changed++;
    else if (read==='unread' || read==='rejected') s[read]++;
    else {
      s.accepted++;
      if (read!==manual) s.misread++;
    }
  }
  return {...timing,scans,corrections:0};
}

export function scanQuality(sessions) {
  const total={opportunities:0,accepted:0,misread:0,unread:0,rejected:0,changed:0,excluded:0};
  for (const session of sessions) for (const counts of Object.values(session.scans)) {
    // A later correction may have changed the reference tally. Never count
    // corrected batches towards the 500-read validation gate.
    if (session.corrections || session.scansExcluded) {total.excluded+=counts.opportunities;continue;}
    for (const key of Object.keys(counts)) total[key]+=counts[key];
  }
  const {accepted,misread}=total;
  const accuracy=accepted ? (accepted-misread)/accepted : null;
  return {...total,accuracy,status:accepted<500?'insufficient':misread*100>accepted?'stop':'target-met'};
}

async function sessions(tx,scope,schoolWide=false) {
  const {schoolId,year,context,manager,user,staff}=scope;
  return tx`SELECT d.id AS delivery_id,d.class_section_id, d.school_date::text AS day,d.period_number AS period,
      g.book_id,g.unit_id,g.curriculum_version_id,v.items,v.summary,v.revision
    FROM textbook_deliveries d
    JOIN textbook_period_grants g ON g.id=d.grant_id AND g.school_id=d.school_id
    JOIN LATERAL (SELECT items,summary,revision FROM class_vote_reviews r
      WHERE r.delivery_id=d.id AND r.school_id=d.school_id ORDER BY revision DESC LIMIT 1) v ON true
    WHERE d.school_id=${schoolId} AND g.academic_year_id=${year.id} AND v.summary ? 'pilot'
      AND (${schoolWide} OR (d.subject_id=${context.subject_id} AND
        (${manager} OR (d.user_id=${user.internal_id || null} AND d.staff_id=${staff?.id || null}
          AND d.class_section_id=${context.class_section_id}))))
    ORDER BY d.school_date,d.period_number,d.id`;
}

export async function allowCardQa(tx,scope) {
  if (!cardQaEnabled() || !pilotGrade(scope) || scope.manager) return false;
  const rows=await sessions(tx,scope,true);
  return scanQuality(rows.map(r=>r.summary.pilot)).status!=='stop';
}

export async function pilotReport(tx,scope) {
  if (!pilotGrade(scope)) throw denied();
  const reviews=await sessions(tx,scope);
  if (weekEnabled()) await addWeekResults(tx,scope,reviews);
  const report=sectionReport(scope,reviews);
  if (weekEnabled()) await decisions(tx,scope,report);
  return report;
}

export function sectionReport(scope,reviews) {
  const {context,rows,manager}=scope;
  const sections=new Map(rows.filter(r=>r.class_id===context.class_id && r.subject_id===context.subject_id)
    .map(r=>[r.class_section_id,r.section_name]));
  const groups=new Map();
  const samples=[];
  for (const row of reviews) {
    if (!sections.has(row.class_section_id)) continue;
    const {items,summary:s}=row;
    // A new release, unit, activity revision or set of choices starts a separate comparison.
    const key=[row.curriculum_version_id,row.book_id,row.unit_id,items.digest].join(':');
    if (!groups.has(key)) groups.set(key,{key,edition:items.first.edition,bookRevision:items.first.bookRevision,
      skill:items.first.skillTitle,questions:[items.first,items.fresh].map(i=>({
        code:i.code,question:i.question,version:i.version,activityRevision:i.activityRevision
      })),sections:new Map()});
    const group=groups.get(key);
    if (!group.sections.has(row.class_section_id)) group.sections.set(row.class_section_id,{
      name:sections.get(row.class_section_id),lessons:[]
    });
    samples.push(s.pilot);
    group.sections.get(row.class_section_id).lessons.push({
      day:row.day,period:row.period,revision:row.revision,metrics:s.pilot,...(row.week?{week:row.week}:{}),
      enrolled:s.enrolled,present:s.present,absent:s.absent,matched:s.matched,firstCorrect:s.firstCorrect,
      freshCorrect:s.freshCorrect,incomplete:s.incomplete,missedFresh:s.missedFresh,
      firstOnly:s.first.answered-s.matched,freshOnly:s.fresh.answered-s.matched,
      neither:s.present-s.first.answered-s.fresh.answered+s.matched,
      bothRight:s.bothRight,improved:s.improved,regressed:s.regressed,bothWrong:s.bothWrong,
      independentPairs:s.independentPairs,unread:s.first.unread+s.fresh.unread
    });
  }
  return {management:manager,quality:scanQuality(samples),groups:[...groups.values()].map(g=>({
    ...g,sections:[...g.sections.values()]
  }))};
}
