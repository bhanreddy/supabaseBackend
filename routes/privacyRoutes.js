import express from 'express';
import sql from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { getStudentHardDeletePreview, hardDeleteStudent } from '../services/hardDeleteStudent.js';
import {
  getPrivacyNotices, listGuardianConsentHistory, listMyGuardianConsents, listSchoolGuardianConsents, privacyError, privacyId,
  recordGuardianConsent, recordGuardianVerification,
} from '../services/privacyConsentService.js';
import {
  authorizeStudentPurge, getErasureStudentId, listPrivacyRequestHistory, listPrivacyRequests, listSchoolPrivacyRequests, privacyPage,
  recordErasureReview, recordStudentDatabasePurge, submitPrivacyRequest, updatePrivacyRequest,
} from '../services/privacyRequestService.js';
import { createSchoolExport, downloadSchoolExport } from '../services/privacySchoolExport.js';
import {
  addPrivacyIncident, addProcessorDisclosure, addRetentionRule,
  listPrivacyIncidents, listProcessors, listRetentionRules, searchPrivacyStudents,
} from '../services/privacyOperationsService.js';
import { schoolWhatsAppEnabled } from '../services/whatsappService.js';

const router = express.Router();
const actorId = (req) => req.user.internal_id || req.user.id;

router.use(requireAuth, asyncHandler(async (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.staffPortalAccess) throw privacyError(403, 'Privacy actions require your own account');
  const [account] = await sql`
    SELECT 1 FROM public.users u
    JOIN public.schools school ON school.id = u.school_id AND school.is_active
    WHERE u.id = ${actorId(req)} AND u.school_id = ${req.schoolId}
      AND u.deleted_at IS NULL AND u.account_status = 'active'
  `;
  if (!account) throw privacyError(403, 'Active school account required');
  next();
}));

const adminOnly = asyncHandler(async (req, _res, next) => {
  if (req.activeContext && req.activeContext.portal_type !== 'admin') {
    throw privacyError(403, 'Switch to your school administrator context');
  }
  const [role] = await sql`
    SELECT 1 FROM public.user_roles assignment
    JOIN public.roles role ON role.school_id = assignment.school_id AND role.id = assignment.role_id
    WHERE assignment.school_id = ${req.schoolId} AND assignment.user_id = ${actorId(req)}
      AND assignment.deleted_at IS NULL AND role.deleted_at IS NULL AND role.code = 'admin'
  `;
  if (!role) throw privacyError(403, 'School administrator access required');
  next();
});

function requestScope(req) {
  return { schoolId: req.schoolId, actorId: actorId(req), input: req.body || {} };
}

async function noticesAndPilot(schoolId) {
  const [notices, whatsappEnabled] = await Promise.all([
    getPrivacyNotices(schoolId),
    schoolWhatsAppEnabled(schoolId),
  ]);
  return { notices, whatsappEnabled };
}

router.get('/guardian', asyncHandler(async (req, res) => {
  const students = await listMyGuardianConsents({
    schoolId: req.schoolId, userId: actorId(req), studentId: req.activeContext?.student_id,
  });
  return sendSuccess(res, req.schoolId, { students, ...await noticesAndPilot(req.schoolId) });
}));

router.post('/consents', asyncHandler(async (req, res) => {
  const scope = requestScope(req);
  const studentId = privacyId(scope.input.studentId, 'Student');
  if (req.activeContext?.student_id && req.activeContext.student_id !== studentId) {
    throw privacyError(404, 'Student not found in this access context');
  }
  const whatsappEnabled = scope.input.action === 'GRANT' && scope.input.purpose === 'WHATSAPP'
    && await schoolWhatsAppEnabled(req.schoolId);
  const consent = await recordGuardianConsent({ ...scope, studentId, whatsappEnabled });
  return sendSuccess(res, req.schoolId, { consent });
}));

router.get('/requests', asyncHandler(async (req, res) => {
  const requests = await listPrivacyRequests({
    ...requestScope(req), studentId: req.activeContext?.student_id, query: req.query,
  });
  return sendSuccess(res, req.schoolId, { requests });
}));

router.post('/requests', asyncHandler(async (req, res) => {
  const request = await submitPrivacyRequest({ ...requestScope(req), studentId: req.activeContext?.student_id });
  return sendSuccess(res, req.schoolId, { request }, 201);
}));

router.get('/processors', asyncHandler(async (req, res) => {
  return sendSuccess(res, req.schoolId, { processors: await listProcessors({ schoolId: req.schoolId }) });
}));

router.use('/admin', adminOnly);

router.post('/admin/students/search', asyncHandler(async (req, res) => {
  const students = await searchPrivacyStudents(req.schoolId, req.body?.query);
  return sendSuccess(res, req.schoolId, { students });
}));

router.get('/admin/students/:id/guardians', asyncHandler(async (req, res) => {
  const guardians = await listSchoolGuardianConsents({ schoolId: req.schoolId, studentId: req.params.id });
  return sendSuccess(res, req.schoolId, { guardians, ...await noticesAndPilot(req.schoolId) });
}));

router.get('/admin/students/:id/guardians/:parentId/consent-history', asyncHandler(async (req, res) => {
  const events = await listGuardianConsentHistory({
    schoolId: req.schoolId, studentId: req.params.id, parentId: req.params.parentId, ...privacyPage(req.query),
  });
  return sendSuccess(res, req.schoolId, { events });
}));

router.post('/admin/guardian-verifications', asyncHandler(async (req, res) => {
  const scope = requestScope(req);
  const verification = await recordGuardianVerification({
    ...scope, studentId: scope.input.studentId, parentId: scope.input.parentId,
  });
  return sendSuccess(res, req.schoolId, { verification }, 201);
}));

router.post('/admin/consents', asyncHandler(async (req, res) => {
  const scope = requestScope(req);
  const whatsappEnabled = scope.input.action === 'GRANT' && scope.input.purpose === 'WHATSAPP'
    && await schoolWhatsAppEnabled(req.schoolId);
  const consent = await recordGuardianConsent({
    ...scope, studentId: scope.input.studentId, parentId: privacyId(scope.input.parentId, 'Guardian'), whatsappEnabled,
  });
  return sendSuccess(res, req.schoolId, { consent });
}));

router.get('/admin/requests', asyncHandler(async (req, res) => {
  const requests = await listSchoolPrivacyRequests({ schoolId: req.schoolId, query: req.query });
  return sendSuccess(res, req.schoolId, { requests });
}));

router.patch('/admin/requests/:id', asyncHandler(async (req, res) => {
  const request = await updatePrivacyRequest({ ...requestScope(req), requestId: req.params.id });
  return sendSuccess(res, req.schoolId, { request });
}));

router.get('/admin/requests/:id/history', asyncHandler(async (req, res) => {
  const events = await listPrivacyRequestHistory({ schoolId: req.schoolId, requestId: req.params.id, query: req.query });
  return sendSuccess(res, req.schoolId, { events });
}));

router.post('/admin/requests/:id/erasure-review', asyncHandler(async (req, res) => {
  const review = await recordErasureReview({ ...requestScope(req), requestId: req.params.id });
  return sendSuccess(res, req.schoolId, { review }, 201);
}));

router.get('/admin/requests/:id/purge-preview', asyncHandler(async (req, res) => {
  const scope = { ...requestScope(req), requestId: privacyId(req.params.id, 'Request') };
  const studentId = await getErasureStudentId(scope);
  const preview = await getStudentHardDeletePreview(scope.schoolId, studentId);
  if (!preview) throw privacyError(404, 'Student record not found');
  return sendSuccess(res, req.schoolId, { preview });
}));

router.post('/admin/requests/:id/purge-student', asyncHandler(async (req, res) => {
  const scope = { ...requestScope(req), requestId: privacyId(req.params.id, 'Request') };
  if (scope.input.confirm !== true) throw privacyError(400, 'Explicit confirmation is required');
  const studentId = await getErasureStudentId(scope);
  let result;
  try {
    const confirmFeeDeletion = scope.input.confirm_fee_deletion === true;
    result = await hardDeleteStudent(scope.schoolId, studentId, {
      confirmFeeDeletion,
      preserveGuardianRecords: true,
      authorize: (tx) => authorizeStudentPurge(tx, { ...scope, studentId, confirmFeeDeletion }),
      onDatabasePurge: (tx, authUserIds) => recordStudentDatabasePurge(tx, { ...scope, studentId, authUserIds }),
    });
  } catch (error) {
    if (error.code !== 'FEE_RECORDS_CONFIRMATION_REQUIRED') throw error;
    return res.status(409).json({ error: error.message, code: error.code, preview: error.preview });
  }
  return sendSuccess(res, req.schoolId, {
    databasePurged: result.deleted,
    authFollowUp: result.authFailures.length,
    externalErasureEvidenceRequired: true,
  });
}));

router.get('/admin/retention', asyncHandler(async (req, res) => {
  return sendSuccess(res, req.schoolId, { rules: await listRetentionRules(req.schoolId) });
}));

router.put('/admin/retention/:category', asyncHandler(async (req, res) => {
  const rule = await addRetentionRule({ ...requestScope(req), category: req.params.category });
  return sendSuccess(res, req.schoolId, { rule }, 201);
}));

router.get('/admin/processors', asyncHandler(async (req, res) => {
  const processors = await listProcessors({ schoolId: req.schoolId, history: req.query.history === 'true' });
  return sendSuccess(res, req.schoolId, { processors });
}));

router.put('/admin/processors/:key', asyncHandler(async (req, res) => {
  const processor = await addProcessorDisclosure({ ...requestScope(req), key: req.params.key });
  return sendSuccess(res, req.schoolId, { processor }, 201);
}));

router.get('/admin/incidents', asyncHandler(async (req, res) => {
  return sendSuccess(res, req.schoolId, { incidents: await listPrivacyIncidents(req.schoolId) });
}));

router.post('/admin/incidents', asyncHandler(async (req, res) => {
  const incident = await addPrivacyIncident(requestScope(req));
  return sendSuccess(res, req.schoolId, { incident }, 201);
}));

router.post('/admin/exports', asyncHandler(async (req, res) => {
  const grant = await createSchoolExport(requestScope(req));
  return sendSuccess(res, req.schoolId, grant, 201);
}));

router.get('/admin/exports/:id/download', asyncHandler(async (req, res) => {
  const snapshot = await downloadSchoolExport({ ...requestScope(req), exportId: req.params.id });
  return res.attachment(`schoolims-core-records-${req.schoolId}.json`).json(snapshot);
}));

export default router;
