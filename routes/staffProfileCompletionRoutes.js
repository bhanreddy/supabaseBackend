import express from 'express';
import sql from '../db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { getSchoolLocalDate, getCampusPolicy } from '../services/campusPolicyService.js';

const router = express.Router();
router.use(requireAuth, requirePermission('staff.create'), (req, res, next) => {
  if (req.staffPortalAccess || !req.user.roles?.includes('admin')) return res.status(403).json({ error: 'An administrator must complete staff profiles.', code: 'FORBIDDEN' });
  next();
});

router.get('/', asyncHandler(async (req, res) => {
  const limit = 50;
  const after = String(req.query.after || '');
  if (after && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(after)) return res.status(400).json({ error: 'Invalid cursor.' });
  const candidates = await sql`SELECT u.id, p.display_name FROM users u
    JOIN persons p ON p.id = u.person_id AND p.school_id = u.school_id AND p.deleted_at IS NULL
    WHERE u.school_id = ${req.schoolId} AND u.deleted_at IS NULL AND u.account_status = 'active'
      AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id AND r.school_id = ur.school_id
        WHERE ur.user_id = u.id AND ur.school_id = ${req.schoolId} AND ur.deleted_at IS NULL AND r.deleted_at IS NULL
          AND lower(trim(r.code)) NOT IN ('student', 'students', 'parent', 'parents'))
      AND NOT EXISTS (SELECT 1 FROM staff s WHERE s.person_id = u.person_id AND s.school_id = ${req.schoolId} AND s.deleted_at IS NULL)
      ${after ? sql`AND u.id > ${after}::uuid` : sql``}
    ORDER BY u.id LIMIT ${limit}`;
  return sendSuccess(res, req.schoolId, { candidates, next_cursor: candidates.length === limit ? candidates.at(-1).id : null });
}));

router.post('/:userId', asyncHandler(async (req, res) => {
  const { staff_code, joining_date } = req.body || {};
  const date = typeof joining_date === 'string' ? new Date(`${joining_date}T00:00:00Z`) : new Date(NaN);
  const policy = await getCampusPolicy(req.schoolId);
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(req.params.userId) ||
      typeof staff_code !== 'string' || !staff_code.trim() || staff_code.trim().length > 30 ||
      typeof joining_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(joining_date) ||
      Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== joining_date || joining_date > getSchoolLocalDate(policy.school_timezone)) {
    return res.status(400).json({ error: 'Enter a staff code (up to 30 characters) and a valid joining date on or before today.', code: 'INVALID_STAFF_PROFILE' });
  }
  try {
    const record = await sql.begin(async tx => {
      const [user] = await tx`SELECT u.person_id FROM users u
        JOIN persons p ON p.id=u.person_id AND p.school_id=u.school_id AND p.deleted_at IS NULL
        WHERE u.id = ${req.params.userId} AND u.school_id = ${req.schoolId}
        AND u.deleted_at IS NULL AND u.account_status = 'active'
        AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id AND r.school_id = ur.school_id
          WHERE ur.user_id = u.id AND ur.school_id = ${req.schoolId} AND ur.deleted_at IS NULL AND r.deleted_at IS NULL
          AND lower(trim(r.code)) NOT IN ('student','students','parent','parents')) FOR UPDATE OF u`;
      if (!user) return null;
      const [existing] = await tx`SELECT id, staff_code FROM staff WHERE school_id = ${req.schoolId} AND person_id = ${user.person_id} AND deleted_at IS NULL`;
      if (existing) return existing;
      const [created] = await tx`INSERT INTO staff (school_id, person_id, staff_code, joining_date)
        VALUES (${req.schoolId}, ${user.person_id}, ${staff_code.trim()}, ${joining_date}) RETURNING id, staff_code`;
      await tx`INSERT INTO staff_attendance_audit_logs (school_id, actor_id, target_staff_id, action, new_state)
        VALUES (${req.schoolId}, ${req.user.internal_id || req.user.id}, ${created.id}, 'STAFF_PROFILE_COMPLETED', ${tx.json({ staff_code: created.staff_code, joining_date })})`;
      return created;
    });
    if (!record) return res.status(404).json({ error: 'Eligible school account not found.', code: 'NOT_FOUND' });
    return sendSuccess(res, req.schoolId, record);
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That staff code is already in use. Refresh and try another code.', code: 'STAFF_PROFILE_CONFLICT' });
    throw error;
  }
}));
export default router;
