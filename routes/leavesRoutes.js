import express from 'express';
import sql from '../db.js';
import { requirePermission, requireAuth } from '../middleware/auth.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { sendNotificationToUsers } from '../services/notificationService.js';
import { translateFields } from '../services/geminiTranslator.js';
import { emitSchoolEvent, AUTOMATION_EVENTS } from '../services/automationEventService.js';
import { handleStaffLeaveCancelled } from '../services/leaveSubstitutionService.js';
import { mixedDayLeaveEnabled, scheduledLeaveNotificationsEnabled } from '../config/compatibilityRelease.js';
import {
  LEAVE_PAYROLL_TREATMENTS,
  attachLeavePayrollContext,
  defaultPayrollTreatment,
  findLockedPayrollForLeave,
} from '../services/leavePayrollContextService.js';

import { leaveDate, leaveTotalDays, validateLeaveDuration } from '../services/leaveDuration.js';

const router = express.Router();

/**
 * GET /leaves
 * List leave applications — admins see all within school; others see own
 */
router.get('/', requirePermission('leaves.view'), asyncHandler(async (req, res) => {
  const { status, leave_type, from_date, to_date, page = 1, limit = 20 } = req.query;
  const offset = (page - 1) * limit;
  const schoolId = req.schoolId;

  const isAdmin = req.user?.roles.includes('admin') || req.user?.permissions.includes('leaves.approve');

  let leaves;
  if (isAdmin) {
    leaves = await sql`
      SELECT
        la.id, la.leave_type, la.start_date, la.end_date, la.half_day, la.half_day_date, la.half_day_period, la.reason, la.reason_te, la.status,
        la.review_remarks, la.review_remarks_te, la.created_at, la.payroll_treatment,
        applicant.display_name as applicant_name,
        staff_member.id AS staff_id,
        (SELECT r.code FROM user_roles ur JOIN roles r ON ur.role_id = r.id WHERE ur.user_id = u.id LIMIT 1) as applicant_role,
        reviewer.display_name as reviewed_by_name,
        la.reviewed_at
      FROM leave_applications la
      JOIN users u ON la.applicant_id = u.id
      JOIN persons applicant ON u.person_id = applicant.id
      LEFT JOIN staff staff_member
        ON staff_member.person_id = u.person_id
       AND staff_member.school_id = u.school_id
       AND staff_member.deleted_at IS NULL
      LEFT JOIN users ru ON la.reviewed_by = ru.id
      LEFT JOIN persons reviewer ON ru.person_id = reviewer.id
      WHERE u.school_id = ${schoolId}
        AND la.school_id = ${schoolId}
        ${status ? sql`AND la.status = ${status}` : sql``}
        ${leave_type ? sql`AND la.leave_type = ${leave_type}` : sql``}
        ${from_date ? sql`AND la.start_date >= ${from_date}` : sql``}
        ${to_date ? sql`AND la.end_date <= ${to_date}` : sql``}
        ${req.query.role ? sql`AND EXISTS (
          SELECT 1 FROM user_roles ur
          JOIN roles r ON ur.role_id = r.id
          WHERE ur.user_id = u.id AND r.code = ${req.query.role}
        )` : sql``}
      ORDER BY la.created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
  } else {
    leaves = await sql`
      SELECT
        la.id, la.leave_type, la.start_date, la.end_date, la.half_day, la.half_day_date, la.half_day_period, la.reason, la.reason_te, la.status,
        la.review_remarks, la.review_remarks_te, la.created_at, la.reviewed_at, la.payroll_treatment,
        reviewer.display_name as reviewed_by_name
      FROM leave_applications la
      LEFT JOIN users ru ON la.reviewed_by = ru.id
      LEFT JOIN persons reviewer ON ru.person_id = reviewer.id
      WHERE la.applicant_id = ${req.user.internal_id}
        AND la.school_id = ${schoolId}
        ${status ? sql`AND la.status = ${status}` : sql``}
      ORDER BY la.created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
  }

  const rows = leaves.map(leave => ({ ...leave, total_days: leaveTotalDays(leave) }));
  const response = isAdmin ? await attachLeavePayrollContext(rows, schoolId) : rows;
  return sendSuccess(res, req.schoolId, response);
}));

/**
 * GET /leaves/:id
 * LV1: school_id scoped via users join
 */
router.get('/:id', requirePermission('leaves.view'), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const schoolId = req.schoolId;

  const [leave] = await sql`
    SELECT
      la.*,
      applicant.display_name as applicant_name,
      staff_member.id AS staff_id,
      reviewer.display_name as reviewed_by_name
    FROM leave_applications la
    JOIN users u ON la.applicant_id = u.id
    JOIN persons applicant ON u.person_id = applicant.id
    LEFT JOIN staff staff_member
      ON staff_member.person_id = u.person_id
     AND staff_member.school_id = u.school_id
     AND staff_member.deleted_at IS NULL
    LEFT JOIN users ru ON la.reviewed_by = ru.id
    LEFT JOIN persons reviewer ON ru.person_id = reviewer.id
    WHERE la.id = ${id}
      AND la.school_id = ${schoolId}
      AND u.school_id = ${schoolId}
  `;

  if (!leave) {
    return res.status(404).json({ error: 'Leave application not found' });
  }

  const isAdmin = req.user?.roles.includes('admin') || req.user?.permissions.includes('leaves.approve');
  if (!isAdmin && leave.applicant_id !== req.user.internal_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  return sendSuccess(res, req.schoolId, { ...leave, total_days: leaveTotalDays(leave) });
}));

/**
 * POST /leaves — Apply for leave
 */
router.post('/', requirePermission('leaves.apply'), asyncHandler(async (req, res) => {
  const { leave_type, start_date, end_date, reason } = req.body;

  const schoolId = req.schoolId;

  if (!leave_type || !start_date || !end_date || !reason) {
    return res.status(400).json({ error: 'leave_type, start_date, end_date, and reason are required' });
  }

  const validTypes = ['casual', 'sick', 'earned', 'maternity', 'paternity', 'unpaid', 'other'];
  if (!validTypes.includes(leave_type)) {
    return res.status(400).json({ error: `leave_type must be one of: ${validTypes.join(', ')}` });
  }

  const duration = validateLeaveDuration(req.body, { allowMixedDays: mixedDayLeaveEnabled() });
  if (duration.error) return res.status(400).json({ error: duration.error });
  const details = duration.value;

  const overlapping = await sql`
    SELECT id FROM leave_applications
    WHERE applicant_id = ${req.user.internal_id}
      AND school_id = ${schoolId}
      AND status IN ('pending', 'approved')
      AND daterange(start_date, end_date, '[]') && daterange(${start_date}::date, ${end_date}::date, '[]')
  `;

  if (overlapping.length > 0) {
    return res.status(400).json({ error: 'You have overlapping leave applications' });
  }

  let reason_te = null;
  try {
    const te = await translateFields({ reason });
    reason_te = te.reason || null;
  } catch (e) {}

  const scheduled = scheduledLeaveNotificationsEnabled();
  const [leave] = await sql`
    WITH submitted AS (
      INSERT INTO leave_applications (school_id, applicant_id, leave_type, start_date, end_date, half_day, half_day_date, half_day_period, reason, reason_te)
      VALUES (${schoolId}, ${req.user.internal_id}, ${leave_type}, ${start_date}, ${end_date}, ${details.half_day}, ${details.half_day_date}, ${details.half_day_period}, ${reason}, ${reason_te})
      RETURNING *
    )
    ${scheduled ? sql`, queued AS (
      INSERT INTO leave_submission_outbox (leave_id, school_id)
      SELECT id, school_id FROM submitted
    )` : sql``}
    SELECT * FROM submitted
  `;

  if (!scheduled) {
    void (async () => {
      try {
        const admins = await sql`
          SELECT DISTINCT u.id FROM users u
          JOIN user_roles ur ON ur.user_id = u.id
          JOIN roles r ON r.id = ur.role_id
          WHERE u.school_id = ${schoolId} AND u.deleted_at IS NULL
            AND u.account_status = 'active' AND r.code = 'admin'
        `;
        if (admins.length) {
          await sendNotificationToUsers(admins.map(({ id }) => id), 'LEAVE_SUBMITTED', { message: 'New leave request submitted.' });
        }
      } catch (error) {
        req.log?.warn({ code: error.code }, 'Immediate leave notification failed');
      }
    })();
  }

  return sendSuccess(res, req.schoolId, { message: 'Leave application submitted', leave: { ...leave, total_days: leaveTotalDays(leave) } }, 201);
}));

/**
 * PUT /leaves/:id
 * LV2: ownership check scoped to school_id via users join
 */
router.put('/:id', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status, review_remarks, leave_type, start_date, end_date, reason, payroll_treatment } = req.body;
  const schoolId = req.schoolId;

  // LV2: Fetch with school-scoped ownership
  const [existing] = await sql`
    SELECT la.applicant_id, la.status, la.leave_type, la.start_date, la.end_date, la.half_day, la.half_day_date, la.half_day_period,
           staff_member.id AS staff_id
    FROM leave_applications la
    JOIN users u ON la.applicant_id = u.id
    LEFT JOIN staff staff_member
      ON staff_member.person_id = u.person_id
     AND staff_member.school_id = u.school_id
     AND staff_member.deleted_at IS NULL
    WHERE la.id = ${id}
      AND la.school_id = ${schoolId}
      AND u.school_id = ${schoolId}
  `;
  if (!existing) return res.status(404).json({ error: 'Leave application not found' });

  const isApprover = req.user?.roles.includes('admin') || req.user?.permissions.includes('leaves.approve');
  const isOwner = existing.applicant_id === req.user.internal_id;

  if (status && (status === 'approved' || status === 'rejected')) {
    if (!isApprover) {
      return res.status(403).json({ error: 'Only authorized users can approve/reject leaves' });
    }

    const validTreatments = Object.values(LEAVE_PAYROLL_TREATMENTS);
    if (payroll_treatment != null && !validTreatments.includes(payroll_treatment)) {
      return res.status(400).json({
        error: `payroll_treatment must be one of: ${validTreatments.join(', ')}`,
        code: 'INVALID_PAYROLL_TREATMENT',
      });
    }

    const decidedTreatment = status === 'approved'
      ? (payroll_treatment || defaultPayrollTreatment(existing.leave_type))
      : null;

    let lockedPayroll = null;
    if (status === 'approved' && existing.staff_id) {
      lockedPayroll = await findLockedPayrollForLeave({
        schoolId,
        staffId: existing.staff_id,
        startDate: existing.start_date,
        endDate: existing.end_date,
      });
    }

    let sql_review_remarks_te = sql`review_remarks_te`;
    if (review_remarks) {
      try {
        const te = await translateFields({ review_remarks });
        if (te.review_remarks) sql_review_remarks_te = sql`${te.review_remarks}`;
      } catch (e) {}
    }

    const [updated] = await sql`
      UPDATE leave_applications
      SET
        status = ${status},
        review_remarks = ${review_remarks || null},
        review_remarks_te = ${sql_review_remarks_te},
        payroll_treatment = ${decidedTreatment},
        reviewed_by = ${req.user.internal_id},
        reviewed_at = NOW()
      WHERE id = ${id}
      AND school_id = ${req.schoolId}
      AND status = 'pending'
      RETURNING *
    `;
    if (!updated) return res.status(409).json({ error: 'Leave was already reviewed by another user' });

    (async () => {
      try {
        if (status && existing.status !== status) {
          let eventType = null;
          if (status === 'approved') {
            eventType = 'LEAVE_APPROVED';
            emitSchoolEvent(AUTOMATION_EVENTS.STAFF_LEAVE_APPROVED, {
              schoolId: req.schoolId,
              leaveId: id,
              applicantId: existing.applicant_id,
              startDate: updated.start_date,
              endDate: updated.end_date,
              halfDay: updated.half_day,
              halfDayDate: updated.half_day_date,
              halfDayPeriod: updated.half_day_period,
            });
          } else if (status === 'rejected') {
            eventType = 'LEAVE_REJECTED';
            emitSchoolEvent(AUTOMATION_EVENTS.STAFF_LEAVE_CANCELLED, {
              schoolId: req.schoolId,
              leaveId: id,
            });
          }

          if (eventType) {
            await sendNotificationToUsers(
              [existing.applicant_id],
              eventType,
              {
                message: status === 'approved'
                  ? `Your leave application has been approved${decidedTreatment === 'PAID_CL' ? ' with casual leave' : decidedTreatment === 'UNPAID' ? ' as unpaid leave' : ''}.`
                  : 'Your leave application has been rejected.',
              }
            );
          }
        }
      } catch (err) {}
    })();

    return sendSuccess(res, req.schoolId, {
      message: `Leave ${status}`,
      leave: { ...updated, total_days: leaveTotalDays(updated) },
      payroll_follow_up: lockedPayroll ? {
        required: true,
        code: 'SUPPLEMENTARY_PAYROLL_REQUIRED',
        payroll_id: lockedPayroll.id,
        month: lockedPayroll.payroll_month,
        year: lockedPayroll.payroll_year,
        workflow_status: lockedPayroll.workflow_status,
        message: 'This payroll period is already frozen. The leave is approved, but its salary difference must be handled through the supplementary payroll workflow.',
      } : null,
    });
  }

  if (isOwner) {
    if (existing.status !== 'pending' && status !== 'cancelled') {
      return res.status(400).json({ error: 'Can only update pending leaves' });
    }

    let details = existing;
    if (['start_date', 'end_date', 'half_day', 'half_day_date', 'half_day_period'].some(key => req.body[key] !== undefined)) {
      const duration = validateLeaveDuration({
        start_date: leaveDate(existing.start_date),
        end_date: leaveDate(existing.end_date),
        half_day: existing.half_day,
        ...req.body,
      }, { allowMixedDays: mixedDayLeaveEnabled(), previous: existing });
      if (duration.error) return res.status(400).json({ error: duration.error });
      details = duration.value;
      const conflicts = await sql`
        SELECT id FROM leave_applications
        WHERE school_id = ${schoolId} AND applicant_id = ${req.user.internal_id}
          AND id <> ${id} AND status IN ('pending', 'approved')
          AND daterange(start_date, end_date, '[]') && daterange(${details.start_date}::date, ${details.end_date}::date, '[]')
        LIMIT 1
      `;
      if (conflicts.length) return res.status(400).json({ error: 'You have overlapping leave applications' });
    }

    let sql_reason_te = sql`reason_te`;
    if (reason) {
      try {
        const te = await translateFields({ reason });
        if (te.reason) sql_reason_te = sql`${te.reason}`;
      } catch (e) {}
    }

    const [updated] = await sql`
      UPDATE leave_applications
      SET
        status = COALESCE(${status ?? null}, status),
        leave_type = COALESCE(${leave_type ?? null}, leave_type),
        start_date = COALESCE(${start_date ?? null}, start_date),
        end_date = COALESCE(${end_date ?? null}, end_date),
        half_day = ${details.half_day},
        half_day_date = ${details.half_day_date},
        half_day_period = ${details.half_day_period},
        reason = COALESCE(${reason ?? null}, reason),
        reason_te = ${sql_reason_te}
      WHERE id = ${id} AND school_id = ${schoolId}
      RETURNING *
    `;

    if (status === 'cancelled') {
      emitSchoolEvent(AUTOMATION_EVENTS.STAFF_LEAVE_CANCELLED, {
        schoolId: req.schoolId,
        leaveId: id,
      });
    }

    return sendSuccess(res, req.schoolId, { message: 'Leave updated', leave: { ...updated, total_days: leaveTotalDays(updated) } });
  }

  return res.status(403).json({ error: 'Access denied' });
}));

/**
 * DELETE /leaves/:id
 * LV2: ownership check scoped to school_id
 */
router.delete('/:id', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const schoolId = req.schoolId;

  // LV2: School-scoped ownership
  const [existing] = await sql`
    SELECT la.applicant_id, la.status
    FROM leave_applications la
    JOIN users u ON la.applicant_id = u.id
    WHERE la.id = ${id}
      AND la.school_id = ${schoolId}
      AND u.school_id = ${schoolId}
  `;
  if (!existing) return res.status(404).json({ error: 'Leave application not found' });

  const isAdmin = req.user?.roles.includes('admin');
  if (!isAdmin && existing.applicant_id !== req.user.internal_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  if (!isAdmin && existing.status !== 'pending') {
    return res.status(400).json({ error: 'Can only delete pending leaves' });
  }

  await handleStaffLeaveCancelled({ schoolId: req.schoolId, leaveId: id });
  await sql`DELETE FROM leave_applications WHERE id = ${id} AND school_id = ${schoolId}`;
  emitSchoolEvent(AUTOMATION_EVENTS.STAFF_LEAVE_CANCELLED, {
    schoolId: req.schoolId,
    leaveId: id,
  });
  return sendSuccess(res, req.schoolId, { message: 'Leave application deleted' });
}));

export default router;
