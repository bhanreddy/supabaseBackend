import { z } from 'zod';
import { allowedApprovalTypes } from '../../services/approvalAccess.js';
import type { CanonicalQuery } from './contracts.js';
import type { Actor, Database } from './repository.js';
import { schoolDayBounds } from './sqlFragments.js';

type Summary = Extract<CanonicalQuery, { output: 'module_summary' }>;

const statements = {
  'admissions.document_review': `
    SELECT count(*) AS applications_awaiting_document_review FROM admission_applications a
    WHERE a.school_id = $1 AND a.deleted_at IS NULL AND EXISTS (
      SELECT 1 FROM admission_documents d WHERE d.application_id = a.id AND d.school_id = a.school_id
        AND d.status IN ('UPLOADED', 'UNDER_REVIEW') AND NOT EXISTS (
          SELECT 1 FROM admission_documents newer WHERE newer.school_id = d.school_id
            AND newer.application_id = d.application_id AND newer.document_type = d.document_type AND newer.version > d.version))
  `,
  'academics.progress': `
    SELECT count(*) AS academic_plans,
           count(*) FILTER (WHERE m.health_status IN ('AT_RISK', 'CRITICAL')) AS academic_plans_at_risk,
           round(avg(m.actual_progress), 1) AS academic_actual_progress,
           round(avg(m.expected_progress), 1) AS academic_expected_progress
    FROM academic_plans p
    JOIN academic_plan_metrics m ON m.academic_plan_id = p.id AND m.school_id = p.school_id
    JOIN academic_years ay ON ay.id = p.academic_year_id AND ay.school_id = p.school_id
      AND ay.deleted_at IS NULL AND $2 BETWEEN ay.start_date AND ay.end_date
    WHERE p.school_id = $1 AND p.deleted_at IS NULL AND p.status IN ('APPROVED', 'ACTIVE', 'COMPLETED')
  `,
  'notifications.unread': `
    SELECT count(*) AS unread_notifications FROM notifications
    WHERE school_id = $1 AND user_id = $2 AND deleted_at IS NULL AND read_at IS NULL
  `,
  'school.overview': `
    SELECT
      (SELECT count(*) FROM students WHERE school_id = $1 AND status_id = 1 AND deleted_at IS NULL) AS active_students,
      (SELECT count(*) FROM staff WHERE school_id = $1 AND status_id = 1 AND deleted_at IS NULL) AS active_staff
  `,
  'transport.summary': `
    SELECT
      (SELECT count(*) FROM transport_routes WHERE school_id = $1 AND is_active AND deleted_at IS NULL) AS active_routes,
      (SELECT count(*) FROM buses WHERE school_id = $1 AND is_active AND deleted_at IS NULL) AS active_buses
  `,
  'admissions.submitted_summary': `
    WITH ${schoolDayBounds}
    SELECT count(*) AS submitted_applications
    FROM admission_applications a CROSS JOIN bounds b
    WHERE a.school_id = $1 AND a.deleted_at IS NULL AND a.submitted_at >= b.starts AND a.submitted_at < b.ends
  `,
  'staff.attendance_summary': `
    SELECT count(*) FILTER (WHERE a.status = 'present') AS staff_present,
           count(*) FILTER (WHERE a.status = 'absent') AS staff_absent,
           count(*) FILTER (WHERE a.status = 'late') AS staff_late,
           count(*) FILTER (WHERE a.status = 'half_day') AS staff_half_day
    FROM staff_attendance a
    JOIN staff s ON s.id = a.staff_id AND s.school_id = a.school_id AND s.deleted_at IS NULL
    WHERE a.school_id = $1 AND a.deleted_at IS NULL AND a.attendance_date BETWEEN $2 AND $3
  `,
  'exams.publication_summary': `
    WITH ${schoolDayBounds}
    SELECT count(*) AS published_exams
    FROM exams e CROSS JOIN bounds b
    WHERE e.school_id = $1 AND e.deleted_at IS NULL AND e.results_published
      AND e.results_published_at >= b.starts AND e.results_published_at < b.ends
  `,
  'administration.pending_approvals': `
    SELECT count(*) AS pending_approvals FROM approval_requests
    WHERE school_id = $1 AND status = 'PENDING' AND type = ANY($2::text[])
  `,
} satisfies Record<Summary['intent'], string>;

const count = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const metrics = {
  applications_awaiting_document_review: ['Applications with documents awaiting review', 'పత్రాల సమీక్ష కోసం వేచి ఉన్న దరఖాస్తులు', 'दस्तावेज समीक्षा वाले आवेदन'],
  academic_plans: ['Plans with progress records', 'పురోగతి నమోదైన ప్రణాళికలు', 'प्रगति दर्ज वाली योजनाएँ'],
  academic_plans_at_risk: ['Plans at risk', 'ప్రమాదంలో ఉన్న ప్రణాళికలు', 'जोखिम वाली योजनाएँ'],
  academic_actual_progress: ['Average recorded progress (%)', 'నమోదైన సగటు పురోగతి (%)', 'दर्ज औसत प्रगति (%)'],
  academic_expected_progress: ['Average expected progress (%)', 'ఆశించిన సగటు పురోగతి (%)', 'अपेक्षित औसत प्रगति (%)'],
  unread_notifications: ['Unread notifications', 'చదవని నోటిఫికేషన్లు', 'अपठित सूचनाएँ'],
  active_students: ['Active students', 'చురుకైన విద్యార్థులు', 'सक्रिय विद्यार्थी'],
  active_staff: ['Active staff', 'చురుకైన సిబ్బంది', 'सक्रिय कर्मचारी'],
  active_routes: ['Active routes', 'సక్రియ మార్గాలు', 'सक्रिय मार्ग'],
  active_buses: ['Active buses', 'సక్రియ బస్సులు', 'सक्रिय बसें'],
  submitted_applications: ['Submitted applications', 'సమర్పించిన దరఖాస్తులు', 'जमा आवेदन'],
  staff_present: ['Present marks', 'హాజరు నమోదులు', 'उपस्थित दर्ज'],
  staff_absent: ['Absent marks', 'గైర్హాజరు నమోదులు', 'अनुपस्थित दर्ज'],
  staff_late: ['Late marks', 'ఆలస్యపు నమోదులు', 'देर से आए दर्ज'],
  staff_half_day: ['Half-day marks', 'అర్ధదిన నమోదులు', 'आधे दिन के दर्ज'],
  published_exams: ['Exams with published results', 'ఫలితాలు ప్రచురించిన పరీక్షలు', 'प्रकाशित परिणाम वाली परीक्षाएँ'],
  pending_approvals: ['Pending requests you can review', 'మీరు సమీక్షించగల పెండింగ్ అభ్యర్థనలు', 'समीक्षा योग्य लंबित अनुरोध'],
} as const;

export async function getModuleSummary(
  db: Database, actor: Actor, ir: Summary, access: { roles: string[]; permissions: string[] },
) {
  const { intent, time_range, locale } = ir;
  const { schoolId, userId } = actor;
  const parameters = intent === 'administration.pending_approvals' ? [schoolId, allowedApprovalTypes(access)]
    : intent === 'notifications.unread' ? [schoolId, userId]
      : intent === 'academics.progress' ? [schoolId, time_range.from]
        : intent === 'admissions.document_review' || intent === 'school.overview' || intent === 'transport.summary' ? [schoolId]
      : [schoolId, time_range.from, time_range.to];
  const [row] = await db.query(statements[intent], parameters);
  const values = z.partialRecord(z.enum(Object.keys(metrics) as [keyof typeof metrics, ...(keyof typeof metrics)[]]), z.unknown()).parse(row);
  const percent = z.coerce.number().min(0).max(100).nullable();
  const localeIndex = { 'en-IN': 0, 'te-IN': 1, 'hi-IN': 2 } as const;
  const rows = Object.entries(values).map(([key, value]) => ({
    key, value: key === 'academic_actual_progress' || key === 'academic_expected_progress' ? percent.parse(value) : count.parse(value),
    label: metrics[key as keyof typeof metrics][localeIndex[locale]],
  }));
  const recordCount = intent === 'academics.progress'
    ? count.parse(values.academic_plans)
    : rows.reduce((total, metric) => total + (metric.value ?? 0), 0);
  return { metrics: rows, recordCount };
}
