import { createHash } from 'node:crypto';
import sql from '../db.js';

const noticeVersion = '2026-12-07.1';
const noticeText = {
  CHILD_PROCESSING: {
    en: '{school} uses the student’s identity, enrollment, attendance, academic, parent contact, fee and school service records to administer schooling. SchoolIMS and approved suppliers help provide these services. The school office can explain applicable retention periods, handle access, corrections, erasure or grievances, and record a withdrawal. Some records must be kept where required by law.',
    te: '{school} పాఠశాల నిర్వహణ కోసం విద్యార్థి గుర్తింపు, నమోదు, హాజరు, చదువు, తల్లిదండ్రుల సంప్రదింపు, ఫీజు మరియు పాఠశాల సేవల వివరాలను ఉపయోగిస్తుంది. SchoolIMS మరియు ఆమోదించిన సేవా సంస్థలు ఈ సేవలకు సహకరిస్తాయి. సమాచారం చూడటం, సరిచేయటం, తొలగింపు లేదా ఫిర్యాదులు, సమ్మతి ఉపసంహరణ మరియు సమాచారం నిల్వ చేసే కాలం గురించి పాఠశాల కార్యాలయాన్ని సంప్రదించవచ్చు. చట్టం ప్రకారం కొన్ని వివరాలను నిల్వ ఉంచాల్సి ఉంటుంది.',
  },
  WHATSAPP: {
    en: 'I agree to receive attendance alerts and diary or announcement notices from {school} through WhatsApp at my verified number. The school, SchoolIMS, Meta and the school’s WhatsApp provider use the number and delivery details to provide this optional service. I can stop WhatsApp notices here or through the school office. School notices will remain available in SchoolIMS.',
    te: 'నా ధృవీకరించిన నంబరుకు {school} నుండి హాజరు హెచ్చరికలు, డైరీ లేదా ప్రకటనలను WhatsApp ద్వారా అందుకోవడానికి సమ్మతిస్తున్నాను. ఈ ఐచ్ఛిక సేవ కోసం పాఠశాల, SchoolIMS, Meta మరియు పాఠశాల WhatsApp సేవా సంస్థ నా నంబరును మరియు సందేశం అందిన వివరాలను ఉపయోగిస్తాయి. ఇక్కడ లేదా పాఠశాల కార్యాలయం ద్వారా WhatsApp సందేశాలను ఆపవచ్చు. పాఠశాల ప్రకటనలు SchoolIMSలో అందుబాటులో ఉంటాయి.',
  },
};

export function privacyError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function privacyId(value, label) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw privacyError(400, `${label} must be a valid ID`);
  }
  return value.toLowerCase();
}

export function privacyText(value, label, maximum = 300) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maximum) {
    throw privacyError(400, `${label} must contain 1–${maximum} characters`);
  }
  return value.trim();
}

export function normalizeGuardianPhone(value) {
  if (typeof value !== 'string' || !/^[+\d\s()-]+$/.test(value)) return null;
  const digits = value.replace(/\D/g, '');
  if (!value.trim().startsWith('+') && /^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (/^91[6-9]\d{9}$/.test(digits)) return `+${digits}`;
  return value.trim().startsWith('+') && /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}

function phoneDigest(phone) {
  return createHash('sha256').update(phone).digest('hex');
}

export async function getPrivacyNotices(schoolId, db = sql) {
  const [school] = await db`SELECT name FROM public.schools WHERE id = ${schoolId} AND is_active`;
  if (!school) throw privacyError(404, 'School is not active');
  return Object.fromEntries(Object.entries(noticeText).map(([purpose, translations]) => [
    purpose,
    {
      version: noticeVersion,
      text: Object.fromEntries(Object.entries(translations).map(([language, message]) => [
        language,
        message.replaceAll('{school}', () => school.name),
      ])),
    },
  ]));
}

async function guardianRows(db, { schoolId, userId = null, studentId = null, parentId = null }) {
  return db`
    SELECT link.id AS relationship_id, link.parent_id, link.student_id,
      coalesce(nullif(child.display_name, ''), concat_ws(' ', child.first_name, child.last_name)) AS student_name,
      coalesce(nullif(guardian.display_name, ''), concat_ws(' ', guardian.first_name, guardian.last_name)) AS guardian_name,
      coalesce(child.dob > ((now() AT TIME ZONE 'Asia/Kolkata')::date - interval '18 years')::date, false) AS child_eligible,
      phone.id AS phone_contact_id, phone.updated_at AS phone_contact_version, phone.contact_value,
      verification.id AS verification_id, verification.relationship_id AS verified_relationship_id,
      verification.phone_contact_id AS verified_phone_contact_id,
      verification.phone_contact_version AS verified_phone_contact_version,
      verification.phone_digest AS verified_phone_digest,
      child_consent.id AS child_consent_id, child_consent.event AS child_consent,
      whatsapp_consent.id AS whatsapp_consent_id, whatsapp_consent.event AS whatsapp_consent
    FROM public.student_parents link
    JOIN public.students student
      ON student.school_id = link.school_id AND student.id = link.student_id AND student.deleted_at IS NULL
    JOIN public.persons child
      ON child.school_id = student.school_id AND child.id = student.person_id AND child.deleted_at IS NULL
    JOIN public.parents parent
      ON parent.school_id = link.school_id AND parent.id = link.parent_id AND parent.deleted_at IS NULL
    JOIN public.persons guardian
      ON guardian.school_id = parent.school_id AND guardian.id = parent.person_id AND guardian.deleted_at IS NULL
    LEFT JOIN LATERAL (
      SELECT id, contact_value, updated_at FROM public.person_contacts
      WHERE school_id = link.school_id AND person_id = guardian.id
        AND contact_type = 'phone' AND is_primary AND deleted_at IS NULL
      ORDER BY updated_at DESC, id
      LIMIT 1
    ) phone ON true
    LEFT JOIN LATERAL (
      SELECT id, relationship_id, phone_contact_id, phone_contact_version, phone_digest
      FROM public.privacy_guardian_verifications
      WHERE school_id = link.school_id AND student_id = link.student_id AND parent_id = link.parent_id
      ORDER BY event_sequence DESC
      LIMIT 1
    ) verification ON true
    LEFT JOIN LATERAL (
      SELECT id, json_build_object(
        'id', id, 'purpose', purpose, 'action', action, 'notice_version', notice_version,
        'language', language, 'created_at', created_at, 'source', source, 'verification_id', verification_id
      ) AS event
      FROM public.privacy_consent_events
      WHERE school_id = link.school_id AND student_id = link.student_id
        AND parent_id = link.parent_id AND purpose = 'CHILD_PROCESSING'
      ORDER BY event_sequence DESC
      LIMIT 1
    ) child_consent ON true
    LEFT JOIN LATERAL (
      SELECT id, json_build_object(
        'id', id, 'purpose', purpose, 'action', action, 'notice_version', notice_version,
        'language', language, 'created_at', created_at, 'source', source, 'verification_id', verification_id
      ) AS event
      FROM public.privacy_consent_events
      WHERE school_id = link.school_id AND student_id = link.student_id
        AND parent_id = link.parent_id AND purpose = 'WHATSAPP'
      ORDER BY event_sequence DESC
      LIMIT 1
    ) whatsapp_consent ON true
    WHERE link.school_id = ${schoolId}
      AND link.deleted_at IS NULL AND link.is_legal_guardian
      AND (link.valid_from IS NULL OR link.valid_from <= (now() AT TIME ZONE 'Asia/Kolkata')::date)
      AND (link.valid_to IS NULL OR link.valid_to >= (now() AT TIME ZONE 'Asia/Kolkata')::date)
      ${studentId ? db`AND link.student_id = ${studentId}` : db``}
      ${parentId ? db`AND link.parent_id = ${parentId}` : db``}
      ${userId ? db`AND EXISTS (
        SELECT 1 FROM public.users
        WHERE id = ${userId} AND school_id = link.school_id AND person_id = guardian.id
          AND deleted_at IS NULL AND account_status = 'active'
      )` : db``}
    ORDER BY child.first_name, link.student_id, guardian.first_name, link.parent_id
  `;
}

function shapeGuardian(row) {
  const phone = normalizeGuardianPhone(row.contact_value);
  const verified = Boolean(row.verification_id && row.relationship_id === row.verified_relationship_id);
  const phoneVerified = Boolean(verified && phone && row.phone_contact_id === row.verified_phone_contact_id
    && new Date(row.phone_contact_version).getTime() === new Date(row.verified_phone_contact_version).getTime()
    && phoneDigest(phone) === row.verified_phone_digest);
  function withStatus(event, eligible) {
    if (!event) return null;
    const { verification_id: verificationId, ...summary } = event;
    return {
      ...summary,
      active: Boolean(eligible && row.child_eligible && event.action === 'GRANT' && verificationId === row.verification_id),
    };
  }
  return {
    phone, verified, phoneVerified, childEligible: row.child_eligible,
    consents: {
      CHILD_PROCESSING: withStatus(row.child_consent, verified),
      WHATSAPP: withStatus(row.whatsapp_consent, phoneVerified),
    },
  };
}

export async function listMyGuardianConsents({ schoolId, userId, studentId }, db = sql) {
  const rows = await guardianRows(db, { schoolId, userId, studentId });
  return rows.map((row) => ({ id: row.student_id, name: row.student_name, ...shapeGuardian(row) }));
}

export async function listSchoolGuardianConsents({ schoolId, studentId }, db = sql) {
  const rows = await guardianRows(db, { schoolId, studentId: privacyId(studentId, 'Student') });
  return rows.map((row) => ({ id: row.parent_id, name: row.guardian_name, ...shapeGuardian(row) }));
}

export async function listGuardianConsentHistory({ schoolId, studentId, parentId, limit, offset }, db = sql) {
  return db`
    SELECT event.id, event.purpose, event.action, event.notice_version, event.notice_text, event.language,
      event.created_at, event.source, event.actor_id, verification.verification_reference
    FROM public.privacy_consent_events event
    LEFT JOIN public.privacy_guardian_verifications verification ON verification.school_id = event.school_id
      AND verification.student_id = event.student_id AND verification.parent_id = event.parent_id
      AND verification.id = event.verification_id
    WHERE event.school_id = ${schoolId} AND event.student_id = ${privacyId(studentId, 'Student')}
      AND event.parent_id = ${privacyId(parentId, 'Guardian')}
    ORDER BY event.event_sequence DESC
    LIMIT ${limit} OFFSET ${offset}
  `;
}

function lockGuardianChoice(db, schoolId, studentId) {
  // Serialize school-office verification and consent changes for this student.
  return db`SELECT pg_advisory_xact_lock(hashtextextended(${`privacy-guardian:${schoolId}:${studentId}`}, 0))`;
}

export async function recordGuardianVerification({ schoolId, actorId, studentId, parentId, input }, db = sql) {
  const reference = privacyText(input.verificationReference, 'Verification reference');
  const verifyPhone = input.phoneVerified === true;
  const student = privacyId(studentId, 'Student');
  const parent = privacyId(parentId, 'Guardian');
  return db.begin(async (tx) => {
    await lockGuardianChoice(tx, schoolId, student);
    const [row] = await guardianRows(tx, { schoolId, studentId: student, parentId: parent });
    if (!row?.child_eligible) throw privacyError(404, 'Eligible student and legal guardian relationship not found');
    const phone = verifyPhone ? normalizeGuardianPhone(row.contact_value) : null;
    if (verifyPhone && !phone) throw privacyError(409, 'Add a valid primary guardian number before verifying WhatsApp');
    const current = shapeGuardian(row);
    if (current.verified && current.phoneVerified === verifyPhone) {
      const [existing] = await tx`
        SELECT id, created_at, phone_contact_id IS NOT NULL AS phone_verified
        FROM public.privacy_guardian_verifications
        WHERE school_id = ${schoolId} AND id = ${row.verification_id} AND verification_reference = ${reference}
      `;
      if (existing) return existing;
    }
    const [verification] = await tx`
      INSERT INTO public.privacy_guardian_verifications (
        school_id, student_id, parent_id, relationship_id, phone_contact_id, phone_contact_version,
        phone_digest, verification_reference, actor_id
      ) VALUES (
        ${schoolId}, ${student}, ${parent}, ${row.relationship_id}, ${phone ? row.phone_contact_id : null},
        ${phone ? row.phone_contact_version : null}, ${phone ? phoneDigest(phone) : null}, ${reference}, ${actorId}
      )
      RETURNING id, created_at, phone_contact_id IS NOT NULL AS phone_verified
    `;
    return verification;
  });
}

export async function recordGuardianConsent({ schoolId, actorId, studentId, parentId = null, input, whatsappEnabled }, db = sql) {
  const student = privacyId(studentId, 'Student');
  const guardian = parentId === null ? null : privacyId(parentId, 'Guardian');
  const { purpose, action, language } = input;
  if (!Object.hasOwn(noticeText, purpose) || !['GRANT', 'WITHDRAW'].includes(action) || !['en', 'te'].includes(language)) {
    throw privacyError(400, 'Choose a valid consent purpose, action and language');
  }
  if (action === 'GRANT' && input.noticeVersion !== noticeVersion) {
    throw privacyError(409, 'The notice has changed. Review the current notice and try again.');
  }
  if (action === 'GRANT' && purpose === 'WHATSAPP' && !whatsappEnabled) {
    throw privacyError(409, 'This school has not enabled WhatsApp notices');
  }
  return db.begin(async (tx) => {
    await lockGuardianChoice(tx, schoolId, student);
    const [row] = await guardianRows(tx, {
      schoolId, userId: guardian ? null : actorId, studentId: student, parentId: guardian,
    });
    if (!row?.child_eligible) throw privacyError(404, 'Eligible student and legal guardian relationship not found');
    const current = shapeGuardian(row);
    const verificationRequired = purpose === 'WHATSAPP' ? current.phoneVerified : current.verified;
    if (action === 'GRANT' && !verificationRequired) {
      throw privacyError(409, 'Ask the school office to verify the guardian and any required phone number');
    }
    const existing = current.consents[purpose];
    if (existing?.action === action
      && (action === 'WITHDRAW' || (existing.active && existing.notice_version === noticeVersion && existing.language === language))) {
      return existing;
    }
    const notice = (await getPrivacyNotices(schoolId, tx))[purpose];
    const [event] = await tx`
      INSERT INTO public.privacy_consent_events (
        school_id, student_id, parent_id, verification_id, purpose, action,
        notice_version, notice_text, language, actor_id, source
      ) VALUES (
        ${schoolId}, ${student}, ${row.parent_id}, ${verificationRequired ? row.verification_id : null},
        ${purpose}, ${action}, ${notice.version}, ${notice.text[language]}, ${language}, ${actorId},
        ${guardian ? 'SCHOOL_ASSISTED' : 'SELF_SERVICE'}
      )
      RETURNING id, purpose, action, notice_version, language, source, created_at
    `;
    return { ...event, active: event.action === 'GRANT' };
  });
}

export async function getActiveWhatsAppConsent({ schoolId, userId, studentId }, db = sql) {
  if (!userId || !studentId || !schoolId) return null;
  const [row] = await guardianRows(db, { schoolId, userId, studentId });
  if (!row) return null;
  const { phone, consents } = shapeGuardian(row);
  if (!consents.WHATSAPP?.active) return null;
  return {
    id: consents.WHATSAPP.id, phone, parentId: row.parent_id,
    studentId: row.student_id, language: consents.WHATSAPP.language,
  };
}
