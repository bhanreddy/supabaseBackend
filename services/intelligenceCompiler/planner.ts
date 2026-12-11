import { canonicalSchema } from './contracts.js';
import type { CanonicalQuery, Intent } from './contracts.js';

type Operation = {
  module: 'library' | 'accounts' | 'attendance' | 'fees' | 'attendance_and_fees' | 'dashboard' | 'transport' | 'admissions' | 'staff' | 'exams' | 'administration' | 'documents' | 'students' | 'timetable' | 'academics' | 'notifications';
  permissions: readonly string[];
  anyPermission?: boolean;
  method: 'extendedReport' | 'classDefaulters' | 'enquiriesSummary' | 'pendingStaffLeave' | 'pendingComplaints' | 'attentionItems' | 'compareEnrollments' | 'overdueLibraryLoans' | 'tallies' | 'absentList' | 'feeCollection' | 'schoolFeeDues' | 'moduleSummary' | 'eventDocumentSearch' | 'studentProfile' | 'timetable' | 'attendanceWarnings' | 'examPerformance' | 'applicationGrowth' | 'teacherWorkload' | 'attendanceTrend' | 'feeTrend' | 'studentAttendance' | 'classBreakdown' | 'dailyTrend' | 'feePaymentMethods' | 'unmarkedClasses' | 'staffOnLeave' | 'admissionStages' | 'routeCapacity' | 'approvalsBreakdown' | 'parentMeetingBrief' | 'morningBriefing' | 'examSchedule' | 'morningTripExceptions' | 'repeatedAbsences' | 'compareExamSections' | 'managementReport' | 'approvedExpenses' | 'plansBehind' | 'uncoveredPeriods';
  maxResults: number;
  calculation: string;
};
export const operations = {
  'notices.status': { module: 'administration', permissions: ["notices.view"], method: 'extendedReport', maxResults: 20, calculation: 'visible_notices_status' },
  'certificates.issued': { module: 'administration', permissions: ["certificates.issue"], method: 'extendedReport', maxResults: 20, calculation: 'issued_certificates_by_type' },
  'diary.coverage': { module: 'administration', permissions: ["diary.view"], method: 'extendedReport', maxResults: 20, calculation: 'recorded_class_diary_coverage' },
  'calendar.upcoming': { module: 'administration', permissions: [], method: 'extendedReport', maxResults: 20, calculation: 'published_calendar_events' },
  'exams.missing_marks': { module: 'exams', permissions: ["exams.manage"], method: 'extendedReport', maxResults: 20, calculation: 'expected_exam_marks_without_entries' },
  'academics.syllabus_coverage': { module: 'timetable', permissions: ["academics.view"], method: 'extendedReport', maxResults: 20, calculation: 'recorded_syllabus_topic_completion' },
  'academics.assignment_completion': { module: 'timetable', permissions: ["academics.view"], method: 'extendedReport', maxResults: 20, calculation: 'assigned_students_with_submitted_attempts' },
  'students.intervention_status': { module: 'students', permissions: ["students.view", "attendance.view"], method: 'extendedReport', maxResults: 20, calculation: 'interventions_by_recorded_status' },

  'admissions.document_review': { module: 'admissions', permissions: ['admissions.view', 'admin.manage'], anyPermission: true, method: 'moduleSummary', maxResults: 1, calculation: 'applications_with_uploaded_or_under_review_documents' },
  'fees.class_defaulters': { module: 'fees', permissions: ['fees.view'], method: 'classDefaulters', maxResults: 20, calculation: 'class_wise_outstanding_fees_and_defaulters' },
  'admissions.enquiries_summary': { module: 'admissions', permissions: ['admissions.view', 'admin.manage'], anyPermission: true, method: 'enquiriesSummary', maxResults: 10, calculation: 'admission_enquiries_summary' },
  'staff.pending_leave': { module: 'staff', permissions: ['leaves.view'], method: 'pendingStaffLeave', maxResults: 25, calculation: 'pending_staff_leave_requests' },
  'complaints.pending_summary': { module: 'administration', permissions: ['complaints.view'], method: 'pendingComplaints', maxResults: 25, calculation: 'pending_complaints_and_tickets' },
  'administration.attention_items': { module: 'administration', permissions: ['leaves.view', 'leaves.approve', 'complaints.view', 'approvals.manage'], method: 'attentionItems', maxResults: 1, calculation: 'urgent_operational_attention_items' },
  'admissions.enrollment_comparison': { module: 'admissions', permissions: ['admissions.view', 'admin.manage'], anyPermission: true, method: 'compareEnrollments', maxResults: 2, calculation: 'converted_students_same_calendar_dates_prior_year' },
  'library.overdue_loans': { module: 'library', permissions: ['library.view'], method: 'overdueLibraryLoans', maxResults: 20, calculation: 'unreturned_library_loans_past_due_date' },
  'academics.uncovered_periods': { module: 'timetable', permissions: ['academics.manage'], method: 'uncoveredPeriods',
    maxResults: 24, calculation: 'scheduled_periods_without_active_cover' },
  'academics.plans_behind': { module: 'academics', permissions: ['academic_planner.risk', 'academics.manage'], anyPermission: true,
    method: 'plansBehind', maxResults: 24, calculation: 'stored_approved_plan_progress_gap' },
  'accounts.approved_expenses': { module: 'accounts', permissions: ['expenses.view'], method: 'approvedExpenses', maxResults: 20, calculation: 'approved_and_paid_expenses_by_category' },
  'school.management_report': { module: 'dashboard', permissions: [], method: 'managementReport', maxResults: 4, calculation: 'monthly_management_indicators' },
  'exams.compare_sections': { module: 'exams', permissions: ['results.view'], method: 'compareExamSections', maxResults: 2, calculation: 'common_published_subject_paper' },
  'attendance.repeated_absences': { module: 'attendance', permissions: ['attendance.view', 'students.view'], method: 'repeatedAbsences', maxResults: 50, calculation: 'recorded_absent_working_days' },
  'exams.schedule': { module: 'exams', permissions: ['exams.view'], method: 'examSchedule', maxResults: 24, calculation: 'published_exam_timetable' },
  'transport.morning_trip_exceptions': { module: 'transport', permissions: ['transport.view'], method: 'morningTripExceptions', maxResults: 20, calculation: 'recorded_morning_route_departures' },
  'attendance.unmarked_classes': { module: 'attendance', permissions: ['attendance.view'], method: 'unmarkedClasses', maxResults: 30, calculation: 'unmarked_class_registers' },
  'staff.on_leave': { module: 'staff', permissions: ['leaves.view', 'leaves.approve'], method: 'staffOnLeave', maxResults: 25, calculation: 'approved_staff_leave' },
  'admissions.stage_summary': { module: 'admissions', permissions: ['admissions.view', 'admin.manage'], anyPermission: true, method: 'admissionStages', maxResults: 10, calculation: 'admission_pipeline_stages' },
  'transport.route_capacity': { module: 'transport', permissions: ['transport.view'], method: 'routeCapacity', maxResults: 20, calculation: 'transport_route_capacity' },
  'administration.approvals_breakdown': { module: 'administration', permissions: ['fee.underpayment.approve', 'approvals.manage', 'leaves.approve'], anyPermission: true, method: 'approvalsBreakdown', maxResults: 10, calculation: 'pending_approvals_by_type_and_elapsed_age' },
  'students.parent_meeting_brief': { module: 'students', permissions: ['students.view', 'attendance.view'], method: 'parentMeetingBrief', maxResults: 1, calculation: 'parent_meeting_brief' },
  'school.morning_briefing': { module: 'dashboard', permissions: ['attendance.view', 'exams.view', 'transport.view', 'fee.underpayment.approve', 'approvals.manage', 'leaves.approve'], anyPermission: true, method: 'morningBriefing', maxResults: 1, calculation: 'school_morning_briefing' },
  'attendance.daily_trend': { module: 'attendance', permissions: ['attendance.view'], method: 'dailyTrend', maxResults: 31, calculation: 'recorded_attendance' },
  'fees.payment_methods': { module: 'fees', permissions: ['fees.view'], method: 'feePaymentMethods', maxResults: 6, calculation: 'posted_fee_collections' },
  'attendance.class_breakdown': { module: 'attendance', permissions: ['attendance.view'], method: 'classBreakdown', maxResults: 20, calculation: 'recorded_attendance' },
  'attendance.period_trend': { module: 'attendance', permissions: ['attendance.view'], method: 'attendanceTrend', maxResults: 2, calculation: 'recorded_attendance' },
  'fees.period_trend': { module: 'fees', permissions: ['fees.view'], method: 'feeTrend', maxResults: 2, calculation: 'posted_fee_collections' },
  'attendance.student_summary': { module: 'attendance', permissions: ['attendance.view', 'students.view'], method: 'studentAttendance', maxResults: 1, calculation: 'recorded_attendance' },
  'academics.teacher_workload': { module: 'timetable', permissions: ['academics.view', 'staff.view'], method: 'teacherWorkload', maxResults: 50, calculation: 'scheduled_teacher_periods' },
  'admissions.application_growth': { module: 'admissions', permissions: ['admissions.view', 'admin.manage'], anyPermission: true, method: 'applicationGrowth', maxResults: 2, calculation: 'submitted_application_growth' },
  'exams.section_performance': { module: 'exams', permissions: ['admin.manage', 'results.view'], method: 'examPerformance', maxResults: 24, calculation: 'published_subject_averages' },
  'attendance.warning_summary': { module: 'attendance', permissions: ['attendance.view'], method: 'attendanceWarnings', maxResults: 1, calculation: 'configured_attendance_warning' },
  'academics.progress': { module: 'academics', permissions: ['academic_planner.risk', 'academics.manage'], anyPermission: true, method: 'moduleSummary', maxResults: 4, calculation: 'stored_academic_plan_progress' },
  'notifications.unread': { module: 'notifications', permissions: [], method: 'moduleSummary', maxResults: 1, calculation: 'own_unread_notifications' },
  'students.profile': { module: 'students', permissions: ['students.view'], method: 'studentProfile', maxResults: 1, calculation: 'school_student_record' },
  'academics.timetable': { module: 'timetable', permissions: ['academics.view'], method: 'timetable', maxResults: 24, calculation: 'calendar_adjusted_timetable' },
  'documents.search_events': { module: 'documents', permissions: ['events.manage', 'admin.manage'], anyPermission: true, method: 'eventDocumentSearch', maxResults: 20, calculation: 'event_document_text_and_titles' },
  'school.overview': { module: 'dashboard', permissions: ['students.view', 'staff.view'], method: 'moduleSummary', maxResults: 2, calculation: 'current_school_roster' },
  'transport.summary': { module: 'transport', permissions: ['transport.view'], method: 'moduleSummary', maxResults: 2, calculation: 'active_transport_inventory' },
  'admissions.submitted_summary': { module: 'admissions', permissions: ['admissions.view', 'admin.manage'], anyPermission: true, method: 'moduleSummary', maxResults: 1, calculation: 'submitted_applications' },
  'staff.attendance_summary': { module: 'staff', permissions: ['attendance.view'], method: 'moduleSummary', maxResults: 4, calculation: 'recorded_staff_marks' },
  'exams.publication_summary': { module: 'exams', permissions: ['exams.view'], method: 'moduleSummary', maxResults: 1, calculation: 'published_exam_results' },
  'administration.pending_approvals': { module: 'administration', permissions: ['fee.underpayment.approve', 'approvals.manage', 'leaves.approve'], anyPermission: true, method: 'moduleSummary', maxResults: 1, calculation: 'permitted_pending_requests' },
  'fees.overdue_school_fees': { module: 'fees', permissions: ['fees.view', 'students.view'], method: 'schoolFeeDues', maxResults: 50, calculation: 'overdue_school_fees_balance' },
  'attendance.absent_with_overdue_school_fees': { module: 'attendance_and_fees', permissions: ['attendance.view', 'fees.view', 'students.view'], method: 'schoolFeeDues', maxResults: 50, calculation: 'overdue_school_fees_balance' },
  'fees.collection_summary': { module: 'fees', permissions: ['fees.view'], method: 'feeCollection', maxResults: 3, calculation: 'posted_fee_collections' },
  'attendance.count_absent': { module: 'attendance', permissions: ['attendance.view'], method: 'tallies', maxResults: 1, calculation: 'recorded_absences' },
  'attendance.summary': { module: 'attendance', permissions: ['attendance.view'], method: 'tallies', maxResults: 1, calculation: 'recorded_attendance' },
  'attendance.list_absent': { module: 'attendance', permissions: ['attendance.view', 'students.view'], method: 'absentList', maxResults: 50, calculation: 'recorded_absences' },
  'attendance.compare_classes': { module: 'attendance', permissions: ['attendance.view'], method: 'tallies', maxResults: 2, calculation: 'recorded_attendance' },
} as const satisfies Record<Intent, Operation>;

export const statementTimeoutMs = 1_500;

type Access = { roles: string[]; permissions: string[]; academic_planner_enabled?: boolean };
const managementReports = ['attendance.summary', 'fees.collection_summary', 'admissions.submitted_summary', 'academics.progress'] as const;
export function allowed(operation: Operation, access: Access): boolean {
  if (operation.module === 'academics' && access.academic_planner_enabled === false) return false;
  if (operation.method === 'managementReport') return managementReports.every(intent => allowed(operations[intent], access));
  return access.roles.includes('admin') || (access.roles.includes('principal')
    && (operation.anyPermission
      ? operation.permissions.some(permission => access.permissions.includes(permission))
      : operation.permissions.every(permission => access.permissions.includes(permission))));
}

export function plan(query: CanonicalQuery, access: Access) {
  const ir = canonicalSchema.parse(query);
  const operation = operations[ir.intent];
  return allowed(operation, access) ? { ir, operation } : null;
}
