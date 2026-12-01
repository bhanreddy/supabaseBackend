# Module mapping

Repository inspection used the active `SchoolIMS-Backend` and `SchoolIMS-Frontend` checkouts. The sibling backend mirror and avatar release checkout were left outside the implementation. The schema references below come from `schema.sql`, the September PostgreSQL baseline, and forward migrations. Live schema parity still needs staging verification.

| Module | Existing integration point and data | SIC status |
| --- | --- | --- |
| Dashboard | `adminRoutes.js` dashboard stats and Expo admin dashboard | Floating entry, roster overview, independently scoped morning briefing and a management report. |
| Attendance | `attendanceRoutes.js`, `daily_attendance`, enrollments, class sections and academic years | Recorded attendance summaries, absence counts and lists, class comparisons and breakdowns, daily and calendar trends, student-specific attendance, overdue-fee matching, configurable warning reports, calendar-aware register checks, and repeated recorded absences. |
| Students | `studentsRoutes.js`, `students`, `persons`, `student_enrollments` | Tenant-checked joins and a limited profile by admission number, and a term-aware parent brief with exact name lookup and separate results access. |
| Fees | `feesRoutes.js` collection summary, fee modes, `fee_transactions`, `transport_fee_payments` and `arrearsCollectionService.js` | School-wide posted collection totals across three ledgers, including ledger × payment method, with shared void/refund exclusions and school-local day boundaries. Overdue school installment balances use posted payments and discounts. Calendar trends and payment-method totals use the same posted ledger rules. Unified balances remain pending. |
| Staff | `staffRoutes.js`, `staffAttendanceV2Routes.js`, `staff_attendance`, attendance events and exceptions | Recorded staff mark summaries and daily and weekly scheduled workload. Reconciliation with raw V2 events and attendance exceptions remains pending. |
| Academics | `academicPlannerRoutes.js`, `academicProgressService.js`, curricula, plans and progress records | Current-year progress and approved subject plans behind expected progress, using stored plan metrics. |
| Examinations | `resultsRoutes.js`, `exams`, `exam_subjects`, `marks` | Published result counts and subject averages, published timetables and a comparison of two sections on one published subject exam. |
| Timetable | `timetableRoutes.js`, `timetable_slots`, `timetable_substitutions`, `workingDayResolver.js` | Date-specific section schedule, teacher workload and uncovered periods with school-calendar overrides and active substitutions. |
| Transport | `transportRoutes.js`, `transport_routes`, buses, assignment tables | Active route and bus counts, current-year capacity and recorded morning departure exceptions. |
| Admissions | `admissionRoutes.js` pipeline and analytics, `admission_applications` | Submitted applications, month or quarter growth and dated completed admission conversion comparisons against the prior year. Current stage breakdown is supported. Historical offer, confirmation and seat availability metrics remain pending. |
| Accounts | Fee, expense, refund, invoice and payroll routes | Fee reports cover collection and overdue school installments. Approved and paid expense totals by category and recorded date are available under the expense grant. |
| Administration | `approvalRoutes.js`, existing approval permission checks and admin Action Center | Pending request count and elapsed-age breakdown by the caller’s existing approval type grants. |
| Notifications | `notificationRoutes.js` inbox and `adminNotificationRoutes.js` | Unread count for the verified recipient. |
| Documents | Student admission attachments, admissions and event documents, and separate platform `content_documents` revisions | Event title and indexed text search. Student identity documents and platform content are outside the current scope. |

The fee collection route merges three ledgers and excludes certain void pairs. Its range path uses inclusive timestamp bounds supplied by the caller. SIC shares the existing tuition and transport exclusion predicates and applies inclusive school-local dates through an exclusive next-day boundary. Legacy endpoint date interpretation is preserved. Attendance uses the existing `daily_attendance` status weights and checks each mark against the admission and enrollment window.

## Event document indexing

The search reads existing event-document metadata and requires the school’s events management permission or the established management role. It checks document access level, parent event tenant, deletion status and current revision on each query. Admin-only documents require the admin role. Parent- and accounts-specific items remain outside this search. The result returns document and event IDs, version, and a page or section reference. It does not return Storage URLs.

An operator with authorized document access supplies the exact revision as a local PDF or DOCX. The index script validates the school, event relationship and version inside the transaction before replacing the index rows. For files in Supabase Storage, use the existing authorized download path. The script does not download a URL or accept a Storage credential.

```sh
node scripts/index_sic_event_document.js SCHOOL_ID DOCUMENT_UUID VERSION /path/to/authorized-copy.pdf
```

Provide `SIC_INDEX_DATABASE_URL` through the process environment. The index runner needs Python 3 and Poppler for PDFs. Extractor bounds are 20 MiB, 200 locations, and 20,000 characters per location. Scanned or empty files can still match by title. PostgreSQL's `simple` configuration matches query words in indexed text, including the Telugu and Hindi fixtures. Phrases and fuzzy semantics are outside the text matching contract. The mobile app keeps search snippets in memory.


## Additional responsibility audit, 11 November

- Library uses `libraryRoutes.js` and the existing `library.view` grant. The new overdue report joins `library_loans`, `library_copies`, `library_books` and `persons` with school predicates on each relationship.
- Hostel uses `hostel.view`; room availability, active blocks and academic-year allocation counts differ between existing views. Vacancy semantics require reconciliation.
- Complaints under `complaints.view` are school-wide for admin and caller/student-owned for other roles. A principal grant alone cannot authorize a school-wide compiler summary. Visitor endpoint permissions differ between analytics, inside/expected and approval views.
- Diary uses `diary.view` with audience rules; LMS uses `lms.view` with course/material access. No generic ownership shortcut has been added.
- Certificate authenticated status routes use `certificates.issue`; public verification is a separate flow. UDISE readiness uses `udise.view` and the owning readiness service, whose unbounded raw row fetch and incomplete tenant joins require correction before integration.
- Existing `admin` is the verified management role. No independent owner role or verified multi-school ownership relationship was found.
