import { studentFeeBalanceExpression } from '../../services/feeLedgerRules.js';
import { z } from 'zod';
import { attendanceWorkingDays } from './sqlFragments.js';
import { day, identifier, schoolIdSchema } from './contracts.js';
import type { DateRange, Scope } from './contracts.js';

export interface Database {
  query(text: string, parameters?: unknown[]): Promise<unknown[]>;
}
export interface Store {
  transaction<T>(run: (db: Database) => Promise<T>): Promise<T>;
}

export type Actor = { userId: string; schoolId: number };
const membershipSchema = z.object({
  school_id: schoolIdSchema,
  roles: z.array(z.string()),
  permissions: z.array(z.string()),
  today: day,
  academic_planner_enabled: z.boolean(),
  language_assistance_enabled: z.boolean(),
  android_whisper_enabled: z.boolean(),
  telugu_voice_enabled: z.boolean(),
});

export async function getMembership(db: Database, actor: Actor) {
  const [row] = await db.query(`
    SELECT u.school_id,
           COALESCE(array_agg(DISTINCT r.code) FILTER (WHERE r.code IS NOT NULL), '{}') AS roles,
           COALESCE(array_agg(DISTINCT p.code) FILTER (WHERE p.code IS NOT NULL), '{}') AS permissions,
           timezone(COALESCE((
             SELECT tz.name
             FROM school_settings setting
             JOIN pg_timezone_names tz ON tz.name = setting.value
             WHERE setting.school_id = u.school_id AND setting.key = 'school_timezone'
             LIMIT 1
           ), 'Asia/Kolkata'), now())::date::text AS today,
           COALESCE(
             (SELECT lower(value) NOT IN ('false', '0', 'off') FROM school_settings WHERE school_id = u.school_id
               AND key = 'academic_planner_enabled' LIMIT 1),
             true
           ) AS academic_planner_enabled,
           COALESCE((SELECT lower(value) IN ('true', '1', 'on') FROM school_settings
             WHERE school_id = u.school_id AND key = 'sic_language_assistance_enabled' LIMIT 1), false) AS language_assistance_enabled,
           COALESCE((SELECT lower(value) IN ('true', '1', 'on') FROM school_settings
             WHERE school_id = u.school_id AND key = 'sic_android_whisper_enabled' LIMIT 1), false) AS android_whisper_enabled,
           COALESCE((SELECT lower(value) IN ('true', '1', 'on') FROM school_settings
             WHERE school_id = u.school_id AND key = 'sic_telugu_voice_enabled' LIMIT 1), false) AS telugu_voice_enabled
    FROM users u
    JOIN user_roles ur ON ur.user_id = u.id AND ur.school_id = u.school_id AND ur.deleted_at IS NULL
    JOIN roles r ON r.id = ur.role_id AND r.school_id = u.school_id AND r.deleted_at IS NULL
      AND r.code IN ('admin', 'principal')
    LEFT JOIN role_permissions rp ON rp.role_id = r.id AND rp.school_id = u.school_id AND rp.deleted_at IS NULL
    LEFT JOIN permissions p ON p.id = rp.permission_id AND p.school_id = u.school_id AND p.deleted_at IS NULL
    WHERE u.id = $1 AND u.school_id = $2 AND u.deleted_at IS NULL AND u.account_status = 'active'
    GROUP BY u.id, u.school_id
  `, [actor.userId, actor.schoolId]);
  return row ? membershipSchema.parse(row) : null;
}

const resolvedSchema = z.object({
  class_id: identifier.nullable(),
  section_id: identifier.nullable(),
  label: z.string(),
});
export type Target = z.infer<typeof resolvedSchema>;
const roman = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];

export async function resolveScopes(db: Database, schoolId: number, scopes: readonly Scope[], range: DateRange, matchAcademicDates = true): Promise<Target[][]> {
  if (!scopes.length) return [];
  const requests = scopes.map((scope, slot) => {
    const grade = String(scope.grade);
    const numeral = roman[scope.grade - 1]!.toLowerCase();
    return {
      slot, section: scope.section?.toLowerCase() ?? null,
      names: [grade, numeral, `class ${grade}`, `grade ${grade}`, `class ${numeral}`, `grade ${numeral}`],
    };
  });
  const rows = await db.query(`
    SELECT request.slot, target.*
    FROM jsonb_to_recordset($2::text::jsonb) AS request(slot integer, section text, names text[])
    CROSS JOIN LATERAL (
      SELECT DISTINCT c.id AS class_id,
             CASE WHEN request.section IS NULL THEN NULL ELSE sec.id END AS section_id,
             CASE WHEN request.section IS NULL THEN c.name ELSE c.name || ' / ' || sec.name END AS label
      FROM classes c
      JOIN class_sections cs ON cs.class_id = c.id AND cs.school_id = c.school_id AND cs.deleted_at IS NULL
      JOIN academic_years ay ON ay.id = cs.academic_year_id AND ay.school_id = cs.school_id
        AND ay.deleted_at IS NULL AND (NOT $5::boolean OR (ay.start_date <= $4 AND ay.end_date >= $3))
      JOIN sections sec ON sec.id = cs.section_id AND sec.school_id = cs.school_id AND sec.deleted_at IS NULL
      WHERE c.school_id = $1 AND c.deleted_at IS NULL
        AND (lower(btrim(c.name)) = ANY(request.names) OR lower(btrim(c.code)) = ANY(request.names))
        AND (request.section IS NULL OR lower(btrim(sec.name)) = request.section
          OR lower(btrim(sec.code)) = request.section OR lower(btrim(sec.name)) = 'section ' || request.section)
      ORDER BY class_id, section_id, label
      LIMIT 2
    ) target
    ORDER BY request.slot, target.class_id, target.section_id
  `, [schoolId, JSON.stringify(requests), range.from, range.to, matchAcademicDates]);
  const matches = z.array(resolvedSchema.extend({ slot: z.number().int().min(0).max(scopes.length - 1) })).max(2 * scopes.length).parse(rows);
  return scopes.map((_, slot) => matches.filter(match => match.slot === slot)
    .map(({ class_id, section_id, label }) => ({ class_id, section_id, label })));
}

// These fragments contain fixed identifiers and bind placeholders.
const targetRows = `targets AS (
  SELECT * FROM jsonb_to_recordset($4::text::jsonb) AS t(slot integer, class_id uuid, section_id uuid, student_id uuid, starts date, ends date)
)`;
const marks = `
  WITH ${targetRows},
  marks AS (
    SELECT t.slot, da.attendance_date, da.status, s.id AS student_id, s.person_id, c.id AS class_id, c.name AS class_name, sec.name AS section_name
    FROM daily_attendance da
    JOIN student_enrollments se ON se.id = da.student_enrollment_id AND se.school_id = da.school_id
      AND se.deleted_at IS NULL AND se.start_date <= da.attendance_date
      AND (se.end_date IS NULL OR se.end_date >= da.attendance_date)
    JOIN students s ON s.id = se.student_id AND s.school_id = se.school_id AND s.deleted_at IS NULL
      AND (s.admission_date IS NULL OR s.admission_date <= da.attendance_date)
    JOIN class_sections cs ON cs.id = se.class_section_id AND cs.school_id = se.school_id
      AND cs.academic_year_id = se.academic_year_id AND cs.deleted_at IS NULL
    JOIN academic_years ay ON ay.id = cs.academic_year_id AND ay.school_id = cs.school_id AND ay.deleted_at IS NULL
      AND da.attendance_date BETWEEN ay.start_date AND ay.end_date
    JOIN classes c ON c.id = cs.class_id AND c.school_id = cs.school_id AND c.deleted_at IS NULL
    JOIN sections sec ON sec.id = cs.section_id AND sec.school_id = cs.school_id AND sec.deleted_at IS NULL
    JOIN targets t ON (t.class_id IS NULL OR t.class_id = c.id)
      AND (t.section_id IS NULL OR t.section_id = sec.id)
      AND (t.student_id IS NULL OR t.student_id = s.id)
      AND (t.starts IS NULL OR da.attendance_date BETWEEN t.starts AND t.ends)
    WHERE da.school_id = $1 AND da.attendance_date BETWEEN $2 AND $3 AND da.deleted_at IS NULL
  )
`;

const count = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const countsSchema = z.strictObject({
  records: count,
  present: count,
  absent: count,
  late: count,
  half_day: count,
});
const tallySchema = countsSchema.extend({ slot: z.number().int().min(0).max(1) });
const studentRow = z.strictObject({ name: z.string(), class_name: z.string(), section_name: z.string() });
export const listResultSchema = z.strictObject({
  records: count,
  absent: count,
  students: z.array(studentRow).max(50),
});
export type Tally = z.infer<typeof tallySchema>;
export type StudentList = z.infer<typeof listResultSchema>;
type MarkTarget = Target & { student_id?: string; date_range?: DateRange };

function markParameters(schoolId: number, range: DateRange, targets: MarkTarget[]) {
  const slots = targets.map(({ class_id, section_id, student_id, date_range }, slot) => ({
    class_id, section_id, student_id, slot, starts: date_range?.from, ends: date_range?.to,
  }));
  return [schoolId, range.from, range.to, JSON.stringify(slots)];
}

export async function getTallies(db: Database, schoolId: number, range: DateRange, targets: MarkTarget[]): Promise<Tally[]> {
  const rows = await db.query(`${marks}
    SELECT t.slot, count(m.status) AS records,
           count(*) FILTER (WHERE m.status = 'present') AS present,
           count(*) FILTER (WHERE m.status = 'absent') AS absent,
           count(*) FILTER (WHERE m.status = 'late') AS late,
           count(*) FILTER (WHERE m.status = 'half_day') AS half_day
    FROM targets t LEFT JOIN marks m ON m.slot = t.slot
    GROUP BY t.slot ORDER BY t.slot
  `, markParameters(schoolId, range, targets));
  return z.array(tallySchema).length(targets.length).parse(rows);
}

export async function getRepeatedAbsences(db: Database, schoolId: number, range: DateRange, target: Target, minimum: number, limit: number) {
  const [row] = await db.query(`${marks}, ${attendanceWorkingDays}, eligible AS (
    SELECT m.* FROM marks m JOIN working_days d ON d.date = m.attendance_date
  ), repeated AS (
    SELECT m.student_id, COALESCE(NULLIF(btrim(p.display_name), ''), concat_ws(' ', p.first_name, p.last_name)) AS name,
      count(DISTINCT m.attendance_date) AS absent_days,
      array_agg(DISTINCT m.attendance_date ORDER BY m.attendance_date) AS dates
    FROM eligible m
    JOIN persons p ON p.id = m.person_id AND p.school_id = $1 AND p.deleted_at IS NULL
    WHERE m.status = 'absent'
    GROUP BY m.student_id, p.id
    HAVING count(DISTINCT m.attendance_date) >= $5
  ), page AS (
    SELECT * FROM repeated ORDER BY absent_days DESC, name, student_id LIMIT $6
  )
  SELECT count(*) AS student_count, (SELECT count(*) FROM eligible) AS record_count,
    (SELECT count(*) FROM working_days) AS working_days,
    (SELECT count(DISTINCT attendance_date) FROM eligible) AS days_with_marks,
    COALESCE((SELECT jsonb_agg(to_jsonb(page) - 'student_id' ORDER BY absent_days DESC, name, student_id) FROM page), '[]'::jsonb) AS students
  FROM repeated
  `, [...markParameters(schoolId, range, [target]), minimum, limit]);
  const result = z.object({
    student_count: count, record_count: count, working_days: count, days_with_marks: count,
    students: z.array(z.object({ name: z.string(), absent_days: count, dates: z.array(day).max(31) })).max(50),
  }).parse(row);
  return { ...result, scope_label: target.label, minimum, incomplete: result.student_count > result.students.length };
}

export async function getAbsentList(db: Database, schoolId: number, range: DateRange, targets: Target[], limit: number): Promise<StudentList> {
  const [row] = await db.query(`${marks}
    SELECT (SELECT count(*) FROM marks) AS records,
           (SELECT count(*) FROM marks WHERE status = 'absent') AS absent,
           COALESCE((SELECT jsonb_agg(jsonb_build_object('name', name, 'class_name', class_name, 'section_name', section_name)
                           ORDER BY class_name, section_name, name, student_id)
                     FROM (
                       SELECT COALESCE(NULLIF(btrim(p.display_name), ''), concat_ws(' ', p.first_name, p.last_name)) AS name, m.class_name, m.section_name, m.student_id
                       FROM marks m
                       JOIN persons p ON p.id = m.person_id AND p.school_id = $1 AND p.deleted_at IS NULL
                       WHERE m.status = 'absent'
                       ORDER BY m.class_name, m.section_name, name, m.student_id
                       LIMIT $5
                     ) bounded), '[]'::jsonb) AS students
  `, [...markParameters(schoolId, range, targets), limit]);
  return listResultSchema.parse(row);
}

const overdueResult = z.object({
  total_due: z.string().regex(/^\d+\.\d{2}$/),
  student_count: count,
  students: z.array(z.object({ name: z.string(), due: z.string().regex(/^\d+\.\d{2}$/) })).max(50),
});

export async function getOverdueSchoolFees(
  db: Database, schoolId: number, range: DateRange, targets: Target[], asOf: string, limit: number, absentOnly: boolean, minimumDue = '0.00',
) {
  const candidates = absentOnly
    ? `${marks}, candidates AS (
        SELECT DISTINCT student_id, person_id FROM marks WHERE status = 'absent'
      )`
    : `WITH ${targetRows}, candidates AS (
        SELECT s.id AS student_id, s.person_id
        FROM students s
        WHERE s.school_id = $1 AND s.deleted_at IS NULL
          AND (s.admission_date IS NULL OR s.admission_date <= $3)
          AND EXISTS (
            SELECT 1 FROM targets t
            WHERE t.class_id IS NULL OR EXISTS (
              SELECT 1 FROM student_enrollments se
              JOIN class_sections cs ON cs.id = se.class_section_id AND cs.school_id = se.school_id
                AND cs.academic_year_id = se.academic_year_id AND cs.deleted_at IS NULL
              JOIN academic_years ay ON ay.id = cs.academic_year_id AND ay.school_id = cs.school_id
                AND ay.deleted_at IS NULL AND $3 BETWEEN ay.start_date AND ay.end_date
              WHERE se.school_id = s.school_id AND se.student_id = s.id AND se.deleted_at IS NULL
                AND se.status = 'active' AND se.start_date <= $2
                AND (se.end_date IS NULL OR se.end_date >= $3)
                AND cs.class_id = t.class_id AND (t.section_id IS NULL OR cs.section_id = t.section_id)
            )
          )
      )`;
  const [row] = await db.query(`${candidates},
    balances AS (
      SELECT c.student_id, c.person_id, SUM(${studentFeeBalanceExpression}) AS due
      FROM candidates c
      JOIN student_fees sf ON sf.student_id = c.student_id AND sf.school_id = $1 AND sf.deleted_at IS NULL
      JOIN fee_structures fs ON fs.id = sf.fee_structure_id AND fs.school_id = sf.school_id AND fs.deleted_at IS NULL
      JOIN schools sc ON sc.id = fs.school_id
      WHERE sf.status IN ('pending', 'partial', 'overdue') AND sf.due_date < $5::date
        AND (fs.section_id IS NOT NULL) = COALESCE(sc.fee_mode = 'per_section', false)
      GROUP BY c.student_id, c.person_id
      HAVING SUM(${studentFeeBalanceExpression}) > $7::numeric
    ),
    page AS (
      SELECT b.student_id, b.due,
        COALESCE(NULLIF(btrim(p.display_name), ''), concat_ws(' ', p.first_name, p.last_name)) AS name
      FROM balances b
      JOIN persons p ON p.id = b.person_id AND p.school_id = $1 AND p.deleted_at IS NULL
      ORDER BY b.due DESC, b.student_id
      LIMIT $6
    )
    SELECT COUNT(*) AS student_count, COALESCE(SUM(due), 0)::numeric(30,2)::text AS total_due,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('name', name, 'due', due::numeric(30,2)::text)
        ORDER BY due DESC, student_id) FROM page), '[]'::jsonb) AS students
    FROM balances
  `, [...markParameters(schoolId, range, targets), asOf, limit, minimumDue]);
  return overdueResult.parse(row);
}

const thresholds = z.object({
  warning_threshold: z.number().positive().max(100),
  critical_threshold: z.number().positive().max(100),
  min_total_days: z.number().int().min(1).max(31),
}).refine(config => config.critical_threshold <= config.warning_threshold);
const attendanceWarnings = z.object({ evaluated: count, warning: count, critical: count });

export async function getAttendanceWarnings(db: Database, schoolId: number, range: DateRange, targets: Target[]) {
  const [rule] = await db.query(`
    SELECT trigger_config, updated_at::text AS revision
    FROM school_automation_rules
    WHERE school_id = $1 AND rule_key = 'attendance_risk_alerts' AND is_enabled
  `, [schoolId]);
  if (!rule) return null;
  const { trigger_config, revision } = z.object({ trigger_config: z.unknown(), revision: z.string() }).parse(rule);
  const config = thresholds.safeParse(trigger_config);
  if (!config.success) return null;
  const { warning_threshold, critical_threshold, min_total_days } = config.data;
  const [row] = await db.query(`${marks}, scores AS (
    SELECT student_id,
      round((count(*) FILTER (WHERE status IN ('present', 'late'))
        + 0.5 * count(*) FILTER (WHERE status = 'half_day')) * 100 / count(*), 1) AS score
    FROM marks
    GROUP BY student_id
    HAVING count(*) >= $5
  )
  SELECT count(*) AS evaluated,
    count(*) FILTER (WHERE score >= $6 AND score < $7) AS warning,
    count(*) FILTER (WHERE score < $6) AS critical
  FROM scores`, [...markParameters(schoolId, range, targets), min_total_days, critical_threshold, warning_threshold]);
  return { ...attendanceWarnings.parse(row), rule: { ...config.data, revision } };
}


const classBreakdownSchema = z.object({
  class_count: count,
  record_count: count,
  classes: z.array(countsSchema.extend({ class_name: z.string() })).max(20),
});

export async function getClassAttendance(db: Database, schoolId: number, range: DateRange, limit: number) {
  const [row] = await db.query(`${marks},
    class_totals AS (
      SELECT class_id, class_name, count(*) AS records,
        count(*) FILTER (WHERE status = 'present') AS present,
        count(*) FILTER (WHERE status = 'absent') AS absent,
        count(*) FILTER (WHERE status = 'late') AS late,
        count(*) FILTER (WHERE status = 'half_day') AS half_day
      FROM marks
      GROUP BY class_id, class_name
    ), shown AS (
      SELECT * FROM class_totals ORDER BY class_name, class_id LIMIT $5
    )
    SELECT count(*) AS class_count, COALESCE(sum(records), 0) AS record_count,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('class_name', class_name, 'records', records,
        'present', present, 'absent', absent, 'late', late, 'half_day', half_day)
        ORDER BY class_name, class_id) FROM shown), '[]'::jsonb) AS classes
    FROM class_totals
  `, [...markParameters(schoolId, range, [{ class_id: null, section_id: null, label: '' }]), limit]);
  return classBreakdownSchema.parse(row);
}


export async function getDailyAttendance(db: Database, schoolId: number, range: DateRange, target: Target) {
  const rows = await db.query(`${marks},
    days AS (
      SELECT $2::date + offset_day AS attendance_date FROM generate_series(0, $3::date - $2::date) AS offset_day
    )
    SELECT d.attendance_date::text AS date, count(m.status) AS records,
      count(*) FILTER (WHERE m.status = 'present') AS present,
      count(*) FILTER (WHERE m.status = 'absent') AS absent,
      count(*) FILTER (WHERE m.status = 'late') AS late,
      count(*) FILTER (WHERE m.status = 'half_day') AS half_day
    FROM days d LEFT JOIN marks m ON m.attendance_date = d.attendance_date
    GROUP BY d.attendance_date ORDER BY d.attendance_date
  `, markParameters(schoolId, range, [target]));
  return z.array(countsSchema.extend({ date: day })).max(31).parse(rows);
}

const unmarkedClassRow = z.object({
  class_name: z.string(),
  section_name: z.string(),
  enrolled_count: count, marked_count: count, missing_count: count,
});
const unmarkedClassesSchema = z.object({
  registers_expected: z.boolean(),
  class_count: count,
  classes: z.array(unmarkedClassRow).max(30),
});

export async function getUnmarkedClasses(db: Database, schoolId: number, date: string, limit: number, mode: 'unmarked' | 'incomplete' = 'unmarked') {
  const [row] = await db.query(`
    WITH ${attendanceWorkingDays}, registers AS (
      SELECT c.name AS class_name, sec.name AS section_name, count(DISTINCT se.student_id) AS enrolled_count,
        count(DISTINCT se.student_id) FILTER (WHERE mark.student_enrollment_id IS NOT NULL) AS marked_count
      FROM working_days d
      JOIN class_sections cs ON cs.school_id = $1 AND cs.deleted_at IS NULL
      JOIN classes c ON c.id = cs.class_id AND c.school_id = cs.school_id AND c.deleted_at IS NULL
      JOIN sections sec ON sec.id = cs.section_id AND sec.school_id = cs.school_id AND sec.deleted_at IS NULL
      JOIN academic_years ay ON ay.id = cs.academic_year_id AND ay.school_id = cs.school_id
        AND ay.deleted_at IS NULL AND d.date BETWEEN ay.start_date AND ay.end_date
      JOIN student_enrollments se ON se.class_section_id = cs.id AND se.school_id = cs.school_id
        AND se.academic_year_id = cs.academic_year_id AND se.deleted_at IS NULL AND se.status = 'active'
        AND se.start_date <= d.date AND (se.end_date IS NULL OR se.end_date >= d.date)
      JOIN students s ON s.id = se.student_id AND s.school_id = se.school_id AND s.deleted_at IS NULL
        AND (s.admission_date IS NULL OR s.admission_date <= d.date)
      LEFT JOIN daily_attendance mark ON mark.student_enrollment_id = se.id AND mark.school_id = se.school_id
        AND mark.attendance_date = d.date AND mark.deleted_at IS NULL
      GROUP BY c.id, c.name, sec.id, sec.name
    ), unmarked AS (
      SELECT class_name, section_name, enrolled_count, marked_count, enrolled_count - marked_count AS missing_count
      FROM registers WHERE CASE WHEN $5 = 'incomplete' THEN marked_count < enrolled_count ELSE marked_count = 0 END
    ), page AS (
      SELECT * FROM unmarked ORDER BY class_name, section_name LIMIT $4
    )
    SELECT EXISTS (SELECT 1 FROM working_days) AS registers_expected, count(*) AS class_count,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('class_name', class_name, 'section_name', section_name, 'enrolled_count', enrolled_count, 'marked_count', marked_count, 'missing_count', missing_count)
        ORDER BY class_name, section_name) FROM page), '[]'::jsonb) AS classes
    FROM unmarked
  `, [schoolId, date, date, limit, mode]);
  const result = unmarkedClassesSchema.parse(row);
  return { ...result, incomplete: result.classes.length < result.class_count };
}
