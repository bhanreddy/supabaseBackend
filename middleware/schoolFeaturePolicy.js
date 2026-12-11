/** School-wide switches. This gate supplements RBAC; enabling never grants permissions. */
import sql from '../db.js';
import { enabledReleaseModules, isCurriculumV1Path } from '../config/compatibilityRelease.js';
const shadowChecks = new Map();
export const API_FEATURE_PATHS = [
  ['/api/v1/visitor-management', 'visitor_management'],
  ['/api/v1/admin/analytics', 'analytics'], ['/api/v1/admin/audit-explorer', 'advanced_reports'],
  ['/api/v1/anecdotes', 'ai_anecdote'], ['/api/v1/defaulters', 'fees'],
  ['/api/v1/invoices', 'fees'], ['/api/v1/refunds', 'fees'],
  ['/api/v1/question-bank', 'curriculum_v2'], ['/api/v1/remediation', 'curriculum_v2'],
  ['/api/v1/management/curriculum', 'curriculum_v2'],
  ['/api/v1/diary', 'diary'], ['/api/v1/lms', 'lms'],
  ['/api/v1/management/curriculum', 'academic_planning'],
  ['/api/v1/curriculum/analytics', 'academic_planning'],
  ['/api/v1/curriculum', 'curriculum_v2'],
  ['/api/v1/academics', 'academic_planning'],
  ['/api/v1/syllabus', 'academic_planning'],
  ['/api/v1/attendance', 'attendance'], ['/api/v1/fees', 'fees'],
  ['/api/v1/fee-due-slips', 'fees'], ['/api/v1/fines', 'fees'], ['/fines', 'fees'],
  ['/api/v1/hall-tickets', 'examinations'], ['/api/v1/exams', 'examinations'],
  ['/api/v1/results', 'examinations'], ['/api/v1/marks', 'examinations'],
  ['/api/v1/timetable', 'timetable'], ['/api/v1/substitutions', 'timetable'],
  ['/api/v1/transport', 'transport'], ['/api/v1/calendar', 'academic_calendar'],
  ['/api/v1/events', 'event_management'], ['/api/v1/content', 'content_engine'],
  ['/api/v1/visitors', 'visitor_management'], ['/api/v1/omr', 'omr_scanner'],
  ['/api/v1/analytics', 'analytics'], ['/api/v1/reports', 'advanced_reports'],
  ['/api/v1/admissions', 'admission_workflow'], ['/api/v1/automation', 'automation'],
  ['/api/v1/students', 'student_management'],
];
export function featuresForApiPath(url) {
  const path = String(url || '').split('?')[0];
  // Curriculum authoring is a separate, platform-authorized control plane.
  if (path === '/api/v1/curriculum/authoring' || path.startsWith('/api/v1/curriculum/authoring/')) return [];
  const v1Curriculum = path.startsWith('/api/v1/') && isCurriculumV1Path(path.slice('/api/v1'.length));
  return [...new Set([...(v1Curriculum ? ['curriculum_v2'] : []), ...API_FEATURE_PATHS.filter(([prefix]) => path === prefix || path.startsWith(prefix + '/')).map(([, key]) => key)])];
}
export function releaseModuleForRequest(req) {
  const path = req.path.toLowerCase().replace(/\/$/, '');
  if (/^\/api\/v1\/attendance\/v2\/receipt(?:\/|$)|^\/api\/v1\/staff\/profile-completion(?:\/|$)/.test(path)) return 'attendance_self_service';
  if (/^\/api\/v1\/paperforge\/(banks|templates|template-catalogue|template-inventory|preset-format-options|presets)(?:\/|$)/.test(path)
    || /^\/api\/v1\/paperforge\/papers\/[^/]+\/(figures|print)(?:\/|$)/.test(path)
    || (path === '/api/v1/paperforge/generate' && req.body?.blueprint?.source === 'question_bank')) return 'paperforge_banks';
  if (/^\/api\/v1\/media(?:\/|$)/.test(path)) return 'secure_media';
  if (/^\/api\/v1\/fluency(?:\/|$)/.test(path)) return 'fluency_improver';
  if (/^\/api\/v1\/intelligence\/(capabilities|query|conversations|feedback|voice\/transcribe)(?:\/|$)/.test(path)) return 'school_copilot';
  if (!path.startsWith('/api/v1/')) return null;
  const apiPath = path.slice('/api/v1'.length);
  if (isCurriculumV1Path(apiPath)
    || /^\/(curriculum|management\/curriculum|question-bank|remediation|sync)(?:\/|$)/.test(apiPath)
    || /^\/academics\/(context|staff\/overview|curriculum\/effective|plans\/[^/]+\/recovery)$/.test(apiPath)
    || /^\/content\/(uploads|assets|entities|prefetch|delivery)(?:\/|$)/.test(apiPath)
    || /^\/student\/(today|lessons|resources|practice|mastery-check|mastery|remediation|progress|recommendations|sync|teacher-summary)(?:\/|$)/.test(apiPath)) return 'curriculum_v2';
  return null;
}

export async function getSchoolReleaseGrants(schoolId, keys, db = sql) {
  const modules = enabledReleaseModules();
  const enabled = keys.filter(key => modules.has(key));
  if (!enabled.length) return new Set();
  const rows = await db`SELECT feature_key FROM public.school_feature_overrides
    WHERE school_id = ${schoolId} AND feature_key IN ${db(enabled)} AND enabled = true
      AND (expires_at IS NULL OR expires_at > now())`;
  return new Set(rows.map(row => row.feature_key));
}

export async function schoolFeaturePolicy(req, res, next) {
  const schoolId = req.user?.schoolId;
  const releaseModule = releaseModuleForRequest(req);
  if (!releaseModule) {
    const keys = featuresForApiPath(req.originalUrl);
    if (schoolId && keys.length && req.log) res.once('finish', () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      const key = `${schoolId}:${keys.join(',')}`;
      const now = Date.now();
      if (shadowChecks.get(key) > now) return;
      if (shadowChecks.size >= 2048) shadowChecks.delete(shadowChecks.keys().next().value);
      shadowChecks.set(key, now + 60_000);
      void (async () => {
        try {
          const overrides = await sql`SELECT feature_key FROM public.school_feature_overrides
            WHERE school_id = ${schoolId} AND feature_key IN ${sql(keys)} AND enabled = true
              AND (expires_at IS NULL OR expires_at > now())`;
          const missing = keys.filter(key => !overrides.some(row => row.feature_key === key));
          if (missing.length) req.log.info({ schoolId, features: missing, method: req.method }, 'Legacy route allowed by current entitlement');
        } catch (error) {
          req.log.warn({ code: error.code }, 'Legacy entitlement comparison unavailable');
        }
      })();
    });
    return next();
  }
  // Platform authoring verifies workforce tokens. Asset delivery verifies signed URLs.
  if (!req.user && /^\/api\/v1\/(curriculum\/authoring|content\/delivery)(?:\/|$)/i.test(req.path)
    && enabledReleaseModules().has(releaseModule)) return next();
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const grants = schoolId && await getSchoolReleaseGrants(schoolId, [releaseModule]);
    if (!grants || !grants.has(releaseModule)) return res.status(403).json({ code: 'FEATURE_DISABLED', feature: releaseModule,
      error: 'This feature is disabled for your school' });
    return next();
  } catch (error) { return next(error); }
}
