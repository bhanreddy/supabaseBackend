import { z } from 'zod';
import { expandRecurrenceOccurrences } from '../../services/calendarRecurrence.js';
import { readExamMarkCoverage } from '../../services/examMarkCoverage.js';
import { resolveSchoolDays } from '../../services/workingDayResolver.js';
import { day, identifier, type CanonicalQuery, type Locale } from './contracts.js';
import { queryTag } from './schoolRecords.js';
import { schoolDayBounds } from './sqlFragments.js';
import type { Database, Target } from './repository.js';

export type ExtendedQuery = Extract<CanonicalQuery, { output: 'operations_report' }>;
const count = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const labels = {
  active: ['Active', 'సక్రియం', 'सक्रिय'],
  expiring: ['Expiring within seven days', 'ఏడు రోజుల్లో గడువు ముగిసేవి', 'सात दिनों में समाप्त'],
  scheduled: ['Scheduled', 'షెడ్యూల్ చేసినవి', 'निर्धारित'],
  issued: ['Issued certificates', 'జారీ చేసిన ధ్రువపత్రాలు', 'जारी प्रमाणपत्र'],
  tc: ['Transfer certificates', 'బదిలీ ధ్రువపత్రాలు', 'स्थानांतरण प्रमाणपत्र'],
  bonafide: ['Bonafide certificates', 'బోనఫైడ్ ధ్రువపత్రాలు', 'बोनाफाइड प्रमाणपत्र'],
  covered: ['Section-days with diary entries', 'డైరీ నమోదు ఉన్న విభాగ-రోజులు', 'डायरी प्रविष्टि वाले अनुभाग-दिन'],
  uncovered: ['Section-days without entries', 'నమోదు లేని విభాగ-రోజులు', 'बिना प्रविष्टि वाले अनुभाग-दिन'],
  events: ['Upcoming events', 'రాబోయే కార్యక్రమాలు', 'आगामी कार्यक्रम'],
  expected: ['Expected marks', 'నమోదు చేయాల్సిన మార్కులు', 'अपेक्षित अंक प्रविष्टियाँ'],
  entered: ['Recorded marks', 'నమోదైన మార్కులు', 'दर्ज अंक प्रविष्टियाँ'],
  missing: ['Missing marks', 'నమోదు కాని మార్కులు', 'अनुपलब्ध अंक प्रविष्टियाँ'],
  topics: ['Configured topics', 'నిర్దేశించిన అంశాలు', 'निर्धारित विषय-बिंदु'],
  completed: ['Completed topics', 'పూర్తయిన అంశాలు', 'पूरे विषय-बिंदु'],
  overdue: ['Past-due incomplete topics', 'గడువు దాటిన అసంపూర్తి అంశాలు', 'अतिदेय अधूरे विषय-बिंदु'],
  assigned: ['Expected submissions', 'ఆశించిన సమర్పణలు', 'अपेक्षित प्रस्तुतियाँ'],
  submitted: ['Submitted', 'సమర్పించినవి', 'प्रस्तुत'],
  pending: ['Awaiting submission', 'సమర్పించాల్సినవి', 'प्रस्तुति बाकी'],
  interventions: ['Recorded interventions', 'నమోదైన జోక్యాలు', 'दर्ज हस्तक्षेप'],
  unavailable: ['There is no configured or retained data for this report.', 'ఈ నివేదికకు అవసరమైన డేటా అందుబాటులో లేదు.', 'इस रिपोर्ट के लिए आवश्यक डेटा उपलब्ध नहीं है।'],
} as const;
type Metric = Exclude<keyof typeof labels, 'unavailable'>;
type Row = { label: string; date?: string; detail?: string; value?: number };
type Report = {
  data_available: boolean;
  incomplete: boolean;
  metrics: { key: Metric; label: string; value: number }[];
  entries: Row[];
  recordCount: number;
};
type Result = { report: Report; text: string; referenceId?: string } | { code: 'exam_required' | 'exam_ambiguous' };
const maxRows = 20;

export async function readExtendedReport(db: Database, school: number, today: string, canManageNotices: boolean,
  ir: ExtendedQuery, target?: Target): Promise<Result> {
  const { from, to } = ir.time_range;
  const localeIndex = ir.locale === 'te-IN' ? 1 : ir.locale === 'hi-IN' ? 2 : 0;
  const format = new Intl.NumberFormat(ir.locale);
  function result(values: Partial<Record<Metric, number>>, records: number, rows: Row[] = [], dataAvailable = true): Result {
    const metrics = (Object.entries(values) as [Metric, number][]).map(([key, value]) => ({
      key, label: labels[key][localeIndex], value,
    }));
    return {
      text: dataAvailable ? metrics.map(metric => `${metric.label} · ${format.format(metric.value)}`).join('  /  ') : labels.unavailable[localeIndex],
      report: { data_available: dataAvailable, incomplete: rows.length > maxRows, metrics: dataAvailable ? metrics : [],
        entries: rows.slice(0, maxRows), recordCount: records },
    };
  }

  switch (ir.intent) {
    case 'notices.status': {
      const [raw] = await db.query(`SELECT count(*) FILTER (WHERE publish_at <= now()) AS active,
        count(*) FILTER (WHERE publish_at <= now() AND expires_at <= now() + interval '7 days') AS expiring,
        count(*) FILTER (WHERE publish_at > now()) AS scheduled
        FROM notices n
        WHERE n.school_id = $1 AND (expires_at IS NULL OR expires_at > greatest(now(), publish_at))
          AND ($2::boolean OR publish_at <= now())
          AND (target_class_id IS NULL OR EXISTS (SELECT 1 FROM classes c
            WHERE c.id = n.target_class_id AND c.school_id = n.school_id AND c.deleted_at IS NULL))`, [school, canManageNotices]);
      const { active, expiring, scheduled } = z.object({ active: count, expiring: count, scheduled: count }).parse(raw);
      return result({ active, expiring, ...(canManageNotices ? { scheduled } : {}) }, active + scheduled);
    }
    case 'certificates.issued': {
      const [raw] = await db.query(`WITH ${schoolDayBounds}
        SELECT count(*) FILTER (WHERE type = 'TC') AS tc, count(*) FILTER (WHERE type = 'BONAFIDE') AS bonafide
        FROM issued_certificates ic JOIN students s ON s.school_id = $1 AND s.id = ic.student_id
        CROSS JOIN bounds WHERE ic.school_id = $1 AND ic.issued_at >= bounds.starts AND ic.issued_at < bounds.ends`,
      [school, from, to]);
      const { tc, bonafide } = z.object({ tc: count, bonafide: count }).parse(raw);
      return result({ issued: tc + bonafide, tc, bonafide }, tc + bonafide);
    }
    case 'diary.coverage': {
      const days: string[] = [];
      const targetScope = target ? { classId: target.class_id ?? undefined } : undefined;
      const dayMs = 86_400_000;
      const isoDate = (milliseconds: number) => new Date(milliseconds).toISOString().slice(0, 10);
      for (let start = Date.parse(from); start <= Date.parse(to); start += 7 * dayMs) {
        const end = Math.min(start + 6 * dayMs, Date.parse(to));
        const week = await resolveSchoolDays(school, isoDate(start), isoDate(end), queryTag(db), targetScope);
        days.push(...week.filter(entry => entry.timetableEnabled).map(entry => entry.date));
      }
      if (!days.length) return result({}, 0, [], false);
      const rows = await db.query(`SELECT d.date::text AS date,
        count(*) FILTER (WHERE posted.present IS TRUE) AS covered, count(*) FILTER (WHERE posted.present IS NULL) AS uncovered
        FROM unnest($2::date[]) AS d(date)
        JOIN academic_years y ON y.school_id = $1 AND y.deleted_at IS NULL AND d.date BETWEEN y.start_date AND y.end_date
        JOIN class_sections cs ON cs.school_id = $1 AND cs.academic_year_id = y.id AND cs.deleted_at IS NULL
        JOIN classes c ON c.id = cs.class_id AND c.school_id = $1 AND c.deleted_at IS NULL
        JOIN sections sec ON sec.id = cs.section_id AND sec.school_id = $1 AND sec.deleted_at IS NULL
        LEFT JOIN LATERAL (SELECT true AS present FROM diary_entries e WHERE e.school_id = $1 AND e.class_section_id = cs.id
          AND e.entry_date = d.date AND e.deleted_at IS NULL LIMIT 1) posted ON true
        WHERE ($3::uuid IS NULL OR cs.class_id = $3) AND ($4::uuid IS NULL OR cs.section_id = $4)
          AND EXISTS (SELECT 1 FROM student_enrollments e
            JOIN students s ON s.id = e.student_id AND s.school_id = $1 AND s.deleted_at IS NULL
            WHERE e.school_id = $1 AND e.academic_year_id = y.id AND e.class_section_id = cs.id AND e.deleted_at IS NULL
              AND e.status = 'active' AND e.start_date <= d.date AND (e.end_date IS NULL OR e.end_date >= d.date))
        GROUP BY d.date ORDER BY d.date`, [school, days, target?.class_id ?? null, target?.section_id ?? null]);
      const grouped = z.array(z.object({ date: day, covered: count, uncovered: count })).parse(rows);
      const covered = grouped.reduce((total, row) => total + row.covered, 0);
      const uncovered = grouped.reduce((total, row) => total + row.uncovered, 0);
      return result({ covered, uncovered }, covered + uncovered, grouped.map(row => ({
        label: labels.covered[localeIndex], date: row.date, value: row.covered,
        detail: `${labels.uncovered[localeIndex]} · ${format.format(row.uncovered)}`,
      })), grouped.length > 0);
    }
    case 'calendar.upcoming': {
      const eventSchema = z.object({ id: identifier, label: z.string(), label_te: z.string().nullable(), start_date: day, end_date: day,
        recurrence_rule: z.unknown(), recurrence_parent_id: identifier.nullable() });
      const events = z.array(eventSchema).parse(await db.query(`SELECT id, title AS label, title_te AS label_te, start_date::text, end_date::text,
        recurrence_rule, recurrence_parent_id
        FROM calendar_events WHERE school_id = $1 AND deleted_at IS NULL AND status = 'PUBLISHED' AND start_date <= $3::date
          AND (end_date >= $2::date OR (recurrence_rule IS NOT NULL AND recurrence_parent_id IS NULL
            AND (recurrence_rule->>'until' IS NULL OR recurrence_rule->>'until' >= $2::text)))
        ORDER BY start_date, id LIMIT 501`, [school, from, to]));
      if (events.length > 500) return result({}, 0, [], false);
      const occurrences = events.flatMap(event => event.recurrence_rule && !event.recurrence_parent_id
        ? expandRecurrenceOccurrences(event, from, to) : [event]).sort((a, b) => a.start_date.localeCompare(b.start_date) || a.id.localeCompare(b.id));
      return result({ events: occurrences.length }, occurrences.length, occurrences.map(event => ({
        label: ir.locale === 'te-IN' ? event.label_te || event.label : event.label, date: event.start_date,
      })));
    }
    case 'exams.missing_marks': {
      const exams = z.array(z.object({ id: identifier })).parse(await db.query(`SELECT e.id FROM exams e
        LEFT JOIN academic_years y ON y.school_id = $1 AND y.id = e.academic_year_id AND y.deleted_at IS NULL
        WHERE e.school_id = $1 AND e.deleted_at IS NULL AND
          (e.id = $2::uuid OR ($2::uuid IS NULL AND (lower(btrim(e.name)) = lower($3) OR lower(btrim(e.name) || ' ' || y.code) = lower($3))))
        ORDER BY e.id LIMIT 2`, [school, ir.reference_id ?? null, ir.reference ?? null]));
      if (exams.length !== 1) return { code: exams.length > 1 ? 'exam_ambiguous' : 'exam_required' };
      const examId = exams[0]!.id;
      const papers = z.array(z.object({ class_name: z.string(), section_name: z.string().nullable(), subject_name: z.string(),
        expected_entries: count, entered_entries: count })).parse(await readExamMarkCoverage(queryTag(db), school, examId));
      const expected = papers.reduce((total, paper) => total + paper.expected_entries, 0);
      const entered = papers.reduce((total, paper) => total + paper.entered_entries, 0);
      const missingRows = papers.flatMap(paper => {
        const value = Math.max(0, paper.expected_entries - paper.entered_entries);
        return value > 0 ? [{ label: [paper.class_name, paper.section_name, paper.subject_name].filter(Boolean).join(' / '), value }] : [];
      });
      const missing = missingRows.reduce((total, paper) => total + paper.value, 0);
      const output = result({ expected, entered, missing }, expected, missingRows, expected > 0);
      return { ...output, referenceId: examId };
    }
    case 'academics.syllabus_coverage': {
      const [raw] = await db.query(`SELECT count(t.id) AS topics, count(t.id) FILTER (WHERE t.status = 'COMPLETED') AS completed,
        count(t.id) FILTER (WHERE t.status <> 'COMPLETED' AND t.target_date < $2::date) AS overdue
        FROM syllabus_chapters c
        JOIN academic_years y ON y.id = c.academic_year_id AND y.school_id = $1 AND y.deleted_at IS NULL
          AND $2::date BETWEEN y.start_date AND y.end_date
        JOIN classes grade ON grade.id = c.class_id AND grade.school_id = $1 AND grade.deleted_at IS NULL
        JOIN subjects s ON s.id = c.subject_id AND s.school_id = $1 AND s.deleted_at IS NULL
        JOIN syllabus_topics t ON t.chapter_id = c.id AND t.school_id = $1
        WHERE c.school_id = $1 AND ($3::uuid IS NULL OR c.class_id = $3)`, [school, today, target?.class_id ?? null]);
      const counts = z.object({ topics: count, completed: count, overdue: count }).parse(raw);
      return result(counts, counts.topics, [], counts.topics > 0);
    }
    case 'academics.assignment_completion': {
      const [raw] = await db.query(`WITH ${schoolDayBounds}, papers AS (
        SELECT a.id, a.class_id, a.section_ids, a.student_ids, timezone(bounds.tz, a.due_at)::date AS due_date
        FROM assessment_assignments a
        JOIN curriculum_v1_assessments p ON p.id = a.assessment_id AND p.school_id = $1 AND p.status = 'published' AND p.deleted_at IS NULL
        JOIN classes c ON c.id = a.class_id AND c.school_id = $1 AND c.deleted_at IS NULL
        CROSS JOIN bounds
        WHERE a.school_id = $1 AND a.due_at >= bounds.starts AND a.due_at < bounds.ends
          AND ($4::uuid IS NULL OR a.class_id = $4)
      ), explicit_recipients AS (
        SELECT DISTINCT p.id AS assignment_id, s.id AS student_id
        FROM papers p
        CROSS JOIN LATERAL unnest(p.student_ids) AS recipient(id)
        JOIN students s ON s.id = recipient.id AND s.school_id = $1 AND s.deleted_at IS NULL
        WHERE $5::uuid IS NULL
      ), enrolled_recipients AS (
        SELECT DISTINCT p.id AS assignment_id, s.id AS student_id
        FROM papers p
        JOIN class_sections cs ON cs.class_id = p.class_id AND cs.school_id = $1 AND cs.deleted_at IS NULL
        JOIN student_enrollments e ON e.class_section_id = cs.id AND e.academic_year_id = cs.academic_year_id
          AND e.school_id = $1 AND e.deleted_at IS NULL AND e.status = 'active'
          AND e.start_date <= p.due_date AND (e.end_date IS NULL OR e.end_date >= p.due_date)
        JOIN academic_years y ON y.id = e.academic_year_id AND y.school_id = $1 AND y.deleted_at IS NULL
          AND p.due_date BETWEEN y.start_date AND y.end_date
        JOIN students s ON s.id = e.student_id AND s.school_id = $1 AND s.deleted_at IS NULL
        WHERE ($5::uuid IS NULL OR cs.section_id = $5)
          AND ((cardinality(p.student_ids) = 0 AND (cardinality(p.section_ids) = 0 OR cs.section_id::text = ANY(p.section_ids)))
            OR ($5::uuid IS NOT NULL AND s.id = ANY(p.student_ids)))
      ), eligible AS (
        SELECT * FROM explicit_recipients UNION ALL SELECT * FROM enrolled_recipients
      )
      SELECT count(*) AS assigned, count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM assessment_attempts a WHERE a.school_id = $1 AND a.assignment_id = e.assignment_id
          AND a.student_id = e.student_id AND a.submitted_at IS NOT NULL
          AND a.status IN ('submitted','evaluating','evaluated','graded')
      )) AS submitted FROM eligible e`, [school, from, to, target?.class_id ?? null, target?.section_id ?? null]);
      const { assigned, submitted } = z.object({ assigned: count, submitted: count }).parse(raw);
      return result({ assigned, submitted, pending: assigned - submitted }, assigned, [], assigned > 0);
    }
    case 'students.intervention_status': {
      const rows = await db.query(`SELECT i.status, count(*) AS value
        FROM student_interventions i
        JOIN students s ON s.id = i.student_id AND s.school_id = $1 AND s.deleted_at IS NULL AND s.status_id = 1
        WHERE i.school_id = $1 AND i.start_date <= $2::date
          AND ($3::uuid IS NULL OR EXISTS (
            SELECT 1 FROM student_enrollments e
            JOIN class_sections cs ON cs.id = e.class_section_id AND cs.school_id = $1 AND cs.deleted_at IS NULL
            JOIN academic_years y ON y.id = e.academic_year_id AND y.school_id = $1 AND y.deleted_at IS NULL
              AND $2::date BETWEEN y.start_date AND y.end_date AND cs.academic_year_id = y.id
            WHERE e.school_id = $1 AND e.student_id = s.id AND e.status = 'active' AND e.deleted_at IS NULL
              AND e.start_date <= $2::date AND (e.end_date IS NULL OR e.end_date >= $2::date)
              AND cs.class_id = $3 AND ($4::uuid IS NULL OR cs.section_id = $4)
          ))
        GROUP BY i.status ORDER BY i.status`, [school, today, target?.class_id ?? null, target?.section_id ?? null]);
      const groups = z.array(z.object({ status: z.string(), value: count })).parse(rows);
      const interventions = groups.reduce((total, row) => total + row.value, 0);
      return result({ interventions }, interventions, groups.map(row => ({ label: row.status.replaceAll('_', ' '), value: row.value })));
    }
  }
}
