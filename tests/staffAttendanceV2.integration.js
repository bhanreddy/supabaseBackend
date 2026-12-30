import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import postgres from 'postgres';
import express from 'express';

// Explicit local-only opt-in. Never read the application .env or a school DB.
const url = process.env.STAFF_ATTENDANCE_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
  throw new Error('Set STAFF_ATTENDANCE_TEST_DATABASE_URL to an isolated local PostgreSQL admin connection');
}
const admin = postgres(url, { ssl: false, max: 1 });
const database = `staff_attendance_test_${process.pid}`;
await admin.unsafe(`CREATE DATABASE ${database}`);
const localUrl = new URL(url); localUrl.pathname = `/${database}`;
const db = postgres(localUrl.toString(), { ssl: false, max: 10, prepare: false, onnotice: () => {} });
mock.module('../db.js', { defaultExport: db, namedExports: { supabase: {}, supabaseAdmin: {} } });
// Authentication is the boundary stub; routes and SQL below are real.
// Model permission grants separately from personal punch eligibility.
mock.module('../middleware/auth.js', { namedExports: {
  requireAuth: (req, res, next) => req.user ? next() : res.status(401).json({ code: 'UNAUTHORIZED' }),
  requirePermission: (permission) => (req, res, next) => {
    if (!req.user) return res.status(401).json({ code: 'UNAUTHORIZED' });
    if (req.user.roles.includes('admin') || req.user.permissions.includes(permission)) return next();
    return res.status(403).json({ code: 'FORBIDDEN' });
  },
} });
const { default: router } = await import('../routes/staffAttendanceV2Routes.js');
const { default: profileRouter } = await import('../routes/staffProfileCompletionRoutes.js');
const { default: historyRouter } = await import('../routes/attendanceRoutes.js');
const deviceService = await import('../services/staffDeviceService.js');
const service = await import('../services/staffAttendanceV2Service.js');
const { canonicalJsonStringify } = await import('../utils/canonicalPayload.js');
const { getCampusPolicy } = await import('../services/campusPolicyService.js');
const { readStaffDevicePublicKey } = await import('../utils/staffDeviceHeaders.js');
let adminId, staffUserId, staffId, personId, policyId, server, baseUrl;
const keys = () => {
  const key = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { privateKey: key.privateKey, publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim() };
};
const sign = (key, value) => crypto.sign('sha256', Buffer.from(value), key).toString('base64');
const request = (device, action = 'check_in') => ({ schoolId: 12, staffId, canonicalPersonId: personId,
  installationId: device.installationId, devicePublicKey: device.session.publicKey, action });
async function register(installationId = crypto.randomUUID()) {
  const attendance = keys(), session = keys();
  const proofNonce = crypto.randomUUID();
  const registration = await deviceService.registerDevice({ schoolId: 12, staffId, canonicalPersonId: personId,
    installationId, deviceSessionPublicKey: session.publicKey, attendancePublicKey: attendance.publicKey,
    proofNonce, proofSignature: sign(session.privateKey, proofNonce), osName: 'android' });
  return { attendance, session, registration, installationId };
}
function submission(device, challenge, overrides = {}) {
  const idempotencyKey = crypto.randomUUID();
  const payload = { action: challenge.action, campus_id: policyId, challenge_id: challenge.challengeId,
    idempotency_key: idempotencyKey, registration_id: device.registration.id,
    school_id: 12, staff_id: staffId, policy_version: challenge.policy.policyVersion,
    location: { latitude: 17.385044, longitude: 78.486671, accuracy: 10, timestamp: Date.now(), mocked: false }, ...overrides };
  return { schoolId: 12, staffId, canonicalPersonId: personId, challengeId: challenge.challengeId,
    payload, idempotencyKey, signature: sign(device.attendance.privateKey, canonicalJsonStringify(payload)) };
}

function proofHeaders(device, method, path) {
  const timestamp = String(Date.now()), nonce = crypto.randomUUID();
  return { 'x-device-session-key': device.session.publicKey.replace(/\n/g, '\\n'), 'x-device-id': device.installationId,
    'x-device-proof-timestamp': timestamp, 'x-device-proof-nonce': nonce,
    'x-device-proof': sign(device.session.privateKey, `staff-device-session:v1:${timestamp}:${nonce}:${method}:${path}`) };
}

test.before(async () => {
  for (const role of ['anon', 'authenticated']) {
    await admin.unsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${role}') THEN CREATE ROLE ${role}; END IF; END $$`);
  }
  // Real table DDL and FKs; unrelated application triggers are intentionally absent.
  const schema = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const tables = new Map([...schema.matchAll(/^CREATE TABLE IF NOT EXISTS (?:public\.)?(\w+) \([\s\S]*?^\);/gm)].map(m => [m[1], m[0]]));
  for (const match of schema.matchAll(/CREATE TYPE \w+ AS ENUM\s*\([\s\S]*?\);/g)) await db.unsafe(match[0]);
  const made = new Set();
  async function make(name) {
    if (made.has(name)) return;
    const ddl = tables.get(name); assert.ok(ddl, name); made.add(name);
    for (const match of ddl.matchAll(/REFERENCES (\w+)\(/g)) if (match[1] !== name) await make(match[1]);
    await db.unsafe(ddl);
  }
  for (const name of ['staff_attendance', 'role_permissions', 'person_contacts', 'user_roles']) await make(name);
  await db`INSERT INTO schools (id,name,code) VALUES (12,'Pilot fixture','PILOT'), (13,'Control fixture','CONTROL')`;
  await db`INSERT INTO genders (id,name) VALUES (1,'Test')`;
  await db`INSERT INTO staff_statuses (id,code,name) VALUES (1,'active','Active')`;
  [personId, adminId] = await Promise.all(['Staff','Admin'].map(async name => {
    const [person] = await db`INSERT INTO persons (school_id,first_name,display_name,gender_id) VALUES (12,${name},${name},1) RETURNING id`;
    if (name === 'Staff') return person.id;
    const [user] = await db`INSERT INTO users (school_id,person_id) VALUES (12,${person.id}) RETURNING id`;
    return user.id;
  }));
  const [staff] = await db`INSERT INTO staff (school_id,person_id,staff_code,joining_date) VALUES (12,${personId},'T1','2026-01-01') RETURNING id`;
  staffId = staff.id;
  await db`INSERT INTO roles (school_id,code,name) VALUES (12,'admin','Admin'),(12,'staff','Staff')`;
  for (const code of ['teacher','principal','accounts','driver','librarian','gate_keeper','gatekeeper','applicant','custom_employee','student','parent']) await db`INSERT INTO roles (school_id,code,name) VALUES (12,${code},${code})`;
  const [staffUser] = await db`INSERT INTO users (school_id,person_id) VALUES (12,${personId}) RETURNING id`;
  staffUserId = staffUser.id;
  await db`INSERT INTO user_roles (school_id,user_id,role_id) SELECT 12,${staffUserId},id FROM roles WHERE school_id=12 AND code NOT IN ('student','parent')`;
  await db`INSERT INTO user_roles (school_id,user_id,role_id) SELECT 12,${adminId},id FROM roles WHERE school_id=12 AND code='admin'`;
  const migration = fs.readFileSync(new URL('../migrations/20260908_v418_staff_attendance_v2.sql', import.meta.url), 'utf8');
  const connection = await db.reserve();
  try {
    await connection.unsafe(migration);
    await connection.unsafe(migration); // additive/re-runnable
    const indexes = fs.readFileSync(new URL('../migrations/20261014_staff_attendance_lookup_indexes.sql', import.meta.url), 'utf8');
    await connection.unsafe(indexes);
    await connection.unsafe(indexes);
  } finally { connection.release(); }
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => {
    const adminPath = req.path.includes('/admin/') || req.path.startsWith('/staff/profile-completion') || req.path === '/attendance/staff';
    req.schoolId = Number(req.headers['x-test-school'] || 12);
    req.user = req.headers['x-test-unauthenticated'] ? null : {
      id: req.headers['x-test-user'] || (adminPath ? adminId : staffUserId),
      person_id: req.headers['x-test-person'] || personId,
      roles: String(req.headers['x-test-roles'] || (adminPath ? 'admin' : 'staff')).split(','),
      permissions: String(req.headers['x-test-permissions'] || '').split(','),
    };
    if (req.headers['x-test-delegated']) req.staffPortalAccess = { admin_user_id: adminId };
    next(); });
  app.use('/attendance/v2', router);
  app.use('/staff/profile-completion', profileRouter);
  app.use('/attendance', historyRouter);
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/attendance/v2`;
});
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await db.end();
  await admin.unsafe(`DROP DATABASE ${database}`);
  await admin.end();
});

test('migration and absent policy leave both schools disabled', async () => {
  assert.equal((await getCampusPolicy(12)).enforcement_mode, 'disabled');
  assert.equal((await getCampusPolicy(13)).enforcement_mode, 'disabled');
  await assert.rejects(service.createAttendanceChallenge({ schoolId: 12, action: 'check_in' }), { code: 'ATTENDANCE_V2_DISABLED' });
  const [policy] = await db`INSERT INTO campus_attendance_policies
    (school_id,campus_name,center_latitude,center_longitude,radius_meters,check_in_start_time,check_in_end_time,check_out_start_time,check_out_end_time,grace_period_minutes)
    VALUES (12,'Test campus',17.385044,78.486671,100,'00:00','23:59','00:00','23:59',0) RETURNING *`;
  assert.equal(policy.enforcement_mode, 'disabled'); policyId = policy.id;
  await db`UPDATE campus_attendance_policies SET enforcement_mode='pilot' WHERE id=${policyId}`;
  assert.equal((await getCampusPolicy(13)).enforcement_mode, 'disabled');
});

test('registration rejects invalid or non-P256 keys before creating a pending approval', async () => {
  const device = keys();
  const nonce = crypto.randomUUID();
  const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
  for (const attendancePublicKey of ['invalid-pem', p384]) {
    await assert.rejects(deviceService.registerDevice({ schoolId: 12, staffId, canonicalPersonId: personId,
      installationId: crypto.randomUUID(), deviceSessionPublicKey: device.publicKey, attendancePublicKey,
      proofNonce: nonce, proofSignature: sign(device.privateKey, nonce) }), { code: 'INVALID_DEVICE_KEYS' });
  }
});

test('registration, admin approval, signed check-in/out, replay, replacement and revocation', async () => {
  const device = await register();
  assert.equal(device.registration.status, 'pending');
  await assert.rejects(service.createAttendanceChallenge(request(device)), { code: 'NO_APPROVED_DEVICE' });
  const selfUser = { id: staffUserId };
  await assert.rejects(deviceService.approveDeviceRegistration(device.registration.id, selfUser.id, 12), { code: 'SELF_APPROVAL_FORBIDDEN' });
  await assert.rejects(deviceService.approveDeviceRegistration(device.registration.id, adminId, 13), { code: 'NOT_FOUND' });
  await deviceService.approveDeviceRegistration(device.registration.id, adminId, 12);
  const inventory = await deviceService.listSchoolDeviceRegistrations(12);
  assert.equal(inventory[0].status, 'approved');
  const today = await service.getAuthoritativeTodayAttendance(12, staffId, personId, device.session.publicKey);
  assert.equal(today.device_registration_status, 'approved');
  await assert.rejects(service.createAttendanceChallenge(request(device, 'check_out')), { code: 'CHECK_IN_REQUIRED' });

  // The single-line transport must round-trip the exact PEM used for possession verification.
  const headers = { 'x-device-session-key': device.session.publicKey.replace(/\n/g, '\\n') };
  assert.doesNotMatch(headers['x-device-session-key'], /[\r\n]/);
  const proofTimestamp = String(Date.now()), proofNonce = crypto.randomUUID();
  const proof = { schoolId: 12, userId: selfUser.id, personId, installationId: device.installationId,
    publicKey: readStaffDevicePublicKey(headers), proofTimestamp, proofNonce, method: 'POST', path: '/attendance/v2/challenge',
    proofSignature: sign(device.session.privateKey, `staff-device-session:v1:${proofTimestamp}:${proofNonce}:POST:/attendance/v2/challenge`) };
  assert.equal((await deviceService.enforceStaffDeviceProof(proof)).required, true);
  await assert.rejects(deviceService.enforceStaffDeviceProof(proof), { code: 'DEVICE_PROOF_REPLAYED' });

  const challenge = await service.createAttendanceChallenge(request(device));
  const body = submission(device, challenge);
  const checkIn = await service.verifyAndRecordAttendance(body);
  assert.equal(checkIn.success, true); assert.equal(checkIn.action, 'check_in');
  assert.ok(checkIn.summary.checkInTime);
  const replay = await service.verifyAndRecordAttendance(body);
  assert.equal(replay.isIdempotentReplay, true);
  await assert.rejects(service.verifyAndRecordAttendance(submission(device, challenge)), { code: 'CHALLENGE_ALREADY_USED' });
  await assert.rejects(service.createAttendanceChallenge(request(device)), { code: 'ALREADY_CHECKED_IN' });
  const out = await service.createAttendanceChallenge(request(device, 'check_out'));
  assert.ok((await service.verifyAndRecordAttendance(submission(device, out))).summary.checkOutTime);
  await assert.rejects(service.createAttendanceChallenge(request(device, 'check_out')), { code: 'ALREADY_CHECKED_OUT' });
  const [count] = await db`SELECT count(*)::int AS n FROM staff_attendance_events WHERE source='mobile_v2'`;
  assert.equal(count.n, 2);

  const replacement = await register();
  await deviceService.approveDeviceRegistration(replacement.registration.id, adminId, 12);
  const [old] = await db`SELECT status FROM staff_device_registrations WHERE id=${device.registration.id}`;
  assert.equal(old.status, 'replaced');
  await assert.rejects(service.createAttendanceChallenge(request(device)), { code: 'NO_APPROVED_DEVICE' });
  await deviceService.revokeDeviceRegistration(replacement.registration.id, adminId, 12, 'Pilot revocation exercise');
  const revoked = await service.getAuthoritativeTodayAttendance(12, staffId, personId, replacement.session.publicKey);
  assert.equal(revoked.device_registration_status, 'revoked');
  assert.equal(revoked.can_check_out, false);
  await assert.rejects(service.createAttendanceChallenge(request(replacement)), { code: 'NO_APPROVED_DEVICE' });
});

test('geofence failures, expiry, tampering, policy changes and in-flight revocation never append events', async () => {
  await db`DELETE FROM staff_attendance`;
  const device = await register();
  await deviceService.approveDeviceRegistration(device.registration.id, adminId, 12);
  const base = { latitude: 17.385044, longitude: 78.486671, accuracy: 10, timestamp: Date.now(), mocked: false };
  for (const [code, changes] of [
    ['OUTSIDE_CAMPUS', { latitude: 17.39 }],
    ['LOCATION_UNCERTAIN_AT_BOUNDARY', { latitude: 17.385764, accuracy: 30 }],
    ['POOR_GPS_ACCURACY', { accuracy: 51 }],
    ['LOCATION_TOO_OLD', { timestamp: Date.now() - 31000 }],
    ['LOCATION_IN_FUTURE', { timestamp: Date.now() + 60000 }],
    ['MOCK_LOCATION_DETECTED', { mocked: true }],
    ['INVALID_ACCURACY', { accuracy: 0 }],
    ['COORDINATES_OUT_OF_BOUNDS', { latitude: 91 }],
  ]) {
    const challenge = await service.createAttendanceChallenge(request(device));
    await assert.rejects(service.verifyAndRecordAttendance(submission(device, challenge, { location: { ...base, ...changes } })), { code });
    const [row] = await db`SELECT consumed_at FROM attendance_challenges WHERE id=${challenge.challengeId}`;
    assert.equal(row.consumed_at, null);
  }
  let challenge = await service.createAttendanceChallenge(request(device));
  const tampered = submission(device, challenge); tampered.payload.location.accuracy = 11;
  await assert.rejects(service.verifyAndRecordAttendance(tampered), { code: 'INVALID_SIGNATURE' });
  await db`UPDATE attendance_challenges SET expires_at=now()-interval '1 second' WHERE id=${challenge.challengeId}`;
  await assert.rejects(service.verifyAndRecordAttendance(submission(device, challenge)), { code: 'CHALLENGE_EXPIRED' });
  challenge = await service.createAttendanceChallenge(request(device));
  await db`UPDATE campus_attendance_policies SET policy_version='v2' WHERE id=${policyId}`;
  await assert.rejects(service.verifyAndRecordAttendance(submission(device, challenge)), { code: 'POLICY_CHANGED' });
  challenge = await service.createAttendanceChallenge(request(device));
  await deviceService.revokeDeviceRegistration(device.registration.id, adminId, 12, 'Revoke before verify');
  await assert.rejects(service.verifyAndRecordAttendance(submission(device, challenge)), { code: 'CHALLENGE_ALREADY_USED' });
  const [count] = await db`SELECT count(*)::int AS n FROM staff_attendance_events WHERE source='mobile_v2'`;
  assert.equal(count.n, 2);
  const [summaries] = await db`SELECT count(*)::int AS n FROM staff_attendance`;
  assert.equal(summaries.n, 0);
});


test('administrator HTTP policy updates, rejection and exception inventory use real schema', async () => {
  const send = async (path, method, body, schoolId = 12, device = null) => {
    const deviceHeaders = device ? proofHeaders(device, method, `/attendance/v2${path}`) : {};
    const res = await fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json', 'x-test-school': String(schoolId), ...deviceHeaders }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  // Partial rollback must work without undefined PostgreSQL parameters.
  let result = await send('/admin/policy', 'PUT', { enforcement_mode: 'disabled' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.enforcement_mode, 'disabled');
  assert.equal(result.body.data.school_timezone, 'Asia/Kolkata');
  result = await send('/admin/policy', 'PUT', { enforcement_mode: 'pilot' }, 13);
  assert.equal(result.status, 400); // Never silently use example campus coordinates.
  result = await send('/admin/policy', 'PUT', { challenge_expiry_seconds: 45, school_timezone: 'Asia/Kolkata', enforcement_mode: 'pilot' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.challenge_expiry_seconds, 45);
  result = await send('/admin/policy', 'PUT', { school_timezone: 'Invalid/Timezone' });
  assert.equal(result.status, 400);
  const device = await register();
  result = await send(`/admin/registrations/${device.registration.id}/reject`, 'POST', { reason: 'Pilot test rejection' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.status, 'rejected');
  const today = (await service.getAuthoritativeTodayAttendance(12, staffId, personId, device.session.publicKey)).attendance_date;
  result = await send('/exceptions', 'POST', { attendance_date: today, action: 'check_in', reason: 'GPS unavailable during pilot' });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  result = await send('/admin/exceptions', 'GET');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.length, 1);
  const exceptionId = result.body.data[0].id;
  // A finalized date must be found as a DATE, not missed by timestamp comparison.
  await db`INSERT INTO staff_attendance (school_id,staff_id,attendance_date,status,is_finalized)
    VALUES (12,${staffId},${today}::date,'absent',true)`;
  result = await send(`/admin/exceptions/${exceptionId}/review`, 'POST', { decision: 'approved', mark_status: 'present', notes: 'Pilot review' });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  const [pending] = await db`SELECT status FROM staff_attendance_exceptions WHERE id=${exceptionId}`;
  assert.equal(pending.status, 'pending');
  await db`UPDATE staff_attendance SET is_finalized=false WHERE school_id=12 AND staff_id=${staffId}`;
  result = await send(`/admin/exceptions/${exceptionId}/review`, 'POST', { decision: 'approved', mark_status: 'present', notes: 'Pilot review' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.summary.is_verified, false);
  assert.equal(result.body.data.summary.verification_source, 'exception_approved');
  // Boundary errors retain their protocol code at the HTTP boundary.
  const approved = await register();
  await deviceService.approveDeviceRegistration(approved.registration.id, adminId, 12);
  const challenge = await service.createAttendanceChallenge(request(approved));
  const value = submission(approved, challenge, { location: { latitude: 91, longitude: 78, accuracy: 10, timestamp: Date.now(), mocked: false } });
  result = await send('/verify', 'POST', { challenge_id: value.challengeId, payload: value.payload, signature: value.signature, idempotency_key: value.idempotencyKey }, 12, approved);
  assert.equal(result.status, 422, JSON.stringify(result.body));
  assert.equal(result.body.code, 'COORDINATES_OUT_OF_BOUNDS');
});


test('concurrent duplicate verification commits once and returns successful receipts to every retry', async () => {
  await db`DELETE FROM staff_attendance`;
  const device = await register();
  await deviceService.approveDeviceRegistration(device.registration.id, adminId, 12);
  const challenge = await service.createAttendanceChallenge(request(device));
  const body = submission(device, challenge);
  const receipts = await Promise.all(Array.from({ length: 6 }, () => service.verifyAndRecordAttendance(body)));
  assert.equal(receipts.filter(receipt => !receipt.isIdempotentReplay).length, 1);
  assert.ok(receipts.every(receipt => receipt.success && receipt.summary.checkInTime));
  const [count] = await db`SELECT count(*)::int AS n FROM staff_attendance_events WHERE challenge_id=${challenge.challengeId}`;
  assert.equal(count.n, 1);
  await assert.rejects(service.verifyAndRecordAttendance({ ...body, payload: { ...body.payload, action: 'check_out' } }),
    { code: 'IDEMPOTENCY_CONFLICT' });
  // Replacing a checkout challenge and consuming it concurrently cannot deadlock.
  const out = await service.createAttendanceChallenge(request(device, 'check_out'));
  const attempts = await Promise.allSettled([
    service.verifyAndRecordAttendance(submission(device, out)),
    service.createAttendanceChallenge(request(device, 'check_out')),
  ]);
  for (const result of attempts) {
    if (result.status === 'rejected') assert.ok(['CHALLENGE_ALREADY_USED', 'ALREADY_CHECKED_OUT'].includes(result.reason.code), result.reason.message);
  }
});

test('mobile check-in restores a deleted summary without retaining old checkout/finalization', async () => {
  await db`DELETE FROM staff_attendance`;
  const device = await register();
  await deviceService.approveDeviceRegistration(device.registration.id, adminId, 12);
  const today = (await service.getAuthoritativeTodayAttendance(12, staffId, personId, device.session.publicKey)).attendance_date;
  await db`INSERT INTO staff_attendance (school_id,staff_id,attendance_date,status,check_in_time,check_out_time,is_finalized,deleted_at)
    VALUES (12,${staffId},${today},'absent',now(),now(),true,now())`;
  const challenge = await service.createAttendanceChallenge(request(device));
  await service.verifyAndRecordAttendance(submission(device, challenge));
  const status = await service.getAuthoritativeTodayAttendance(12, staffId, personId, device.session.publicKey);
  assert.equal(status.daily_status, 'present');
  assert.ok(status.check_in_at);
  assert.equal(status.check_out_at, null);
  assert.equal(status.is_finalized, false);
  assert.equal(status.can_check_out, true);
});

test('a challenge from a previous attendance day cannot mark yesterday using a current GPS fix', async () => {
  await db`DELETE FROM staff_attendance`;
  const device = await register();
  await deviceService.approveDeviceRegistration(device.registration.id, adminId, 12);
  const challenge = await service.createAttendanceChallenge(request(device));
  await db`UPDATE attendance_challenges SET attendance_date=attendance_date-1 WHERE id=${challenge.challengeId}`;
  await assert.rejects(service.verifyAndRecordAttendance(submission(device, challenge)), { code: 'CHALLENGE_EXPIRED' });
  const [count] = await db`SELECT count(*)::int AS n FROM staff_attendance_events WHERE challenge_id=${challenge.challengeId}`;
  assert.equal(count.n, 0);
});


test('concurrent first policy saves create one active campus and audit both updates', async () => {
  const put = (campus_name) => fetch(`${baseUrl}/admin/policy`, { method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-test-school': '13' },
    body: JSON.stringify({ campus_name, center_latitude: 0, center_longitude: -78.5, enforcement_mode: 'disabled' }) });
  const results = await Promise.all([put('Campus A'), put('Campus B')]);
  for (const res of results) assert.equal(res.status, 200, JSON.stringify(await res.json()));
  const [count] = await db`SELECT count(*)::int AS n FROM campus_attendance_policies WHERE school_id=13 AND is_active=true`;
  assert.equal(count.n, 1);
  const [audits] = await db`SELECT count(*)::int AS n FROM staff_attendance_audit_logs WHERE school_id=13 AND action='CAMPUS_POLICY_UPDATED'`;
  assert.equal(audits.n, 2);
});


test('self-attendance HTTP eligibility covers every registered role and fails closed', async () => {
  for (const role of ['staff','teacher','principal','admin','accounts','accountant','driver','librarian','gate_keeper','gatekeeper','applicant','custom_employee',' ADMIN ']) {
    const response = await fetch(`${baseUrl}/status/today`, { headers: { 'x-test-roles': role } });
    assert.equal(response.status, 200, role + ': ' + await response.text());
  }
  for (const roles of ['student','parent',' Students ',' PARENT ','unknown_role','staff,parent','staff,unknown_role']) {
    for (const path of ['/status/today', '/challenge', '/verify', '/device/register', '/exceptions']) {
      const response = await fetch(`${baseUrl}${path}`, { method: path === '/status/today' ? 'GET' : 'POST', headers: { 'x-test-roles': roles, 'Content-Type': 'application/json' }, ...(path === '/status/today' ? {} : { body: '{}' }) });
      assert.equal(response.status, 403, roles + path);
    }
  }
  assert.equal((await fetch(`${baseUrl}/status/today`, { headers: { 'x-test-unauthenticated': '1' } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/status/today`, { headers: { 'x-active-context': 'unresolved' } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/challenge`, { method: 'POST', headers: { 'x-test-roles': 'admin', 'x-test-delegated': '1' } })).status, 403);
  for (const role of ['staff','admin','accounts','driver','applicant']) {
    const response = await fetch(`${baseUrl}/challenge`, { method: 'POST', headers: { 'x-test-roles': role, 'Content-Type': 'application/json' }, body: '{"action":"check_in"}' });
    assert.equal(response.status, 403, role + ' must prove device ownership');
  }
});

test('live membership revocation and missing profiles cannot be bypassed by cached roles', async () => {
  await db`UPDATE user_roles SET deleted_at=now() WHERE school_id=12 AND user_id=${staffUserId} AND role_id IN (SELECT id FROM roles WHERE school_id=12 AND code='custom_employee')`;
  assert.equal((await fetch(`${baseUrl}/status/today`, { headers: { 'x-test-roles': 'custom_employee' } })).status, 403);
  await db`UPDATE user_roles SET deleted_at=NULL WHERE school_id=12 AND user_id=${staffUserId} AND role_id IN (SELECT id FROM roles WHERE school_id=12 AND code='custom_employee')`;
  const [admin] = await db`SELECT person_id FROM users WHERE school_id=12 AND id=${adminId}`;
  const response = await fetch(`${baseUrl}/status/today`, { headers: { 'x-test-roles': 'admin', 'x-test-user': adminId, 'x-test-person': admin.person_id } });
  assert.equal(response.status, 404); assert.equal((await response.json()).code, 'STAFF_PROFILE_REQUIRED');
});

test('status exposes configured policy without inventing a default campus', async () => {
  const res = await fetch(`${baseUrl}/status/today`); const { data } = await res.json();
  assert.equal(data.campus.configured, true); assert.equal(data.campus.radius_meters, 100);
  assert.ok(data.location_policy.max_age_seconds > 0); assert.equal(data.school_timezone, 'Asia/Kolkata');
  await db`INSERT INTO schools (id,name,code) VALUES (14,'Unconfigured fixture','UNCONFIG')`;
  const other = await service.getAuthoritativeTodayAttendance(14, staffId, personId);
  assert.equal(other.campus.configured, false); assert.equal(other.campus.latitude, null); assert.equal(other.can_check_in, false);
});

test('profile completion reuses identity, preserves roles and rejects cross-school or family-only targets', async () => {
  const [person] = await db`INSERT INTO persons (school_id,first_name,display_name,gender_id) VALUES (12,'Applicant','Applicant',1) RETURNING id`;
  const [user] = await db`INSERT INTO users (school_id,person_id) VALUES (12,${person.id}) RETURNING id`;
  await db`INSERT INTO user_roles (school_id,user_id,role_id) SELECT 12,${user.id},id FROM roles WHERE school_id=12 AND code='applicant'`;
  const url = baseUrl.replace('/attendance/v2','/staff/profile-completion');
  const listing = await fetch(url, { headers: { 'x-test-roles': 'admin' } });
  assert.equal(listing.status, 200, await listing.clone().text());
  assert.ok((await listing.json()).data.candidates.some(candidate => candidate.id === user.id));
  const send = (id, body, role = 'admin', school = '12') => fetch(`${url}/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-roles': role, 'x-test-school': school }, body: JSON.stringify(body) });
  const body = { staff_code: 'APP-1', joining_date: '2026-01-01' };
  assert.equal((await send(user.id, body, 'staff')).status, 403);
  assert.equal((await send(user.id, body, 'admin', '13')).status, 404);
  assert.equal((await send(user.id, { ...body, joining_date: '2026-02-30' })).status, 400);
  const response = await send(user.id, body); assert.equal(response.status, 200, await response.clone().text());
  const first = (await response.json()).data;
  const replay = await send(user.id, body); assert.equal((await replay.json()).data.id, first.id);
  const [record] = await db`SELECT person_id FROM staff WHERE id=${first.id} AND school_id=12`; assert.equal(record.person_id, person.id);
  const [role] = await db`SELECT r.code FROM user_roles ur JOIN roles r ON r.id=ur.role_id AND r.school_id=ur.school_id WHERE ur.user_id=${user.id} AND ur.school_id=12`;
  assert.equal(role.code, 'applicant');
  const [audit] = await db`SELECT count(*)::int AS n FROM staff_attendance_audit_logs WHERE school_id=12 AND target_staff_id=${first.id} AND action='STAFF_PROFILE_COMPLETED'`; assert.equal(audit.n, 1);
});

test('self-history is tenant scoped, bounded, date validated and family-blocked', async () => {
  const url = baseUrl.replace('/attendance/v2', '/attendance/staff/me');
  assert.equal((await fetch(url, { headers: { 'x-test-roles': 'parent' } })).status, 403);
  assert.equal((await fetch(`${url}?limit=101`)).status, 400);
  assert.equal((await fetch(`${url}?from_date=2026-02-30`)).status, 400);
  const response = await fetch(`${url}?limit=1`); assert.equal(response.status, 200, await response.clone().text());
  const { data } = await response.json(); assert.ok(Array.isArray(data)); assert.ok(data.length <= 1);
  assert.equal((await fetch(url, { headers: { 'x-test-school': '13' } })).status, 403);
});


test('every eligible registered role can complete server-verified check-in and check-out over HTTP', async () => {
  const previousStaff = staffId, previousPerson = personId;
  try {
    for (const role of ['staff','teacher','principal','admin','accounts','driver','librarian','gate_keeper','gatekeeper','applicant','custom_employee']) {
      const [person] = await db`INSERT INTO persons (school_id,first_name,display_name,gender_id) VALUES (12,${role},${role},1) RETURNING id`;
      personId = person.id;
      const [staff] = await db`INSERT INTO staff (school_id,person_id,staff_code,joining_date) VALUES (12,${personId},${role},'2026-01-01') RETURNING id`;
      staffId = staff.id;
      const [user] = await db`INSERT INTO users (school_id,person_id) VALUES (12,${personId}) RETURNING id`;
      await db`INSERT INTO user_roles (school_id,user_id,role_id) SELECT 12,${user.id},id FROM roles WHERE school_id=12 AND code=${role}`;
      const device = await register(); await deviceService.approveDeviceRegistration(device.registration.id, adminId, 12);
      for (const action of ['check_in','check_out']) {
        const headers = (path) => ({ 'Content-Type': 'application/json', 'x-test-roles': role, 'x-test-person': personId, 'x-test-user': user.id, ...proofHeaders(device,'POST',`/attendance/v2${path}`) });
        const challengeResponse = await fetch(`${baseUrl}/challenge`, { method: 'POST', headers: headers('/challenge'), body: JSON.stringify({ action, school_id: 13, staff_id: previousStaff }) });
        assert.equal(challengeResponse.status, 200, role + ': ' + await challengeResponse.clone().text());
        const challenge = (await challengeResponse.json()).data;
        const value = submission(device, challenge);
        const response = await fetch(`${baseUrl}/verify`, { method: 'POST', headers: headers('/verify'), body: JSON.stringify({ challenge_id: value.challengeId, payload: value.payload, signature: value.signature, idempotency_key: value.idempotencyKey }) });
        assert.equal(response.status, 200, role + ': ' + await response.clone().text());
        assert.equal((await response.json()).data.verificationStatus, 'verified');
      }
    }
  } finally { staffId = previousStaff; personId = previousPerson; }
});


test('receipts reconcile a committed punch after phone revocation and retire only expired unrecorded attempts', async () => {
  await db`DELETE FROM staff_attendance WHERE school_id=12 AND staff_id=${staffId}`;
  const device = await register(); await deviceService.approveDeviceRegistration(device.registration.id, adminId, 12);
  const challenge = await service.createAttendanceChallenge(request(device));
  const value = submission(device, challenge);
  const receiptUrl = `${baseUrl}/receipt/${value.idempotencyKey}?challenge_id=${value.challengeId}`;
  const before = await fetch(receiptUrl); assert.equal((await before.json()).data.state, 'pending');
  await service.verifyAndRecordAttendance(value);
  await deviceService.revokeDeviceRegistration(device.registration.id, adminId, 12, 'Receipt recovery fixture');
  const confirmed = await fetch(receiptUrl); assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json()).data.receipt.verificationStatus, 'verified');
  const excluded = await fetch(receiptUrl, { headers: { 'x-test-roles': 'parent' } }); assert.equal(excluded.status, 403);
  const anotherSchool = await fetch(receiptUrl, { headers: { 'x-test-school': '13' } }); assert.equal(anotherSchool.status, 403);
  const { readAttendanceReceipt } = await import('../services/attendanceReceiptService.js');
  await db`UPDATE attendance_challenges SET expires_at=now()-interval '1 minute' WHERE id=${value.challengeId} AND school_id=12`;
  assert.equal((await readAttendanceReceipt(12,staffId,value.idempotencyKey,value.challengeId)).state, 'confirmed');
  assert.equal((await readAttendanceReceipt(12,staffId,crypto.randomUUID(),value.challengeId)).state, 'not_recorded');
});

async function manualFixture(schoolId = 12) {
  const code = crypto.randomUUID().slice(0, 30);
  const [person] = await db`INSERT INTO persons (school_id,first_name,display_name,gender_id)
    VALUES (${schoolId},'Manual coexistence','Manual coexistence',1) RETURNING id`;
  const [staff] = await db`INSERT INTO staff (school_id,person_id,staff_code,joining_date)
    VALUES (${schoolId},${person.id},${code},'2026-01-01') RETURNING id`;
  const [user] = await db`INSERT INTO users (school_id,person_id) VALUES (${schoolId},${person.id}) RETURNING id`;
  await db`INSERT INTO user_roles (school_id,user_id,role_id)
    SELECT ${schoolId},${user.id},id FROM roles WHERE school_id=${schoolId} AND code='staff'`;
  return { staffId: staff.id, personId: person.id, userId: user.id };
}

test('a shared phone allows personal status but reserves enrollment and punches for its attendance owner', async () => {
  const owner = await register();
  const other = await manualFixture();
  const headers = {
    'x-test-user': other.userId, 'x-test-person': other.personId,
    'x-device-id': owner.installationId, 'Content-Type': 'application/json',
  };
  const status = async () => {
    const response = await fetch(`${baseUrl}/status/today`, { headers });
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  const enroll = async (session, installationId) => {
    const nonce = crypto.randomUUID();
    return fetch(`${baseUrl}/device/register`, {
      method: 'POST', headers: { ...headers, 'x-device-id': installationId },
      body: JSON.stringify({
        device_session_public_key: session.publicKey, attendance_public_key: keys().publicKey,
        proof_nonce: nonce, proof_signature: sign(session.privateKey, nonce),
      }),
    });
  };

  for (const state of ['pending', 'approved']) {
    if (state === 'approved') await deviceService.approveDeviceRegistration(owner.registration.id, adminId, 12);
    const otherStatus = await status();
    assert.ok(otherStatus.blocking_reasons.includes('DEVICE_OWNED_BY_ANOTHER_STAFF'));
    assert.equal(otherStatus.device_registration_id, null);
    assert.equal(otherStatus.device_model, null);
    assert.equal(otherStatus.can_check_in, false);
    assert.equal(otherStatus.can_check_out, false);

    // Enrollment generates fresh keys. Either a matching install or session key is sufficient.
    for (const response of [await enroll(keys(), owner.installationId), await enroll(owner.session, crypto.randomUUID())]) {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'DEVICE_OWNED_BY_ANOTHER_STAFF');
    }
    for (const path of ['/challenge', '/verify']) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: 'POST', headers: { ...headers, ...proofHeaders(owner, 'POST', `/attendance/v2${path}`) },
        body: JSON.stringify({ action: 'check_in' }),
      });
      assert.equal(response.status, 403);
      assert.equal((await response.json()).code, 'DEVICE_OWNED_BY_ANOTHER_STAFF');
    }
    const original = await service.getAuthoritativeTodayAttendance(12, staffId, personId, owner.session.publicKey, owner.installationId);
    assert.equal(original.device_registration_id, owner.registration.id);
    assert.equal(original.device_registration_status, state);
    assert.ok(!original.blocking_reasons.includes('DEVICE_OWNED_BY_ANOTHER_STAFF'));
  }

  await deviceService.revokeDeviceRegistration(owner.registration.id, adminId, 12, 'Release shared test phone');
  assert.ok(!(await status()).blocking_reasons.includes('DEVICE_OWNED_BY_ANOTHER_STAFF'));
  const released = await enroll(keys(), owner.installationId);
  assert.equal(released.status, 201);
  assert.equal((await released.json()).data.status, 'pending');
});

function saveManual(target, date, status, headers = {}, idempotencyKey = crypto.randomUUID()) {
  return fetch(baseUrl.replace('/attendance/v2', '/attendance/staff'), {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ date, attendance: [{ staff_id: target.staffId, status }],
      reason: 'Administrator manual attendance coexistence test', idempotency_key: idempotencyKey }),
  });
}

test('legacy manual attendance works without GPS or phone enrollment in every enforcement mode and replays safely', async () => {
  const { enforcement_mode: originalMode } = await getCampusPolicy(12);
  try {
    for (const mode of ['disabled', 'pilot', 'enforced']) {
      await db`UPDATE campus_attendance_policies SET enforcement_mode=${mode} WHERE id=${policyId}`;
      const target = await manualFixture();
      const today = (await service.getAuthoritativeTodayAttendance(12, target.staffId, target.personId)).attendance_date;
      const key = crypto.randomUUID();
      const response = await saveManual(target, today, 'present', {}, key);
      assert.equal(response.status, 201, mode + ': ' + await response.clone().text());
      assert.equal((await response.json()).data.count, 1);
      assert.equal((await saveManual(target, today, 'present', {}, key)).status, 201);
      const [row] = await db`SELECT * FROM staff_attendance WHERE school_id=12 AND staff_id=${target.staffId}`;
      assert.equal(row.verification_source, 'admin_manual');
      assert.equal(row.is_verified, false);
      assert.equal(row.check_in_time, null);
      const [events] = await db`SELECT count(*)::int AS n FROM staff_attendance_events WHERE school_id=12 AND staff_id=${target.staffId}`;
      assert.equal(events.n, 1);
      const [devices] = await db`SELECT count(*)::int AS n FROM staff_device_registrations WHERE school_id=12 AND staff_id=${target.staffId}`;
      assert.equal(devices.n, 0);
    }
  } finally { await db`UPDATE campus_attendance_policies SET enforcement_mode=${originalMode} WHERE id=${policyId}`; }
});

test('manual management remains permission protected and rejects cross-school targets', async () => {
  const target = await manualFixture();
  const today = (await service.getAuthoritativeTodayAttendance(12, target.staffId, target.personId)).attendance_date;
  for (const role of ['staff', 'teacher', 'applicant', 'student', 'parent']) {
    assert.equal((await saveManual(target, today, 'present', { 'x-test-roles': role })).status, 403, role);
  }
  assert.equal((await saveManual(target, today, 'present', { 'x-test-unauthenticated': '1' })).status, 401);
  const foreign = await manualFixture(13);
  assert.equal((await saveManual(foreign, today, 'present')).status, 404);
  const [count] = await db`SELECT count(*)::int AS n FROM staff_attendance WHERE staff_id IN (${target.staffId},${foreign.staffId})`;
  assert.equal(count.n, 0);
  // Accounts personnel with an explicit management grant retain their existing workflow.
  assert.equal((await saveManual(target, today, 'half_day', {
    'x-test-roles': 'accounts', 'x-test-user': staffUserId, 'x-test-permissions': 'staff_attendance.manage',
  })).status, 201);
});

test('older staff sheets save with an audit reason and leave unchanged retry rows alone', async () => {
  const target = await manualFixture();
  const date = (await service.getAuthoritativeTodayAttendance(12, target.staffId, target.personId)).attendance_date;
  const submit = (status, fields = {}, headers = {}) => fetch(baseUrl.replace('/attendance/v2', '/attendance/staff'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ date, attendance: [{ staff_id: target.staffId, status }], ...fields }),
  });

  assert.equal((await submit('present', {}, { 'x-test-roles': 'teacher' })).status, 403);
  assert.equal((await submit('present', { reason: 'Missing key' })).status, 400);
  for (const status of ['present', 'present', 'absent', 'present']) {
    const response = await submit(status);
    assert.equal(response.status, 201, await response.clone().text());
    assert.deepEqual((await response.json()).data.records, [{ staff_id: target.staffId, status }]);
  }

  const audit = await db`SELECT actor_id, reason FROM staff_attendance_audit_logs
    WHERE school_id=12 AND target_staff_id=${target.staffId}`;
  assert.equal(audit.length, 3);
  assert.ok(audit.every(row => row.actor_id === adminId && row.reason === 'Legacy staff attendance sheet; no reason supplied'));
});

test('manual marks, signed punches and later manual corrections share one summary and preserve all evidence', async () => {
  const previousStaff = staffId, previousPerson = personId;
  const target = await manualFixture();
  staffId = target.staffId; personId = target.personId;
  try {
    const today = (await service.getAuthoritativeTodayAttendance(12, staffId, personId)).attendance_date;
    assert.equal((await saveManual(target, today, 'absent')).status, 201);
    const device = await register();
    await deviceService.approveDeviceRegistration(device.registration.id, adminId, 12);
    for (const action of ['check_in', 'check_out']) {
      const challenge = await service.createAttendanceChallenge(request(device, action));
      await service.verifyAndRecordAttendance(submission(device, challenge));
    }
    const [verified] = await db`SELECT * FROM staff_attendance WHERE school_id=12 AND staff_id=${staffId} AND attendance_date=${today}`;
    assert.equal(verified.is_verified, true);
    assert.equal(verified.verification_source, 'mobile_v2');
    assert.ok(verified.check_in_time); assert.ok(verified.check_out_time);
    const originalEvidence = await db`SELECT * FROM staff_attendance_events
      WHERE school_id=12 AND staff_id=${staffId} AND source='mobile_v2' ORDER BY id`;
    assert.equal((await saveManual(target, today, 'half_day')).status, 201);
    const rows = await db`SELECT * FROM staff_attendance WHERE school_id=12 AND staff_id=${staffId} AND attendance_date=${today}`;
    assert.equal(rows.length, 1); assert.equal(rows[0].id, verified.id);
    assert.equal(rows[0].status, 'half_day'); assert.equal(rows[0].is_verified, false);
    assert.equal(rows[0].verification_source, 'admin_correction');
    assert.deepEqual(rows[0].check_in_time, verified.check_in_time);
    assert.deepEqual(rows[0].check_out_time, verified.check_out_time);
    const events = await db`SELECT action, source, verification_status, challenge_id, device_registration_id FROM staff_attendance_events
      WHERE school_id=12 AND staff_id=${staffId} ORDER BY event_timestamp`;
    assert.equal(events.length, 4);
    assert.equal(events.filter(e => e.source === 'mobile_v2' && e.verification_status === 'verified' && e.challenge_id && e.device_registration_id).length, 2);
    assert.equal(events.filter(e => e.source === 'admin_manual').length, 1);
    assert.equal(events.filter(e => e.source === 'admin_correction').length, 1);
    assert.deepEqual(await db`SELECT * FROM staff_attendance_events
      WHERE school_id=12 AND staff_id=${staffId} AND source='mobile_v2' ORDER BY id`, originalEvidence);
    const sheet = await fetch(baseUrl.replace('/attendance/v2', `/attendance/staff?date=${today}`));
    assert.equal(sheet.status, 200, await sheet.clone().text());
    const listed = (await sheet.json()).data.find(row => row.staff_id === staffId);
    assert.equal(listed.status, 'half_day'); assert.equal(listed.verification_source, 'admin_correction');
    assert.equal(listed.is_verified, false); assert.equal(listed.is_finalized, false);
    assert.equal(listed.check_in_time, verified.check_in_time.toISOString());
    const history = await fetch(baseUrl.replace('/attendance/v2', `/attendance/staff/me?from_date=${today}&to_date=${today}`), {
      headers: { 'x-test-user': target.userId, 'x-test-person': personId },
    });
    assert.equal(history.status, 200, await history.clone().text());
    const personal = (await history.json()).data;
    assert.equal(personal.length, 1); assert.equal(personal[0].id, verified.id);
    assert.equal(personal[0].status, 'half_day');
  } finally { staffId = previousStaff; personId = previousPerson; }
});
