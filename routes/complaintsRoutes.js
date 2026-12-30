import express from 'express';
import sql from '../db.js';
import { requirePermission, requireAuth } from '../middleware/auth.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { translateFields } from '../services/geminiTranslator.js';
import { resolveStudentId } from '../utils/studentPortal.js';
import { ACTIVE_STUDENT_STATUS_ID } from '../utils/activeStudentFilter.js';

const router = express.Router();

async function assertCanRaiseComplaintForStudent(req, raised_for_student_id) {
  const isAdmin = req.user?.roles.includes('admin');
  const isLibrarian = req.user?.roles.includes('librarian');
  if (isAdmin || isLibrarian) {
    const [student] = await sql`
      SELECT id FROM students WHERE id = ${raised_for_student_id}
        AND school_id = ${req.schoolId} AND deleted_at IS NULL
        ${!isAdmin ? sql`AND status_id = ${ACTIVE_STUDENT_STATUS_ID}` : sql``}
    `;
    return student ? null : { status: 400, error: 'Student is not available in this school' };
  }

  const [enrollment] = await sql`
    SELECT se.class_section_id, cs.class_teacher_id
    FROM student_enrollments se
    JOIN students s ON s.id = se.student_id
      AND s.school_id = ${req.schoolId}
      AND s.deleted_at IS NULL
      AND s.status_id = ${ACTIVE_STUDENT_STATUS_ID}
    JOIN class_sections cs ON se.class_section_id = cs.id AND cs.school_id = ${req.schoolId}
    WHERE se.student_id = ${raised_for_student_id}
      AND se.school_id = ${req.schoolId}
      AND se.status = 'active'
      AND se.deleted_at IS NULL
    LIMIT 1
  `;

  if (!enrollment) {
    return { status: 400, error: 'Student is not enrolled in any active class' };
  }

  const [staff] = await sql`
    SELECT id FROM staff
    WHERE person_id = ${req.user.person_id} AND school_id = ${req.schoolId}
      AND deleted_at IS NULL
    LIMIT 1
  `;

  if (!staff) {
    return { status: 403, error: 'Only assigned teachers can raise complaints for this student' };
  }

  // Homeroom class teacher can always raise complaints for their students.
  if (enrollment.class_teacher_id === staff.id) {
    return null;
  }

  // Match GET /teachers/me/classes: subject teachers assigned via timetable_slots
  // OR class_subjects can also raise complaints for students in those classes.
  // class_section_id is already school-scoped via the enrollment query above.
  const [teaches] = await sql`
    SELECT (
      EXISTS (
        SELECT 1
        FROM timetable_slots ts
        WHERE ts.class_section_id = ${enrollment.class_section_id}
          AND ts.teacher_id = ${staff.id}
          AND ts.deleted_at IS NULL
      )
      OR EXISTS (
        SELECT 1
        FROM class_subjects csub
        WHERE csub.class_section_id = ${enrollment.class_section_id}
          AND csub.teacher_id = ${staff.id}
          AND csub.school_id = ${req.schoolId}
          AND csub.deleted_at IS NULL
      )
    ) AS ok
  `;

  if (!teaches?.ok) {
    return {
      status: 403,
      error: 'Only the Class Teacher or a teacher assigned to this class can raise complaints for this student',
    };
  }

  return null;
}

function queueComplaintCreatedNotification(schoolId, raised_for_student_id, title) {
  (async () => {
    try {
      const { sendNotificationToUsers } = await import('../services/notificationService.js');

      const recipients = await sql`
        SELECT u.id as user_id
        FROM users u
        JOIN parents p ON u.person_id = p.person_id AND p.school_id = ${schoolId}
        JOIN student_parents sp ON p.id = sp.parent_id AND sp.school_id = ${schoolId}
        WHERE sp.student_id = ${raised_for_student_id}
          AND u.school_id = ${schoolId}
          AND u.account_status = 'active'
        UNION
        SELECT u.id as user_id
        FROM users u
        JOIN students s ON u.person_id = s.person_id
        WHERE s.id = ${raised_for_student_id}
          AND s.school_id = ${schoolId}
          AND u.school_id = ${schoolId}
          AND u.account_status = 'active'
      `;

      if (recipients.length > 0) {
        const userIds = recipients.map((r) => r.user_id);
        await sendNotificationToUsers(userIds, 'COMPLAINT_CREATED', { message: title });
      }
    } catch {
      // notification failure must not block complaint creation
    }
  })();
}

async function insertComplaint(req, {
  title, description, category, priority, raised_for_student_id, title_te, description_te,
}) {
  const [complaint] = await sql`
    INSERT INTO complaints (school_id, title, title_te, description, description_te, category, priority, raised_by, raised_for_student_id)
    VALUES (${req.schoolId}, ${title}, ${title_te}, ${description}, ${description_te}, ${category || 'other'}, ${priority || 'medium'},
            ${req.user.internal_id}, ${raised_for_student_id})
    RETURNING *
  `;
  queueComplaintCreatedNotification(req.schoolId, raised_for_student_id, title);
  return complaint;
}

async function complaintAuthorName() {
  const [directory] = await sql`
    SELECT to_regclass('public.internal_users') IS NOT NULL AS installed
  `;
  const authorName = directory.installed ? sql`
    COALESCE(raiser.display_name, CASE WHEN EXISTS (
      SELECT 1 FROM public.internal_users WHERE id = c.raised_by
    ) THEN 'NexSyrus Support' END)
  ` : sql`raiser.display_name`;
  return { authorName };
}

/**
 * GET /complaints
 * List complaints (own complaints for regular users, all for admin)
 */
router.get('/', requirePermission('complaints.view'), asyncHandler(async (req, res) => {
  const { status, category, page = 1, limit = 20 } = req.query;
  const offset = (page - 1) * limit;

  const isAdmin = req.user?.roles.includes('admin');

  const { authorName } = await complaintAuthorName();
  let complaints;
  if (isAdmin) {
    complaints = await sql`
      SELECT 
        c.id, c.ticket_no, c.title, c.title_te, c.description, c.description_te, c.category, c.priority, c.status,
        c.resolution, c.resolution_te,
        c.created_at, c.resolved_at, s.id as raised_for_student_id,
        ${authorName} as raised_by_name,
        assignee.display_name as assigned_to_name,
        sp.display_name as student_name,
        s.admission_no as student_admission_no,
        sp.photo_url as student_photo_url
      FROM complaints c
      LEFT JOIN users u ON c.raised_by = u.id AND u.school_id = c.school_id
      LEFT JOIN persons raiser ON u.person_id = raiser.id AND raiser.school_id = c.school_id
      LEFT JOIN users au ON c.assigned_to = au.id AND au.school_id = c.school_id
      LEFT JOIN persons assignee ON au.person_id = assignee.id AND assignee.school_id = c.school_id
      LEFT JOIN students s ON c.raised_for_student_id = s.id AND s.school_id = c.school_id
      LEFT JOIN persons sp ON s.person_id = sp.id AND sp.school_id = c.school_id
      WHERE c.school_id = ${req.schoolId} AND c.deleted_at IS NULL
        ${status ? sql`AND c.status = ${status}` : sql``}
        ${category ? sql`AND c.category = ${category}` : sql``}
      ORDER BY c.created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
  } else {
    const studentId = await resolveStudentId(req);

    complaints = await sql`
      SELECT 
        c.id, c.ticket_no, c.title, c.title_te, c.description, c.description_te, c.category, c.priority, c.status,
        c.resolution, c.resolution_te,
        c.created_at, c.resolved_at, s.id as raised_for_student_id,
        ${authorName} as raised_by_name,
        sp.display_name as student_name,
        s.admission_no as student_admission_no,
        sp.photo_url as student_photo_url
      FROM complaints c
      LEFT JOIN users u ON c.raised_by = u.id AND u.school_id = c.school_id
      LEFT JOIN persons raiser ON u.person_id = raiser.id AND raiser.school_id = c.school_id
      LEFT JOIN students s ON c.raised_for_student_id = s.id AND s.school_id = c.school_id
      LEFT JOIN persons sp ON s.person_id = sp.id AND sp.school_id = c.school_id
      WHERE c.school_id = ${req.schoolId} AND c.deleted_at IS NULL
        AND (c.raised_by = ${req.user.internal_id} ${studentId ? sql`OR c.raised_for_student_id = ${studentId}` : sql``})
        ${status ? sql`AND c.status = ${status}` : sql``}
      ORDER BY c.created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
  }

  return sendSuccess(res, req.schoolId, complaints);
}));

/**
 * GET /complaints/:id
 * Get complaint details
 */
router.get('/:id', requirePermission('complaints.view'), asyncHandler(async (req, res) => {
  const { id } = req.params;

  const { authorName } = await complaintAuthorName();
  const [complaint] = await sql`
    SELECT
      c.id, c.school_id, c.ticket_no, c.title, c.title_te, c.description, c.description_te,
      c.category, c.priority, c.status, c.resolution, c.resolution_te,
      c.created_at, c.updated_at, c.resolved_at, c.deleted_at,
      u.id as raised_by, au.id as assigned_to, ru.id as resolved_by, s.id as raised_for_student_id,
      ${authorName} as raised_by_name,
      assignee.display_name as assigned_to_name,
      resolver.display_name as resolved_by_name,
      s.admission_no as student_admission_no,
      sp.display_name as student_name,
      sp.photo_url as student_photo_url
    FROM complaints c
    LEFT JOIN users u ON c.raised_by = u.id AND u.school_id = c.school_id
    LEFT JOIN persons raiser ON u.person_id = raiser.id AND raiser.school_id = c.school_id
    LEFT JOIN users au ON c.assigned_to = au.id AND au.school_id = c.school_id
    LEFT JOIN persons assignee ON au.person_id = assignee.id AND assignee.school_id = c.school_id
    LEFT JOIN users ru ON c.resolved_by = ru.id AND ru.school_id = c.school_id
    LEFT JOIN persons resolver ON ru.person_id = resolver.id AND resolver.school_id = c.school_id
    LEFT JOIN students s ON c.raised_for_student_id = s.id AND s.school_id = c.school_id
    LEFT JOIN persons sp ON s.person_id = sp.id AND sp.school_id = c.school_id
    WHERE c.id = ${id} AND c.school_id = ${req.schoolId} AND c.deleted_at IS NULL
  `;

  if (!complaint) {
    return res.status(404).json({ error: 'Complaint not found' });
  }

  // Check access
  const isAdmin = req.user?.roles.includes('admin');
  if (!isAdmin && complaint.raised_by !== req.user.internal_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  return sendSuccess(res, req.schoolId, complaint);
}));

/**
 * POST /complaints/bulk
 * File the same complaint for multiple students (class teacher / assigned teacher bulk action).
 */
router.post('/bulk', requirePermission('complaints.create'), asyncHandler(async (req, res) => {
  const { title, description, category, priority, raised_for_student_ids } = req.body;

  if (!title || !description || !Array.isArray(raised_for_student_ids) || raised_for_student_ids.length === 0) {
    return res.status(400).json({ error: 'Title, description, and raised_for_student_ids array are required' });
  }

  const uniqueIds = [...new Set(raised_for_student_ids.filter(Boolean))];
  if (uniqueIds.length === 0) {
    return res.status(400).json({ error: 'At least one student ID is required' });
  }
  if (uniqueIds.length > 60) {
    return res.status(400).json({ error: 'Cannot file more than 60 complaints at once' });
  }

  for (const studentId of uniqueIds) {
    const authError = await assertCanRaiseComplaintForStudent(req, studentId);
    if (authError) {
      return res.status(authError.status).json({ error: authError.error, student_id: studentId });
    }
  }

  let title_te = null;
  let description_te = null;
  try {
    const te = await translateFields({ title, description });
    title_te = te.title || null;
    description_te = te.description || null;
  } catch {
    // proceed without translation
  }

  const complaints = [];
  for (const studentId of uniqueIds) {
    const complaint = await insertComplaint(req, {
      title,
      description,
      category,
      priority,
      raised_for_student_id: studentId,
      title_te,
      description_te,
    });
    complaints.push(complaint);
  }

  return sendSuccess(res, req.schoolId, {
    message: `Complaint submitted for ${complaints.length} student(s)`,
    count: complaints.length,
    complaints,
  }, 201);
}));

/**
 * POST /complaints
 * Create a new complaint
 */
router.post('/', requirePermission('complaints.create'), asyncHandler(async (req, res) => {
  const { title, description, category, priority, raised_for_student_id } = req.body;

  if (!title || !description || !raised_for_student_id) {
    return res.status(400).json({ error: 'Title, description, and student ID are required' });
  }

  const authError = await assertCanRaiseComplaintForStudent(req, raised_for_student_id);
  if (authError) {
    return res.status(authError.status).json({ error: authError.error });
  }

  let title_te = null;
  let description_te = null;
  try {
    const te = await translateFields({ title, description });
    title_te = te.title || null;
    description_te = te.description || null;
  } catch {
    // proceed without translation
  }

  const complaint = await insertComplaint(req, {
    title,
    description,
    category,
    priority,
    raised_for_student_id,
    title_te,
    description_te,
  });

  return sendSuccess(res, req.schoolId, { message: 'Complaint submitted', complaint }, 201);
}));

/**
 * PUT /complaints/:id
 * Update complaint (status, assignment, resolution)
 */
// C1 FIX: Add requireAuth middleware — this route had no auth at all
router.put('/:id', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status, priority, assigned_to, resolution } = req.body;

  // C2 FIX: Add school_id filter to complaint ownership check
  const [existing] = await sql`SELECT raised_by, status FROM complaints WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL`;
  if (!existing) {
    return res.status(404).json({ error: 'Complaint not found' });
  }

  const isAdmin = req.user?.roles.includes('admin');
  const isOwner = existing.raised_by === req.user.internal_id;

  if (!isAdmin && !isOwner) {
    return res.status(403).json({ error: 'Access denied' });
  }

  // Only admin can change status to resolved/closed or assign
  if (!isAdmin && (status === 'resolved' || status === 'closed' || assigned_to)) {
    return res.status(403).json({ error: 'Only admin can resolve or assign complaints' });
  }

  if (assigned_to !== undefined && assigned_to !== null) {
    if (typeof assigned_to !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(assigned_to)) {
      return res.status(400).json({ error: 'Invalid assignee' });
    }
    const [assignee] = await sql`
      SELECT id FROM users
      WHERE id = ${assigned_to} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    `;
    if (!assignee) return res.status(400).json({ error: 'Assignee must belong to this school' });
  }

  let resolved_by = null;
  let resolved_at = null;
  if (status === 'resolved' || status === 'closed') {
    resolved_by = req.user.internal_id;
    resolved_at = sql`NOW()`;
  }

  // Translate resolution if provided
  let sql_resolution_te = sql`resolution_te`;
  if (resolution) {
    try {
      const te = await translateFields({ resolution });
      if (te.resolution) sql_resolution_te = sql`${te.resolution}`;
    } catch (e) {

    }
  }

  const [updated] = await sql`
    UPDATE complaints
    SET 
      status = COALESCE(${status ?? null}, status),
      priority = COALESCE(${priority ?? null}, priority),
      assigned_to = COALESCE(${assigned_to ?? null}, assigned_to),
      resolution = COALESCE(${resolution ?? null}, resolution),
      resolution_te = ${sql_resolution_te},
      resolved_by = COALESCE(${resolved_by ?? null}, resolved_by),
      resolved_at = ${status === 'resolved' || status === 'closed' ? sql`NOW()` : sql`resolved_at`}
    WHERE id = ${id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    RETURNING *
  `;

  if (!updated) return res.status(404).json({ error: 'Complaint not found' });

  // Send COMPLAINT_RESPONSE notification to student + parents when resolved/closed
  if (status === 'resolved' || status === 'closed') {
    (async () => {
      try {
        const { sendNotificationToUsers } = await import('../services/notificationService.js');

        const recipients = await sql`
          SELECT u.id as user_id FROM users u
          JOIN students s ON u.person_id = s.person_id
          WHERE s.id = ${updated.raised_for_student_id}
            AND s.school_id = ${req.schoolId}
            AND u.school_id = ${req.schoolId}
            AND u.account_status = 'active'
          UNION
          SELECT u.id as user_id FROM users u
          JOIN parents p ON u.person_id = p.person_id AND p.school_id = ${req.schoolId}
          JOIN student_parents sp ON p.id = sp.parent_id AND sp.school_id = ${req.schoolId}
          WHERE sp.student_id = ${updated.raised_for_student_id}
            AND u.school_id = ${req.schoolId}
            AND u.account_status = 'active'
        `;

        if (recipients.length > 0) {
          await sendNotificationToUsers(
            recipients.map((r) => r.user_id),
            'COMPLAINT_RESPONSE',
            { message: `Complaint "${updated.title}" has been ${status}.` }
          );
        }
      } catch (err) {

      }
    })();
  }

  return sendSuccess(res, req.schoolId, { message: 'Complaint updated', complaint: updated });
}));

/**
 * DELETE /complaints/:id
 * Delete complaint (owner or admin only)
 */
// DELETE endpoint removed as per audit requirements
// router.delete('/:id', ...)

export default router;