// Mirrored in the backend and Expo worktrees. Keep identical; contract.test.js verifies parity.
import { z } from 'zod';

export const localeSchema = z.enum(['en-IN', 'te-IN', 'hi-IN']);
export type Locale = z.infer<typeof localeSchema>;
export const extendedIntents = ['notices.status', 'certificates.issued', 'diary.coverage', 'calendar.upcoming', 'exams.missing_marks', 'academics.syllabus_coverage', 'academics.assignment_completion', 'students.intervention_status'] as const;
export const reportsV2 = 'application/vnd.schoolims.copilot-v2+json';
export const intent = z.enum([
  ...extendedIntents,
  'admissions.document_review', 'fees.class_defaulters',
  'admissions.enquiries_summary',
  'staff.pending_leave',
  'complaints.pending_summary',
  'administration.attention_items',
  'admissions.enrollment_comparison',
  'library.overdue_loans',
  'attendance.daily_trend', 'fees.payment_methods', 'attendance.class_breakdown', 'attendance.period_trend',
  'fees.period_trend', 'attendance.student_summary', 'academics.teacher_workload', 'admissions.application_growth',
  'exams.section_performance', 'attendance.warning_summary', 'academics.progress', 'notifications.unread',
  'students.profile', 'academics.timetable', 'school.overview', 'transport.summary',
  'admissions.submitted_summary', 'staff.attendance_summary', 'exams.publication_summary',
  'administration.pending_approvals', 'documents.search_events', 'fees.overdue_school_fees',
  'attendance.absent_with_overdue_school_fees', 'fees.collection_summary', 'attendance.count_absent',
  'attendance.summary', 'attendance.list_absent', 'attendance.compare_classes',
  'attendance.unmarked_classes', 'staff.on_leave', 'admissions.stage_summary',
  'transport.route_capacity', 'administration.approvals_breakdown', 'students.parent_meeting_brief',
  'academics.uncovered_periods', 'academics.plans_behind', 'accounts.approved_expenses', 'school.management_report', 'exams.compare_sections', 'attendance.repeated_absences', 'school.morning_briefing', 'exams.schedule', 'transport.morning_trip_exceptions',
]);
const n = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const periodCount = z.object({ from: z.iso.date(), to: z.iso.date(), count: n });
const percentage = z.number().min(0).max(100).nullable();
const version = z.literal('1.0');
export const conversation = z.object({
  id: z.uuid(), last_intent: intent.nullable(), updated_at: z.iso.datetime(), expires_at: z.iso.datetime(),
});
export const capabilities = z.object({
  version, android_whisper: z.boolean().optional(), language_assistance: z.boolean().optional(), telugu_voice: z.boolean().optional(), intents: z.array(intent), reports: z.array(z.object({ intent, includes: z.string(), tables: z.array(z.string()), periods: z.string().optional(), max_results: n.optional(), examples: z.object({ 'en-IN': z.array(z.string()), 'te-IN': z.array(z.string()), 'hi-IN': z.array(z.string()) }).optional() })).optional(),
  languages: z.array(z.object({ locale: localeSchema, examples: z.array(z.string()), attendance_followups: z.array(z.string()).optional() })),
});
const attendanceCounts = z.object({ records: n, present: n, absent: n, late: n, half_day: n, attendance_percentage: percentage,
});
const rollup = attendanceCounts.extend({ label: z.string() });
const calendarDateRange = z.object({ from: z.iso.date(), to: z.iso.date() });
const money = z.string().regex(/^-?\d+\.\d{2}$/);
const feeTotals = z.object({
  total_collected: money, transaction_count: n,
  ledgers: z.array(z.object({ ledger: z.enum(['tuition', 'transport', 'arrears']),
    total_collected: money, transaction_count: n })).length(3),
});
const feePeriod = feeTotals.extend(calendarDateRange.shape);
const source = z.object({
  module: z.enum(['library', 'accounts', 'attendance', 'fees', 'attendance_and_fees', 'dashboard', 'transport', 'admissions', 'staff', 'exams', 'administration', 'documents', 'students', 'timetable', 'academics', 'notifications']),
  retrieved_at: z.iso.datetime(), date_range: calendarDateRange,
  filters: z.array(z.object({ grade: n, section: z.string().optional() })).optional(), record_count: n, calculation: z.string(), calculation_version: version, limitations: z.array(z.string()).max(4).optional(), tables: z.array(z.string()).optional(),
});
const moduleMetrics = z.array(z.object({ key: z.string(), label: z.string(), value: z.number().nonnegative().nullable() })).max(4);
const managementWindow = z.object({
  attendance: attendanceCounts.extend({ source }),
  fees: feeTotals.extend({ source }),
  admissions: z.object({ submitted: n, source }),
});
const registers = z.object({ registers_expected: z.boolean(), class_count: n, incomplete: z.boolean(),
  classes: z.array(z.object({ class_name: z.string(), section_name: z.string(), enrolled_count: n, marked_count: n.optional(), missing_count: n.optional() })).max(30) });
const approvalTypes = z.object({ pending_count: n, types: z.array(z.object({ type: z.string(), count: n,
  under_one_day: n, one_to_six_days: n, seven_days_or_more: n, unknown_age: n })).max(10) });
const examSchedule = z.object({ paper_count: n, incomplete: z.boolean(),
  papers: z.array(z.object({ exam: z.string(), subject: z.string(), class_name: z.string(), section_name: z.string().nullable(),
    date: z.iso.date(), starts_at: z.string().nullable() })).max(24) });
const transportExceptions = z.object({ route_count: n, recorded_route_count: n, exception_count: n, incomplete: z.boolean(),
  routes: z.array(z.object({ route_name: z.string(), status: z.enum(['scheduled', 'cancelled', 'unrecorded', 'unknown']),
    last_updated_at: z.iso.datetime().nullable() })).max(20) });
const message = z.object({ version, message_id: z.uuid(), locale: localeSchema, text: z.string() });
export const outputFormats = {
  "notices.status": 'operations_report',
  "certificates.issued": 'operations_report',
  "diary.coverage": 'operations_report',
  "calendar.upcoming": 'operations_report',
  "exams.missing_marks": 'operations_report',
  "academics.syllabus_coverage": 'operations_report',
  "academics.assignment_completion": 'operations_report',
  "students.intervention_status": 'operations_report',

  "admissions.document_review": "module_summary",
  "fees.class_defaulters": "class_fee_defaulters",
  "admissions.enquiries_summary": "admission_enquiries",
  "staff.pending_leave": "staff_pending_leave",
  "complaints.pending_summary": "pending_complaints",
  "administration.attention_items": "attention_items",
  "admissions.enrollment_comparison": "enrollment_comparison",
  "library.overdue_loans": "overdue_library_loans",
  "academics.uncovered_periods": "uncovered_periods",
  "academics.plans_behind": "plans_behind",
  "accounts.approved_expenses": "approved_expenses",
  "school.management_report": "management_report",
  "exams.compare_sections": "exam_cohort_comparison",
  "attendance.repeated_absences": "repeated_absences",
  "exams.schedule": "scheduled_exams",
  "transport.morning_trip_exceptions": "morning_trip_exceptions",
  "attendance.unmarked_classes": "unmarked_classes",
  "staff.on_leave": "staff_leave_list",
  "admissions.stage_summary": "admission_stages",
  "transport.route_capacity": "route_capacity",
  "administration.approvals_breakdown": "approvals_breakdown",
  "school.morning_briefing": "morning_briefing",
  "attendance.daily_trend": "daily_attendance",
  "fees.payment_methods": "fee_payment_methods",
  "attendance.class_breakdown": "class_attendance",
  "attendance.period_trend": "attendance_trend",
  "fees.period_trend": "fee_trend",
  "attendance.student_summary": "student_attendance",
  "academics.teacher_workload": "teacher_workload",
  "admissions.application_growth": "application_growth",
  "exams.section_performance": "exam_performance",
  "attendance.warning_summary": "attendance_warnings",
  "students.profile": "student_profile",
  "academics.timetable": "timetable",
  "documents.search_events": "document_matches",
  "fees.collection_summary": "financial_summary",
  "fees.overdue_school_fees": "school_fee_dues",
  "attendance.absent_with_overdue_school_fees": "school_fee_dues",
  "attendance.count_absent": "kpi",
  "attendance.summary": "kpi",
  "attendance.list_absent": "table",
  "attendance.compare_classes": "comparison",
  "academics.progress": "module_summary",
  "notifications.unread": "module_summary",
  "school.overview": "module_summary",
  "transport.summary": "module_summary",
  "admissions.submitted_summary": "module_summary",
  "staff.attendance_summary": "module_summary",
  "exams.publication_summary": "module_summary",
  "administration.pending_approvals": "module_summary",
  "students.parent_meeting_brief": "parent_meeting_brief"
} as const satisfies Record<z.infer<typeof intent>, string>;
export const replySchema = z.discriminatedUnion('status', [
  message.extend({ status: z.literal('clarification'), code: z.string(), suggestion: z.string().optional() }),
  message.extend({
    status: z.literal('answer'), intent,
    answer: z.union([
      z.object({ format: z.literal('operations_report'), data_available: z.boolean(), incomplete: z.boolean(),
        metrics: z.array(z.object({ key: z.string(), label: z.string(), value: n.nullable() })).max(6),
        entries: z.array(z.object({ label: z.string(), date: z.iso.date().optional(), detail: z.string().optional(), value: n.optional() })).max(20) }),
      z.object({ format: z.literal('class_fee_defaulters'), currency: z.literal('INR'), as_of: z.iso.date(),
        defaulters_count: n, total_outstanding: money, class_count: n, incomplete: z.boolean(),
        classes: z.array(z.object({ class_name: z.string(), defaulters_count: n, outstanding_amount: money })).max(20) }),
      z.object({ format: z.literal('admission_enquiries'), total_enquiries: n, new_enquiries: n, converted_enquiries: n,
        stages: z.array(z.object({ stage: z.string(), count: n })).max(10) }),
      z.object({ format: z.literal('staff_pending_leave'), scope: z.string(), pending_count: n, incomplete: z.boolean().optional(),
        leaves: z.array(z.object({ applicant_name: z.string(), leave_type: z.string(), start_date: z.iso.date(),
          end_date: z.iso.date(), half_day: z.boolean(), reason: z.string() })).max(25) }),
      z.object({ format: z.literal('pending_complaints'), scope: z.string(), incomplete: z.boolean(), total_pending: n, open_count: n, in_progress_count: n,
        complaints: z.array(z.object({ ticket_no: z.string().nullable(), title: z.string(), category: z.string().nullable(),
          priority: z.string(), status: z.string(), created_at: z.string(), raised_by_name: z.string() })).max(25) }),
      z.object({ format: z.literal('attention_items'), scope: z.string(), incomplete: z.boolean(), pending_leaves_count: n, open_complaints_count: n, pending_approvals_count: n,
        pending_leaves: z.array(z.object({ applicant_name: z.string(), leave_type: z.string(), start_date: z.iso.date(), end_date: z.iso.date() })).max(5),
        urgent_complaints: z.array(z.object({ ticket_no: z.string().nullable(), title: z.string(), priority: z.string(), status: z.string() })).max(5),
        pending_approvals: z.array(z.object({ type: z.string(), count: n })).max(5) }),
      z.object({ format: z.literal('enrollment_comparison'), current: periodCount, previous: periodCount, change: z.number().int(), current_source: source, previous_source: source }),
      z.object({ format: z.literal('overdue_library_loans'), as_of: z.iso.date(), loan_count: n, borrower_count: n,
        oldest_due_date: z.iso.date().nullable(), incomplete: z.boolean(),
        loans: z.array(z.object({ title: z.string(), accession_no: z.string(), borrower: z.string(), due_date: z.iso.date(), overdue_days: n })).max(20) }),
      z.object({ format: z.literal('daily_attendance'), scope_label: z.string(),
        days: z.array(attendanceCounts.extend({ date: z.iso.date() })).max(31) }),
      z.object({ format: z.literal('fee_payment_methods'), currency: z.literal('INR'),
        methods: z.array(z.object({ ledger: z.enum(['tuition', 'transport', 'arrears']).optional(), method: z.enum(['cash', 'card', 'upi', 'bank_transfer', 'cheque', 'online']),
          transaction_count: n, total_collected: money })).max(18) }),
      z.object({ format: z.literal('attendance_trend'), period: z.enum(['month', 'quarter']),
        scope_label: z.string(), change_pp: z.number().nullable(),
        periods: z.array(attendanceCounts.extend(calendarDateRange.shape)).length(2) }),
      z.object({ format: z.literal('fee_trend'), period: z.enum(['month', 'quarter']), currency: z.literal('INR'),
        previous: feePeriod, current: feePeriod, change: money }),
      attendanceCounts.extend({ format: z.literal('student_attendance'), student_name: z.string() }),
      z.object({ format: z.literal('class_attendance'), class_count: n, incomplete: z.boolean(),
        classes: z.array(attendanceCounts.extend({ class_name: z.string() })).max(20) }),
      z.object({ format: z.literal('teacher_workload'), calendar_days: n.max(7).optional(), scheduled_days: n.max(7).optional(), teacher_count: n, period_count: n, incomplete: z.boolean(),
        reason: z.string().nullable(), teachers: z.array(z.object({ teacher: z.string(), periods: n })).max(50) }),
      z.object({ format: z.literal('application_growth'), period: z.enum(['month', 'quarter']),
        current: periodCount, previous: periodCount, change: z.number().int(), growth_percentage: z.number().nullable() }),
      z.object({ format: z.literal('exam_performance'), exam: z.string(), incomplete: z.boolean(),
        subjects: z.array(z.object({ subject: z.string(), graded: n, average_marks: z.number().nonnegative().nullable(),
          maximum_marks: z.number().positive(), average_percentage: percentage })).max(24) }),
      z.object({ format: z.literal('attendance_warnings'), evaluated: n, warning: n, critical: n,
        rule: z.object({ warning_threshold: percentage, critical_threshold: percentage, min_total_days: n, revision: z.string() }) }),
      z.object({ format: z.literal('student_profile'), student: z.object({
        name: z.string(), admission_no: z.string(), admission_date: z.iso.date().nullable(),
        class_name: z.string().nullable(), section_name: z.string().nullable(),
      }) }),
      z.object({ format: z.literal('timetable'), label: z.string(), incomplete: z.boolean(), reason: z.string().nullable(),
        slots: z.array(z.object({ period: n, subject: z.string(), teacher: z.string().nullable(),
          starts_at: z.string(), ends_at: z.string(), room: z.string().nullable() })).max(24) }),
      z.object({ format: z.literal('module_summary'),
        metrics: z.array(z.object({ key: z.string(), label: z.string(), value: z.number().nonnegative().nullable() })).max(4) }),
      z.object({ format: z.literal('document_matches'), documents: z.array(z.object({
        id: z.uuid(), title: z.string(), event_id: z.uuid(), event_title: z.string(), version: n,
        page: n.nullable(), location_kind: z.enum(['page', 'section']).nullable(),
        excerpt: z.string().nullable(), indexed: z.boolean(),
      })).max(20) }),
      z.object({ format: z.literal('school_fee_dues'), currency: z.literal('INR'), as_of: z.iso.date(), minimum_due: money.optional(),
        total_due: z.string().regex(/^\d+\.\d{2}$/), student_count: n, incomplete: z.boolean(),
        students: z.array(z.object({ name: z.string(), due: z.string().regex(/^\d+\.\d{2}$/) })).max(50) }),
      feeTotals.extend({ format: z.literal('financial_summary'), currency: z.literal('INR'), comparison: feePeriod.optional() }),
      z.object({ format: z.literal('kpi'), label: z.string(), absent: n, records: n }),
      z.object({ format: z.enum(['kpi', 'comparison']), rows: z.array(rollup).max(2) }),
      z.object({ format: z.literal('table'), records: n, absent: n, incomplete: z.boolean(),
        students: z.array(z.object({ name: z.string(), class_name: z.string(), section_name: z.string() })).max(50) }),
      registers.extend({ format: z.literal('unmarked_classes') }),
      z.object({ format: z.literal('staff_leave_list'), staff_count: n, incomplete: z.boolean(),
        staff: z.array(z.object({ name: z.string(), leave_type: z.string(), half_day: z.boolean() })).max(25) }),
      z.object({ format: z.literal('admission_stages'), total_applications: n,
        stages: z.array(z.object({ stage: z.string(), count: n })).max(10) }),
      z.object({ format: z.literal('route_capacity'), route_count: n, incomplete: z.boolean(),
        routes: z.array(z.object({ route_name: z.string(), bus_no: z.string().nullable(),
          capacity: n.nullable(), assigned_students: n, is_over_capacity: z.boolean().nullable() })).max(20) }),
      approvalTypes.extend({ format: z.literal('approvals_breakdown') }),
      z.object({ format: z.literal('parent_meeting_brief'),
        student: z.object({ name: z.string(), admission_no: z.string(), admission_date: z.iso.date().nullable(),
          class_name: z.string().nullable(), section_name: z.string().nullable() }),
        period_name: z.string(), attendance: attendanceCounts.extend({ source }),
        exams: z.object({ exam_papers_graded: n, average_exam_percentage: percentage, source,
          papers: z.array(z.object({ exam: z.string(), subject: z.string(), published_on: z.iso.date(),
            marks_obtained: z.number().nonnegative(), max_marks: z.number().positive() })).max(12) }).nullable(),
        interventions: z.object({ record_count: n, source,
          interventions: z.array(z.object({ action_type: z.string(), status: z.string(), start_date: z.iso.date() })).max(12) }) }),
      z.object({ format: z.literal('uncovered_periods'), scheduled_count: n, uncovered_count: n, uncertain_count: n,
        incomplete: z.boolean(), reason: z.string().nullable(),
        slots: z.array(z.object({ class_name: z.string(), section_name: z.string(), subject: z.string(), period: n,
          starts_at: z.string(), ends_at: z.string(), coverage: z.enum(['uncovered', 'half_day_unknown']) })).max(24) }),
      z.object({ format: z.literal('plans_behind'), scope_label: z.string(), plan_count: n, tracked_count: n,
        behind_count: n, incomplete: z.boolean(),
        plans: z.array(z.object({ class_name: z.string(), section_name: z.string(), subject: z.string(),
          actual_progress: z.number(), expected_progress: z.number(), gap_pp: z.number(), projected_delay_days: z.number().int(),
          calculated_at: z.iso.datetime() })).max(24) }),
      z.object({ format: z.literal('approved_expenses'), currency: z.literal('INR'), total: money,
        record_count: n, category_count: n, incomplete: z.boolean(),
        categories: z.array(z.object({ category: z.string(), amount: money, approved_count: n, paid_count: n })).max(20) }),
      z.object({ format: z.literal('management_report'), current: managementWindow, previous: managementWindow.nullable(),
        academics: z.object({ metrics: moduleMetrics, source }) }),
      z.object({ format: z.literal('exam_cohort_comparison'), exam: z.string(), subject: z.string(),
        publication_date: z.iso.date(), cohorts: z.array(z.object({ label: z.string(), paper_date: z.iso.date().nullable(),
          maximum_marks: z.number().positive(), expected: n.nullable(), graded: n, absent: n, missing: n.nullable(),
          average_marks: z.number().nonnegative().nullable(), average_percentage: percentage, pass_percentage: percentage })).length(2) }),
      z.object({ format: z.literal('repeated_absences'), scope_label: z.string(), minimum: n, student_count: n,
        record_count: n, working_days: n, days_with_marks: n, incomplete: z.boolean(),
        students: z.array(z.object({ name: z.string(), absent_days: n, dates: z.array(z.iso.date()).max(31) })).max(50) }),
      examSchedule.extend({ format: z.literal('scheduled_exams') }),
      transportExceptions.extend({ format: z.literal('morning_trip_exceptions') }),
      z.object({ format: z.literal('morning_briefing'),
        student_attendance: attendanceCounts.extend({ source }).nullable(),
        staff_attendance: z.object({ metrics: moduleMetrics, source }).nullable(),
        registers: registers.extend({ source }).nullable(),
        exams: examSchedule.extend({ source }).nullable(),
        transport: transportExceptions.extend({ source }).nullable(),
        approvals: approvalTypes.extend({ source }).nullable(),
        historical_approvals_unavailable: z.boolean() }),
    ]),
    visualization: z.discriminatedUnion('metric', [
      z.object({ type: z.literal('bar'), metric: z.literal('attendance_percentage'),
        values: z.array(z.object({ label: z.string(), value: percentage })).max(31) }),
      z.object({ type: z.literal('bar'), metric: z.literal('submitted_applications'),
        values: z.array(z.object({ label: z.string(), value: n })).length(2) }),
      z.object({ type: z.literal('bar'), metric: z.literal('absent'),
        values: z.array(z.object({ label: z.string(), value: n.nullable() })).max(2) }),
    ]).nullable(),
    source,
  }),
]).superRefine((reply, ctx) => {
  if (reply.status !== 'answer') return;
  if (reply.answer.format !== outputFormats[reply.intent]
    || (reply.intent === 'attendance.count_absent' && !('absent' in reply.answer))
    || (reply.intent === 'attendance.summary' && !('rows' in reply.answer))) {
    ctx.addIssue({ code: 'custom', message: 'Answer does not match the registered operation', path: ['answer', 'format'] });
  }
});

export type Reply = z.infer<typeof replySchema>;
export type Conversation = z.infer<typeof conversation>;
