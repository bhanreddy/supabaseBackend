# Metric definitions

## Recorded attendance

`100 × (present + 0.5 × half_day) / recorded_marks`, rounded to two decimal places with ties rounded upward. This matches the formula in the existing student branch of `GET /attendance/summary`. The denominator includes all accepted daily marks, including late marks. A late mark contributes zero to the numerator under the existing formula. A zero denominator yields null.

SIC restricts marks to their enrollment dates, academic-year dates and the student's admission date. It checks tenant keys and soft-deletion status on each joined record. A student who later withdrew can contribute a mark from a valid historical enrollment. A missing mark does not imply absence. This metric measures recorded marks rather than expected working days. Coverage can be incomplete on the current day. The calendar and the staff exception model are separate from this metric.

Example one. Two present marks, one half-day mark and one absence yield `62.5%`. Example two. No marks yield null. Two recorded absences with no present or half-day marks yield `0%`.

## Recorded absence

A single-day daily mark with status `absent` contributes one. A half-day record contributes zero to this count. The absence list returns at most 50 names. Count and comparison results include the number of eligible marks so a recorded zero can be distinguished from missing data.

## Posted fee collections

The aggregate combines tuition, transport and arrears ledger entries under the owning modules' current collection rules. Tuition includes ordinary negative refunds and excludes VOID reversal entries and originals with a same-school VOID reversal. Transport excludes refund rows and originals with a same-school VOID reversal, matching `transportCollectionActiveFilter`. Arrears includes the recorded defaulter payment amounts, matching the arrears summary service.

All sums run in PostgreSQL numeric arithmetic and return two-decimal strings. Partial payments contribute their posted amounts. Concessions affect assessments and do not create collections. The result is a collection report, with balance and collection-percentage calculations still pending.

The date range starts at school-local midnight and ends immediately before midnight following its final day. For example, a payment at 00:00 on the start date is included. A payment at 00:00 on the following day is excluded for a one-day report. No timestamp column is wrapped in a date conversion in SIC's ledger predicates.

The fixture verifies 100.10 tuition minus 20.05 refund plus 50.25 transport and 30.40 arrears equals 160.70. A voided tuition original of 200.00 and its reversal contribute zero even when the reversal was posted later.


## Additional registered metrics

- Overdue school fees sums positive school installment balances after posted discounts and payments. It includes open installment states with a due date before school-local today. Active class or section fee mode selects the eligible structures. Transport, fines and arrears have separate ledgers.
- Attendance and fee matching uses the recorded absence date and current balances. Missing marks never enter the absent cohort.
- Attendance warnings use the attendance-risk weighting of one for present or late and one half for half-day, rounded to one decimal place before comparison. A school must have an enabled rule with explicit warning, critical and minimum recorded mark settings. The report returns the settings and revision. Warnings exclude critical cases.
- Published exam subject averages follow the result analytics presentation. Section papers override class papers for the same subject. Absent and ungraded marks are excluded. The average mark is rounded to two places and divided by the paper maximum. A paper without graded marks has a null average.
- Submitted application growth compares the last two completed calendar months or quarters using `submitted_at` in the school timezone. Growth is `100 × (recent - previous) / previous`. A zero previous period gives a null percentage. Calendar quarters start in January, April, July and October.
- Staff attendance counts recorded marks by status. Timetable workload counts assigned slots over one to seven dates after calendar overrides and active substitutions. This week covers Monday–Sunday, including planned future dates; actual teaching time is not measured. It does not measure actual teaching time.
- Academic progress averages the plan-level progress fields for the current academic year. A plan without stored metrics contributes no record. Risk counts use the stored AT_RISK and CRITICAL classifications.


## Attendance and fee trends

Calendar reports compare the latest two complete months or quarters in the school's timezone. The current partial period stays outside the comparison. Attendance uses the same weighted recorded marks as the main summary. A window with no marks returns a null rate, and a difference is available only when both windows have a rate. Daily attendance includes missing dates with a null rate. Class breakdowns include classes with recorded marks.

Fee trends reuse the posted collection rules across tuition, transport and arrears. The net INR difference is computed in integer paise. Payment-method totals group the same entries by their posted method, so refunds are counted under the method stored on the refund entry.

## Operational Principal Metrics

- **Unmarked Class Registers**: Active class sections for the current academic year that have zero daily attendance marks recorded on the target date. Excludes soft-deleted classes, sections, and academic years.
- **Approved Staff Leave**: Staff members with an approved leave application (`status = 'approved'`) whose date range (`start_date` to `end_date`) encloses the target date. Resolves staff identity to display name from person profiles and notes half-day requests.
- **Admission Pipeline Stages**: Distribution of admission applications across distinct lifecycle stages (`status`), filtered to non-deleted records within the school boundary. Excludes deleted applications.
- **Transport Route Capacity & Saturation**: Compares the active student assignments on each active route (`student_transport.is_active = true`) against the designated vehicle seating capacity (`buses.capacity`). Flags `is_over_capacity = true` when active assignments exceed capacity.
- **Pending Approvals by Type**: Groups pending approval requests (`status = 'PENDING'`) by category (`type`), strictly bounded to the approval types the calling user has role or permission access to evaluate.
- **Parent Meeting Student Brief**: Single-student longitudinal summary combining core demographic identity, full academic year attendance rate and breakdown (`present`, `absent`, `late`, `half_day`), and published examination subject averages. Excludes unpublished or ungraded marks.
- **School Morning Briefing**: Multi-domain operational overview for a target date combining student attendance percentage and absence count, staff attendance marks (present, late, absent, on-leave), unmarked class count, and authorized pending approval count. Keeps missing approval permissions gracefully omitted (`null`).


## Principal workflow expansion

- **Repeated absences.** Count distinct date-eligible `absent` marks per student on working dates. Published special-working-day overrides outrank holidays. Holidays require explicit attendance enablement and a plain Sunday is closed. The denominator shown is calendar working days with and without any recorded marks in the selected cohort. The four stored student attendance codes are present, absent, late and half-day. There is no excused code. The existing SIC recorded rate stays `(present + 0.5 * half_day) / all marks`.
- **Published exam schedule.** Count valid papers with a recorded date inside their academic year whose exam is not cancelled. The current timetable revision must equal the published revision. Return a nullable paper start time and a bounded list.
- **Published exam cohort comparison.** Resolve two distinct sections in one grade and a common published exam with the requested subject, latest by publication timestamp in a 366-day school-local window. A section-specific paper supersedes the grade paper. On a valid paper date, expected enrollments are date-eligible and missing marks equal eligible roster entries with no graded or recorded absent mark. A missing paper date leaves expected and missing counts unknown. Average percentages normalize by each paper's maximum. Pass rate uses the paper's configured passing mark over graded entries.
- **Morning departure records.** Compare active morning or both-direction routes with verified same-school trip and bus records for the selected morning. A recorded start on any applicable trip proves a departure. Report scheduled, cancelled, no record and unknown separately. The route roster is current, even for historical dates. A missing trip does not establish a delay or departure.
- **Route capacity.** Count distinct students in active assignments within the current academic year. The active vehicle referenced by the route supplies the capacity. A missing or foreign bus leaves capacity and the over-capacity flag unknown. This is per route, so it does not estimate occupancy on a shared vehicle across different trips.
- **Approval aging.** Group the current queue by permitted request type. Age is elapsed time since creation with boundaries at 24 and 168 hours. Future or missing timestamps have unknown age. The briefing only includes approvals for today's school date.
- **Parent meeting brief.** Resolve one same-school admission number or exact normalized display name. Academic-year and current-term views end no later than today. Last term is the latest uniquely ending configured term before today. Attendance uses eligible dated marks. For a caller with results access, count grade-eligible published papers by school-local publication date, with unweighted mean normalized paper marks. Individual paper results and intervention action/status/start dates are each capped at 12. Interventions count starts in the selected period. Narrative notes are excluded.
- **Management report.** Reuse recorded attendance, posted net fee collection and submitted admission metrics for the same dates. The year-over-year follow-up shifts both calendar endpoints one year back, clamping leap day to the end of February. Academic progress is a separately dated current snapshot across approved, active and completed plans with stored progress metrics. Historical academic progress is unavailable.
- **Approved expenses.** Sum decimal amounts for current `approved` and `paid` records by recorded expense date and category. Exclude pending and rejected records. Approved and paid counts are disjoint. The total includes all categories even when only 20 are shown.
- **Approved plan progress gap.** Use stored expected and actual progress, expressed in percentage points. Show active and approved plans whose expected progress exceeds actual, with projected delay and stored calculation timestamp. Approved plans lacking a same-school metric contribute to the plan coverage total only.
- **Uncovered teaching periods.** Check valid same-school staffed timetable slots on the resolved school day. Count full approved leave, recorded absence, and recorded half-day attendance from the substitution service's afternoon cutoff. An approved half-day leave without a recorded session makes the affected slots uncertain. Exclude configured breaks and slots with a matching active same-school substitution. The output describes recorded cover assignments.


## 11 November 2026 definitions

- **Incomplete attendance registers**: use the same date-eligible active enrollment set as the existing unmarked check. Count distinct eligible students with any nondeleted mark. `missing_count = enrolled_count - marked_count`. Unmarked means marked_count = 0; incomplete means marked_count < enrolled_count. Partial coverage is not zero attendance and missing marks are not absences. Example: two enrolled and one marked yields one missing; two enrolled and no marks yields two missing. Closed calendar dates return registers_expected=false.
- **Strict overdue threshold**: sum the existing positive overdue school installment balances per student first, then retain sums strictly greater than the decimal-string INR threshold. Threshold defaults to 0.00; valid explicit values are nonnegative, at most nine whole digits and two fractional digits. School fee mode and deleted/foreign structure exclusions remain authoritative. Example: 70.25 > 70.24 is included; 70.25 > 70.25 is false. Current balances cannot answer a historical balance question.
- **Ledger × method**: grouping dimension only; the inclusion and amount rules are identical to posted collection totals. Three ledgers × six supported methods gives at most 18 groups. Example: 100.10 cash tuition minus 20.05 cash refund gives 80.05 cash tuition; a voided original and its VOID reversal contribute neither amount nor entries under the existing exclusion rules.
- **Weekly workload**: resolve every date with workingDayResolver, batch published calendar events and timetable mode, then join all enabled date/day pairs in one SQL aggregate. An active substitution replaces the original teacher on its exact date; cancelled substitutions do not. Rank by periods descending, teacher label and stable ID; list 50 with complete teacher and period totals. Calendar days and timetable-enabled days are separate. Example: five enabled days with one slot each yield five assigned periods; a Sunday special working day copying Monday adds one more. Historical results use current stored timetable and substitution records, not an archived schedule revision.
- **Overdue library loans**: reuse the circulation predicate returned_at IS NULL AND due_date < school-local today. Validate same-school copy, book and borrower-person relationships and exclude deleted books/persons. Count loans and distinct borrowers across all eligible rows, show the earliest due date or null, and list 20 ordered by due date, accession number and loan ID. Overdue days are elapsed calendar dates; fines are not estimated. Example: a loan due yesterday and unreturned is one day overdue; a loan due today or already returned is excluded. Current snapshots only.

All report sources are live reads of the records currently stored. A historical date filter does not reconstruct earlier revisions, deleted rows, historical permissions or earlier balance states. Historical roster/calendar completeness and snapshot-specific caveats remain as described above. No result cache is used.


## Dated admission enrollment comparison

The conversion service stores status `CONVERTED_TO_STUDENT`, `converted_student_id` and `converted_at` in the same transaction. Count distinct nondeleted same-school linked students whose currently nondeleted converted applications have timestamps inside the requested school-local dates. Compare with calendar endpoints shifted one year earlier, with leap-day clamping. The source for each period carries its own dates and eligible student count. Example one, two application rows linking the same student contribute one student in that window. Example two, a conversion at the first local midnight is included and one at midnight after the final day is excluded. Earlier `ADMISSION_CONFIRMED` and undated conversions are excluded. This report does not infer an offer conversion rate.
