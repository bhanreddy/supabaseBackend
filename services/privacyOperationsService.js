import sql from '../db.js';
import { privacyError, privacyText } from './privacyConsentService.js';

export function searchPrivacyStudents(schoolId, query, db = sql) {
  const term = privacyText(query, 'Student search', 100).toLowerCase();
  return db`
    SELECT student.id, student.admission_no,
      coalesce(nullif(person.display_name, ''), concat_ws(' ', person.first_name, person.middle_name, person.last_name)) AS display_name
    FROM public.students student
    JOIN public.persons person ON person.school_id = student.school_id AND person.id = student.person_id
    WHERE student.school_id = ${schoolId} AND student.deleted_at IS NULL AND person.deleted_at IS NULL
      AND (strpos(lower(student.admission_no), ${term}) > 0
        OR strpos(lower(concat_ws(' ', person.display_name, person.first_name, person.middle_name, person.last_name)), ${term}) > 0)
    ORDER BY display_name, student.admission_no, student.id
    LIMIT 12
  `;
}
import { lockSchoolRetention } from './privacyRequestService.js';

export async function listRetentionRules(schoolId, db = sql) {
  return db`
    SELECT DISTINCT ON (category) id, category, review_reference, retention_trigger, retention_period,
      justification, approved_by, updated_at
    FROM public.privacy_retention_rules
    WHERE school_id = ${schoolId}
    ORDER BY category, event_sequence DESC
  `;
}

export async function addRetentionRule({ schoolId, actorId, category, input }, db = sql) {
  if (typeof category !== 'string' || !/^[a-z][a-z_]{0,59}$/.test(category)) {
    throw privacyError(400, 'Choose a data category expressed in lowercase letters and underscores');
  }
  const reference = privacyText(input.reviewReference, 'Approval reference');
  const trigger = privacyText(input.trigger, 'Retention trigger');
  const period = privacyText(input.period, 'Retention period');
  const justification = privacyText(input.justification, 'Retention justification', 1000);
  return db.begin(async (tx) => {
    await lockSchoolRetention(tx, schoolId, true);
    const [rule] = await tx`
      INSERT INTO public.privacy_retention_rules (
        school_id, category, review_reference, retention_trigger, retention_period, justification, approved_by
      ) VALUES (${schoolId}, ${category}, ${reference}, ${trigger}, ${period}, ${justification}, ${actorId})
      RETURNING id, category, review_reference, retention_trigger, retention_period, justification, approved_by, updated_at
    `;
    return rule;
  });
}

export async function listProcessors({ schoolId, history = false }, db = sql) {
  if (history) {
    return db`
      SELECT id, processor_key, status, legal_entity, role, service, data_categories, processing_location,
        retention, change_contact, disclosure_date, created_at
      FROM public.privacy_processors
      WHERE school_id = ${schoolId}
      ORDER BY event_sequence DESC LIMIT 100
    `;
  }
  return db`
    SELECT id, processor_key, legal_entity, role, service, data_categories,
      processing_location, retention, change_contact, disclosure_date
    FROM (
      SELECT DISTINCT ON (processor_key) id, processor_key, status, legal_entity, role, service,
        data_categories, processing_location, retention, change_contact, disclosure_date
      FROM public.privacy_processors WHERE school_id = ${schoolId}
      ORDER BY processor_key, event_sequence DESC
    ) disclosed
    WHERE status = 'ACTIVE'
    ORDER BY legal_entity, processor_key
  `;
}

export async function addProcessorDisclosure({ schoolId, actorId, key, input }, db = sql) {
  if (typeof key !== 'string' || !/^[a-z][a-z0-9_-]{0,59}$/.test(key)) {
    throw privacyError(400, 'Choose a valid processor key');
  }
  const { status, role } = input;
  if (!['ACTIVE', 'RETIRED'].includes(status)
    || !['PROCESSOR', 'SUBPROCESSOR', 'INDEPENDENT_FIDUCIARY'].includes(role)) {
    throw privacyError(400, 'Choose a valid disclosure role and status');
  }
  const entity = privacyText(input.legalEntity, 'Legal entity');
  const service = privacyText(input.service, 'Service');
  const categories = privacyText(input.dataCategories, 'Data categories', 1000);
  const location = privacyText(input.processingLocation, 'Processing location');
  const retention = privacyText(input.retention, 'Retention', 1000);
  const contact = privacyText(input.changeContact, 'Public change or privacy contact');
  const [processor] = await db`
    INSERT INTO public.privacy_processors (
      school_id, processor_key, status, legal_entity, role, service, data_categories, processing_location,
      retention, change_contact, actor_id
    ) VALUES (
      ${schoolId}, ${key}, ${status}, ${entity}, ${role}, ${service}, ${categories}, ${location},
      ${retention}, ${contact}, ${actorId}
    )
    RETURNING id, processor_key, status, legal_entity, role, service, data_categories, processing_location,
      retention, change_contact, disclosure_date, created_at
  `;
  return processor;
}

export async function listPrivacyIncidents(schoolId, db = sql) {
  return db`
    SELECT id, reference, awareness_at, created_at FROM public.privacy_incidents
    WHERE school_id = ${schoolId} ORDER BY awareness_at DESC, id LIMIT 100
  `;
}

export async function addPrivacyIncident({ schoolId, actorId, input }, db = sql) {
  const reference = privacyText(input.reference, 'Incident register reference');
  const awarenessTime = typeof input.awarenessAt === 'string' ? new Date(input.awarenessAt).getTime() : NaN;
  if (!Number.isFinite(awarenessTime) || awarenessTime > Date.now() || !/(?:Z|[+-]\d\d:\d\d)$/i.test(input.awarenessAt)) {
    throw privacyError(400, 'Enter an awareness timestamp with a time zone at or before the present');
  }
  const [incident] = await db`
    INSERT INTO public.privacy_incidents (school_id, actor_id, awareness_at, reference)
    VALUES (${schoolId}, ${actorId}, ${new Date(awarenessTime)}, ${reference})
    RETURNING id, reference, awareness_at, created_at
  `;
  return incident;
}
