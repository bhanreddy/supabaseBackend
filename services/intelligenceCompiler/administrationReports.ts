import { z } from 'zod';
import { studentFeeBalanceExpression } from '../../services/feeLedgerRules.js';
import { allowedApprovalTypes } from '../../services/approvalAccess.js';
import { getApprovalsBreakdown } from './schoolRecords.js';
import type { Actor, Database } from './repository.js';

const count = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const money = z.string().regex(/^\d+\.\d{2}$/);
type Access = { roles: string[]; permissions: string[] };

// Aggregate all outstanding school installments; deliberately excludes transport and legacy arrears.
// A lateral enrollment lookup prevents duplicate balances when enrollment records overlap.
export async function classDefaulters(db: Database, schoolId: number, today: string) {
  const [row] = await db.query(`
    WITH balances AS (
      SELECT s.id, COALESCE(enrollment.class_name, 'Unassigned') AS class_name,
        sum(${studentFeeBalanceExpression}) AS amount
      FROM student_fees sf
      JOIN students s ON s.id = sf.student_id AND s.school_id = sf.school_id AND s.deleted_at IS NULL
      JOIN fee_structures fs ON fs.id = sf.fee_structure_id AND fs.school_id = sf.school_id AND fs.deleted_at IS NULL
      JOIN schools sc ON sc.id = sf.school_id
      LEFT JOIN LATERAL (
        SELECT c.name AS class_name FROM student_enrollments se
        JOIN class_sections cs ON cs.id = se.class_section_id AND cs.school_id = se.school_id
          AND cs.academic_year_id = se.academic_year_id AND cs.deleted_at IS NULL
        JOIN classes c ON c.id = cs.class_id AND c.school_id = cs.school_id AND c.deleted_at IS NULL
        JOIN academic_years ay ON ay.id = se.academic_year_id AND ay.school_id = se.school_id
          AND ay.deleted_at IS NULL AND $2::date BETWEEN ay.start_date AND ay.end_date
        WHERE se.student_id = s.id AND se.school_id = s.school_id AND se.deleted_at IS NULL
          AND se.status = 'active' AND se.start_date <= $2::date AND (se.end_date IS NULL OR se.end_date >= $2::date)
        ORDER BY se.start_date DESC, se.id LIMIT 1
      ) enrollment ON true
      WHERE sf.school_id = $1 AND sf.deleted_at IS NULL AND sf.status IN ('pending', 'partial', 'overdue')
        AND (fs.section_id IS NOT NULL) = COALESCE(sc.fee_mode = 'per_section', false)
      GROUP BY s.id, enrollment.class_name HAVING sum(${studentFeeBalanceExpression}) > 0
    ), grouped AS (
      SELECT class_name, count(*) AS defaulters_count, sum(amount) AS amount FROM balances GROUP BY class_name
    ), page AS (SELECT * FROM grouped ORDER BY amount DESC, class_name LIMIT 20)
    SELECT count(*) AS defaulters_count, COALESCE(sum(amount), 0)::numeric(30,2)::text AS total_outstanding,
      (SELECT count(*) FROM grouped) AS class_count,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('class_name', class_name, 'defaulters_count', defaulters_count,
        'outstanding_amount', amount::numeric(30,2)::text) ORDER BY amount DESC, class_name) FROM page), '[]'::jsonb) AS classes
    FROM balances`, [schoolId, today]);
  const result = z.object({ defaulters_count: count, total_outstanding: money, class_count: count,
    classes: z.array(z.object({ class_name: z.string(), defaulters_count: count, outstanding_amount: money })).max(20) }).parse(row);
  return { ...result, incomplete: result.class_count > result.classes.length };
}

export async function enquiriesSummary(db: Database, schoolId: number) {
  const [row] = await db.query(`WITH grouped AS (
    SELECT status AS stage, count(*) AS count FROM admission_enquiries WHERE school_id = $1 GROUP BY status
  ) SELECT COALESCE(sum(count),0) AS total_enquiries,
    COALESCE(sum(count) FILTER (WHERE stage = 'NEW'),0) AS new_enquiries,
    COALESCE(sum(count) FILTER (WHERE stage = 'CONVERTED_TO_APPLICATION'),0) AS converted_enquiries,
    COALESCE(jsonb_agg(jsonb_build_object('stage',stage,'count',count) ORDER BY stage), '[]'::jsonb) AS stages FROM grouped`, [schoolId]);
  return z.object({ total_enquiries: count, new_enquiries: count, converted_enquiries: count,
    stages: z.array(z.object({ stage: z.string(), count })).max(10) }).parse(row);
}

export async function pendingStaffLeave(db: Database, actor: Actor, access: Access) {
  const all = access.roles.includes('admin') || access.permissions.includes('leaves.approve');
  const [row] = await db.query(`WITH pending AS (
    SELECT la.id, p.display_name AS applicant_name, la.leave_type, la.start_date, la.end_date, la.half_day
    FROM leave_applications la
    JOIN users u ON u.id = la.applicant_id AND u.school_id = la.school_id AND u.deleted_at IS NULL
    JOIN persons p ON p.id = u.person_id AND p.school_id = u.school_id AND p.deleted_at IS NULL
    WHERE la.school_id = $1 AND la.status = 'pending' AND ($2::boolean OR la.applicant_id = $3::uuid)
      AND EXISTS (SELECT 1 FROM staff s WHERE s.person_id = u.person_id AND s.school_id = u.school_id AND s.deleted_at IS NULL)
  ), page AS (SELECT * FROM pending ORDER BY start_date, id LIMIT 25)
  SELECT count(*) AS pending_count, COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'applicant_name', COALESCE(applicant_name, 'Staff'), 'leave_type', leave_type, 'start_date', start_date,
    'end_date', end_date, 'half_day', half_day, 'reason', '') ORDER BY start_date, id) FROM page), '[]'::jsonb) AS leaves FROM pending`,
  [actor.schoolId, all, actor.userId]);
  const result = z.object({ pending_count: count, leaves: z.array(z.object({ applicant_name: z.string(), leave_type: z.string(),
    start_date: z.iso.date(), end_date: z.iso.date(), half_day: z.boolean(), reason: z.string() })).max(25) }).parse(row);
  return { ...result, incomplete: result.pending_count > result.leaves.length, scope: all ? 'school' : 'own' };
}

export async function pendingComplaints(db: Database, actor: Actor, access: Access) {
  // Match complaintsRoutes: only admin can see school-wide tickets; principals see their own.
  const all = access.roles.includes('admin');
  const [row] = await db.query(`WITH pending AS (
    SELECT c.id, c.ticket_no, c.title, c.category, c.priority, c.status, c.created_at::text,
      COALESCE(p.display_name, 'Staff') AS raised_by_name
    FROM complaints c JOIN users u ON u.id = c.raised_by AND u.school_id = c.school_id AND u.deleted_at IS NULL
    JOIN persons p ON p.id = u.person_id AND p.school_id = u.school_id AND p.deleted_at IS NULL
    WHERE c.school_id = $1 AND c.deleted_at IS NULL AND c.status IN ('open','in_progress')
      AND ($2::boolean OR c.raised_by = $3::uuid)
  ), page AS (SELECT * FROM pending ORDER BY created_at, id LIMIT 25)
  SELECT count(*) AS total_pending, count(*) FILTER (WHERE status = 'open') AS open_count,
    count(*) FILTER (WHERE status = 'in_progress') AS in_progress_count,
    COALESCE((SELECT jsonb_agg(to_jsonb(page) - 'id' ORDER BY created_at, id) FROM page), '[]'::jsonb) AS complaints FROM pending`,
  [actor.schoolId, all, actor.userId]);
  const result = z.object({ total_pending: count, open_count: count, in_progress_count: count,
    complaints: z.array(z.object({ ticket_no: z.string().nullable(), title: z.string(), category: z.string().nullable(),
      priority: z.string(), status: z.string(), created_at: z.string(), raised_by_name: z.string() })).max(25) }).parse(row);
  return { ...result, incomplete: result.total_pending > result.complaints.length, scope: all ? 'school' : 'own' };
}

export async function attentionItems(db: Database, actor: Actor, access: Access) {
  // Fail the entire request if a component fails; never silently present partial counts as totals.
  const leaves = await pendingStaffLeave(db, actor, access);
  const complaints = await pendingComplaints(db, actor, access);
  const approvals = await getApprovalsBreakdown(db, actor.schoolId, allowedApprovalTypes(access), 10);
  return { pending_leaves_count: leaves.pending_count, open_complaints_count: complaints.total_pending,
    pending_approvals_count: approvals.pending_count, pending_leaves: leaves.leaves.slice(0,5),
    urgent_complaints: complaints.complaints.slice(0,5), pending_approvals: approvals.types.slice(0,5),
    incomplete: leaves.pending_count > 5 || complaints.total_pending > 5 || approvals.types.length > 5,
    scope: complaints.scope === 'school' ? 'school' : 'School leaves and permitted approvals; own complaints only' };
}
