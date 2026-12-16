/**
 * Middleware: requireSchoolId (formerly validateSchoolId)
 * Legacy routes accept an explicit school_id, but tenant-sensitive routes are
 * listed below and derive it solely from the verified JWT. New multi-tenant
 * routes must use the JWT path; query/body school_id is not authorization.
 */

/**
 * Routes that derive tenant school_id from the authenticated user (JWT → users.school_id),
 * never from query/body. Matches full req.path (e.g. /api/v1/settings/upi).
 */
const JWT_SCHOOL_ID_PATHS = [
  /^\/api\/v1\/results\/(?:exam-intelligence|exam-analytics)(?:\/.*)?$/i,
  /^\/api\/v1\/media(?:\/.*)?$/i,
  /^\/api\/v1\/privacy(?:\/.*)?$/i,
  // Transport is an authenticated, tenant-bound domain.  A build-time client
  // school_id is not an authorization boundary and must never select data.
  // Keep this broad rule before the legacy transport exceptions below so every
  // current and future transport endpoint inherits the same contract.
  /^\/api\/v1\/curriculum\/published(?:\/.*)?$/i,
  /^\/api\/v1\/curriculum\/import(?:\/.*)?$/i,
  /^\/api\/v1\/curriculum\/analytics(?:\/.*)?$/i,
  /^\/api\/v1\/sync(?:\/.*)?$/i,
  /^\/api\/v1\/transport(?:\/.*)?$/i,
  /^\/api\/v1\/calendar(?:\/.*)?$/i,
  // Hall-ticket fee eligibility and batch history are always scoped to the
  // authenticated school; no request field may select another tenant.
  /^\/api\/v1\/hall-tickets(?:\/.*)?$/i,
  /^\/api\/v1\/visitor-management(?:\/.*)?$/i,
  /^\/api\/visitor-management(?:\/.*)?$/i,
  /^\/api\/v1\/hostel(?:\/.*)?$/i,
  /^\/api\/v1\/settings\/upi\/?$/i,
  /^\/api\/settings\/upi\/?$/i,
  // School settings and every nested asset route (for example the multipart
  // principal-signature upload) are admin-authenticated and must always use
  // the tenant from the verified JWT. Multipart PATCH bodies have not been
  // parsed when this middleware runs, so they cannot safely supply school_id.
  /^\/api\/v1\/school-settings(?:\/.*)?$/i,
  // Public website gallery reads use the explicit school_id query parameter,
  // while every admin list/upload/delete is JWT tenant-bound.
  /^\/api\/v1\/admin\/website-gallery(?:\/.*)?$/i,
  // Principal Action Center cockpit: tenant is strictly derived from verified JWT
  /^\/api\/v1\/admin\/action-center(?:\/.*)?$/i,
  // Audit Explorer: admin forensic audit queries are JWT tenant-bound
  /^\/api\/v1\/(?:admin\/)?audit-explorer(?:\/.*)?$/i,
  // Student admission documents
  /^\/api\/v1\/students\/documents(?:\/.*)?$/i,
  /^\/students\/documents(?:\/.*)?$/i,
  // Support Tickets
  /^\/api\/v1\/support(?:\/.*)?$/i,
  // Academic Syllabus
  /^\/api\/v1\/syllabus(?:\/.*)?$/i,
  // UDISE Readiness
  /^\/api\/v1\/udise(?:\/.*)?$/i,
  // Staff Attendance V2
  /^\/api\/v1\/attendance\/v2(?:\/.*)?$/i,
  /^\/api\/v1\/dcgd\/?$/i,
  /^\/api\/v1\/dcgd\/programs\/\d+\/content\/?$/i,
  /^\/api\/v1\/fees\/adjust\/?$/i,
  /^\/api\/v1\/fees\/adjustments(\/.*)?$/i,
  /^\/(?:api\/v1\/)?fines(?:\/.*)?$/i,
  /^\/api\/v1\/defaulters\/?$/i,
  /^\/api\/v1\/defaulters\/remind\/?$/i,
  /^\/api\/v1\/defaulters\/[^/]+\/?$/i,
  /^\/api\/v1\/defaulters\/[^/]+\/collect\/?$/i,
  /^\/api\/v1\/transport\/routes-with-fees\/?$/i,
  /^\/api\/v1\/transport\/fee\/?$/i,
  /^\/api\/v1\/transport\/fee\/[^/]+\/?$/i,
  /^\/api\/v1\/transport\/student-fees\/?$/i,
  /^\/api\/v1\/transport\/collect\/?$/i,
  // Driver live tracking: tenant identity is always JWT-derived. The Expo
  // client's legacy school_id body field is ignored for these write paths.
  /^\/api\/v1\/transport\/buses\/[^/]+\/locations?(?:\/batch)?\/?$/i,
  /^\/api\/v1\/transport\/buses\/[^/]+\/heartbeat\/?$/i,
  /^\/api\/v1\/transport\/routes\/[^/]+\/calibration(?:\/reset)?\/?$/i,
  /^\/api\/v1\/transport\/stops\/[^/]+\/geo\/?$/i,
  /^\/api\/v1\/app\/payment-banner\/?$/i,
  /^\/api\/v1\/schools\/[^/]+\/profile\/?$/i,
  // PaperForge gateway: identity (school_id + user_id) is derived server-side
  // from the verified JWT, never from client query/body.
  /^\/api\/v1\/paperforge(?:\/.*)?$/i,
  // Payment Gateway (Phase 2): school_id MUST come from the JWT, never from the
  // client. These must be added in the same change that introduces the routes so
  // there is never a window where the route trusts a client-supplied school_id.
  /^\/api\/v1\/admin\/payments\/credentials\/?$/i,
  /^\/api\/v1\/admin\/payments\/status\/?$/i,
  // SaaS subscription portal / PhonePe checkout: tenant is always the verified
  // admin's school, never the build-time/query school_id supplied by a client.
  /^\/api\/v1\/admin\/subscription(?:\/.*)?$/i,
  /^\/api\/v1\/admin\/whatsapp(?:\/.*)?$/i,
  /^\/api\/v1\/admin\/nex-coins(?:\/.*)?$/i,
  // Self-service profile picture (all portals): multipart PATCH runs before
  // multer parses the body, and this is a strictly self-scoped route — school_id
  // is taken from the JWT, never from client query/body.
  /^\/api\/v1\/users\/me\/photo\/?$/i,
  /^\/users\/me\/photo\/?$/i,
  // Delegated student photo management is also multipart and must be scoped to
  // the operator's JWT tenant before the student ownership lookup runs.
  /^\/api\/v1\/students\/[^/]+\/photo\/?$/i,
  /^\/students\/[^/]+\/photo\/?$/i,
  // RBAC & Segregation-of-Duties epic: these financial + staff surfaces MUST
  // derive school_id from the JWT (req.user.schoolId), never from client
  // query/body. Added in the same change that hardens their permission gates so
  // there is never a window where they trust a client-supplied school_id.
  /^\/api\/v1\/expenses(\/.*)?$/i,
  /^\/api\/v1\/payroll(\/.*)?$/i,
  /^\/api\/v1\/refunds(\/.*)?$/i,
  /^\/api\/v1\/approvals(\/.*)?$/i,
  /^\/api\/v1\/fees\/collect\/?$/i,
  /^\/api\/v1\/fees\/transactions\/?$/i,
  /^\/api\/v1\/staff(\/.*)?$/i,
  /^\/staff(\/.*)?$/i,
  // Messenger: school_id MUST come from JWT, never from client query/body.
  /^\/api\/v1\/messages(\/.*)?$/i,
  // Student login QR management: all list/generate/export operations are JWT tenant-bound.
  /^\/api\/v1\/student-login-qr(?:\/.*)?$/i,
  /^\/api\/v1\/role-login-qr(?:\/.*)?$/i,
  /^\/api\/v1\/library(?:\/.*)?$/i,
  /^\/api\/v1\/complaints(?:\/.*)?$/i,
  // School stories and student-home hero slides are JWT tenant-bound.
  /^\/api\/v1\/school-stories(?:\/.*)?$/i,
  /^\/api\/v1\/school-hero-slides(?:\/.*)?$/i,
  /^\/api\/v1\/admin\/school-hero-slides(?:\/.*)?$/i,
  /^\/api\/v1\/admin\/celebrations(?:\/.*)?$/i,
  // Smart Popup Manager: tenant is always the verified JWT school.
  /^\/api\/v1\/popups(?:\/.*)?$/i,
  /^\/api\/v1\/admin\/popups(?:\/.*)?$/i,
  /^\/api\/v1\/academics\/(curricula|plans|today|dashboard|drilldown|cross-section|risks|recovery-plans|holiday-impact|parent-summary|settings|reports|template|import|ai)(?:\/.*)?$/i,
  // Event Management System: tenant isolation is strictly JWT-derived
  /^\/api\/v1\/events(?:\/.*)?$/i,
  // Admission System: authenticated applicant & staff tenant isolation is strictly JWT-derived
  /^\/api\/v1\/admissions\/(?!public\/).*$/i,
  // Anecdote & School Intelligence System: tenant isolation is strictly JWT-derived
  /^\/api\/v1\/anecdotes(?:\/.*)?$/i,
  /^\/api\/anecdotes(?:\/.*)?$/i,
  /^\/api\/v1\/intelligence(?:\/.*)?$/i,
  /^\/api\/intelligence(?:\/.*)?$/i,
  /^\/api\/v1\/interventions(?:\/.*)?$/i,
  /^\/api\/interventions(?:\/.*)?$/i,
  // Premium OMR Engine: tenant identity is always JWT-derived. Client query/body
  // school_id is never trusted for template, answer key, scan, or evaluation operations.
  /^\/api\/v1\/omr(?:\/.*)?$/i,
  // Universal Content Engine: tenant identity is always JWT-derived.
  // Daily Thoughts, Daily News, targeting, workflow, and analytics are strictly tenant-isolated.
  /^\/api\/v1\/content(?:\/.*)?$/i,
];

const OPTIONAL_SCHOOL_ID_PATHS = [
  /^\/api\/v1\/curriculum\/authoring(?:\/.*)?$/i,
  /^\/api\/v1\/app\/version-check\/?$/i,
  // Public Certificate Verification (Phase 11C + Event Certs)
  /^\/api\/v1\/certificates\/verify(?:\/.*)?$/i,
  /^\/api\/v1\/events\/certificates\/verify(?:\/.*)?$/i,
  // PhonePe reaches these routes without a SchoolIMS access token. The signed
  // callback is validated by the gateway SDK; neither endpoint accepts a
  // request-provided school_id.
  /^\/api\/v1\/admin\/subscription\/phonepe\/callback\/?$/i,
  /^\/api\/v1\/admin\/subscription\/phonepe\/return\/?$/i,
  // Notification fan-out (Phase 3a): the request carries NO single school_id —
  // each account's {userId, schoolId} is derived server-side from its own access
  // token inside the handler, so no request-level school_id is required here.
  /^\/api\/v1\/notifications\/register-multi\/?$/i,
  // Unread-count badges (Phase 4a): same batch-of-tokens model as register-multi —
  // identity (incl. schoolId) is derived per access token in the handler.
  /^\/api\/v1\/notifications\/unread-counts\/?$/i,
  // Student Learning Journey prototype endpoints resolve tenant internally
  /^\/api\/v1\/student(?:\/.*)?$/i,
  /^\/prototype(?:\/.*)?$/i,
];

function pathUsesJwtSchoolId(req) {
  const p = req.path || '';
  return JWT_SCHOOL_ID_PATHS.some((re) => re.test(p));
}

function pathAllowsMissingSchoolId(req) {
  const p = req.path || '';
  return OPTIONAL_SCHOOL_ID_PATHS.some((re) => re.test(p));
}

/**
 * Extract school_id from request based on HTTP method or headers.
 * @param {import('express').Request} req
 * @returns {string|null} Trimmed school_id or null if missing/empty
 */
export const getSchoolId = (req) => {
  const method = (req.method || '').toUpperCase();
  let raw =
    method === 'GET' || method === 'DELETE'
      ? req.query?.school_id
      : req.body?.school_id;

  // Multipart POST: global middleware runs before multer, so body.school_id is not
  // parsed yet — accept query param (client sends school_id on URL for uploads).
  if ((raw == null || String(raw).trim() === '') && method === 'POST') {
    raw = req.query?.school_id;
  }

  if ((raw == null || String(raw).trim() === '') && req.headers) {
    raw = req.headers['x-school-id'];
  }

  if (raw == null) return null;
  const trimmed = String(raw).trim();
  return trimmed || null;
};

/**
 * Middleware: requireSchoolId
 * Enforces server-authoritative tenant identity globally.
 * For authenticated users:
 * - If client provides matching school_id: accepted, trusted tenant used.
 * - If client provides mismatching school_id: rejected with 403 (unless platform admin).
 * - If client provides no school_id: trusted tenant assigned automatically.
 * For unauthenticated routes:
 * - Validates presence of school_id when required, or allows optional paths.
 */
export const requireSchoolId = (req, res, next) => {
  const trustedSchoolId = req.activeContext?.school_id
    ? String(req.activeContext.school_id)
    : (req.user?.schoolId ? String(req.user.schoolId) : null);

  if (pathAllowsMissingSchoolId(req)) {
    if (trustedSchoolId) {
      req.schoolId = trustedSchoolId;
    }
    return next();
  }

  if (pathUsesJwtSchoolId(req)) {
    if (!trustedSchoolId) {
      if (res && typeof res.status === 'function') {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      return;
    }
    req.schoolId = trustedSchoolId;
    return next();
  }

  const clientSchoolId = getSchoolId(req);

  // Authenticated user path — server-authoritative tenant identity
  if (trustedSchoolId) {
    if (clientSchoolId) {
      if (String(clientSchoolId) === trustedSchoolId) {
        req.schoolId = trustedSchoolId;
        return next();
      }

      // Allow verified platform administrators to target specific schools for migration/support
      const roles = req.user?.roles || [];
      const permissions = req.user?.permissions || [];
      const isPlatformAdmin = roles.includes('platform_admin') || permissions.includes('platform.cross_school');
      if (isPlatformAdmin) {
        req.schoolId = String(clientSchoolId);
        return next();
      }

      return res.status(403).json({
        success: false,
        error: 'Cross-tenant access forbidden: requested school_id does not match authenticated tenant',
        code: 'CROSS_TENANT_FORBIDDEN',
      });
    }

    // No client school_id provided — automatically assign trusted schoolId
    req.schoolId = trustedSchoolId;
    return next();
  }

  // Unauthenticated user path
  if (!clientSchoolId) {
    return res.status(400).json({ success: false, error: 'school_id is required' });
  }

  req.schoolId = clientSchoolId;
  next();
};

/**
 * Alias for backward compatibility. Use requireSchoolId for new code.
 * @deprecated Use requireSchoolId - this now enforces the same contract
 */
export const validateSchoolId = requireSchoolId;

export default requireSchoolId;
