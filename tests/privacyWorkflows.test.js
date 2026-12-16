import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mock, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';

function sqlFor(db) {
  function compile(fragment, params) {
    if (fragment.identifier) return fragment.identifier.map((key) => `"${key.replaceAll('"', '""')}"`).join(', ');
    return fragment.strings.reduce((out, part, index) => {
      const value = fragment.values[index];
      if (index >= fragment.values.length) return out + part;
      if (value?.strings || value?.identifier) return out + part + compile(value, params);
      params.push(value);
      return out + part + `$${params.length}`;
    }, '');
  }
  function wrap(connection) {
    function sql(strings, ...values) {
      if (typeof strings === 'string' || (Array.isArray(strings) && !strings.raw)) {
        return { identifier: [strings].flat() };
      }
      return {
        strings, values,
        then(resolve, reject) {
          const params = [];
          return connection.query(compile(this, params), params).then((result) => result.rows).then(resolve, reject);
        },
      };
    }
    sql.unsafe = (statement) => connection.query(statement).then((result) => result.rows);
    return sql;
  }
  const sql = wrap(db);
  sql.begin = (options, callback) => db.transaction(async (tx) => {
    if (typeof options === 'function') return options(wrap(tx));
    assert.equal(options, 'isolation level repeatable read');
    await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    return callback(wrap(tx));
  });
  return sql;
}

const uuid = (value) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const student = uuid(1);
const guardian = uuid(2);
const user = uuid(3);
const admin = uuid(4);
const unrelated = uuid(5);
const otherSchoolStudent = uuid(6);
const studentAccount = uuid(7);

test('DPDP workflows preserve consent evidence and tenant boundaries on the release schema', async (t) => {
  const db = new PGlite({ extensions: { pgcrypto, btree_gist, pg_trgm } });
  t.after(() => db.close());
  const execute = async (name) => db.exec(await readFile(new URL(name, import.meta.url), 'utf8'));
  await execute('./support/supabasePlatform.sql');
  await execute('../migrations/baselines/20260905_public_schema.sql');
  await execute('../migrations/baselines/20260905_reference_seed.sql');
  await db.exec('SET search_path = public, extensions');
  await execute('../migrations/20260906_v418_batch3_paperforge_syllabus_governance.sql');
  await execute('../migrations/20261207_privacy_workflows.sql');
  await execute('../migrations/20261207_privacy_workflows.sql');
  await db.exec(`
    INSERT INTO schools (id, name, code) VALUES (1, 'Pine School', 'PINE'), (2, 'Oak School', 'OAK');
    INSERT INTO persons (id, school_id, first_name, gender_id, dob) VALUES
      ('${uuid(11)}', 1, 'Student 1', 1, current_date - interval '12 years'),
      ('${uuid(12)}', 1, 'Guardian 1', 2, current_date - interval '35 years'),
      ('${uuid(13)}', 1, 'Other adult', 1, current_date - interval '35 years'),
      ('${uuid(14)}', 1, 'Admin 1', 1, current_date - interval '35 years'),
      ('${uuid(15)}', 2, 'Other school student', 1, current_date - interval '12 years');
    INSERT INTO auth.users (id) VALUES ('${user}'), ('${admin}'), ('${unrelated}'), ('${studentAccount}');
    INSERT INTO users (id, school_id, person_id) VALUES
      ('${user}', 1, '${uuid(12)}'), ('${admin}', 1, '${uuid(14)}'), ('${unrelated}', 1, '${uuid(13)}'),
      ('${studentAccount}', 1, '${uuid(11)}');
    INSERT INTO students (id, school_id, person_id, admission_no, admission_date, status_id) VALUES
      ('${student}', 1, '${uuid(11)}', 'P1', current_date, 1),
      ('${otherSchoolStudent}', 2, '${uuid(15)}', 'O1', current_date, 1);
    INSERT INTO parents (id, school_id, person_id) VALUES ('${guardian}', 1, '${uuid(12)}');
    INSERT INTO student_parents (id, school_id, student_id, parent_id, is_legal_guardian)
      VALUES ('${uuid(16)}', 1, '${student}', '${guardian}', true);
    INSERT INTO person_contacts (id, school_id, person_id, contact_type, contact_value, is_primary)
      VALUES ('${uuid(17)}', 1, '${uuid(12)}', 'phone', '9123456789', true);
    INSERT INTO receipts (school_id, student_id, receipt_no, total_amount)
      VALUES (1, '${student}', 'PINE-R1', 120.25), (2, '${otherSchoolStudent}', 'OAK-R1', 992);
  `);
  const sql = sqlFor(db);
  await db.exec('SET ROLE service_role');
  await assert.rejects(db.exec("UPDATE privacy_consent_events SET action = 'WITHDRAW'"), { code: '42501' });
  await db.exec('RESET ROLE; SET ROLE authenticated');
  await assert.rejects(db.exec('SELECT * FROM privacy_requests'), { code: '42501' });
  await db.exec('RESET ROLE');

  const authCleanup = [];
  mock.module('../db.js', { defaultExport: sql, namedExports: {
    supabaseAdmin: { auth: { admin: { async deleteUser(id) {
      authCleanup.push(id);
      return { error: null };
    } } } },
  } });
  t.after(() => mock.restoreAll());
  const consent = await import('../services/privacyConsentService.js');
  const workflows = await import('../services/privacyRequestService.js');
  const operations = await import('../services/privacyOperationsService.js');
  const exports = await import('../services/privacySchoolExport.js');
  const { hardDeleteStudent } = await import('../services/hardDeleteStudent.js');

  assert.deepEqual(await operations.searchPrivacyStudents(1, 'student'), [{ id: student, admission_no: 'P1', display_name: 'Student 1' }]);
  assert.deepEqual(await operations.searchPrivacyStudents(1, 'O1'), []);
  assert.deepEqual(await operations.searchPrivacyStudents(2, 'O1'), [{ id: otherSchoolStudent, admission_no: 'O1', display_name: 'Other school student' }]);

  const legalGuardian = { schoolId: 1, studentId: student, actorId: user };
  const schoolAdmin = { schoolId: 1, studentId: student, actorId: admin };
  const whatsapp = { schoolId: 1, studentId: student, userId: user };

  const notices = await consent.getPrivacyNotices(1);
  const optIn = { purpose: 'WHATSAPP', action: 'GRANT', language: 'te', noticeVersion: notices.WHATSAPP.version };
  await assert.rejects(consent.recordGuardianConsent({
    ...legalGuardian, whatsappEnabled: true, input: optIn,
  }), { status: 409 });
  await assert.rejects(consent.recordGuardianVerification({
    ...schoolAdmin, schoolId: 2, parentId: guardian, input: { verificationReference: 'OFFICE-100', phoneVerified: true },
  }), { status: 404 });
  await consent.recordGuardianVerification({
    ...schoolAdmin, parentId: guardian, input: { verificationReference: 'OFFICE-100', phoneVerified: true },
  });
  await assert.rejects(consent.recordGuardianConsent({
    ...legalGuardian, whatsappEnabled: false, input: optIn,
  }), { status: 409 });
  await assert.rejects(consent.recordGuardianConsent({
    ...legalGuardian, actorId: unrelated, whatsappEnabled: true, input: optIn,
  }), { status: 404 });
  const grant = await consent.recordGuardianConsent({ ...legalGuardian, whatsappEnabled: true, input: optIn });
  const grantRetry = await consent.recordGuardianConsent({ ...legalGuardian, whatsappEnabled: true, input: optIn });
  assert.equal(grantRetry.id, grant.id);
  assert.deepEqual(await consent.getActiveWhatsAppConsent(whatsapp), {
    id: grant.id, studentId: student, parentId: guardian, phone: '+919123456789', language: 'te',
  });
  assert.equal((await consent.listMyGuardianConsents(whatsapp))[0].consents.CHILD_PROCESSING, null);
  assert.equal(await consent.getActiveWhatsAppConsent({ ...whatsapp, schoolId: 2 }), null);
  await db.query('UPDATE person_contacts SET contact_value = $1, updated_at = clock_timestamp() WHERE id = $2', ['9123456788', uuid(17)]);
  assert.equal(await consent.getActiveWhatsAppConsent(whatsapp), null);
  await consent.recordGuardianConsent({
    ...legalGuardian, whatsappEnabled: false, input: { ...optIn, action: 'WITHDRAW' },
  });
  const consentHistory = await consent.listGuardianConsentHistory({
    ...schoolAdmin, parentId: guardian, limit: 10, offset: 0,
  });
  assert.deepEqual(consentHistory.map((event) => event.action), ['WITHDRAW', 'GRANT']);
  assert.equal(consentHistory[1].verification_reference, 'OFFICE-100');
  assert.equal(consentHistory[1].notice_text, notices.WHATSAPP.text.te);

  const requestInput = { kind: 'ERASURE', description: 'Please review eligibility for erasure.' };
  await assert.rejects(workflows.submitPrivacyRequest({
    ...legalGuardian, input: { ...requestInput, studentId: otherSchoolStudent },
  }), { status: 404 });
  const request = await workflows.submitPrivacyRequest({ ...legalGuardian, input: requestInput });
  assert.deepEqual(await workflows.listPrivacyRequests({ schoolId: 1, actorId: unrelated, query: {} }), []);
  const decision = { ...schoolAdmin, requestId: request.id };
  await assert.rejects(workflows.updatePrivacyRequest({
    ...decision, schoolId: 2, input: { status: 'IN_REVIEW' },
  }), { status: 404 });
  await workflows.updatePrivacyRequest({
    ...decision, input: { status: 'IN_REVIEW', verificationReference: 'REQUEST-AUTHORITY-1' },
  });
  const rule = await operations.addRetentionRule({
    ...schoolAdmin, category: 'student_records',
    input: { reviewReference: 'COUNSEL-1', trigger: 'Exit', period: 'Approved schedule', justification: 'Review fixture' },
  });
  await workflows.recordErasureReview({
    ...decision, input: { outcome: 'HOLD', reviewReference: 'HOLD-1' },
  });
  await assert.rejects(sql.begin((tx) => workflows.authorizeStudentPurge(tx, decision)), { status: 409 });
  await workflows.recordErasureReview({
    ...decision, input: { outcome: 'ELIGIBLE', reviewReference: 'CHECK-1', retentionRuleIds: [rule.id] },
  });
  await assert.rejects(sql.begin((tx) => workflows.authorizeStudentPurge(tx, decision)), { status: 409 });
  await workflows.recordErasureReview({
    ...decision,
    input: { outcome: 'ELIGIBLE', reviewReference: 'CHECK-2', retentionRuleIds: [rule.id], databasePurgeApproved: true },
  });
  await sql.begin((tx) => workflows.authorizeStudentPurge(tx, decision));
  await assert.rejects(sql.begin((tx) => workflows.authorizeStudentPurge(tx, {
    ...decision, confirmFeeDeletion: true,
  })), { status: 409 });
  const newRule = await operations.addRetentionRule({
    ...schoolAdmin, category: 'student_records',
    input: { reviewReference: 'COUNSEL-2', trigger: 'Exit', period: 'Updated schedule', justification: 'Review fixture' },
  });
  await assert.rejects(sql.begin((tx) => workflows.authorizeStudentPurge(tx, decision)), { status: 409 });

  const exportGrant = await exports.createSchoolExport({
    ...schoolAdmin, input: { authorizationReference: 'SCHOOL-EXPORT-1' },
  });
  const exportScope = { ...schoolAdmin, exportId: exportGrant.exportId };
  await assert.rejects(exports.downloadSchoolExport({ ...exportScope, schoolId: 2 }), { status: 404 });
  await assert.rejects(exports.downloadSchoolExport({ ...exportScope, actorId: unrelated }), { status: 404 });
  const snapshot = await exports.downloadSchoolExport(exportScope);
  assert.deepEqual(snapshot.data.students.map((row) => row.id), [student]);
  assert.deepEqual(snapshot.totals, { receipt_count: 1, receipt_total_inr: '120.25' });
  await db.query("UPDATE privacy_school_exports SET expires_at = now() - interval '1 minute' WHERE id = $1", [exportGrant.exportId]);
  await assert.rejects(exports.downloadSchoolExport(exportScope), { status: 404 });

  await workflows.recordErasureReview({
    ...decision,
    input: {
      outcome: 'ELIGIBLE', reviewReference: 'CHECK-3', retentionRuleIds: [newRule.id],
      databasePurgeApproved: true, financePurgeApproved: true,
    },
  });
  const purgeOptions = {
    preserveGuardianRecords: true,
    authorize: (tx) => workflows.authorizeStudentPurge(tx, { ...decision, confirmFeeDeletion: true }),
    onDatabasePurge: (tx, authUserIds) => workflows.recordStudentDatabasePurge(tx, { ...decision, authUserIds }),
  };
  await assert.rejects(hardDeleteStudent(1, student, purgeOptions), { code: 'FEE_RECORDS_CONFIRMATION_REQUIRED' });
  assert.equal((await workflows.listSchoolPrivacyRequests({ schoolId: 1, query: {} }))[0].database_purged, false);
  const purge = await hardDeleteStudent(1, student, { ...purgeOptions, confirmFeeDeletion: true });
  assert.equal(purge.deleted, true);
  assert.deepEqual(authCleanup, [studentAccount]);
  assert.equal((await workflows.listPrivacyRequestHistory({ ...decision, query: {} }))
    .find((event) => event.action === 'AUTH_ERASURE_VERIFY').reference, studentAccount);
  assert.equal((await workflows.listSchoolPrivacyRequests({ schoolId: 1, query: {} }))[0].database_purged, true);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM parents')).rows[0].count, 1);
  assert.deepEqual((await db.query('SELECT school_id FROM students')).rows, [{ school_id: 2 }]);
  const resolution = { status: 'COMPLETED', resolution: 'Verified school and downstream erasure.' };
  await assert.rejects(workflows.updatePrivacyRequest({ ...decision, input: resolution }), { status: 400 });
  await workflows.updatePrivacyRequest({
    ...decision, input: { ...resolution, erasureEvidenceReference: 'ERASURE-EVIDENCE-1' },
  });
});
