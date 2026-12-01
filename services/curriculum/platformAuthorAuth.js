import jwt from 'jsonwebtoken';
import sql from '../../db.js';
import {
  CURRICULUM_PERMISSIONS,
  PLATFORM_JWT_AUDIENCE,
  PLATFORM_JWT_ISSUER,
  curriculumPermissionsFor,
  peekJwtIssuer,
} from './platformPermissions.js';

export { CURRICULUM_PERMISSIONS, PLATFORM_JWT_AUDIENCE, PLATFORM_JWT_ISSUER, curriculumPermissionsFor, peekJwtIssuer };

function unauthorized(res) {
  return res.status(401).json({ success: false, error: 'Unauthorized', code: 'PLATFORM_AUTH_REQUIRED' });
}

export function requireCurriculumPermission(permission) {
  return async (req, res, next) => {
    try {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (!token) return unauthorized(res);
      const secret = process.env.SUPERADMIN_JWT_SECRET || process.env.JWT_SECRET;
      if (!secret) {
        return res.status(503).json({ success: false, error: 'Platform auth is not configured', code: 'PLATFORM_AUTH_UNCONFIGURED' });
      }
      const payload = jwt.verify(token, secret, {
        algorithms: ['HS256'],
        issuer: PLATFORM_JWT_ISSUER,
        audience: PLATFORM_JWT_AUDIENCE,
      });
      const [user] = await sql`
        SELECT id, role, status, token_version
        FROM public.internal_users
        WHERE id = ${payload.sub}
      `;
      if (!user || user.status !== 'ACTIVE' || Number(user.token_version || 0) !== Number(payload.tv || 0)) {
        return unauthorized(res);
      }
      const [session] = await sql`
        SELECT id
        FROM public.internal_user_sessions
        WHERE id = ${payload.sid}
          AND user_id = ${user.id}
          AND revoked_at IS NULL
          AND expires_at > now()
      `;
      if (!session) return unauthorized(res);
      const overrides = await sql`
        SELECT permission, effect
        FROM public.internal_user_permission_overrides
        WHERE user_id = ${user.id}
      `;
      const granted = curriculumPermissionsFor(user.role, overrides);
      if (!granted.has(permission)) {
        return res.status(403).json({ success: false, error: 'Forbidden', code: 'CURRICULUM_PERMISSION_DENIED' });
      }
      req.platformAuthor = { id: user.id, role: user.role, permissions:[...granted] };
      next();
    } catch {
      return unauthorized(res);
    }
  };
}
