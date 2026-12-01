import { createHash } from 'node:crypto';
import sql from '../db.js';

/**
 * Idempotency middleware per Section 40.
 * Saves response in public.curriculum_idempotency_keys and returns cached response
 * if duplicate Idempotency-Key header is supplied.
 */
export function idempotencyMiddleware(req, res, next) {
  const idempotencyKey = req.headers['idempotency-key'];
  if (!idempotencyKey) {
    return next();
  }

  const schoolId = req.schoolId;
  const actor = req.userId || req.user?.internal_id || req.user?.id;
  if (!schoolId || !actor) return next();
  const path = (req.originalUrl || req.url).split('?')[0]
    .replace(/^\/api\/v1\/curriculum\/(?=assessments\/|assessment-assignments\/|assessment-attempts\/)/i, '/api/v1/');
  const keyString = createHash('sha256').update(JSON.stringify([
    schoolId, actor, req.activeContext?.id, req.staffPortalAccess?.admin_user_id, req.method, path,
    req.user?.roles, req.user?.permissions, String(idempotencyKey).trim(),
  ])).digest('hex');

  (async () => {
    try {
      const [existing] = await sql`
        SELECT response_status, response_body 
        FROM public.curriculum_idempotency_keys
        WHERE key = ${keyString}
          AND school_id = ${schoolId}
          AND expires_at > now()
      `;

      if (existing) {
        res.setHeader('X-Cache-Lookup', 'IDEMPOTENT-HIT');
        return res.status(existing.response_status).json(existing.response_body);
      }

      // Capture original json method
      const originalJson = res.json.bind(res);

      res.json = (body) => {
        // Save response asynchronously in background
        if (res.statusCode >= 200 && res.statusCode < 400) {
          sql`
            INSERT INTO public.curriculum_idempotency_keys (
              key, school_id, request_path, response_status, response_body
            ) VALUES (
              ${keyString}, ${schoolId}, ${path}, ${res.statusCode}, ${sql.json(body)}
            )
            ON CONFLICT (key) DO NOTHING
          `.catch((err) => {
            console.error('[Idempotency] Failed to store idempotency key:', err);
          });
        }
        return originalJson(body);
      };

      next();
    } catch (err) {
      console.error('[Idempotency] Error checking idempotency key:', err);
      next();
    }
  })();
}
