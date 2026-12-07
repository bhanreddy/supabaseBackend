import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import sql from '../db.js';

const MUTATION_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
const RESOURCE_ID = /^(?:[1-9]\d{0,18}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const REQUEST_ID = /^[a-zA-Z0-9_-]{1,128}$/;

export const auditLogger = (req, res, next) => {
  const originalJson = res.json;
  const incomingId = req.id || req.headers['x-request-id'] || req.headers['request-id'];
  const requestId = typeof incomingId === 'string' && REQUEST_ID.test(incomingId) ? incomingId : randomUUID();
  req.requestId = requestId;

  res.json = function (data) {
    if (MUTATION_METHODS.has(req.method) || req.baseUrl.includes('/admin/') || req.path.includes('/admin/')) {
      void logAction(req, res.statusCode, requestId).catch(() => {
        req.log?.warn({ statusCode: res.statusCode }, 'Audit event insert failed');
      });
    }

    return originalJson.call(this, data);
  };

  next();
};

async function logAction(req, statusCode, requestId) {
  const requestPath = req.baseUrl + req.path;
  if (requestPath.includes('/auth/me') || (requestPath.includes('/auth/login') && statusCode === 200)) return;

  // The matched route template keeps path parameters out of persisted events.
  const route = typeof req.route?.path === 'string' ? req.route.path : null;
  const basePath = req.baseUrl.replace(/^(\/(?:api\/v1\/)?students)\/[^/]+\/attendance$/, '$1/:id/attendance');
  const path = route ? (basePath + route).replace(/\/$/, '') || '/' : 'unmatched';
  const entity = path.split('/').find(part => part && part !== 'api' && part !== 'v1') || 'system';
  const entityId = RESOURCE_ID.test(req.params?.id ?? '') ? String(req.params.id) : null;
  const actorId = req.staffPortalAccess?.admin_user_id || req.user?.internal_id || null;
  const schoolId = Number(req.schoolId || req.user?.schoolId) || null;
  const details = { statusCode };
  if (req.staffPortalAccess) {
    details.staff_portal_access = {
      target_staff_id: req.staffPortalAccess.target_staff_id,
      target_user_id: req.staffPortalAccess.target_user_id,
    };
  }

  await sql`
    INSERT INTO public.audit_logs (school_id, user_id, action, entity, entity_id, details, ip_address, request_id)
    VALUES (
      ${schoolId}, ${actorId}, ${`${req.method} ${path}`}, ${entity}, ${entityId},
      ${sql.json(details)}, ${isIP(req.ip ?? '') ? req.ip : null}, ${requestId}
    )
  `;
}
