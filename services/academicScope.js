import { calendarTimezone } from './calendarTime.js';
import { formatInTimeZone } from 'date-fns-tz';

export const denied = () => Object.assign(new Error('No authorised academic assignment for this selection.'),
  { statusCode: 403, code: 'ACADEMIC_SCOPE_DENIED' });

export async function schoolDate(db, schoolId, instant = new Date()) {
  return formatInTimeZone(instant, await calendarTimezone(db, schoolId), 'yyyy-MM-dd');
}

// Resolve the staff identity from the authenticated account, never a client-provided staff ID.
export async function academicScope(db, schoolId, user, { management = false, instant } = {}) {
  const roles = user?.roles || [];
  if (Number(schoolId) !== 1 || Number(user?.schoolId) !== Number(schoolId) ||
      roles.some(r => ['parent', 'student'].includes(r))) throw denied();
  const manager = roles.some(r => ['admin','principal'].includes(r));
  const all = management && manager;
  if (!manager && !roles.some(r => ['teacher','staff'].includes(r))) throw denied();
  const [staff] = await db`SELECT s.id, s.staff_code, p.display_name, p.first_name, p.last_name
    FROM staff s JOIN persons p ON p.id=s.person_id
    WHERE s.school_id=${schoolId} AND s.deleted_at IS NULL AND s.person_id=${user.person_id || null}`;
  if (!staff && !all) throw denied();
  const today = await schoolDate(db, schoolId, instant);
  const [year] = await db`SELECT id, code, COALESCE(to_jsonb(y)->>'name',code) AS name, start_date, end_date FROM academic_years y
    WHERE school_id=${schoolId} AND deleted_at IS NULL AND ${today}::date BETWEEN start_date AND end_date
      AND COALESCE(to_jsonb(y)->>'status','ACTIVE')='ACTIVE'
    ORDER BY start_date DESC, id LIMIT 1`;
  if (!year) throw Object.assign(new Error('No current academic year'), { statusCode: 404, code: 'ACADEMIC_YEAR_NOT_FOUND' });
  const rows = await db`
    WITH assigned AS (
      SELECT class_section_id, subject_id FROM class_subjects
        WHERE school_id=${schoolId} AND deleted_at IS NULL AND (${all} OR teacher_id=${staff?.id || null})
      UNION
      SELECT class_section_id, subject_id FROM timetable_slots
        WHERE school_id=${schoolId} AND deleted_at IS NULL AND academic_year_id=${year.id}
          AND (${all} OR teacher_id=${staff?.id || null})
    )
    SELECT cs.id AS class_section_id, cs.class_id, cs.section_id, a.subject_id,
      cl.name AS class_name, cl.code AS class_code, sec.name AS section_name,
      s.name AS subject_name, s.code AS subject_code
    FROM assigned a JOIN class_sections cs ON cs.id=a.class_section_id
    JOIN classes cl ON cl.id=cs.class_id AND cl.school_id=cs.school_id AND cl.deleted_at IS NULL
    JOIN sections sec ON sec.id=cs.section_id AND sec.school_id=cs.school_id AND sec.deleted_at IS NULL
    JOIN subjects s ON s.id=a.subject_id AND s.school_id=cs.school_id AND s.deleted_at IS NULL
    WHERE cs.school_id=${schoolId} AND cs.academic_year_id=${year.id} AND cs.deleted_at IS NULL
    ORDER BY cl.name, sec.name, s.name, cs.id, s.id`;
  return { rows, year, staff, today, manager };
}

// Match catalog identifiers, never a substring of a subject title.
function grade(value) {
  const match = String(value || '').toUpperCase().match(/^(?:CLASS|GRADE|STD|C)?[ _-]*0?([1-9]|1[0-2])$/);
  return match && match[1];
}
function subject(value) {
  const code = String(value || '').trim().toUpperCase();
  return ['MATHS','MATHEMATICS','MATH'].includes(code) ? 'MATH' : code;
}
export function matchesOffering(context, offering) {
  const level = grade(context.class_code) || grade(context.class_name);
  return Boolean(level && level === grade(offering?.standard_grade_level) && subject(context.subject_code) &&
    subject(context.subject_code) === subject(offering?.canonical_subject_code));
}

export async function requirePlanTeacher(db, schoolId, planId, teacherId, eventDate) {
  const [allowed] = await db`
    SELECT p.id FROM academic_plans p
    JOIN class_sections cs ON cs.class_id=p.class_id AND cs.section_id=p.section_id AND cs.school_id=p.school_id
      AND cs.academic_year_id=p.academic_year_id AND cs.deleted_at IS NULL
    WHERE p.id=${planId} AND p.school_id=${schoolId} AND p.deleted_at IS NULL
      AND p.status IN ('ACTIVE','APPROVED') AND (p.teacher_id=${teacherId} OR EXISTS (
        SELECT FROM class_subjects s WHERE s.class_section_id=cs.id AND s.subject_id=p.subject_id
          AND s.school_id=p.school_id AND s.teacher_id=${teacherId} AND s.deleted_at IS NULL
      ) OR EXISTS (
        SELECT FROM timetable_slots t WHERE t.class_section_id=cs.id AND t.subject_id=p.subject_id
          AND t.school_id=p.school_id AND t.deleted_at IS NULL AND t.academic_year_id=p.academic_year_id
          AND (t.teacher_id=${teacherId} OR EXISTS (
            SELECT FROM timetable_substitutions sub WHERE sub.timetable_slot_id=t.id AND sub.school_id=p.school_id
            AND sub.cancelled_at IS NULL AND sub.substitute_teacher_id=${teacherId} AND sub.substitution_date=${eventDate}
          ))
      ))`;
  if (!allowed) throw denied();
}
