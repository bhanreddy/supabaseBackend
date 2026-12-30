import { z } from 'zod';
import { getFirstAfternoonPeriodNumber } from '../../services/teacherAvailabilityService.js';
import { resolveSchoolDay, resolveSchoolDays } from '../../services/workingDayResolver.js';
import { day, identifier } from './contracts.js';
import type { DateRange } from './contracts.js';
import type { Database, Target } from './repository.js';

const studentSchema = z.object({
  id: identifier,
  name: z.string(), admission_no: z.string(), admission_date: day.nullable(),
  class_name: z.string().nullable(), section_name: z.string().nullable(),
});

export async function lookupStudent(db: Database, schoolId: number, reference: string, today: string, byName = false) {
  const rows = await db.query(`
    SELECT s.id, COALESCE(NULLIF(btrim(p.display_name), ''), concat_ws(' ', p.first_name, p.last_name)) AS name,
      s.admission_no, s.admission_date::text, enrollment.class_name, enrollment.section_name
    FROM students s
    JOIN persons p ON p.id = s.person_id AND p.school_id = s.school_id AND p.deleted_at IS NULL
    LEFT JOIN LATERAL (
      SELECT c.name AS class_name, sec.name AS section_name
      FROM student_enrollments se
      JOIN class_sections cs ON cs.id = se.class_section_id AND cs.school_id = se.school_id
        AND cs.academic_year_id = se.academic_year_id AND cs.deleted_at IS NULL
      JOIN academic_years ay ON ay.id = cs.academic_year_id AND ay.school_id = cs.school_id AND ay.deleted_at IS NULL
        AND $3 BETWEEN ay.start_date AND ay.end_date
      JOIN classes c ON c.id = cs.class_id AND c.school_id = cs.school_id AND c.deleted_at IS NULL
      JOIN sections sec ON sec.id = cs.section_id AND sec.school_id = cs.school_id AND sec.deleted_at IS NULL
      WHERE se.student_id = s.id AND se.school_id = s.school_id AND se.status = 'active'
        AND se.deleted_at IS NULL AND se.start_date <= $3 AND (se.end_date IS NULL OR se.end_date >= $3)
      ORDER BY se.start_date DESC, se.id
      LIMIT 1
    ) enrollment ON true
    WHERE s.school_id = $1 AND s.deleted_at IS NULL AND (
      (NOT $4::boolean AND lower(s.admission_no) = $2)
      OR ($4::boolean AND lower(regexp_replace(btrim(COALESCE(NULLIF(btrim(p.display_name), ''),
        concat_ws(' ', p.first_name, p.last_name))), '[[:space:]]+', ' ', 'g')) = $2)
    )
    ORDER BY s.id
    LIMIT 2
  `, [schoolId, reference, today, byName]);
  return z.array(studentSchema).max(2).parse(rows);
}

const slotSchema = z.object({
  period: z.number().int().positive(), subject: z.string(), teacher: z.string().nullable(),
  starts_at: z.string(), ends_at: z.string(), room: z.string().nullable(),
});

export function queryTag(db: Database) {
  return (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((query, part, index) => query + (index === 0 ? '' : `$${index}`) + part, '');
    return db.query(text, values);
  };
}

function getSchoolSchedule(db: Database, schoolId: number, date: string) {
  return resolveSchoolDay(schoolId, date, queryTag(db));
}

export async function getTimetable(db: Database, schoolId: number, date: string, target: Target, limit: number) {
  const schedule = await getSchoolSchedule(db, schoolId, date);
  if (!schedule.timetableEnabled) return { slots: [], incomplete: false, reason: schedule.reason };

  const rows = await db.query(`
    WITH section AS (
      SELECT cs.id, cs.academic_year_id
      FROM class_sections cs
      JOIN academic_years ay ON ay.id = cs.academic_year_id AND ay.school_id = cs.school_id
        AND ay.deleted_at IS NULL AND $2 BETWEEN ay.start_date AND ay.end_date
      WHERE cs.school_id = $1 AND cs.class_id = $3 AND cs.section_id = $4 AND cs.deleted_at IS NULL
      ORDER BY ay.start_date DESC, cs.id LIMIT 1
    )
    SELECT ts.period_number AS period, sub.name AS subject, p.display_name AS teacher,
      ts.start_time::text AS starts_at, ts.end_time::text AS ends_at, ts.room_no AS room
    FROM timetable_slots ts
    JOIN section cs ON cs.id = ts.class_section_id AND cs.academic_year_id = ts.academic_year_id
    JOIN subjects sub ON sub.id = ts.subject_id AND sub.school_id = $1 AND sub.deleted_at IS NULL
    LEFT JOIN timetable_substitutions cover ON cover.timetable_slot_id = ts.id
      AND cover.school_id = $1 AND cover.academic_year_id = ts.academic_year_id
      AND cover.substitution_date = $2 AND cover.cancelled_at IS NULL
    LEFT JOIN staff teacher ON teacher.id = COALESCE(cover.substitute_teacher_id, ts.teacher_id)
      AND teacher.school_id = $1 AND teacher.deleted_at IS NULL
    LEFT JOIN persons p ON p.id = teacher.person_id AND p.school_id = $1 AND p.deleted_at IS NULL
    WHERE (ts.school_id = $1 OR ts.school_id IS NULL) AND ts.deleted_at IS NULL AND ts.day_of_week = $5
    ORDER BY ts.period_number, ts.id
    LIMIT $6
  `, [schoolId, date, target.class_id, target.section_id, schedule.timetableDay, limit + 1]);
  const slots = z.array(slotSchema).max(limit + 1).parse(rows);
  return { slots: slots.slice(0, limit), incomplete: slots.length > limit, reason: null };
}

const teacherRow = z.object({ teacher: z.string(), periods: z.coerce.number().int().positive() });
const teacherWorkload = z.object({
  teachers: z.array(teacherRow).max(50),
  teacher_count: z.coerce.number().int().nonnegative(),
  period_count: z.coerce.number().int().nonnegative(),
});

export async function getTeacherWorkload(db: Database, schoolId: number, range: DateRange, limit: number) {
  const schedules = await resolveSchoolDays(schoolId, range.from, range.to, queryTag(db));
  const days = schedules.filter(day => day.timetableEnabled).map(day => ({ date: day.date, weekday: day.timetableDay }));
  const coverage = { calendar_days: schedules.length, scheduled_days: days.length };
  if (!days.length) return { teachers: [], teacher_count: 0, period_count: 0, incomplete: false,
    reason: schedules.length === 1 ? schedules[0]!.reason : 'No timetable-enabled dates', ...coverage };

  const [row] = await db.query(`
    WITH days AS (SELECT * FROM jsonb_to_recordset($2::text::jsonb) AS d(date date, weekday text)), assigned AS (
      SELECT st.id, COALESCE(NULLIF(btrim(p.display_name), ''), concat_ws(' ', p.first_name, p.last_name)) AS teacher,
        count(*) AS periods
      FROM days d JOIN timetable_slots ts ON ts.day_of_week = d.weekday
      JOIN class_sections cs ON cs.id = ts.class_section_id AND cs.school_id = $1
        AND cs.academic_year_id = ts.academic_year_id AND cs.deleted_at IS NULL
      JOIN academic_years ay ON ay.id = cs.academic_year_id AND ay.school_id = cs.school_id
        AND ay.deleted_at IS NULL AND d.date BETWEEN ay.start_date AND ay.end_date
      JOIN subjects sub ON sub.id = ts.subject_id AND sub.school_id = $1 AND sub.deleted_at IS NULL
      LEFT JOIN timetable_substitutions cover ON cover.timetable_slot_id = ts.id
        AND cover.school_id = $1 AND cover.academic_year_id = ts.academic_year_id
        AND cover.substitution_date = d.date AND cover.cancelled_at IS NULL
      JOIN staff st ON st.id = COALESCE(cover.substitute_teacher_id, ts.teacher_id)
        AND st.school_id = $1 AND st.deleted_at IS NULL
      JOIN persons p ON p.id = st.person_id AND p.school_id = $1 AND p.deleted_at IS NULL
      WHERE (ts.school_id = $1 OR ts.school_id IS NULL) AND ts.deleted_at IS NULL
      GROUP BY st.id, p.id
    ),
    page AS (
      SELECT * FROM assigned ORDER BY periods DESC, teacher, id LIMIT $3
    )
    SELECT count(*) AS teacher_count, COALESCE(sum(periods), 0) AS period_count,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('teacher', teacher, 'periods', periods)
        ORDER BY periods DESC, teacher, id) FROM page), '[]'::jsonb) AS teachers
    FROM assigned
  `, [schoolId, JSON.stringify(days), limit]);
  const result = teacherWorkload.parse(row);
  return { ...result, incomplete: result.teachers.length < result.teacher_count, reason: null, ...coverage };
}

const staffLeaveRow = z.object({ name: z.string(), leave_type: z.string(), half_day: z.boolean() });
const staffLeaveResult = z.object({
  staff: z.array(staffLeaveRow).max(25),
  staff_count: z.coerce.number().int().nonnegative(),
});

export async function getStaffOnLeave(db: Database, schoolId: number, date: string, limit: number) {
  const [row] = await db.query(`
    WITH on_leave AS (
      SELECT la.id, COALESCE(NULLIF(btrim(p.display_name), ''), concat_ws(' ', p.first_name, p.last_name)) AS name,
             la.leave_type, la.half_day
      FROM leave_applications la
      JOIN users u ON u.id = la.applicant_id AND u.school_id = la.school_id AND u.deleted_at IS NULL
      JOIN persons p ON p.id = u.person_id AND p.school_id = la.school_id AND p.deleted_at IS NULL
      WHERE EXISTS (SELECT 1 FROM staff member WHERE member.school_id = u.school_id
        AND member.person_id = u.person_id AND member.deleted_at IS NULL)
        AND la.school_id = $1 AND la.status = 'approved' AND $2 BETWEEN la.start_date AND la.end_date
        AND la.deleted_at IS NULL
    ), page AS (
      SELECT * FROM on_leave ORDER BY name, id LIMIT $3
    )
    SELECT count(*) AS staff_count,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('name', name, 'leave_type', leave_type, 'half_day', half_day)
        ORDER BY name, id) FROM page), '[]'::jsonb) AS staff
    FROM on_leave
  `, [schoolId, date, limit]);
  const result = staffLeaveResult.parse(row);
  return { ...result, incomplete: result.staff.length < result.staff_count };
}

const stageRow = z.object({ stage: z.string(), count: z.coerce.number().int().nonnegative() });
const stageSummary = z.object({
  total_applications: z.coerce.number().int().nonnegative(),
  stages: z.array(stageRow).max(10),
});

export async function getAdmissionStages(db: Database, schoolId: number, limit: number) {
  const [row] = await db.query(`
    WITH grouped AS (
      SELECT COALESCE(status, 'UNKNOWN') AS stage, count(*) AS count
      FROM admission_applications
      WHERE school_id = $1 AND deleted_at IS NULL
      GROUP BY status
    ), page AS (
      SELECT * FROM grouped ORDER BY count DESC, stage LIMIT $2
    )
    SELECT COALESCE(sum(count), 0) AS total_applications,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('stage', stage, 'count', count)
        ORDER BY count DESC, stage) FROM page), '[]'::jsonb) AS stages
    FROM grouped
  `, [schoolId, limit]);
  return stageSummary.parse(row);
}

const routeCapacityRow = z.object({
  route_name: z.string(),
  bus_no: z.string().nullable(),
  capacity: z.coerce.number().int().positive().nullable(),
  assigned_students: z.coerce.number().int().nonnegative(),
  is_over_capacity: z.boolean().nullable(),
});
const routeCapacitySummary = z.object({
  route_count: z.coerce.number().int().nonnegative(),
  routes: z.array(routeCapacityRow).max(20),
});

export async function getRouteCapacity(db: Database, schoolId: number, today: string, limit: number, reference?: string) {
  const [row] = await db.query(`
    WITH route_data AS (
      SELECT tr.id, tr.name AS route_name, b.bus_no, b.capacity,
             st.assigned_students, st.assigned_students > b.capacity AS is_over_capacity
      FROM transport_routes tr
      LEFT JOIN buses b ON b.id = tr.bus_id AND b.school_id = tr.school_id AND b.is_active AND b.deleted_at IS NULL
      CROSS JOIN LATERAL (
        SELECT count(DISTINCT assignment.student_id) AS assigned_students
        FROM student_transport assignment
        JOIN students student ON student.id = assignment.student_id AND student.school_id = assignment.school_id AND student.deleted_at IS NULL
        JOIN academic_years ay ON ay.id = assignment.academic_year_id AND ay.school_id = assignment.school_id
          AND ay.deleted_at IS NULL AND $2::date BETWEEN ay.start_date AND ay.end_date
        WHERE assignment.route_id = tr.id AND assignment.school_id = tr.school_id AND assignment.is_active
      ) st
      WHERE tr.school_id = $1 AND tr.is_active AND tr.deleted_at IS NULL
        AND ($4::text IS NULL OR lower(btrim(tr.name)) = $4 OR lower(btrim(tr.code)) = $4 OR lower(btrim(tr.code)) = $5)
    ), page AS (
      SELECT * FROM route_data ORDER BY route_name, id LIMIT $3
    )
    SELECT count(*) AS route_count,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'route_name', route_name, 'bus_no', bus_no, 'capacity', capacity,
        'assigned_students', assigned_students, 'is_over_capacity', is_over_capacity
      ) ORDER BY route_name, id) FROM page), '[]'::jsonb) AS routes
    FROM route_data
  `, [schoolId, today, limit, reference ?? null, reference?.replace(/^route (\d+)$/, 'r-$1') ?? null]);
  const result = routeCapacitySummary.parse(row);
  return { ...result, incomplete: result.routes.length < result.route_count };
}

const approvalTypeRow = z.object({
  type: z.string(), count: z.coerce.number().int().nonnegative(),
  under_one_day: z.coerce.number().int().nonnegative(), one_to_six_days: z.coerce.number().int().nonnegative(),
  seven_days_or_more: z.coerce.number().int().nonnegative(), unknown_age: z.coerce.number().int().nonnegative(),
});
const approvalsBreakdownSummary = z.object({
  pending_count: z.coerce.number().int().nonnegative(),
  types: z.array(approvalTypeRow).max(10),
});

export async function getApprovalsBreakdown(db: Database, schoolId: number, allowedTypes: string[], limit: number) {
  const [row] = await db.query(`
    WITH grouped AS (
      SELECT type, count(*) AS count,
        count(*) FILTER (WHERE created_at <= now() AND created_at > now() - interval '24 hours') AS under_one_day,
        count(*) FILTER (WHERE created_at <= now() - interval '24 hours'
          AND created_at > now() - interval '168 hours') AS one_to_six_days,
        count(*) FILTER (WHERE created_at <= now() - interval '168 hours') AS seven_days_or_more,
        count(*) FILTER (WHERE created_at IS NULL OR created_at > now()) AS unknown_age
      FROM approval_requests
      WHERE school_id = $1 AND status = 'PENDING' AND type = ANY($2::text[])
      GROUP BY type
    ), page AS (
      SELECT * FROM grouped ORDER BY count DESC, type LIMIT $3
    )
    SELECT COALESCE(sum(count), 0) AS pending_count,
      COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY count DESC, type) FROM page), '[]'::jsonb) AS types
    FROM grouped
  `, [schoolId, allowedTypes, limit]);
  return approvalsBreakdownSummary.parse(row);
}


const uncoveredCount = z.coerce.number().int().nonnegative();
const uncoveredResult = z.object({
  scheduled_count: uncoveredCount, uncovered_count: uncoveredCount, uncertain_count: uncoveredCount,
  slots: z.array(z.object({ class_name: z.string(), section_name: z.string(), subject: z.string(),
    period: z.number().int().positive(), starts_at: z.string(), ends_at: z.string(),
    coverage: z.enum(['uncovered', 'half_day_unknown']) })).max(24),
});

export async function getUncoveredPeriods(db: Database, schoolId: number, date: string, limit: number) {
  const schedule = await getSchoolSchedule(db, schoolId, date);
  if (!schedule.timetableEnabled) return {
    scheduled_count: 0, uncovered_count: 0, uncertain_count: 0, slots: [], incomplete: false, reason: schedule.reason,
  };
  const afternoon = await getFirstAfternoonPeriodNumber(queryTag(db), schoolId);
  const [row] = await db.query(`
    WITH on_leave AS (
      SELECT member.id, bool_or(NOT la.half_day) AS full_day
      FROM leave_applications la
      JOIN users u ON u.id = la.applicant_id AND u.school_id = la.school_id AND u.deleted_at IS NULL
      JOIN staff member ON member.person_id = u.person_id AND member.school_id = u.school_id AND member.deleted_at IS NULL
      WHERE la.school_id = $1 AND la.status = 'approved' AND la.deleted_at IS NULL AND $2::date BETWEEN la.start_date AND la.end_date
      GROUP BY member.id
    ), affected AS (
      SELECT ts.id, c.name AS class_name, sec.name AS section_name, sub.name AS subject,
        ts.period_number AS period, ts.start_time::text AS starts_at, ts.end_time::text AS ends_at,
        CASE WHEN COALESCE(leaves.full_day, false) OR a.status = 'absent'
                  OR (a.status = 'half_day' AND ts.period_number >= $4) THEN 'uncovered'
             WHEN leaves.id IS NOT NULL THEN 'half_day_unknown' END AS coverage,
        EXISTS (
          SELECT 1 FROM timetable_substitutions cover
          JOIN staff substitute ON substitute.id = cover.substitute_teacher_id AND substitute.school_id = cover.school_id
            AND substitute.deleted_at IS NULL
          WHERE cover.school_id = $1 AND cover.timetable_slot_id = ts.id AND cover.academic_year_id = ts.academic_year_id
            AND cover.substitution_date = $2 AND cover.cancelled_at IS NULL AND substitute.id <> teacher.id
            AND cover.absent_teacher_id = teacher.id AND cover.period_number = ts.period_number
        ) AS has_cover
      FROM timetable_slots ts
      JOIN class_sections cs ON cs.id = ts.class_section_id AND cs.school_id = $1
        AND cs.academic_year_id = ts.academic_year_id AND cs.deleted_at IS NULL
      JOIN academic_years ay ON ay.id = cs.academic_year_id AND ay.school_id = cs.school_id
        AND ay.deleted_at IS NULL AND $2::date BETWEEN ay.start_date AND ay.end_date
      JOIN classes c ON c.id = cs.class_id AND c.school_id = cs.school_id AND c.deleted_at IS NULL
      JOIN sections sec ON sec.id = cs.section_id AND sec.school_id = cs.school_id AND sec.deleted_at IS NULL
      JOIN subjects sub ON sub.id = ts.subject_id AND sub.school_id = cs.school_id AND sub.deleted_at IS NULL
      JOIN staff teacher ON teacher.id = ts.teacher_id AND teacher.school_id = cs.school_id AND teacher.deleted_at IS NULL
      LEFT JOIN on_leave leaves ON leaves.id = teacher.id
      LEFT JOIN staff_attendance a ON a.staff_id = teacher.id AND a.school_id = teacher.school_id
        AND a.attendance_date = $2 AND a.deleted_at IS NULL
      WHERE (ts.school_id = $1 OR ts.school_id IS NULL) AND ts.deleted_at IS NULL AND ts.day_of_week = $3
        AND NOT EXISTS (SELECT 1 FROM periods p WHERE p.school_id = $1 AND p.sort_order = ts.period_number AND p.is_break)
    ), page AS (
      SELECT * FROM affected WHERE coverage IS NOT NULL AND NOT has_cover
      ORDER BY coverage DESC, period, class_name, section_name, id LIMIT $5
    )
    SELECT count(*) AS scheduled_count, count(*) FILTER (WHERE coverage = 'uncovered' AND NOT has_cover) AS uncovered_count,
      count(*) FILTER (WHERE coverage = 'half_day_unknown' AND NOT has_cover) AS uncertain_count,
      COALESCE((SELECT jsonb_agg(to_jsonb(page) - 'id' - 'has_cover' ORDER BY coverage DESC, period, class_name, section_name, id) FROM page), '[]'::jsonb) AS slots
    FROM affected
  `, [schoolId, date, schedule.timetableDay, afternoon, limit]);
  const result = uncoveredResult.parse(row);
  return { ...result, incomplete: result.slots.length < result.uncovered_count + result.uncertain_count, reason: null };
}
