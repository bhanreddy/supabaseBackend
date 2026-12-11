import { classDefaulters, enquiriesSummary, pendingStaffLeave, pendingComplaints, attentionItems } from './administrationReports.js';
import { getOverdueLibraryLoans } from './library.js';
import { completedPeriods, priorYearWindow } from './periods.js';
import { getParentInterventions, getParentResults, getParentWindow } from './parentBrief.js';
import { compareConvertedEnrollments, getApplicationGrowth } from './applicationGrowth.js';
import { getPlansBehind } from './academicReports.js';
import { getApprovedExpenses, getMorningTripExceptions, getScheduledExams } from './operationalReads.js';
import { compareExamSections, getExamPerformance } from './examPerformance.js';
import { getAdmissionStages, getApprovalsBreakdown, getRouteCapacity, getStaffOnLeave, getTeacherWorkload, getTimetable, getUncoveredPeriods, lookupStudent } from './schoolRecords.js';
import { searchEventDocuments } from './documentSearch.js';
import { getModuleSummary } from './moduleSummaries.js';
import { getFeeCollection, getFeePaymentMethods, getFeeTrend } from './fees.js';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { attendancePercentage } from './analytics.js';
import { version } from './contracts.js';
import { reportDetails, reportPeriod, reportVariants } from './reportSources.js';
import type { CanonicalQuery, Clarification, Intent, Locale } from './contracts.js';
import { getConversation, saveContext } from './conversation.js';
import { compile, packs } from './parser.js';
import { allowed, operations, plan } from './planner.js';
import { readExtendedReport } from './extendedReports.js';
import { extendedIntents } from './wireSchema.js';
import { getAbsentList, getAttendanceWarnings, getClassAttendance, getDailyAttendance, getOverdueSchoolFees, getRepeatedAbsences, getTallies, getUnmarkedClasses, resolveScopes } from './repository.js';
import type { Actor, Database, Target } from './repository.js';
import { templates } from './responses.js';
import { allowedApprovalTypes } from '../../services/approvalAccess.js';

type Membership = { roles: string[]; permissions: string[]; today: string; academic_planner_enabled?: boolean };
type Input = { text: string; locale?: Locale; conversation_id?: string };
const v2Intents = new Set<string>(extendedIntents);
type ExecuteOptions = { extended?: boolean; resolved?: CanonicalQuery; expectedMessageId?: string | null };
export function capabilities(membership: Membership, extended = false) {
  const intents = (Object.keys(operations) as Intent[]).filter(intent =>
    (extended || !v2Intents.has(intent)) && allowed(operations[intent], membership));
  return {
    version, intents,
    reports: intents.flatMap(intent => {
      const detail = reportDetails[intent];
      return [{ intent, ...detail, periods: reportPeriod(intent), max_results: operations[intent].maxResults, examples: reportVariants[intent] }];
    }),
    languages: packs.map(pack => {
      const yesterday = Object.keys(pack.dates).find(word => pack.dates[word] === 'yesterday') ?? 'yesterday';
      return {
        locale: pack.locale,
        examples: intents.flatMap(intent => {
          const pattern = intent === 'admissions.application_growth'
            ? pack.rules.monthly_admission_growth?.[0] : pack.rules[intent as keyof typeof operations]?.[0];
          if (!pattern) return [];
          let scope = 0;
          const month = Object.keys(pack.periods).find(word => pack.periods[word] === 'month')!;
          return [pattern.replace('$period', month).replace('$date', yesterday).replace('$terms', 'sports').replace('$admission', 'ADM-123').replace('$minimum', '3').replace('$subject', ({ 'en-IN': 'maths', 'te-IN': 'గణితం', 'hi-IN': 'गणित' })[pack.locale])
            .replace(/\$scope/g, () => scope++ === 0 ? 'Class 8 A' : intent === 'exams.compare_sections' ? 'Class 8 B' : 'Class 7 A')];
        }),
        attendance_followups: intents.includes('attendance.count_absent') ? pack.examples.slice(1) : [],
      };
    }),
    conversation_ttl_minutes: 30,
  };
}

async function executeRaw(db: Database, actor: Actor, membership: Membership, input: Input, options: ExecuteOptions) {
  const start = performance.now();
  const id = randomUUID();
  const base = { version, message_id: id };
  const conversation = input.conversation_id ? await getConversation(db, actor, input.conversation_id, true) : null;
  if (input.conversation_id && !conversation) return { error: 'CONVERSATION_NOT_FOUND' } as const;
  if (options.expectedMessageId !== undefined && conversation?.last_message_id !== options.expectedMessageId) {
    return { error: 'CONVERSATION_BUSY' } as const;
  }
  const last = conversation?.state;
  const context = last && (options.extended || !v2Intents.has(last.intent)) && allowed(operations[last.intent], membership) ? last : undefined;
  const previous = context && !('awaiting' in context) ? context : undefined;
  const pending = context && 'awaiting' in context ? context : undefined;
  const parseStart = performance.now();
  const parsed = options.resolved ? { ir: options.resolved } as ReturnType<typeof compile>
    : compile(input.text, membership.today, previous, input.locale, pending);
  const parser_ms = performance.now() - parseStart;
  const clarify = (code: Clarification, locale: Locale, suggestion?: string) => ({
    ...base, status: 'clarification', locale, code, text: templates[locale].clarify[code],
    suggestion, execution: { parser_ms, total_ms: performance.now() - start },
  } as const);
  if (!('ir' in parsed)) {
    if (!options.extended && parsed.pending && v2Intents.has(parsed.pending.intent)) return clarify('unsupported', parsed.locale);
    if (parsed.pending) {
      if (!allowed(operations[parsed.pending.intent], membership)) return { error: 'FORBIDDEN' } as const;
      if (conversation) await saveContext(db, actor, conversation.id, parsed.pending, id);
    }
    const proposed = parsed.suggestion && compile(parsed.suggestion, membership.today, previous, input.locale);
    const suggestion = proposed && 'ir' in proposed && plan(proposed.ir, membership) ? parsed.suggestion : undefined;
    return clarify(parsed.code, parsed.locale, suggestion);
  }
  if (!options.extended && v2Intents.has(parsed.ir.intent)) return clarify('unsupported', parsed.ir.locale);
  const resolutionStart = performance.now();
  const planned = plan(parsed.ir, membership);
  if (!planned) return { error: 'FORBIDDEN' } as const;
  const { ir, operation } = planned;
  const { locale, time_range } = ir;
  const text = templates[locale];
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const fetchedAt = new Date().toISOString();
  const sourceFor = (intent: keyof typeof operations, record_count: number, date_range = time_range) => ({
    module: operations[intent].module, date_range, record_count, retrieved_at: fetchedAt,
    calculation: operations[intent].calculation, calculation_version: version, limitations: [text.sourceFreshness], tables: reportDetails[intent]?.tables, filters: ir.filters,
  });
  if (ir.output === 'operations_report') {
    const matches = ir.filters.length ? await resolveScopes(db, actor.schoolId, ir.filters, time_range) : [];
    if (ir.filters.length && matches[0]?.length !== 1) {
      return clarify(matches[0]?.length ? 'ambiguous' : 'unknown_scope', locale);
    }
    const canManageNotices = membership.roles.includes('admin') || membership.permissions.includes('notices.manage');
    const extended = await readExtendedReport(db, actor.schoolId, membership.today, canManageNotices, ir, matches[0]?.[0]);
    if ('code' in extended) {
      if (conversation) await saveContext(db, actor, conversation.id, {
        awaiting: 'exam_required', intent: 'exams.missing_marks', locale, filters: [],
      }, id);
      return clarify(extended.code, locale);
    }
    const { recordCount, ...answer } = extended.report;
    if (conversation) {
      const { reference: _reference, ...record } = ir;
      await saveContext(db, actor, conversation.id, extended.referenceId ? { ...record, reference_id: extended.referenceId } : record, id);
    }
    return {
      ...base, status: 'answer', locale, intent: ir.intent, text: extended.text, answer: { ...answer, format: ir.output },
      source: sourceFor(ir.intent, recordCount), visualization: null,
      execution: { parser_ms, database_ms: performance.now() - resolutionStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'fees.class_defaulters' || ir.intent === 'admissions.enquiries_summary'
    || ir.intent === 'staff.pending_leave' || ir.intent === 'complaints.pending_summary' || ir.intent === 'administration.attention_items') {
    const databaseStart = performance.now();
    const result = ir.intent === 'fees.class_defaulters' ? await classDefaulters(db, actor.schoolId, membership.today)
      : ir.intent === 'admissions.enquiries_summary' ? await enquiriesSummary(db, actor.schoolId)
      : ir.intent === 'staff.pending_leave' ? await pendingStaffLeave(db, actor, membership)
      : ir.intent === 'complaints.pending_summary' ? await pendingComplaints(db, actor, membership)
      : await attentionItems(db, actor, membership);
    const count = 'defaulters_count' in result ? result.defaulters_count : 'total_enquiries' in result ? result.total_enquiries
      : 'pending_count' in result ? result.pending_count : 'total_pending' in result ? result.total_pending
      : result.pending_leaves_count + result.open_complaints_count + result.pending_approvals_count;
    const summary = 'total_outstanding' in result ? text.classDefaulters(format.format(count), result.total_outstanding)
      : 'total_enquiries' in result ? text.admissionEnquiries(format.format(count))
      : 'pending_count' in result ? text.pendingStaffLeave(format.format(count))
      : 'total_pending' in result ? text.pendingComplaints(format.format(count))
      : text.attentionItems(String(result.pending_leaves_count), String(result.open_complaints_count), String(result.pending_approvals_count));
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return { ...base, status: 'answer', locale, intent: ir.intent, text: summary,
      answer: { format: ir.output, ...result, ...(ir.intent === 'fees.class_defaulters' ? { currency: 'INR', as_of: membership.today } : {}) },
      visualization: null, source: sourceFor(ir.intent, count),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start } } as const;
  }
  if (ir.intent === 'admissions.enrollment_comparison') {
    const databaseStart = performance.now();
    const result = await compareConvertedEnrollments(db, actor.schoolId, time_range);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.enrollmentComparison(format.format(result.current.count), format.format(result.previous.count)),
      answer: { format: ir.output, ...result,
        current_source: sourceFor(ir.intent, result.current.count, result.current),
        previous_source: sourceFor(ir.intent, result.previous.count, result.previous) }, visualization: null,
      source: sourceFor(ir.intent, result.current.count + result.previous.count, { from: result.previous.from, to: result.current.to }),
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'library.overdue_loans') {
    const databaseStart = performance.now();
    const result = await getOverdueLibraryLoans(db, actor.schoolId, membership.today, ir.limit);
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent, text: text.libraryOverdue(format.format(result.loan_count)),
      answer: { format: ir.output, as_of: membership.today, ...result }, visualization: null,
      source: sourceFor(ir.intent, result.loan_count),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'academics.uncovered_periods') {
    const databaseStart = performance.now();
    const result = await getUncoveredPeriods(db, actor.schoolId, time_range.from, ir.limit);
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent, text: text.uncoveredPeriods(format.format(result.uncovered_count)),
      answer: { format: ir.output, ...result }, visualization: null,
      source: sourceFor(ir.intent, result.uncovered_count + result.uncertain_count),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'academics.plans_behind') {
    const databaseStart = performance.now();
    const [matches] = await resolveScopes(db, actor.schoolId, ir.filters, time_range);
    if (matches && matches.length !== 1) return clarify(matches.length ? 'ambiguous' : 'unknown_scope', locale);
    const result = await getPlansBehind(db, actor.schoolId, membership.today,
      matches?.[0] ?? { class_id: null, section_id: null, label: '' }, ir.limit);
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent, text: text.plansBehind(format.format(result.behind_count)),
      answer: { format: ir.output, ...result }, visualization: null,
      source: sourceFor(ir.intent, result.tracked_count),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'accounts.approved_expenses') {
    const databaseStart = performance.now();
    const result = await getApprovedExpenses(db, actor.schoolId, time_range, ir.limit);
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent, text: text.approvedExpenses(result.total),
      answer: { format: ir.output, currency: 'INR', ...result }, visualization: null,
      source: sourceFor(ir.intent, result.record_count),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'school.management_report') {
    const databaseStart = performance.now();
    const academicDate = { from: membership.today, to: membership.today };
    const readWindow = async (range: typeof time_range) => {
      const [tallies, fees, admissions] = await Promise.all([
        getTallies(db, actor.schoolId, range, [{ class_id: null, section_id: null, label: '' }]),
        getFeeCollection(db, actor.schoolId, range),
        getModuleSummary(db, actor, { version, entity: 'school', intent: 'admissions.submitted_summary',
          time_range: range, filters: [], locale, output: 'module_summary' }, membership),
      ]);
      const { slot: _slot, ...counts } = tallies[0]!;
      return {
        attendance: { ...counts, attendance_percentage: attendancePercentage(counts),
          source: sourceFor('attendance.summary', counts.records, range) },
        fees: { ...fees, source: sourceFor('fees.collection_summary', fees.transaction_count, range) },
        admissions: { submitted: admissions.recordCount, source: sourceFor('admissions.submitted_summary', admissions.recordCount, range) },
      };
    };
    const [current, previous, academic] = await Promise.all([
      readWindow(time_range),
      ir.compare_last_year ? readWindow(priorYearWindow(time_range)) : null,
      getModuleSummary(db, actor, { version, entity: 'school', intent: 'academics.progress',
        time_range: academicDate, filters: [], locale, output: 'module_summary' }, membership),
    ]);
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent, text: text.managementReport,
      answer: { format: ir.output, current, previous,
        academics: { metrics: academic.metrics, source: sourceFor('academics.progress', academic.recordCount, academicDate) } },
      visualization: null, source: sourceFor(ir.intent, previous ? 7 : 4),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'exams.compare_sections') {
    const databaseStart = performance.now();
    const from = new Date(Date.parse(time_range.to) - 365 * 86_400_000).toISOString().slice(0, 10);
    const window = { from, to: time_range.to };
    const matches = await resolveScopes(db, actor.schoolId, ir.filters, window);
    if (matches.some(rows => rows.length !== 1)) return clarify(matches.some(rows => rows.length > 1) ? 'ambiguous' : 'unknown_scope', locale);
    const result = await compareExamSections(db, actor.schoolId, window, matches.map(rows => rows[0]!), ir.subject);
    if (result.code) return clarify(result.code, locale);
    const { subject_id, ...answer } = result;
    if (conversation) await saveContext(db, actor, conversation.id, { ...ir, subject: { subject_id } }, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent, text: text.examPerformance(result.exam),
      answer: { format: ir.output, ...answer }, visualization: null,
      source: sourceFor(ir.intent, result.cohorts.reduce((n, row) => n + row.graded + row.absent, 0), window),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'attendance.repeated_absences') {
    const databaseStart = performance.now();
    const [matches] = await resolveScopes(db, actor.schoolId, ir.filters, time_range);
    if (matches && matches.length !== 1) return clarify(matches.length ? 'ambiguous' : 'unknown_scope', locale);
    const result = await getRepeatedAbsences(db, actor.schoolId, time_range,
      matches?.[0] ?? { class_id: null, section_id: null, label: '' }, ir.minimum, ir.limit);
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: result.record_count ? text.repeatedAbsences(format.format(result.student_count)) : text.empty,
      answer: { format: ir.output, ...result }, visualization: null,
      source: sourceFor(ir.intent, result.record_count),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'exams.schedule' || ir.intent === 'transport.morning_trip_exceptions') {
    const databaseStart = performance.now();
    const result = ir.intent === 'exams.schedule'
      ? await getScheduledExams(db, actor.schoolId, time_range, ir.limit)
      : await getMorningTripExceptions(db, actor.schoolId, time_range.from, ir.limit);
    const count = 'paper_count' in result ? result.paper_count : result.exception_count;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: 'paper_count' in result ? text.examSchedule(format.format(count)) : text.tripExceptions(format.format(count)),
      answer: { format: ir.output, ...result }, visualization: null,
      source: sourceFor(ir.intent, 'paper_count' in result ? count : result.recorded_route_count),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'attendance.unmarked_classes') {
    const databaseStart = performance.now();
    const result = await getUnmarkedClasses(db, actor.schoolId, time_range.from, ir.limit, ir.register_mode);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: result.registers_expected ? (ir.register_mode === 'incomplete' ? text.incompleteClasses : text.unmarkedClasses)(format.format(result.class_count)) : text.noRegisters,
      answer: { format: ir.output, ...result }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: result.class_count, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'staff.on_leave') {
    const databaseStart = performance.now();
    const result = await getStaffOnLeave(db, actor.schoolId, time_range.from, ir.limit);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.staffOnLeave(format.format(result.staff_count)),
      answer: { format: ir.output, ...result }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: result.staff_count, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'admissions.stage_summary') {
    const databaseStart = performance.now();
    const result = await getAdmissionStages(db, actor.schoolId, ir.limit);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.admissionStages(format.format(result.stages.length)),
      answer: { format: ir.output, ...result }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: result.total_applications, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'transport.route_capacity') {
    const databaseStart = performance.now();
    const result = await getRouteCapacity(db, actor.schoolId, membership.today, ir.limit, ir.route_reference);
    if (ir.route_reference && result.route_count !== 1) return clarify(result.route_count ? 'ambiguous' : 'route_not_found', locale);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir.route_reference ? null : ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.routeCapacity(format.format(result.route_count)),
      answer: { format: ir.output, ...result }, visualization: null,
      source: sourceFor(ir.intent, result.route_count),
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'administration.approvals_breakdown') {
    const databaseStart = performance.now();
    const allowedTypes = allowedApprovalTypes(membership);
    const result = await getApprovalsBreakdown(db, actor.schoolId, allowedTypes, ir.limit);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.approvalsBreakdown(format.format(result.types.length)),
      answer: { format: ir.output, ...result }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: result.pending_count, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'students.parent_meeting_brief') {
    const databaseStart = performance.now();
    const { schoolId } = actor;
    const students = await lookupStudent(db, schoolId, ir.student.value, membership.today, ir.student.kind === 'name');
    if (students.length > 1) return clarify('student_ambiguous', locale);
    if (!students[0]) return clarify('student_not_found', locale);
    const { id: studentId, ...student } = students[0];
    const window = await getParentWindow(db, schoolId, membership.today, ir.period);
    if (!window) return clarify('academic_period_unavailable', locale);
    const { name: period_name, ...range } = window;
    const canReadResults = allowed(operations['exams.compare_sections'], membership);
    const [tallies, exams, interventions] = await Promise.all([
      getTallies(db, schoolId, range, [{ class_id: null, section_id: null, label: '', student_id: studentId }]),
      canReadResults ? getParentResults(db, schoolId, studentId, range) : null,
      getParentInterventions(db, schoolId, studentId, range),
    ]);
    const { slot: _slot, ...counts } = tallies[0]!;
    if (conversation) await saveContext(db, actor, conversation.id, null, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.parentMeetingBrief(student.name),
      answer: { format: ir.output, student, period_name,
        attendance: { ...counts, attendance_percentage: attendancePercentage(counts), source: sourceFor('attendance.student_summary', counts.records, range) },
        exams: exams ? { ...exams, source: { ...sourceFor('exams.section_performance', exams.exam_papers_graded, range),
          calculation: 'individual_published_paper_marks' } } : null,
        interventions: { ...interventions, source: { ...sourceFor(ir.intent, interventions.record_count, range),
          calculation: 'student_interventions_started_in_period', tables: ['student_interventions'] } },
      },
      visualization: null, source: sourceFor(ir.intent, 2 + (exams ? 1 : 0), range),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'school.morning_briefing') {
    const databaseStart = performance.now();
    const { schoolId } = actor;
    const permits = (intent: keyof typeof operations) => allowed(operations[intent], membership);
    const currentDay = { from: membership.today, to: membership.today };
    const allowedTypes = allowedApprovalTypes(membership);
    const [student, staff, registers, exams, trips, approvals] = await Promise.all([
      permits('attendance.summary') ? getTallies(db, schoolId, time_range, [{ class_id: null, section_id: null, label: '' }]) : null,
      permits('staff.attendance_summary') ? getModuleSummary(db, actor, {
        ...ir, intent: 'staff.attendance_summary', output: 'module_summary',
      }, membership) : null,
      permits('attendance.unmarked_classes') ? getUnmarkedClasses(db, schoolId, time_range.from, 30) : null,
      permits('exams.schedule') ? getScheduledExams(db, schoolId, time_range, 24) : null,
      permits('transport.morning_trip_exceptions') ? getMorningTripExceptions(db, schoolId, time_range.from, 20) : null,
      allowedTypes.length && time_range.from === membership.today
        ? getApprovalsBreakdown(db, schoolId, allowedTypes, 10) : null,
    ]);
    const tally = student?.[0];
    const answer = {
      format: ir.output,
      student_attendance: tally ? {
        records: tally.records, present: tally.present, absent: tally.absent, late: tally.late,
        half_day: tally.half_day, attendance_percentage: attendancePercentage(tally),
        source: sourceFor('attendance.summary', tally.records),
      } : null,
      staff_attendance: staff ? { metrics: staff.metrics, source: sourceFor('staff.attendance_summary', staff.recordCount) } : null,
      registers: registers ? { ...registers, source: sourceFor('attendance.unmarked_classes', registers.class_count) } : null,
      exams: exams ? { ...exams, source: sourceFor('exams.schedule', exams.paper_count) } : null,
      transport: trips ? { ...trips, source: sourceFor('transport.morning_trip_exceptions', trips.recorded_route_count) } : null,
      approvals: approvals ? { ...approvals, source: sourceFor('administration.approvals_breakdown', approvals.pending_count, currentDay) } : null,
      historical_approvals_unavailable: !!allowedTypes.length && time_range.from !== membership.today,
    };
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent, text: text.briefing,
      answer, visualization: null,
      source: sourceFor(ir.intent, [tally, staff, registers, exams, trips, approvals].filter(Boolean).length),
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'academics.teacher_workload') {
    const databaseStart = performance.now();
    const result = await getTeacherWorkload(db, actor.schoolId, time_range, ir.limit);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.teacherWorkload(format.format(result.teacher_count)),
      answer: { format: ir.output, ...result }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: result.period_count, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'admissions.application_growth') {
    const databaseStart = performance.now();
    const result = await getApplicationGrowth(db, actor.schoolId, time_range.from, ir.period);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.applicationGrowth(format.format(result.current.count), format.format(result.previous.count)),
      answer: { format: ir.output, period: ir.period, ...result },
      visualization: { type: 'bar', metric: 'submitted_applications', values: [result.previous, result.current]
        .map(period => ({ label: period.from, value: period.count })) },
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(),
        date_range: { from: result.previous.from, to: result.current.to },
        record_count: result.current.count + result.previous.count, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'students.profile' || ir.intent === 'attendance.student_summary') {
    const databaseStart = performance.now();
    const rows = await lookupStudent(db, actor.schoolId, ir.admission_no, membership.today);
    if (!rows[0]) return clarify('student_not_found', locale);
    if (rows.length > 1) return clarify('ambiguous', locale);
    const { id: studentId, ...student } = rows[0];
    if (ir.intent === 'attendance.student_summary') {
      const [tally] = await getTallies(db, actor.schoolId, time_range, [
        { class_id: null, section_id: null, label: student.name, student_id: studentId },
      ]);
      const { slot: _slot, ...counts } = tally!;
      const attendance_percentage = attendancePercentage(counts);
      if (conversation) await saveContext(db, actor, conversation.id, null, id);
      return {
        ...base, status: 'answer', locale, intent: ir.intent,
        text: attendance_percentage === null ? text.empty : text.studentAttendance(student.name, format.format(attendance_percentage)),
        answer: { format: ir.output, student_name: student.name, ...counts, attendance_percentage }, visualization: null,
        source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
          record_count: counts.records, calculation: operation.calculation, calculation_version: version },
        execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
      } as const;
    }
    if (conversation) await saveContext(db, actor, conversation.id, null, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.studentProfile(student.name),
      answer: { format: ir.output, student }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: 1, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms: performance.now() - databaseStart, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'documents.search_events') {
    const databaseStart = performance.now();
    const documents = await searchEventDocuments(db, actor.schoolId, ir.terms, membership.roles.includes('admin'), ir.limit);
    const database_ms = performance.now() - databaseStart;
    // A new answer can receive feedback without retaining lookup identifiers or search terms.
    if (conversation) await saveContext(db, actor, conversation.id, null, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.documentMatches(format.format(documents.length)),
      answer: { format: ir.output, documents }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: documents.length, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.output === 'module_summary') {
    const databaseStart = performance.now();
    const { metrics, recordCount } = await getModuleSummary(db, actor, ir, membership);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: metrics.map(metric => `${metric.label} – ${metric.value === null ? '–' : format.format(metric.value)}`).join('. '),
      answer: { format: ir.output, metrics }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: recordCount, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'fees.collection_summary') {
    const databaseStart = performance.now();
    const result = await getFeeCollection(db, actor.schoolId, time_range);
    const comparisonRange = options.extended ? ir.comparison_range : undefined;
    const comparison = comparisonRange ? { ...comparisonRange, ...await getFeeCollection(db, actor.schoolId, comparisonRange) } : undefined;
    const database_ms = performance.now() - databaseStart;
    const retrieved_at = new Date().toISOString();
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: comparison ? `${text.feeCollection(result.total_collected)} / ${comparison.from} – ${comparison.to} · INR ${comparison.total_collected}` : text.feeCollection(result.total_collected),
      answer: { format: 'financial_summary', currency: 'INR', ...result, ...(comparison ? { comparison } : {}) },
      visualization: null,
      source: { module: 'fees', retrieved_at, date_range: time_range, record_count: result.transaction_count,
        calculation: 'posted_fee_collections', calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'fees.payment_methods') {
    const databaseStart = performance.now();
    const methods = await getFeePaymentMethods(db, actor.schoolId, time_range, ir.by_ledger);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: (ir.by_ledger ? text.feeLedgerMethods : text.feePaymentMethods)(format.format(methods.length)),
      answer: { format: ir.output, currency: 'INR', methods }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: methods.reduce((total, method) => total + method.transaction_count, 0),
        calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'fees.period_trend') {
    const databaseStart = performance.now();
    const result = await getFeeTrend(db, actor.schoolId, time_range.from, ir.period);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.feeTrend(result.current.total_collected, result.previous.total_collected),
      answer: { format: ir.output, period: ir.period, currency: 'INR', ...result }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(),
        date_range: { from: result.previous.from, to: result.current.to },
        record_count: result.current.transaction_count + result.previous.transaction_count,
        calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }

  const comparisonPeriods = ir.intent === 'attendance.period_trend' ? completedPeriods(time_range.from, ir.period) : null;
  const sourceRange = comparisonPeriods ? { from: comparisonPeriods.previous.from, to: comparisonPeriods.current.to } : time_range;
  const targets: Target[] = [];
  const scopeMatches = await resolveScopes(db, actor.schoolId, ir.filters, sourceRange, ir.intent !== 'exams.section_performance');
  for (const matches of scopeMatches) {
    if (!matches[0]) return clarify('unknown_scope', locale);
    if (matches.length > 1) return clarify('ambiguous', locale);
    targets.push(matches[0]);
  }
  const [a, b] = targets;
  if (a && b && a.class_id === b.class_id && (!a.section_id || !b.section_id || a.section_id === b.section_id)) {
    return clarify('ambiguous', locale);
  }
  if (!a) targets.push({ class_id: null, section_id: null, label: '' });
  const resolution_ms = performance.now() - resolutionStart;
  const databaseStart = performance.now();
  if (ir.intent === 'attendance.daily_trend') {
    const target = targets[0]!;
    const rows = await getDailyAttendance(db, actor.schoolId, time_range, target);
    const database_ms = performance.now() - databaseStart;
    const days = rows.map(row => ({ ...row, attendance_percentage: attendancePercentage(row) }));
    const record_count = rows.reduce((total, row) => total + row.records, 0);
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: record_count ? text.dailyAttendance(format.format(record_count)) : text.empty,
      answer: { format: ir.output, scope_label: target.label, days },
      visualization: { type: 'bar', metric: 'attendance_percentage',
        values: days.map(day => ({ label: day.date, value: day.attendance_percentage })) },
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, resolution_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'attendance.class_breakdown') {
    const result = await getClassAttendance(db, actor.schoolId, time_range, ir.limit);
    const database_ms = performance.now() - databaseStart;
    const classes = result.classes.map(row => ({ ...row, attendance_percentage: attendancePercentage(row) }));
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.classAttendance(format.format(classes.length), format.format(result.class_count)),
      answer: { format: ir.output, classes, class_count: result.class_count, incomplete: classes.length < result.class_count },
      visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: result.record_count, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, resolution_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'attendance.period_trend') {
    const { previous: older, current: newer } = comparisonPeriods!;
    const windows = [older, newer];
    const target = targets[0]!;
    const tallies = await getTallies(db, actor.schoolId, sourceRange, windows.map(date_range => ({ ...target, date_range })));
    const database_ms = performance.now() - databaseStart;
    const periods = tallies.map(({ slot, ...counts }) => ({
      ...windows[slot]!, ...counts, attendance_percentage: attendancePercentage(counts),
    }));
    const [previous, current] = periods;
    const currentPct = current!.attendance_percentage;
    const previousPct = previous!.attendance_percentage;
    const change_pp = currentPct === null || previousPct === null ? null : Number((currentPct - previousPct).toFixed(2));
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.attendanceTrend(
        currentPct === null ? text.noMarks : format.format(currentPct) + '%',
        previousPct === null ? text.noMarks : format.format(previousPct) + '%',
      ),
      answer: { format: ir.output, period: ir.period, scope_label: target.label, periods, change_pp },
      visualization: { type: 'bar', metric: 'attendance_percentage', values: periods
        .map(period => ({ label: period.from, value: period.attendance_percentage })) },
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: sourceRange,
        record_count: periods.reduce((total, period) => total + period.records, 0),
        calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, resolution_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'exams.section_performance') {
    const result = await getExamPerformance(db, actor.schoolId, time_range.from, targets[0]!, ir.limit);
    if (result.code) return clarify(result.code, locale);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.examPerformance(result.exam),
      answer: { format: ir.output, ...result }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: result.subjects.reduce((total, subject) => total + subject.graded, 0),
        calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, resolution_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'attendance.warning_summary') {
    const result = await getAttendanceWarnings(db, actor.schoolId, time_range, targets);
    if (!result) return clarify('rule_unavailable', locale);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: text.warningSummary(format.format(result.warning), format.format(result.critical)),
      answer: { format: ir.output, ...result }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: result.evaluated, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, resolution_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'academics.timetable') {
    const result = await getTimetable(db, actor.schoolId, time_range.from, targets[0]!, ir.limit);
    const database_ms = performance.now() - databaseStart;
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: result.slots.length ? text.timetable(format.format(result.slots.length)) : text.noTimetable,
      answer: { format: ir.output, label: targets[0]!.label, ...result }, visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at: new Date().toISOString(), date_range: time_range,
        record_count: result.slots.length, calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, resolution_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  if (ir.intent === 'fees.overdue_school_fees' || ir.intent === 'attendance.absent_with_overdue_school_fees') {
    const absentOnly = ir.intent === 'attendance.absent_with_overdue_school_fees';
    const result = await getOverdueSchoolFees(db, actor.schoolId, time_range, targets, membership.today, ir.limit, absentOnly, ir.intent === 'fees.overdue_school_fees' ? ir.minimum_due : undefined);
    const database_ms = performance.now() - databaseStart;
    const retrieved_at = new Date().toISOString();
    if (conversation) await saveContext(db, actor, conversation.id, ir, id);
    const render = absentOnly ? text.absentWithSchoolFeeDues : text.schoolFeeDues;
    return {
      ...base, status: 'answer', locale, intent: ir.intent,
      text: render(format.format(result.student_count), result.total_due),
      answer: { format: ir.output, currency: 'INR', as_of: membership.today, minimum_due: ir.intent === 'fees.overdue_school_fees' ? ir.minimum_due ?? '0.00' : '0.00', ...result,
        incomplete: result.students.length < result.student_count },
      visualization: null,
      source: { module: operation.module, filters: ir.filters, retrieved_at, date_range: time_range, record_count: result.student_count,
        calculation: operation.calculation, calculation_version: version },
      execution: { parser_ms, resolution_ms, database_ms, total_ms: performance.now() - start },
    } as const;
  }
  const list = operation.method === 'absentList'
    ? await getAbsentList(db, actor.schoolId, time_range, targets, operation.maxResults) : null;
  const tallies = list ? [] : await getTallies(db, actor.schoolId, time_range, targets);
  const database_ms = performance.now() - databaseStart;
  const calculationStart = performance.now();
  const record_count = list?.records ?? tallies.reduce((total, row) => total + row.records, 0);
  const rows = tallies.map(({ slot, ...row }) => ({
    ...row, label: targets[slot]!.label, attendance_percentage: attendancePercentage(row),
  }));
  const first = rows[0];
  const answer = list
    ? { format: 'table', ...list, incomplete: list.absent > list.students.length }
    : ir.intent === 'attendance.count_absent'
      ? { format: 'kpi', label: first!.label, absent: first!.absent, records: first!.records }
      : { format: ir.output, rows };
  const compareAbsences = ir.intent === 'attendance.compare_classes' && ir.metric === 'absent';
  const localized = record_count === 0 ? text.empty
    : list ? text.list(format.format(list.students.length), format.format(list.absent))
      : ir.intent === 'attendance.count_absent' ? text.count(format.format(first!.absent))
        : ir.intent === 'attendance.compare_classes' ? (compareAbsences ? text.compareAbsences : text.comparison)
          : text.summary(format.format(first!.attendance_percentage!));
  const visualization = ir.intent === 'attendance.compare_classes'
    ? { type: 'bar', metric: ir.metric, values: rows.map(row => ({
      label: row.label, value: row.records === 0 ? null : row[ir.metric],
    })) }
    : null;
  const calculation_ms = performance.now() - calculationStart;
  const retrieved_at = new Date().toISOString();
  if (conversation) await saveContext(db, actor, conversation.id, ir, id);

  return {
    ...base, status: 'answer', locale, intent: ir.intent, text: localized, answer, visualization,
    source: { module: operation.module, filters: ir.filters, retrieved_at, date_range: time_range, record_count, calculation: compareAbsences ? 'recorded_absences' : operation.calculation, calculation_version: version },
    execution: { parser_ms, resolution_ms, database_ms, calculation_ms, total_ms: performance.now() - start },
  } as const;
}


export async function execute(db: Database, actor: Actor, membership: Membership, input: Input, options: ExecuteOptions = {}) {
  const result = await executeRaw(db, actor, membership, input, options);
  if ('status' in result && result.status === 'answer') {
    return { ...result, source: { ...result.source, limitations: [templates[result.locale].sourceFreshness], tables: reportDetails[result.intent].tables } };
  }
  return result;
}
