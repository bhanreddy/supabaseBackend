import { z } from 'zod';
import { extendedIntents } from './wireSchema.js';

export const version = '1.0' as const;
export const locales = ['en-IN', 'te-IN', 'hi-IN'] as const;
export const localeSchema = z.enum(locales);
export type Locale = z.infer<typeof localeSchema>;
export const identifier = z.uuid();
export const schoolIdSchema = z.union([z.number(), z.string().regex(/^[1-9]\d{0,9}$/).transform(Number)])
  .pipe(z.number().int().positive().max(2147483647));
export const day = z.iso.date().refine(value => value >= '1900-01-01');
const rangeSchema = z.strictObject({ from: day, to: day }).refine(({ from, to }) => {
  const elapsed = Date.parse(to) - Date.parse(from);
  return elapsed >= 0 && elapsed < 31 * 86_400_000;
});
export type DateRange = z.infer<typeof rangeSchema>;

export const scopeSchema = z.strictObject({
  grade: z.number().int().min(1).max(12),
  section: z.string().regex(/^[A-Z]$/).optional(),
});
export type Scope = z.infer<typeof scopeSchema>;

const base = { version: z.literal(version), entity: z.literal('student'), time_range: rangeSchema, locale: localeSchema };
const moduleSummary = { ...base, entity: z.literal('school'), filters: z.tuple([]), output: z.literal('module_summary') };
export const documentTerms = z.string().min(2).max(100).regex(/^[\p{L}\p{M}\p{N} '-]+$/u).refine(value => /[\p{L}\p{N}]/u.test(value));
export const admissionRef = z.string().regex(/^[a-z0-9][a-z0-9/_-]{0,49}$/);
export const parentPeriod = z.enum(['academic_year', 'this_term', 'last_term']);
export type ParentPeriod = z.infer<typeof parentPeriod>;
export const calendarPeriod = z.enum(['month', 'quarter']);
export type CalendarPeriod = z.infer<typeof calendarPeriod>;
export const canonicalSchema = z.discriminatedUnion('intent', [
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.enum(extendedIntents),
    filters: z.tuple([scopeSchema]).or(z.tuple([])), output: z.literal('operations_report'),
    reference: documentTerms.optional(), reference_id: identifier.optional() }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('fees.class_defaulters'), filters: z.tuple([]), output: z.literal('class_fee_defaulters') }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('admissions.enquiries_summary'), filters: z.tuple([]), output: z.literal('admission_enquiries') }),
  z.strictObject({ ...base, entity: z.literal('staff'), intent: z.literal('staff.pending_leave'), filters: z.tuple([]), output: z.literal('staff_pending_leave'), limit: z.literal(25) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('complaints.pending_summary'), filters: z.tuple([]), output: z.literal('pending_complaints'), limit: z.literal(25) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('administration.attention_items'), filters: z.tuple([]), output: z.literal('attention_items') }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('admissions.enrollment_comparison'), filters: z.tuple([]), output: z.literal('enrollment_comparison') }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('library.overdue_loans'), filters: z.tuple([]), output: z.literal('overdue_library_loans'), limit: z.literal(20) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('academics.uncovered_periods'),
    filters: z.tuple([]), output: z.literal('uncovered_periods'), limit: z.literal(24) }),
  z.strictObject({ ...base, entity: z.literal('class_section'), intent: z.literal('academics.plans_behind'),
    filters: z.tuple([scopeSchema]).or(z.tuple([])), output: z.literal('plans_behind'), limit: z.literal(24) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('accounts.approved_expenses'),
    filters: z.tuple([]), output: z.literal('approved_expenses'), limit: z.literal(20) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('school.management_report'),
    filters: z.tuple([]), output: z.literal('management_report'), compare_last_year: z.boolean() }),
  z.strictObject({ ...base, entity: z.literal('class_section'), intent: z.literal('exams.compare_sections'),
    filters: z.tuple([scopeSchema.required({ section: true }), scopeSchema.required({ section: true })]),
    subject: z.union([documentTerms, z.strictObject({ subject_id: identifier })]), output: z.literal('exam_cohort_comparison') }),
  z.strictObject({ ...base, intent: z.literal('attendance.repeated_absences'),
    filters: z.tuple([scopeSchema]).or(z.tuple([])), minimum: z.number().int().min(2).max(31),
    output: z.literal('repeated_absences'), limit: z.literal(50) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('exams.schedule'),
    filters: z.tuple([]), output: z.literal('scheduled_exams'), limit: z.literal(24) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('transport.morning_trip_exceptions'),
    filters: z.tuple([]), output: z.literal('morning_trip_exceptions'), limit: z.literal(20) }),
  z.strictObject({ ...base, entity: z.literal('class_section'), intent: z.literal('attendance.unmarked_classes'),
    filters: z.tuple([]), register_mode: z.enum(['unmarked', 'incomplete']).optional(), output: z.literal('unmarked_classes'), limit: z.literal(30) }),
  z.strictObject({ ...base, entity: z.literal('staff'), intent: z.literal('staff.on_leave'),
    filters: z.tuple([]), output: z.literal('staff_leave_list'), limit: z.literal(25) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('admissions.stage_summary'),
    filters: z.tuple([]), output: z.literal('admission_stages'), limit: z.literal(10) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('transport.route_capacity'),
    filters: z.tuple([]), route_reference: documentTerms.optional(), output: z.literal('route_capacity'), limit: z.literal(20) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('administration.approvals_breakdown'),
    filters: z.tuple([]), output: z.literal('approvals_breakdown'), limit: z.literal(10) }),
  z.strictObject({ ...base, intent: z.literal('students.parent_meeting_brief'), filters: z.tuple([]),
    student: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('admission'), value: admissionRef }),
      z.strictObject({ kind: z.literal('name'), value: documentTerms }),
    ]), period: parentPeriod, output: z.literal('parent_meeting_brief') }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('school.morning_briefing'),
    filters: z.tuple([]), output: z.literal('morning_briefing') }),
  z.strictObject({ ...base, intent: z.literal('attendance.daily_trend'),
    filters: z.tuple([scopeSchema]).or(z.tuple([])), output: z.literal('daily_attendance') }),
  z.strictObject({ ...base, entity: z.literal('fee_transaction'), intent: z.literal('fees.payment_methods'),
    filters: z.tuple([]), by_ledger: z.boolean().optional(), output: z.literal('fee_payment_methods') }),
  z.strictObject({ ...base, intent: z.literal('attendance.class_breakdown'),
    filters: z.tuple([]), output: z.literal('class_attendance'), limit: z.literal(20) }),
  z.strictObject({ ...base, intent: z.literal('attendance.period_trend'), period: calendarPeriod,
    filters: z.tuple([scopeSchema]).or(z.tuple([])), output: z.literal('attendance_trend') }),
  z.strictObject({ ...base, entity: z.literal('fee_transaction'), intent: z.literal('fees.period_trend'),
    period: calendarPeriod, filters: z.tuple([]), output: z.literal('fee_trend') }),
  z.strictObject({ ...base, intent: z.literal('attendance.student_summary'), filters: z.tuple([]),
    admission_no: admissionRef, output: z.literal('student_attendance') }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('academics.teacher_workload'),
    filters: z.tuple([]), output: z.literal('teacher_workload'), limit: z.literal(50) }),
  z.strictObject({ ...base, entity: z.literal('school'), intent: z.literal('admissions.application_growth'),
    filters: z.tuple([]), period: z.enum(['month', 'quarter']), output: z.literal('application_growth') }),
  z.strictObject({ ...base, entity: z.literal('class_section'), intent: z.literal('exams.section_performance'),
    filters: z.tuple([scopeSchema.required({ section: true })]), output: z.literal('exam_performance'), limit: z.literal(24) }),
  z.strictObject({ ...base, intent: z.literal('attendance.warning_summary'),
    filters: z.tuple([scopeSchema]).or(z.tuple([])), output: z.literal('attendance_warnings') }),
  z.strictObject({ ...moduleSummary, intent: z.literal('academics.progress') }),
  z.strictObject({ ...moduleSummary, intent: z.literal('notifications.unread') }),
  z.strictObject({ ...base, intent: z.literal('students.profile'), filters: z.tuple([]),
    admission_no: admissionRef, output: z.literal('student_profile') }),
  z.strictObject({ ...base, entity: z.literal('class_section'), intent: z.literal('academics.timetable'),
    filters: z.tuple([scopeSchema.required({ section: true })]), output: z.literal('timetable'), limit: z.literal(24) }),
  z.strictObject({ ...base, entity: z.literal('event_document'), intent: z.literal('documents.search_events'),
    filters: z.tuple([]), terms: documentTerms, output: z.literal('document_matches'), limit: z.literal(20) }),
  z.strictObject({ ...moduleSummary, intent: z.literal('school.overview') }),
  z.strictObject({ ...moduleSummary, intent: z.literal('transport.summary') }),
  z.strictObject({ ...moduleSummary, intent: z.literal('admissions.submitted_summary') }),
  z.strictObject({ ...moduleSummary, intent: z.literal('admissions.document_review') }),
  z.strictObject({ ...moduleSummary, intent: z.literal('staff.attendance_summary') }),
  z.strictObject({ ...moduleSummary, intent: z.literal('exams.publication_summary') }),
  z.strictObject({ ...moduleSummary, intent: z.literal('administration.pending_approvals') }),
  z.strictObject({ ...base, entity: z.literal('fee_transaction'), intent: z.literal('fees.collection_summary'), filters: z.tuple([]), comparison_range: rangeSchema.optional(), output: z.literal('financial_summary') }),
  z.strictObject({ ...base, intent: z.literal('fees.overdue_school_fees'), minimum_due: z.string().regex(/^(?:0|[1-9]\d{0,8})\.\d{2}$/).optional(), filters: z.tuple([scopeSchema]).or(z.tuple([])), output: z.literal('school_fee_dues'), limit: z.literal(50) }),
  z.strictObject({ ...base, intent: z.literal('attendance.absent_with_overdue_school_fees'), filters: z.tuple([scopeSchema]).or(z.tuple([])), output: z.literal('school_fee_dues'), limit: z.literal(50) }),
  z.strictObject({ ...base, intent: z.literal('attendance.count_absent'), filters: z.tuple([scopeSchema]).or(z.tuple([])), output: z.literal('kpi') }),
  z.strictObject({ ...base, intent: z.literal('attendance.summary'), filters: z.tuple([scopeSchema]).or(z.tuple([])), output: z.literal('kpi') }),
  z.strictObject({ ...base, intent: z.literal('attendance.list_absent'), filters: z.tuple([scopeSchema]).or(z.tuple([])), output: z.literal('table'), limit: z.literal(50) }),
  z.strictObject({ ...base, intent: z.literal('attendance.compare_classes'), filters: z.tuple([scopeSchema, scopeSchema]), metric: z.enum(['absent', 'attendance_percentage']), output: z.literal('comparison') }),
]).superRefine((ir, ctx) => {
  if (ir.output === 'operations_report') {
    const scoped = ['diary.coverage', 'academics.syllabus_coverage', 'academics.assignment_completion', 'students.intervention_status'];
    if ((!scoped.includes(ir.intent) && ir.filters.length)
      || (ir.intent === 'exams.missing_marks' ? Number(!!ir.reference) + Number(!!ir.reference_id) !== 1 : ir.reference || ir.reference_id)) {
      ctx.addIssue({ code: 'custom', message: 'Report filter or reference is unsupported' });
    }
  }
  if (ir.intent === 'academics.teacher_workload' && Date.parse(ir.time_range.to) - Date.parse(ir.time_range.from) >= 7 * 86400000) {
    ctx.addIssue({ code: 'custom', message: 'Workload requires at most seven calendar dates' });
  }
  if ((ir.intent === 'exams.section_performance' || ir.intent === 'academics.timetable' || ir.intent === 'attendance.count_absent' || ir.intent === 'attendance.list_absent'
    || ir.intent === 'fees.overdue_school_fees' || ir.intent === 'attendance.absent_with_overdue_school_fees'
    || ir.intent === 'academics.uncovered_periods' || ir.intent === 'academics.plans_behind' || ir.intent === 'transport.morning_trip_exceptions' || ir.intent === 'attendance.unmarked_classes' || ir.intent === 'staff.on_leave' || ir.intent === 'school.morning_briefing'
    || ir.intent === 'fees.class_defaulters' || ir.intent === 'admissions.enquiries_summary' || ir.intent === 'staff.pending_leave' || ir.intent === 'complaints.pending_summary' || ir.intent === 'administration.attention_items'
    || (ir.intent === 'attendance.compare_classes' && ir.metric === 'absent')) && ir.time_range.from !== ir.time_range.to) {
    ctx.addIssue({ code: 'custom', message: 'Single date required' });
  }
  if (ir.intent === 'exams.compare_sections'
    && (ir.filters[0].grade !== ir.filters[1].grade || ir.filters[0].section === ir.filters[1].section || ir.time_range.from !== ir.time_range.to)) {
    ctx.addIssue({ code: 'custom', message: 'Two different sections in the same grade and one as-of date required' });
  }
  if (ir.intent === 'attendance.compare_classes') {
    const [first, second] = ir.filters;
    if (first.grade === second.grade && (!first.section || !second.section || first.section === second.section)) {
      ctx.addIssue({ code: 'custom', message: 'Comparison scopes overlap' });
    }
  }
});
export type CanonicalQuery = z.infer<typeof canonicalSchema>;
export type Intent = CanonicalQuery['intent'];

// Only structural slots from an authorized report may survive a clarification.
export const pendingSchema = z.strictObject({
  awaiting: z.enum(['date_required', 'section_required', 'amount_required', 'exam_required']),
  intent: z.enum(['exams.missing_marks', 'attendance.summary', 'attendance.count_absent', 'attendance.list_absent', 'fees.collection_summary', 'fees.overdue_school_fees', 'academics.timetable', 'exams.section_performance']),
  locale: localeSchema, filters: z.array(scopeSchema).max(1), time_range: rangeSchema.optional(),
});
export type PendingQuestion = z.infer<typeof pendingSchema>;
export const conversationState = z.union([canonicalSchema, pendingSchema]);

export const clarificationSchema = z.enum(['unsupported', 'ambiguous', 'context_required', 'date_required', 'invalid_date', 'unknown_scope', 'section_required', 'student_not_found', 'rule_unavailable', 'exam_not_found', 'student_ambiguous', 'academic_period_unavailable', 'route_not_found', 'exam_needs_scope', 'fee_needs_ledger', 'amount_required', 'staff_needs_status', 'exam_required', 'exam_ambiguous']);
export type Clarification = z.infer<typeof clarificationSchema>;
export const requestSchema = z.strictObject({
  text: z.string().trim().min(1).max(300),
  locale: localeSchema.optional(),
  conversation_id: identifier.optional(),
  // The existing Expo API client sends this legacy hint. It is ignored.
  school_id: z.union([z.string().max(20), z.number().int()]).optional(),
});
export const emptyBody = requestSchema.pick({ school_id: true });
export const legacyQuery = z.strictObject({ school_id: z.string().max(20).optional() });

export const feedbackRating = z.enum(['helpful', 'unhelpful']);
export const feedbackRequest = emptyBody.extend({ conversation_id: identifier, message_id: identifier, rating: feedbackRating });
