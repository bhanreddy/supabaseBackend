import sql from '../db.js';
import { privacyError, privacyId, privacyText } from './privacyConsentService.js';

const requestKinds = ['ACCESS', 'CORRECTION', 'ERASURE', 'GRIEVANCE'];
const requestStatuses = ['IN_REVIEW', 'COMPLETED', 'DECLINED'];

export function privacyPage(query) {
  const limit = query?.limit === undefined ? 100 : Number(query.limit);
  const offset = query?.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
    throw privacyError(400, 'Choose a page size between 1 and 100 and a nonnegative offset');
  }
  return { limit, offset };
}

async function appendRequestEvent(db, { schoolId, requestId, actorId, action, reference = null }) {
  await db`
    INSERT INTO public.privacy_request_events (school_id, request_id, actor_id, action, reference, created_at)
    VALUES (${schoolId}, ${requestId}, ${actorId}, ${action}, ${reference}, clock_timestamp())
  `;
}

function lockStudentErasure(db, schoolId, studentId) {
  return db`SELECT pg_advisory_xact_lock(hashtextextended(${`privacy-erasure:${schoolId}:${studentId}`}, 0))`;
}

async function currentRetentionRules(db, schoolId) {
  return db`
    SELECT DISTINCT ON (category) id, category FROM public.privacy_retention_rules
    WHERE school_id = ${schoolId} ORDER BY category, event_sequence DESC
  `;
}

export function lockSchoolRetention(db, schoolId, write = false) {
  const resource = `privacy-retention:${schoolId}`;
  return write
    ? db`SELECT pg_advisory_xact_lock(hashtextextended(${resource}, 0))`
    : db`SELECT pg_advisory_xact_lock_shared(hashtextextended(${resource}, 0))`;
}

async function hasOtherHold(db, schoolId, requestId, studentId) {
  if (!studentId) return false;
  const [hold] = await db`
    SELECT 1 FROM (
      SELECT DISTINCT ON (request_id) request_id, outcome
      FROM public.privacy_erasure_reviews
      WHERE school_id = ${schoolId} AND student_id = ${studentId} AND request_id <> ${requestId}
      ORDER BY request_id, event_sequence DESC
    ) latest WHERE outcome = 'HOLD' LIMIT 1
  `;
  return Boolean(hold);
}

function requesterCanAct(db, schoolId, requesterId, studentId) {
  return db`
    EXISTS (
      SELECT 1 FROM public.users requester
      JOIN public.persons actor ON actor.school_id = requester.school_id
        AND actor.id = requester.person_id AND actor.deleted_at IS NULL
      JOIN public.students student ON student.school_id = requester.school_id
        AND student.id = ${studentId} AND student.deleted_at IS NULL
      JOIN public.persons child ON child.school_id = student.school_id
        AND child.id = student.person_id AND child.deleted_at IS NULL
      WHERE requester.school_id = ${schoolId} AND requester.id = ${requesterId}
        AND requester.deleted_at IS NULL AND requester.account_status = 'active'
        AND (
          requester.person_id = student.person_id
          OR (
            child.dob > ((now() AT TIME ZONE 'Asia/Kolkata')::date - interval '18 years')::date
            AND EXISTS (
              SELECT 1 FROM public.student_parents link
              JOIN public.parents parent ON parent.school_id = link.school_id
                AND parent.id = link.parent_id AND parent.deleted_at IS NULL
              WHERE link.school_id = requester.school_id AND link.student_id = student.id
                AND parent.person_id = requester.person_id
                AND link.deleted_at IS NULL AND link.is_legal_guardian
                AND (link.valid_from IS NULL OR link.valid_from <= (now() AT TIME ZONE 'Asia/Kolkata')::date)
                AND (link.valid_to IS NULL OR link.valid_to >= (now() AT TIME ZONE 'Asia/Kolkata')::date)
            )
          )
        )
    )
  `;
}

export async function submitPrivacyRequest({ schoolId, actorId, studentId, input }, db = sql) {
  const { kind } = input;
  if (!requestKinds.includes(kind)) throw privacyError(400, 'Choose a valid request type');
  const description = privacyText(input.description, 'Request description', 3000);
  const selectedStudent = input.studentId ? privacyId(input.studentId, 'Student') : null;
  if (studentId && selectedStudent && selectedStudent !== studentId) {
    throw privacyError(404, 'Student not found in this access context');
  }
  const subject = selectedStudent || studentId || null;
  return db.begin(async (tx) => {
    const [request] = await tx`
      INSERT INTO public.privacy_requests (school_id, requester_id, student_id, kind, description)
      SELECT requester.school_id, requester.id, ${subject}, ${kind}, ${description}
      FROM public.users requester
      WHERE requester.id = ${actorId} AND requester.school_id = ${schoolId}
        AND requester.deleted_at IS NULL AND requester.account_status = 'active'
        ${subject ? tx`AND ${requesterCanAct(tx, schoolId, actorId, subject)}` : tx``}
      RETURNING id, student_id, kind, description, status, resolution, due_at, created_at, updated_at
    `;
    if (!request) throw privacyError(404, 'Eligible request subject not found');
    await appendRequestEvent(tx, {
      schoolId, requestId: request.id, actorId, action: 'OPEN',
    });
    return request;
  });
}

export async function listPrivacyRequests({ schoolId, actorId, studentId, query }, db = sql) {
  const { limit, offset } = privacyPage(query);
  return db`
    SELECT request.id, request.student_id, request.kind, request.description, request.status,
      request.resolution, request.due_at, request.created_at, request.updated_at
    FROM public.privacy_requests request
    JOIN public.users requester ON requester.school_id = request.school_id
      AND requester.id = request.requester_id AND requester.deleted_at IS NULL AND requester.account_status = 'active'
    WHERE request.school_id = ${schoolId} AND request.requester_id = ${actorId}
      ${studentId ? db`AND request.student_id = ${studentId}` : db``}
    ORDER BY request.created_at DESC, request.id
    LIMIT ${limit} OFFSET ${offset}
  `;
}

export async function listSchoolPrivacyRequests({ schoolId, query }, db = sql) {
  const { limit, offset } = privacyPage(query);
  if (query.status && !['OPEN', ...requestStatuses].includes(query.status)) {
    throw privacyError(400, 'Choose a valid request status');
  }
  return db`
    SELECT request.id, request.student_id, request.requester_id, request.kind,
      request.description, request.status, request.resolution, request.owner_id, request.due_at,
      request.created_at, request.updated_at, request.verification_reference IS NOT NULL AS authority_verified,
      review.outcome AS erasure_review,
      coalesce(review.database_purge_approved, false) AS database_purge_approved,
      coalesce(review.finance_purge_approved, false) AS finance_purge_approved,
      EXISTS (
        SELECT 1 FROM public.privacy_request_events event
        WHERE event.school_id = request.school_id AND event.request_id = request.id
          AND event.action = 'STUDENT_DATABASE_PURGED'
      ) AS database_purged,
      coalesce(nullif(actor.display_name, ''), concat_ws(' ', actor.first_name, actor.last_name)) AS requester_name,
      coalesce(nullif(child.display_name, ''), concat_ws(' ', child.first_name, child.last_name)) AS student_name
    FROM public.privacy_requests request
    LEFT JOIN public.users requester ON requester.school_id = request.school_id AND requester.id = request.requester_id
    LEFT JOIN public.persons actor ON actor.school_id = requester.school_id AND actor.id = requester.person_id
    LEFT JOIN public.students student ON student.school_id = request.school_id AND student.id = request.student_id
    LEFT JOIN public.persons child ON child.school_id = student.school_id AND child.id = student.person_id
    LEFT JOIN LATERAL (
      SELECT outcome, database_purge_approved, finance_purge_approved FROM public.privacy_erasure_reviews
      WHERE school_id = request.school_id AND request_id = request.id
      ORDER BY event_sequence DESC LIMIT 1
    ) review ON true
    WHERE request.school_id = ${schoolId}
      ${query.status ? db`AND request.status = ${query.status}` : db``}
    ORDER BY request.created_at DESC, request.id
    LIMIT ${limit} OFFSET ${offset}
  `;
}

export async function listPrivacyRequestHistory({ schoolId, requestId, query }, db = sql) {
  const { limit, offset } = privacyPage(query);
  return db`
    SELECT event.id, event.actor_id, event.action, event.reference, event.created_at
    FROM public.privacy_request_events event
    JOIN public.privacy_requests request ON request.school_id = event.school_id AND request.id = event.request_id
    WHERE event.school_id = ${schoolId} AND event.request_id = ${privacyId(requestId, 'Request')}
    ORDER BY event.created_at DESC, event.id
    LIMIT ${limit} OFFSET ${offset}
  `;
}

export async function updatePrivacyRequest({ schoolId, actorId, requestId, input }, db = sql) {
  const id = privacyId(requestId, 'Request');
  const { status } = input;
  if (!requestStatuses.includes(status)) throw privacyError(400, 'Choose a valid request status');
  const verification = input.verificationReference
    ? privacyText(input.verificationReference, 'Verification reference') : null;
  const resolution = status === 'IN_REVIEW' && !input.resolution
    ? null : privacyText(input.resolution, status === 'IN_REVIEW' ? 'Review progress' : 'Resolution', 3000);
  const evidence = input.evidenceReference ? privacyText(input.evidenceReference, 'Evidence reference') : null;
  return db.begin(async (tx) => {
    const [current] = await tx`
      SELECT * FROM public.privacy_requests WHERE school_id = ${schoolId} AND id = ${id} FOR UPDATE
    `;
    if (!current) throw privacyError(404, 'Privacy request not found');
    if (current.status === 'COMPLETED' || current.status === 'DECLINED') {
      throw privacyError(409, 'This request already has a final decision');
    }
    if (status !== 'IN_REVIEW' && current.status !== 'IN_REVIEW') {
      throw privacyError(409, 'Move the request to review before recording a final decision');
    }
    if (status === 'COMPLETED' && !(current.verification_reference || verification)) {
      throw privacyError(409, 'Record requester identity and authority verification before completion');
    }
    if (status === 'COMPLETED' && current.kind === 'ERASURE') {
      const erasureEvidence = privacyText(input.erasureEvidenceReference, 'Erasure completion evidence');
      if (current.student_id) await lockStudentErasure(tx, schoolId, current.student_id);
      const [review] = await tx`
        SELECT outcome FROM public.privacy_erasure_reviews
        WHERE school_id = ${schoolId} AND request_id = ${id}
        ORDER BY event_sequence DESC LIMIT 1
      `;
      if (review?.outcome !== 'ELIGIBLE' || await hasOtherHold(tx, schoolId, id, current.student_id)) {
        throw privacyError(409, 'Record an eligible retention review and evidence of completed erasure first');
      }
      await appendRequestEvent(tx, { schoolId, requestId: id, actorId, action: 'ERASURE_EVIDENCE', reference: erasureEvidence });
    }
    const [request] = await tx`
      UPDATE public.privacy_requests
      SET status = ${status}, owner_id = ${actorId}, resolution = coalesce(${resolution}, resolution), updated_at = now(),
        verification_reference = coalesce(${verification}, verification_reference)
      WHERE school_id = ${schoolId} AND id = ${id}
      RETURNING id, student_id, requester_id, status, kind, description, resolution, owner_id,
        verification_reference IS NOT NULL AS authority_verified, due_at, created_at, updated_at
    `;
    await appendRequestEvent(tx, { schoolId, requestId: id, actorId, action: status, reference: verification });
    if (evidence) await appendRequestEvent(tx, { schoolId, requestId: id, actorId, action: 'EVIDENCE', reference: evidence });
    return request;
  });
}

export async function recordErasureReview({ schoolId, actorId, requestId, input }, db = sql) {
  const id = privacyId(requestId, 'Request');
  const reference = privacyText(input.reviewReference, 'Retention review reference');
  const { outcome } = input;
  if (!['ELIGIBLE', 'HOLD', 'RETAIN'].includes(outcome)) throw privacyError(400, 'Choose a valid review outcome');
  const databasePurgeApproved = input.databasePurgeApproved === true;
  const financePurgeApproved = input.financePurgeApproved === true;
  if ((databasePurgeApproved && outcome !== 'ELIGIBLE') || (financePurgeApproved && !databasePurgeApproved)) {
    throw privacyError(400, 'Finance approval requires explicit approval of an eligible full database purge');
  }
  return db.begin(async (tx) => {
    const [request] = await tx`
      SELECT student_id, status, verification_reference FROM public.privacy_requests
      WHERE school_id = ${schoolId} AND id = ${id} AND kind = 'ERASURE' FOR UPDATE
    `;
    if (!request) throw privacyError(404, 'Erasure request not found');
    if (request.status !== 'IN_REVIEW' || !request.verification_reference) {
      throw privacyError(409, 'Verify authority and move the erasure request to review first');
    }
    if (databasePurgeApproved && !request.student_id) {
      throw privacyError(400, 'Full database purge can be authorized only for a specific student');
    }
    if (request.student_id) await lockStudentErasure(tx, schoolId, request.student_id);
    const lockedRuleIds = [];
    if (outcome === 'ELIGIBLE') {
      await lockSchoolRetention(tx, schoolId);
      if (await hasOtherHold(tx, schoolId, id, request.student_id)) {
        throw privacyError(409, 'A legal hold on another request for this student is still active');
      }
      if (!Array.isArray(input.retentionRuleIds) || !input.retentionRuleIds.length || input.retentionRuleIds.length > 100) {
        throw privacyError(400, 'Select the current approved retention rules reviewed for this request');
      }
      const approvedRules = new Set((await currentRetentionRules(tx, schoolId)).map((rule) => rule.id));
      for (const ruleId of new Set(input.retentionRuleIds.map((value) => privacyId(value, 'Retention rule')))) {
        if (!approvedRules.has(ruleId)) throw privacyError(409, 'One of the selected retention rules is no longer current');
        lockedRuleIds.push(ruleId);
      }
    }
    const [review] = await tx`
      INSERT INTO public.privacy_erasure_reviews (
        school_id, request_id, student_id, outcome, retention_rule_ids, database_purge_approved,
        finance_purge_approved, review_reference, actor_id
      ) VALUES (
        ${schoolId}, ${id}, ${request.student_id}, ${outcome}, ${lockedRuleIds}::uuid[], ${databasePurgeApproved},
        ${financePurgeApproved}, ${reference}, ${actorId}
      )
      RETURNING id, request_id, student_id, outcome, database_purge_approved, finance_purge_approved, created_at
    `;
    await appendRequestEvent(tx, { schoolId, requestId: id, actorId, action: `ERASURE_${outcome}`, reference });
    return review;
  });
}

export async function getErasureStudentId({ schoolId, requestId }, db = sql) {
  const id = privacyId(requestId, 'Request');
  const [request] = await db`
    SELECT student_id FROM public.privacy_requests
    WHERE school_id = ${schoolId} AND id = ${id} AND kind = 'ERASURE'
  `;
  if (!request?.student_id) throw privacyError(404, 'Student erasure request not found');
  return request.student_id;
}

export async function authorizeStudentPurge(db, { schoolId, requestId, studentId, confirmFeeDeletion = false }) {
  const [request] = await db`
    SELECT id, status, verification_reference FROM public.privacy_requests
    WHERE school_id = ${schoolId} AND id = ${requestId} AND student_id = ${studentId} AND kind = 'ERASURE'
    FOR UPDATE
  `;
  if (!request) throw privacyError(404, 'Student erasure request not found');
  await lockStudentErasure(db, schoolId, studentId);
  await lockSchoolRetention(db, schoolId);
  const [review] = await db`
    SELECT outcome, retention_rule_ids, database_purge_approved, finance_purge_approved FROM public.privacy_erasure_reviews
    WHERE school_id = ${schoolId} AND request_id = ${requestId}
    ORDER BY event_sequence DESC LIMIT 1
  `;
  const approvedRules = new Set((await currentRetentionRules(db, schoolId)).map((rule) => rule.id));
  if (request.status !== 'IN_REVIEW' || !request.verification_reference || review?.outcome !== 'ELIGIBLE'
    || !review.database_purge_approved || (confirmFeeDeletion && !review.finance_purge_approved)
    || !review.retention_rule_ids.length || !review.retention_rule_ids.every((id) => approvedRules.has(id))
    || await hasOtherHold(db, schoolId, requestId, studentId)) {
    throw privacyError(409, 'Record current retention rules and explicit approval for the requested full database and finance scope');
  }
}

export async function recordStudentDatabasePurge(db, { schoolId, requestId, actorId, studentId, authUserIds = [] }) {
  await appendRequestEvent(db, {
    schoolId, requestId, actorId, action: 'STUDENT_DATABASE_PURGED', reference: studentId,
  });
  if (authUserIds.length) {
    await db`
      INSERT INTO public.privacy_request_events (school_id, request_id, actor_id, action, reference, created_at)
      SELECT ${schoolId}, ${requestId}, ${actorId}, 'AUTH_ERASURE_VERIFY', identity::text, clock_timestamp()
      FROM unnest(${authUserIds}::uuid[]) AS identity
    `;
  }
}
