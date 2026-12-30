import { allowCardQa, pilotInput, pilotSummary } from './classPilot.js';
import { z } from 'zod';
import { checksumOf } from './chapterFrameworkSchema.js';
import { authoringError as fail } from './authoringReceipt.js';

export const votesEnabled = () => process.env.NEXMAXX_CLASS_VOTE_ENABLED === 'true';
const rounds = ['first','fresh'];
const choices = ['A','B','C','D'];
const response = z.strictObject({
  value:z.enum([...choices,'unanswered','unread','absent']),
  help:z.enum(['independent','assisted']).nullable(),
  capturedAt:z.iso.datetime()
}).refine(cell => choices.includes(cell.value) === (cell.help !== null));
const row = z.strictObject({enrollmentId:z.uuid(),first:response,fresh:response})
  .refine(r => (r.first.value==='absent') === (r.fresh.value==='absent'));
export const voteBody = z.strictObject({
  deliveryEventId:z.uuid(), eventId:z.uuid(), baseRevision:z.number().int().min(0).max(2147483646),
  itemDigest:z.string().regex(/^[a-f0-9]{64}$/), discussion:z.enum(['exchange','compare','teacher']),
  reviewed:z.literal(true), reviewedAt:z.iso.datetime(),
  pilot:pilotInput.optional(),
  responses:z.array(row).min(1).max(250)
    .refine(rows => new Set(rows.map(r=>r.enrollmentId)).size===rows.length)
});
export const voteQuery = z.strictObject({deliveryId:z.uuid(),detail:z.literal('1').optional()});

// Only these reviewed problems have a pilot distractor set. Pin the actual edition,
// activity revision and school competency from the published pages, never from the phone.
export function voteKit(snapshots) {
  function item(id,a,b,options) {
    const matches=snapshots.filter(({activity,skills})=>{
      const m=activity.interactive;
      return m?.type==='subtract-tens-ones' && m.version===1 && m.minuend===a && m.subtrahend===b &&
        activity.skillCodes.includes('NX-M3-REGROUP') && skills.some(s=>s.code==='NX-M3-REGROUP');
    });
    if (matches.length!==1) return;
    const {book,page,activity,skills}=matches[0];
    const skill=skills.find(s=>s.code==='NX-M3-REGROUP');
    return {id,version:1,code:page.code,pageNumber:page.displayNumber,bookId:book.id,edition:book.edition,
      bookRevision:book.revision,activityId:activity.id,activityRevision:activity.revision,
      skillId:skill.competencyId,skillTitle:skill.title,question:`${a} − ${b}`,options};
  }
  const first=item('regroup-52-28',52,28,[24,36,34,26]);
  const fresh=item('regroup-63-37',63,37,[34,36,26,24]);
  if (!first || !fresh || first.skillId!==fresh.skillId || first.bookId!==fresh.bookId) return null;
  const kit={first,fresh,prompts:{
    exchange:'Can we take eight ones from two? Trade one ten for ten ones. Explain why the total stays 52.',
    compare:'Compare your blocks with a partner. How can you check the difference by adding back what you took away?',
    teacher:'Discuss your teacher’s question with a partner. Explain your reasoning.'
  }};
  return {...kit,digest:checksumOf(kit)};
}

const versionConflict = () => fail(409,'VOTE_CHANGED','Reopen Page Replay and check the latest review.');
const staleRoster = () => fail(409,'VOTE_ROSTER_CHANGED','Refresh the roster before reviewing answers.');
const sameRoster = (roster,rows) => {
  const ids=new Set(rows.map(r=>r.enrollmentId));
  return roster.length===rows.length && roster.every(r=>ids.has(r.enrollmentId));
};

function evidence(items,rows) {
  return rows.flatMap(row=>rounds.map(round=>{
    const cell=row[round], item=items[round], index=choices.indexOf(cell.value);
    const answer=round==='first'?24:26;
    return {enrollment_id:row.enrollmentId,round,page_code:item.code,activity_id:item.activityId,
      competency_id:item.skillId,item_id:item.id,item_version:item.version,response:cell.value,
      help:cell.help,correct:index<0?null:item.options[index]===answer,captured_at:cell.capturedAt};
  }));
}

function summarize(cells,items) {
  const byPupil=new Map();
  const tally=()=>({answered:0,correct:0,assisted:0,unanswered:0,unread:0,A:0,B:0,C:0,D:0});
  const s={enrolled:0,present:0,absent:0,incomplete:0,first:tally(),fresh:tally(),
    matched:0,firstCorrect:0,freshCorrect:0,bothRight:0,improved:0,regressed:0,bothWrong:0,
    independentPairs:0,independentFirstCorrect:0,independentFreshCorrect:0,missedFresh:0};
  for (const cell of cells) {
    const pair=byPupil.get(cell.enrollment_id) ?? {};
    pair[cell.round]=cell;
    byPupil.set(cell.enrollment_id,pair);
    if (cell.response==='absent') continue;
    const counts=s[cell.round];
    counts[cell.response]++;
    if (cell.correct!==null) counts.answered++;
    if (cell.correct) counts.correct++;
    if (cell.help==='assisted') counts.assisted++;
  }
  for (const {first,fresh} of byPupil.values()) {
    s.enrolled++;
    if (first.response==='absent') { s.absent++; continue; }
    s.present++;
    if (fresh.correct===false) s.missedFresh++;
    if (first.correct===null || fresh.correct===null) { s.incomplete++; continue; }
    s.matched++;
    if (first.correct) s.firstCorrect++;
    if (fresh.correct) s.freshCorrect++;
    if (first.help==='independent' && fresh.help==='independent') {
      s.independentPairs++;
      if (first.correct) s.independentFirstCorrect++;
      if (fresh.correct) s.independentFreshCorrect++;
    }
    if (first.correct) s[fresh.correct?'bothRight':'regressed']++;
    else s[fresh.correct?'improved':'bothWrong']++;
  }
  return {...s,skillId:items.first.skillId,skillTitle:items.first.skillTitle};
}

function receipt(r) {
  return {deliveryId:r.delivery_id,eventId:r.event_id,revision:r.revision,synchronizedAt:r.synchronized_at,
    reviewedAt:r.reviewed_at,summary:r.summary};
}

export async function saveVote(tx,scope,delivery,items,roster,body) {
  const hash=checksumOf(body), {schoolId,user,now}=scope;
  const [prior]=await tx`SELECT * FROM class_vote_reviews WHERE school_id=${schoolId}
    AND reviewer_id=${user.internal_id} AND event_id=${body.eventId}`;
  if (prior) {
    if (prior.request_digest!==hash || prior.delivery_id!==delivery.id) throw versionConflict();
    return receipt(prior);
  }
  const [last]=await tx`SELECT * FROM class_vote_reviews WHERE delivery_id=${delivery.id}
    ORDER BY revision DESC LIMIT 1`;
  const pinned=last?.items ?? items;
  if (!pinned || pinned.digest!==body.itemDigest || (last?.revision ?? 0)!==body.baseRevision) throw versionConflict();
  if (!sameRoster(roster,body.responses) || (last && !sameRoster(roster,last.responses))) throw staleRoster();
  const reviewed=new Date(body.reviewedAt);
  if (reviewed>now && reviewed-now<=60000) throw fail(503,'RETRY_CLASSROOM','Retry with the same request.');
  if (reviewed>now || reviewed<new Date(last?.reviewed_at ?? delivery.confirmed_at) ||
      (!last && reviewed>=new Date(delivery.confirm_until)) || now>=new Date(delivery.sync_until)) throw versionConflict();
  const cells=evidence(pinned,body.responses);
  if (cells.some(c=>new Date(c.captured_at)<new Date(delivery.confirmed_at) || new Date(c.captured_at)>reviewed)) {
    throw fail(422,'INVALID_VOTE_TIME','Check the response times.');
  }
  const summary=summarize(cells,pinned);
  const pilot=pilotSummary(scope,body,last,delivery);
  if (pilot) {
    // A switch-off while offline must not strand manual work or inflate scan agreement.
    if (body.pilot?.observations.length && !(await allowCardQa(tx,scope))) pilot.scansExcluded=true;
    summary.pilot=pilot;
  }
  const revision=body.baseRevision+1;
  const [saved]=await tx`INSERT INTO class_vote_reviews(delivery_id,revision,school_id,reviewer_id,event_id,
    request_digest,reviewed_at,discussion,items,responses,summary)
    VALUES (${delivery.id},${revision},${schoolId},${user.internal_id},${body.eventId},${hash},${body.reviewedAt},
      ${body.discussion},${tx.json(pinned)},${tx.json(body.responses)},${tx.json(summary)})
    ON CONFLICT DO NOTHING RETURNING *`;
  if (!saved) throw versionConflict();
  // One batch and one transaction. A correction replaces a cell, never increases the number of attempts.
  await tx`INSERT INTO class_vote_responses(delivery_id,enrollment_id,round,page_code,activity_id,competency_id,
      item_id,item_version,response,help,correct,captured_at,review_revision)
    SELECT ${delivery.id},c.*,${revision} FROM jsonb_to_recordset(${tx.json(cells)}) AS c(
      enrollment_id uuid,round text,page_code text,activity_id uuid,competency_id uuid,item_id text,
      item_version int,response text,help text,correct boolean,captured_at timestamptz)
    ON CONFLICT(delivery_id,enrollment_id,round) DO UPDATE SET
      response=EXCLUDED.response,help=EXCLUDED.help,correct=EXCLUDED.correct,captured_at=EXCLUDED.captured_at,
      review_revision=EXCLUDED.review_revision`;
  return receipt(saved);
}

export async function replayVote(tx,scope,delivery,roster) {
  const [review]=await tx`SELECT * FROM class_vote_reviews WHERE delivery_id=${delivery.id}
    AND school_id=${scope.schoolId} ORDER BY revision DESC LIMIT 1`;
  if (!review) return {review:null};
  const canEdit=!scope.manager && scope.now<new Date(delivery.sync_until);
  const result={review:{...receipt(review),items:review.items,discussion:review.discussion},canEdit};
  if (roster) {
    if (!sameRoster(roster,review.responses)) throw staleRoster();
    const current=await tx`SELECT enrollment_id,round,correct FROM class_vote_responses
      WHERE delivery_id=${delivery.id} AND review_revision=${review.revision}`;
    const outcomes={};
    for (const cell of current) {
      outcomes[cell.enrollment_id] ??= {};
      outcomes[cell.enrollment_id][cell.round]=cell.correct;
    }
    result.detail={roster,outcomes,responses:review.responses,deliveryEventId:delivery.event_id,
      confirmedAt:delivery.confirmed_at,syncUntil:delivery.sync_until};
  }
  return result;
}
