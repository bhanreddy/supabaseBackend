# Principal and Owner Question Catalog

Updated 11 November 2026. The registry now has **45** locally verified read operations. [Intent catalog](INTENT_CATALOG.md) records the exact permissions, periods, bounds and three-language runnable examples for every operation. Library overdue loans and dated admission conversion comparisons were added; four existing operations gained useful dimensions without increasing their count. This catalog maps real operational questions asked by school principals in SchoolIMS across daily, periodic, and strategic workflows. Every question is grounded in the SchoolIMS database schema, routes, permissions, and calculation services.

Questions are categorized by **job and frequency**, followed by the 11 functional domains. Each entry details:
- **Questions**: Natural expressions in English, Telugu, and Hindi
- **Job & Frequency**: Daily Morning Review, Pre-Parent Meeting, Academic Review, Weekly/Monthly Review, Strategic/Board Reporting
- **Source Module & Tables**: Authoritative database tables and relationships
- **Required Permissions**: Specific permission keys enforced by the security model
- **Metric Definition & Calculation**: Formula and exact mathematical/aggregation semantics
- **Expected Answer Shape & Bounds**: Output structure and bounding rules
- **Verification Status**: `Supported` (locally verified with automated tests), `Partially supported` (core metrics verified; secondary drilldown pending), `Blocked by missing data` (schema/tables unpopulated or lacking operational records), or `Outside current scope` (proactive/write operations or unindexed external files).

---

## 1. Catalog by Job and Frequency

### A. Morning Review & Daily Operations (Daily: 07:30 - 09:30)
1. **School Morning Briefing**: Student and staff marks, unmarked registers, published exam papers, route departure records and authorized current approvals.
2. **Unmarked Registers**: Identification of classes and sections that have not yet submitted attendance.
3. **Staff on Approved Leave**: Staff members on approved leave today and coverage requirements.
4. **Scheduled Bus Route Verification**: Active transport routes, bus allocations, and capacity saturation.
5. **Pending Principal Approvals**: Outstanding fee concessions, payment deletions, and leave requests.

### B. Pre-Parent Meeting & Student Intervention (On-Demand)
6. **Parent Meeting Brief**: Holistic student profile combining recorded attendance, authorized published results and recorded interventions.
7. **Student Absence Profile**: Exact admission lookup of recorded absence dates, half-days, and late arrivals.
8. **Attendance Risk Alerts**: Students below the warning or critical threshold configured in the active school rule.
9. **Student Overdue Installments**: Unpaid school fee balances mapped to a specific student.

### C. Academic & Examination Review (Term / Post-Exam)
10. **Published Exam Subject Averages**: Cohort-level subject marks, maximum marks, and percentage scores.
11. **Section Comparison**: Comparative performance between two sections in the same grade.
12. **Academic Plan Progress**: Progress metrics across approved curriculum plans and count of at-risk subjects.
13. **Teacher Timetable Workload**: One to seven days of scheduled teaching periods and active substitutions per teacher, including a full-week ranking.

### D. Weekly / Monthly Operations Review (Weekly / Month-End)
14. **Fee Collections by Payment Method**: Net collections categorized by cash, UPI, card, bank transfer, and cheque.
15. **Monthly Fee Trend**: Comparison of posted collections between the latest complete month and preceding month.
16. **Class Attendance Breakdown**: Recorded attendance grouped by class, ordered by class name; this is not a rate ranking.
17. **Monthly Attendance Trend**: Comparative cohort attendance over consecutive months.
18. **Admission Application Pipeline**: Breakdown of prospective students across pipeline stages.
19. **Admission Growth Comparison**: Month-over-month or quarter-over-quarter applicant growth.

### E. Management & Board Reporting (Monthly / Strategic)
20. **Comprehensive Management Report**: Unified snapshot linking student attendance, fee collections, admissions pipeline, and academic plan health.
21. **Transport Safety & Capacity**: Vehicle capacity versus student enrollment across all active bus routes.
22. **School Policy & Document Lookup**: Deterministic search across authorized indexed event documentation. General school policies are not indexed by this compiler.

---

## 2. Detailed Domain Catalog (11 Functional Areas)

### Domain 1: School Overview & Morning Briefing

#### Q1.1 School morning briefing
- Daily morning review. “School briefing today” · “ఈరోజు పాఠశాల బ్రీఫింగ్” · “आज स्कूल ब्रीफिंग”.
- Sources include attendance marks, class registers, published exam timetable papers, morning trip records and pending approval requests. Each section uses its own grant and source metadata. Attendance uses `attendance.view`, the exam schedule uses `exams.view`, transport uses `transport.view`, and approval categories use the existing approval grants.
- The answer separates missing marks, missing trip records, restricted sections and unavailable historical approvals. Counts are recorded rather than inferred from the roster.
- **Supported locally** as `school.morning_briefing`.

#### Q1.2: Active School Roster
- **Natural Queries**:
  - EN: "School overview", "School summary"
  - TE: "పాఠశాల సారాంశం"
  - HI: "स्कूल का सारांश"
- **Job & Frequency**: Morning Review / Executive Check (Daily)
- **Source**: `students`, `staff`
- **Permissions**: `students.view`, `staff.view`
- **Metric Definition**: Count of active students (`status_id = 1`, `deleted_at IS NULL`) and active staff (`status_id = 1`, `deleted_at IS NULL`).
- **Expected Answer**: Key-value summary of active students and staff.
- **Verification Status**: **Supported** (`school.overview`).

---

### Domain 2: Student Attendance & Interventions

#### Q2.1: Unmarked Attendance Classes
- **Natural Queries**:
  - EN: "Unmarked attendance classes today", "Which classes have not marked attendance today?", "Unmarked classes yesterday"
  - TE: "ఈరోజు హాజరు నమోదు చేయని తరగతులు", "నిన్న హాజరు నమోదు చేయని తరగతులు"
  - HI: "आज किन कक्षाओं की उपस्थिति दर्ज नहीं हुई", "बीते कल किन कक्षाओं की उपस्थिति दर्ज नहीं हुई"
- **Job & Frequency**: Morning Review (Daily at 09:30)
- **Source**: `class_sections`, `classes`, `sections`, `academic_years`, `student_enrollments`, `daily_attendance`
- **Permissions**: `attendance.view`
- **Metric Definition**: On an attendance-enabled date, count class sections with date-eligible active enrollments and zero marks for those enrollments. Closed dates show registers are not expected.
- **Expected Answer**: List of unmarked classes and sections (up to 30) and total count.
- **Verification Status**: **Supported** (`attendance.unmarked_classes`).

#### Q2.2: Daily Absence Count
- **Natural Queries**:
  - EN: "How many students were absent yesterday?", "How many students were absent in Class 8 A yesterday?"
  - TE: "నిన్న ఎంతమంది విద్యార్థులు గైర్హాజరయ్యారు?", "నిన్న 8 తరగతి విభాగం A లో ఎంతమంది విద్యార్థులు గైర్హాజరయ్యారు?"
  - HI: "बीते कल कितने विद्यार्थी अनुपस्थित थे?", "बीते कल कक्षा 8 अनुभाग A में कितने विद्यार्थी अनुपस्थित थे?"
- **Job & Frequency**: Morning Review (Daily)
- **Source**: `daily_attendance`, `student_enrollments`, `students`, `class_sections`
- **Permissions**: `attendance.view`
- **Metric Definition**: Count of daily attendance rows with `status = 'absent'`.
- **Expected Answer**: Single KPI count and eligible record count.
- **Verification Status**: **Supported** (`attendance.count_absent`).

#### Q2.3: Absence Name List
- **Natural Queries**:
  - EN: "Who was absent in Class 8 yesterday?", "List absent students in Class 8 yesterday"
  - TE: "నిన్న 8 తరగతి లో గైర్హాజరైన విద్యార్థుల జాబితా"
  - HI: "बीते कल कक्षा 8 में अनुपस्थित विद्यार्थियों की सूची"
- **Job & Frequency**: Morning Review / Intervention Follow-up (Daily)
- **Source**: `daily_attendance`, `student_enrollments`, `students`, `persons`
- **Permissions**: `attendance.view`, `students.view`
- **Metric Definition**: Names of students with status `absent` on date $D$. Bounded to 50 names with total count and incomplete flag.
- **Expected Answer**: Table of student names, class, and section.
- **Verification Status**: **Supported** (`attendance.list_absent`).

#### Q2.4: Attendance Warning Summary
- **Natural Queries**:
  - EN: "Attendance warnings yesterday", "Attendance warnings for Class 8 yesterday"
  - TE: "నిన్న హాజరు హెచ్చరికల సారాంశం", "నిన్న 8 తరగతి హాజరు హెచ్చరికలు"
  - HI: "बीते कल उपस्थिति चेतावनी का सारांश", "बीते कल कक्षा 8 की उपस्थिति चेतावनियाँ"
- **Job & Frequency**: Weekly / Monthly Intervention Check
- **Source**: `daily_attendance`, `school_automation_rules` (`rule_key = 'attendance_risk_alerts'`)
- **Permissions**: `attendance.view`
- **Metric Definition**: Evaluates student recorded marks against school rule thresholds (e.g. warning < 75%, critical < 25%).
- **Expected Answer**: Count of evaluated students, count in warning zone, and count in critical zone.
- **Verification Status**: **Supported** (`attendance.warning_summary`).

#### Q2.5: Class Attendance Breakdown
- **Natural Queries**:
  - EN: "Class attendance breakdown yesterday", "Attendance by class yesterday"
  - TE: "నిన్న తరగతుల వారీగా హాజరు"
  - HI: "बीते कल कक्षावार उपस्थिति"
- **Job & Frequency**: Morning Review / Weekly Operations
- **Source**: `daily_attendance`, `class_sections`, `classes`
- **Permissions**: `attendance.view`
- **Metric Definition**: Aggregate present, absent, late, half-day, and calculated attendance percentage for each class.
- **Expected Answer**: Table of up to 20 classes with marks and percentages.
- **Verification Status**: **Supported** (`attendance.class_breakdown`).

#### Q2.6: Daily Attendance Trend
- **Natural Queries**:
  - EN: "Daily attendance last week", "Daily attendance for Class 8 last week"
  - TE: "గత వారం రోజువారీ హాజరు", "గత వారం 8 తరగతి రోజువారీ హాజరు"
  - HI: "पिछले हफ्ते दिनवार उपस्थिति", "पिछले हफ्ते कक्षा 8 की दिनवार उपस्थिति"
- **Job & Frequency**: Weekly Operations Review
- **Source**: `daily_attendance`, calendar date series
- **Permissions**: `attendance.view`
- **Metric Definition**: Day-by-day attendance counts and percentages for up to 31 consecutive calendar days.
- **Expected Answer**: Date breakdown and bar visualization.
- **Verification Status**: **Supported** (`attendance.daily_trend`).

#### Q2.7 Repeated and consecutive working-day absences
- Weekly intervention review. “Which students in Class 8 A missed at least three working days this month?” · “ఈ నెల Class 8 A లో కనీసం 3 పని రోజులు గైర్హాజరైన విద్యార్థులు” · “इस महीने कक्षा 8 A में कम से कम 3 कार्य दिवस अनुपस्थित विद्यार्थी”.
- `daily_attendance`, `student_enrollments`, `academic_years` and published `calendar_events`. Requires `attendance.view` and `students.view`.
- Count distinct working dates with an eligible `absent` mark per student, at a threshold from 2 to 31. Return up to 50 students, their qualifying dates and aggregate mark coverage. An unrecorded day contributes no absence. The late and half-day codes remain separate. The schema has no excused-absence code.
- **Supported locally** as `attendance.repeated_absences`. Consecutive streaks and excused-absence reconciliation are **outside the current implementation scope**. A streak requires a separate rule for unmarked days.

### Domain 3 · Student records and parent meetings

#### Q3.1 Parent meeting brief
- Before a parent meeting. “Parent meeting brief for admission number ADM-123 this term” · “ఈ టర్మ్ అడ్మిషన్ నంబర్ ADM-123 తల్లిదండ్రుల సమావేశ నివేదిక” · “इस सत्र में प्रवेश संख्या ADM-123 के लिए अभिभावक बैठक विवरण”.
- `students`, `persons`, enrollment and academic calendar, `daily_attendance`, published `exams` and `marks`, and `student_interventions`. Requires `students.view` and `attendance.view`. The results section also requires `results.view`.
- An exact admission number or full display name identifies one record. A duplicate name asks for the admission number without returning candidates. The default window is the current academic year through today. An explicit term uses the configured dates. Each section includes provenance. Results include at most 12 graded papers and their unweighted mean percentage. Interventions include at most 12 action types, statuses and start dates.
- **Supported locally** as `students.parent_meeting_brief`. Terms must be configured. Re-enter the admission number with the new period to change a parent brief.

#### Q3.2: Student Profile Lookup
- **Natural Queries**:
  - EN: "Student profile for admission number ADM-123", "Student admission number ADM-123"
  - TE: "అడ్మిషన్ నంబర్ ADM-123 విద్యార్థి వివరాలు"
  - HI: "प्रवेश संख्या ADM-123 का विद्यार्थी विवरण"
- **Job & Frequency**: Administrative Verification (On-Demand)
- **Source**: `students`, `persons`, `student_enrollments`, `class_sections`, `classes`, `sections`
- **Permissions**: `students.view`
- **Metric Definition**: Exact admission number match retrieving display name, admission date, active class, and active section.
- **Expected Answer**: Single student record.
- **Verification Status**: **Supported** (`students.profile`).

#### Q3.3: Student Attendance Summary
- **Natural Queries**:
  - EN: "Attendance for admission number ADM-123 yesterday", "Attendance for admission number ADM-123 this month"
  - TE: "నిన్న అడ్మిషన్ నంబర్ ADM-123 హాజరు", "ఈ నెల అడ్మిషన్ నంబర్ ADM-123 హాజరు"
  - HI: "बीते कल प्रवेश संख्या ADM-123 की उपस्थिति", "इस महीने प्रवेश संख्या ADM-123 की उपस्थिति"
- **Job & Frequency**: Pre-Parent Meeting / Attendance Inquiry
- **Source**: `students`, `daily_attendance`, `student_enrollments`
- **Permissions**: `attendance.view`, `students.view`
- **Metric Definition**: Cumulative counts of present, absent, late, and half-day marks and weighted percentage.
- **Expected Answer**: Counts, percentage, and date window.
- **Verification Status**: **Supported** (`attendance.student_summary`).

#### Q3.4: Cohort Joiners and Transfers
- **Natural Queries**:
  - EN: "Who joined Class 6 this term, and which students transferred out?"
- **Job & Frequency**: Term Enrollment Audit
- **Source**: `students.admission_date`, `student_enrollments.start_date`, `student_enrollments.end_date`, `student_enrollments.status`
- **Permissions**: `students.view`
- **Metric Definition**: Enrollments started within term window vs enrollments ended with status `withdrawn`.
- **Expected Answer**: Joiner count and transfer list.
- **Verification Status**: **Outside current implementation scope**. Enrollment dates exist. A transfer-out definition must distinguish actual school exit, promotion, and section change.

---

### Domain 4: Academics, Curriculum, and Examinations

#### Q4.1: Section Exam Performance
- **Natural Queries**:
  - EN: "Published exam performance for Class 8 A 2025-10-01"
  - TE: "2025-10-01 Class 8 A ప్రచురిత పరీక్ష ప్రతిభ"
  - HI: "2025-10-01 Class 8 A का प्रकाशित परीक्षा प्रदर्शन"
- **Job & Frequency**: Exam Review (Post-Publication)
- **Source**: `exams`, `exam_subjects`, `marks`, `subjects`
- **Permissions**: `results.view` (or `admin.manage`)
- **Metric Definition**: For an exam published on date $D$, calculates graded count, average marks obtained, maximum paper marks, and average percentage per subject. Section-specific papers override class papers.
- **Expected Answer**: List of up to 24 subjects with graded counts and average percentages.
- **Verification Status**: **Supported** (`exams.section_performance`).

#### Q4.2: Published Exams Summary
- **Natural Queries**:
  - EN: "Published exam results yesterday", "Exam results published yesterday"
  - TE: "నిన్న ప్రచురించిన పరీక్ష ఫలితాలు"
  - HI: "बीते कल प्रकाशित परीक्षा परिणाम"
- **Job & Frequency**: Exam Cycle Review
- **Source**: `exams` (`results_published = true`, `results_published_at`)
- **Permissions**: `exams.view`
- **Metric Definition**: Count of exams with results published on date $D$.
- **Expected Answer**: Single KPI count.
- **Verification Status**: **Supported** (`exams.publication_summary`).

#### Q4.3: Academic Plan Progress
- **Natural Queries**:
  - EN: "Academic progress summary", "Academic plan progress"
  - TE: "విద్యా ప్రణాళిక పురోగతి"
  - HI: "शैक्षणिक योजना की प्रगति"
- **Job & Frequency**: Academic Review / Term Planning
- **Source**: `academic_plans`, `academic_plan_metrics`, `academic_years`
- **Permissions**: `academic_planner.risk` or `academics.manage`
- **Metric Definition**: Counts active plans in current academic year, plans classified as `AT_RISK` or `CRITICAL`, and averages `actual_progress` and `expected_progress`.
- **Expected Answer**: 4 metrics: plans count, at-risk count, avg actual progress %, avg expected progress %.
- **Verification Status**: **Supported** (`academics.progress`).

#### Q4.4 Class cohort exam comparison
- Post-exam review. “Compare Class 8 A and 8 B in the latest published maths exam” · “Class 8 A మరియు Class 8 B తాజా ప్రచురిత గణితం పరీక్ష పోలిక” · “कक्षा 8 A और कक्षा 8 B की नवीनतम प्रकाशित गणित परीक्षा की तुलना”.
- `exams`, `exam_subjects`, `marks` and date-eligible `student_enrollments`. Requires `results.view`.
- Latest by publication time in the 366-day school-local lookup window. Both sections must have the subject in the same published exam. Return per-paper averages, graded and recorded absent counts, roster-derived missing marks, and pass rate over graded marks using each paper’s configured passing mark. Missing roster counts are unavailable if the paper date is unavailable.
- **Supported locally** as `exams.compare_sections`. Weighted report card grades and longitudinal comparisons remain separate questions.

#### Q4.5 Published exam timetable
- Morning review. “Scheduled exams tomorrow” · “రేపు షెడ్యూల్ చేసిన పరీక్షలు” · “आने वाले कल निर्धारित परीक्षाएँ”.
- `exams`, `exam_subjects`, `subjects`, academic year, class and section. Requires `exams.view`.
- Return up to 24 dated papers from the published timetable revision with class, subject, date and recorded start time. Exclude cancelled exams and unpublished timetable edits.
- **Supported locally** as `exams.schedule`.

#### Q4.6 Teaching plans behind schedule
- Weekly review. “Which subjects in Class 8 are behind the approved teaching plan and by how much?” · “Class 8 లో ఆమోదిత బోధన ప్రణాళిక కంటే వెనుకబడిన విషయాలు” · “कक्षा 8 में स्वीकृत शिक्षण योजना से पीछे चल रहे विषय”.
- `academic_plans`, `academic_plan_metrics` and owned subjects, sections and academic years. Requires `academic_planner.risk` or `academics.manage` and the school planner flag.
- Expected minus actual stored progress in percentage points. Return up to 24 approved or active plans with a positive gap, stored projected delay, metric timestamp and plan coverage. Missing metric records remain visible in the coverage count.
- **Supported locally** as `academics.plans_behind`.

### Domain 5 · Staff, timetable, and substitutions

#### Q5.1: Staff on Approved Leave
- **Natural Queries**:
  - EN: "Staff on approved leave today", "Who is on approved leave today?", "Staff on approved leave tomorrow"
  - TE: "ఈరోజు ఆమోదిత సెలవులో ఉన్న సిబ్బంది", "రేపు ఆమోదిత సెలవులో ఉన్న సిబ్బంది"
  - HI: "आज स्वीकृत छुट्टी पर कौन से कर्मचारी हैं", "कल स्वीकृत छुट्टी पर कर्मचारी"
- **Job & Frequency**: Morning Review (Daily at 08:00)
- **Source**: `leave_applications`, `users`, `staff`, `persons`
- **Permissions**: `leaves.approve` or `staff.view`
- **Metric Definition**: Active staff members having an approved leave application (`status = 'approved'`) overlapping date $D$.
- **Expected Answer**: List of up to 25 staff members with name, leave type, and half-day flag.
- **Verification Status**: **Supported** (`staff.on_leave`).

#### Q5.2: Daily Scheduled Timetable
- **Natural Queries**:
  - EN: "Timetable for Class 8 A today", "Timetable for Class 8 A yesterday"
  - TE: "ఈరోజు Class 8 A టైమ్‌టేబుల్", "నిన్న Class 8 A టైమ్‌టేబుల్"
  - HI: "आज Class 8 A की समय सारणी", "बीते कल Class 8 A की समय सारणी"
- **Job & Frequency**: Daily Operations
- **Source**: `timetable_slots`, `timetable_substitutions`, `calendar_events`, `subjects`, `staff`, `persons`
- **Permissions**: `academics.view`
- **Metric Definition**: Scheduled periods for the target section on date $D$, adjusted for calendar overrides and active teacher substitutions.
- **Expected Answer**: List of up to 24 slots with period number, subject, teacher name, start/end time, and room.
- **Verification Status**: **Supported** (`academics.timetable`).

#### Q5.3: Teacher Workload
- **Natural Queries**:
  - EN: "Teacher workload today", "Scheduled teacher periods today"
  - TE: "ఈరోజు ఉపాధ్యాయుల పీరియడ్ల సంఖ్య"
  - HI: "आज शिक्षकों के निर्धारित पीरियड"
- **Job & Frequency**: Staff Allocation & Review (Daily / Weekly)
- **Source**: `timetable_slots`, `timetable_substitutions`, `calendar_events`, `staff`, `persons`
- **Permissions**: `academics.view`, `staff.view`
- **Metric Definition**: Assigned teaching period count per active teacher on date $D$ incorporating substitutions and calendar overrides.
- **Expected Answer**: Ranked list of up to 50 teachers with scheduled period counts.
- **Verification Status**: **Supported** (`academics.teacher_workload`).

#### Q5.4: Staff Attendance Summary
- **Natural Queries**:
  - EN: "Staff attendance today", "Staff attendance summary yesterday"
  - TE: "ఈరోజు సిబ్బంది హాజరు సారాంశం", "నిన్న సిబ్బంది హాజరు సారాంశం"
  - HI: "आज कर्मचारियों की उपस्थिति का सारांश", "बीते कल कर्मचारियों की उपस्थिति का सारांश"
- **Job & Frequency**: Morning Review (Daily)
- **Source**: `staff_attendance`, `staff`
- **Permissions**: `attendance.view`
- **Metric Definition**: Count of recorded staff marks with status `present`, `absent`, `late`, and `half_day`.
- **Expected Answer**: 4 status counts.
- **Verification Status**: **Supported** (`staff.attendance_summary`).

---

### Domain 6: Fees and Accounts

#### Q6.1: Fee Collections Summary
- **Natural Queries**:
  - EN: "Fee collection summary yesterday", "Fee collection summary this month", "How much fees did we collect yesterday"
  - TE: "నిన్న ఫీజు వసూళ్ల సారాంశం", "ఈ నెల ఫీజు వసూళ్ల సారాంశం"
  - HI: "बीते कल फीस संग्रह का सारांश", "इस महीने फीस संग्रह का सारांश"
- **Job & Frequency**: Daily Financial Close / Monthly Review
- **Source**: `fee_transactions`, `transport_fee_payments`, `defaulter_payments`
- **Permissions**: `fees.view`
- **Metric Definition**: Net posted collections across tuition, transport, and arrears ledgers. Applies authoritative void exclusion predicates and school-local day boundaries. All sums in exact numeric arithmetic.
- **Expected Answer**: Total collected (INR) and 3 ledger totals with entry counts.
- **Verification Status**: **Supported** (`fees.collection_summary`).

#### Q6.2: Fee Collections by Payment Method
- **Natural Queries**:
  - EN: "Fee collections by payment method this month", "Fee payment methods yesterday"
  - TE: "ఈ నెల చెల్లింపు పద్ధతి వారీగా ఫీజు వసూళ్లు"
  - HI: "इस महीने भुगतान विधि के अनुसार फीस संग्रह"
- **Job & Frequency**: Weekly / Monthly Cash Reconciliation
- **Source**: `fee_transactions`, `transport_fee_payments`, `defaulter_payments`
- **Permissions**: `fees.view`
- **Metric Definition**: Posted net collections grouped by payment method (`cash`, `upi`, `card`, `bank_transfer`, `cheque`, `online`).
- **Expected Answer**: Breakdown by payment method with transaction count and net total.
- **Verification Status**: **Supported** (`fees.payment_methods`).

#### Q6.3: Overdue School Fees List
- **Natural Queries**:
  - EN: "Overdue school fees", "Overdue school fees for Class 8", "List students with overdue school fees in Class 8"
  - TE: "గడువు దాటిన పాఠశాల ఫీజులు", "8 తరగతి గడువు దాటిన పాఠశాల ఫీజులు"
  - HI: "बकाया स्कूल फीस", "कक्षा 8 की बकाया स्कूल फीस"
- **Job & Frequency**: Weekly Arrears Recovery
- **Source**: `student_fees`, `fee_structures`, `students`, `persons`, `schools.fee_mode`
- **Permissions**: `fees.view`, `students.view`
- **Metric Definition**: Outstanding balance `amount_due - discount - amount_paid` for fee installments where `status IN ('pending', 'partial', 'overdue')` and `due_date < today`.
- **Expected Answer**: Total overdue amount, student count, and top 50 student balances.
- **Verification Status**: **Supported** (`fees.overdue_school_fees`).

#### Q6.4: Absences with Overdue School Fees
- **Natural Queries**:
  - EN: "List absent students yesterday with overdue school fees", "List absent students in Class 8 yesterday with overdue school fees"
  - TE: "నిన్న గైర్హాజరైన గడువు దాటిన పాఠశాల ఫీజులు ఉన్న విద్యార్థులు"
  - HI: "बीते कल बकाया स्कूल फीस वाले अनुपस्थित विद्यार्थी"
- **Job & Frequency**: Targeted Parent Follow-up
- **Source**: Cross-module join of `daily_attendance` and `student_fees`
- **Permissions**: `attendance.view`, `fees.view`, `students.view`
- **Metric Definition**: Intersects students marked absent on date $D$ with current positive overdue school fee balances.
- **Expected Answer**: Matched student list with balances and total overdue.
- **Verification Status**: **Supported** (`attendance.absent_with_overdue_school_fees`).

#### Q6.5: Monthly / Quarterly Fee Trend
- **Natural Queries**:
  - EN: "Monthly fee collection trend", "Quarterly fee collection trend"
  - TE: "నెలవారీ ఫీజు వసూళ్ల పోలిక", "త్రైమాసిక ఫీజు వసూళ్ల పోలిక"
  - HI: "मासिक फीस संग्रह तुलना", "तिमाही फीस संग्रह तुलना"
- **Job & Frequency**: Management Reporting (Monthly / Quarterly)
- **Source**: Three fee ledgers aggregated across two complete calendar periods
- **Permissions**: `fees.view`
- **Metric Definition**: Compares net posted collections between latest complete period and preceding period in exact paise difference.
- **Expected Answer**: Previous total, current total, and net difference in INR.
- **Verification Status**: **Supported** (`fees.period_trend`).

---

### Domain 7: Admissions and Enrollment

#### Q7.1: Admission Applications by Stage
- **Natural Queries**:
  - EN: "Admission applications by stage", "Admission pipeline summary", "Admission stage summary"
  - TE: "దశల వారీగా ప్రవేశ దరఖాస్తులు", "ప్రవేశ పైప్\u200cలైన్ సారాంశం"
  - HI: "चरण के अनुसार प्रवेश आवेदन", "प्रवेश पाइपलाइन सारांश"
- **Job & Frequency**: Weekly Admissions Review
- **Source**: `admission_applications`
- **Permissions**: `admissions.view` or `admin.manage`
- **Metric Definition**: Grouping and counting un-deleted admission applications by pipeline status (e.g. `APPLICATION_STARTED`, `SUBMITTED`, `UNDER_REVIEW`, `OFFERED`, `ENROLLED`, `REJECTED`, `WITHDRAWN`).
- **Expected Answer**: List of stages with counts and total active applications.
- **Verification Status**: **Supported** (`admissions.stage_summary`).

#### Q7.2: Submitted Admissions Summary
- **Natural Queries**:
  - EN: "Admission applications yesterday", "Admissions summary this month"
  - TE: "నిన్న ప్రవేశ దరఖాస్తుల సారాంశం", "ఈ నెల ప్రవేశ దరఖాస్తుల సారాంశం"
  - HI: "बीते कल प्रवेश आवेदनों का सारांश", "इस महीने प्रवेश आवेदनों का सारांश"
- **Job & Frequency**: Admissions Intake Tracking
- **Source**: `admission_applications.submitted_at`
- **Permissions**: `admissions.view` or `admin.manage`
- **Metric Definition**: Count of applications submitted within the target date range.
- **Expected Answer**: Single count.
- **Verification Status**: **Supported** (`admissions.submitted_summary`).

#### Q7.3: Admission Application Growth
- **Natural Queries**:
  - EN: "Monthly admission application growth", "Quarterly admission application growth"
  - TE: "నెలవారీ ప్రవేశ దరఖాస్తుల వృద్ధి", "త్రైమాసిక ప్రవేశ దరఖాస్తుల వృద్ధి"
  - HI: "मासिक प्रवेश आवेदन वृद्धि", "तिमाही प्रवेश आवेदन वृद्धि"
- **Job & Frequency**: Strategic Planning / Board Report
- **Source**: `admission_applications.submitted_at`
- **Permissions**: `admissions.view` or `admin.manage`
- **Metric Definition**: Percentage growth $100 * (recent - previous) / previous$ between the latest two complete calendar months or quarters.
- **Expected Answer**: Previous count, current count, change, growth %, and bar chart.
- **Verification Status**: **Supported** (`admissions.application_growth`).

---

### Domain 8: Transport and Student Safety

#### Q8.1: Transport Route Capacity & Assignments
- **Natural Queries**:
  - EN: "Transport route capacity", "Bus capacity and student assignments"
  - TE: "రవాణా మార్గాల సామర్థ్యం", "బస్సు సామర్థ్యం మరియు విద్యార్థుల సంఖ్య"
  - HI: "परिवहन मार्ग और बस क्षमता", "बस क्षमता और विद्यार्थी आवंटन"
- **Job & Frequency**: Morning Operations / Transport Safety Audit
- **Source**: `transport_routes`, `buses`, `student_transport`
- **Permissions**: `transport.view`
- **Metric Definition**: Counts distinct students in active assignments in the current academic year. Joins the vehicle assigned on the route. Missing vehicle capacity remains unknown. Use “Transport capacity for Route 4” to match an exact name or code.
- **Expected Answer**: Table of routes with bus number, capacity, assigned count, and over-capacity flag.
- **Verification Status**: **Supported** (`transport.route_capacity`).

#### Q8.2: Active Transport Summary
- **Natural Queries**:
  - EN: "Transport summary", "Active buses and routes"
  - TE: "రవాణా సారాంశం", "సక్రియ బస్సులు మరియు మార్గాలు"
  - HI: "परिवहन का सारांश", "सक्रिय बसें और मार्ग"
- **Job & Frequency**: Daily Fleet Check
- **Source**: `transport_routes`, `buses`
- **Permissions**: `transport.view`
- **Metric Definition**: Count of active routes and active buses.
- **Expected Answer**: 2 metrics: active routes and active buses.
- **Verification Status**: **Supported** (`transport.summary`).

#### Q8.3 Morning departure exceptions
- Morning safety review. “Morning bus departure exceptions today” · “ఈరోజు ఉదయం బయలుదేరని బస్సులు” · “आज सुबह किन बसों का प्रस्थान दर्ज नहीं है”.
- `transport_routes`, `trips` and `buses`. Requires `transport.view`.
- Compare the current active morning-route inventory with that date’s morning trip records. Return up to 20 scheduled, cancelled, unrecorded or unknown routes without recorded departure, along with the trip record update time if available.
- **Partially supported locally** as `transport.morning_trip_exceptions`. Historical roster membership, a schedule-based delay in minutes and live location are unavailable in this report.

### Domain 9 · Administration, communications, and events

#### Q9.1: Pending Approvals Breakdown
- **Natural Queries**:
  - EN: "Pending approvals by type", "Pending approvals breakdown", "What approvals are waiting for me by type?"
  - TE: "రకం వారీగా పెండింగ్ ఆమోదాలు", "విభాగాల వారీగా పెండింగ్ ఆమోదాలు"
  - HI: "प्रकार के अनुसार लंबित अनुमोदन", "श्रेणीवार लंबित अनुमोदन"
- **Job & Frequency**: Action Center / Morning Routine
- **Source**: `approval_requests`
- **Permissions**: `approvals.manage`, `fee.underpayment.approve`, `leaves.approve` (anyPermission)
- **Metric Definition**: Counts pending requests (`status = 'PENDING'`) grouped by request type, restricted to the types the caller is authorized to approve.
- **Expected Answer**: Table of approval types and pending counts.
- **Verification Status**: **Supported** (`administration.approvals_breakdown`).

#### Q9.2: Pending Approvals Total
- **Natural Queries**:
  - EN: "Pending approvals", "Approval summary"
  - TE: "పెండింగ్ ఆమోదాలు"
  - HI: "लंबित अनुमोदन"
- **Job & Frequency**: Daily Action Center Check
- **Source**: `approval_requests`
- **Permissions**: `fee.underpayment.approve`, `approvals.manage`, `leaves.approve` (anyPermission)
- **Metric Definition**: Total count of pending approval requests the caller is permitted to act on.
- **Expected Answer**: Single KPI count.
- **Verification Status**: **Supported** (`administration.pending_approvals`).

#### Q9.3: Unread Notifications
- **Natural Queries**:
  - EN: "Unread notifications", "Count my unread notifications"
  - TE: "చదవని నోటిఫికేషన్లు"
  - HI: "अपठित सूचनाएँ"
- **Job & Frequency**: Daily Communication Check
- **Source**: `notifications`
- **Permissions**: None (Caller-owned records)
- **Metric Definition**: Count of unread, undeleted notifications for the caller's verified `user_id`.
- **Expected Answer**: Single count.
- **Verification Status**: **Supported** (`notifications.unread`).

#### Q9.4: Notice Delivery Status
- **Natural Queries**:
  - EN: "Which notices were sent to Class 7 parents last week, and what delivery status is recorded?"
- **Job & Frequency**: Communication Audit
- **Source**: `notices`, `notification_logs`
- **Permissions**: `notices.view`, `notifications.view`
- **Metric Definition**: Notices published for target audience with dispatch delivery counts from `notification_logs`.
- **Expected Answer**: List of notices with sent/failed counts.
- **Verification Status**: **Blocked by an unverified data relationship.** Notice records exist, but no verified notice-to-recipient delivery or acknowledgement reconciliation is implemented. No release date is committed.

---

### Domain 10: School Documents and Policies

#### Q10.1: Event Document Search
- **Natural Queries**:
  - EN: "Search event documents for sports", "Find event documents about trip"
  - TE: "ఈవెంట్ పత్రాల్లో వెతుకు క్రీడలు"
  - HI: "कार्यक्रम के दस्तावेज़ खोजें खेल"
- **Job & Frequency**: Policy / Event Preparation
- **Source**: `event_documents`, `events`, `sic_event_document_pages`
- **Permissions**: `events.manage` or `admin.manage`
- **Metric Definition**: Full-text keyword matching using PostgreSQL `simple` dictionary against indexed document pages and event titles. Enforces document access level and current revision.
- **Expected Answer**: Up to 20 matching documents with event title, document title, version, and page or section reference.
- **Verification Status**: **Supported** (`documents.search_events`).

#### Q10.2: School Policy & Manual Lookup
- **Natural Queries**:
  - EN: "Find the current school policy on leave and show the relevant page or section"
- **Job & Frequency**: Governance & Compliance
- **Source**: Authorized document store / `content_documents`
- **Permissions**: `school.policies.view`
- **Metric Definition**: Exact section or page lookup in current ratified school policy manuals.
- **Expected Answer**: Page number and excerpt citation.
- **Verification Status**: **Blocked by source coverage and access rules.** The index script accepts existing event-document revisions only. It cannot index arbitrary administrative policies. `school.policies.view` is a proposed key, not a verified grant in this implementation.

---

### Domain 11: Cross-Module Analysis and Management Reporting

#### Q11.1 Monthly management report
- Month-end board review. “Monthly management report” · “నెలవారీ యాజమాన్య నివేదిక” · “मासिक प्रबंधन रिपोर्ट”.
- `daily_attendance`, the three posted fee ledgers, `admission_applications`, `academic_plans` and `academic_plan_metrics`. Requires the full set of grants for attendance, fees, admissions and academic progress.
- Compare recorded attendance, exact net posted fee totals and submitted applications over the last completed month or up to 31 requested days. “Compare with last year” adds the corresponding calendar dates one year earlier. Academic progress remains a separately dated current snapshot. Native sharing uses aggregate text with sources.
- **Supported locally** as `school.management_report`. Historical academic snapshots and cross-module PDF/CSV exports remain outside this report.

#### Q11.2: Students with Low Attendance and Declining Marks
- **Natural Queries**:
  - EN: "Which students had low recorded attendance and declining published exam performance this term?"
- **Job & Frequency**: Academic Intervention / Parent Conference
- **Source**: `daily_attendance`, `marks`, `exams`, `students`
- **Permissions**: `attendance.view`, `results.view`, `students.view`
- **Metric Definition**: Intersects students below 75% attendance with negative score trajectory between consecutive published exam terms.
- **Expected Answer**: Student list with attendance % and delta exam mark.
- **Verification Status**: **Partially supported**. Attendance warnings and exam performance run separately. A verified cross-exam weighting and cohort definition is required for an individual decline report.

---

## 3. Additional audited questions by job

The items below record source and access candidates. A documented candidate does not appear in the runnable report catalog until its operation passes local verification.

### Morning and weekly operations

- **Pending approvals by age. Supported locally.** “Pending approvals by type and age” groups current `approval_requests` for the existing type-specific grants. Expected output is elapsed buckets under 24 hours, 1–6 days, 7+ days and unknown, by category.
- **Which periods need cover tomorrow? Supported locally.** “Which periods still need cover tomorrow?” · “రేపు ప్రత్యామ్నాయ ఉపాధ్యాయుడు అవసరమైన పీరియడ్లు” · “आने वाले कल किन पीरियडों के लिए वैकल्पिक शिक्षक चाहिए”. `academics.manage` grants the substitution board scope. The report checks scheduled periods against approved leave, recorded staff absence and active dated cover. It lists confirmed uncovered periods separately from periods with an unrecorded half-day leave session. The approved leave list has its own grants.
- **Which teachers have the most scheduled periods this week? Supported locally.** `academics.teacher_workload` ranks one to seven dates in one aggregate with the existing calendar resolver and active dated substitutions. This week means full Monday–Sunday; attendance week-to-date is unchanged. No actual teaching time or contractual workload norm is inferred.
- **Which rooms or events are on the school calendar? Outside current implementation scope.** `calendarRoutes.js` reads published `calendar_events` under existing audience and role rules. An event list should preserve those rules, date overlap, recurrence and status.
- **Which notices reached Class 7 families? Partially supported.** `noticesRoutes.js` and `notificationRoutes.js` expose authorized notices and the caller inbox. `notices.view` and audience membership apply. Intended recipients, recorded acknowledgements and provider delivery receipts are different metrics. A reliable notice-to-recipient receipt join is unverified.
- **What complaints or visits remain unresolved? Not implemented; access rules prevent a generic school-wide report.** `complaints.view` gives administrators school-wide reads, but principals follow the non-admin caller/student-owned branch in `complaintsRoutes.js`. The compiler must preserve that restriction. Visitor analytics uses any of `visitors.manage`, `visitors.scan`, `visitors.view`; expected/inside views use a different permission set. Request participant scope still needs a dedicated compiler path and tests.
- **Which library loans are overdue? Supported locally.** `library.overdue_loans` uses `library.view`, the same grant as the owning circulation route. It lists 20 unreturned loans due before school-local today, with complete loan and borrower counts. Fines and historical circulation snapshots are excluded. **Which hostel blocks have space? Blocked by inconsistent existing definitions.** Under `hostel.view`, the summary counts available rooms independently of active blocks, block totals count all nondeleted rooms, and allocation capacity checks are academic-year-specific. A consistent block/room/year availability rule must be agreed before exposing a vacancy figure.
- **Which transport safety incidents remain open? Outside current implementation scope.** `transportSafetyRoutes.js` uses `transport.manage`. Count open safety incidents by status and age before exposing any student detail or live location.

### Parent meetings and examination review

- **How many students were late, or excused, by class? Partially supported.** The attendance class breakdown reports recorded late and half-day counts. The `daily_attendance` enum has no excused code. A reconciliation against a separate authorized absence or leave workflow requires an approved matching rule.
- **Which classes fell below the attendance threshold last week? Partially supported.** The class breakdown and school warning rule exist under `attendance.view`. A class threshold and an affected-student denominator need definition before returning a class ranking.
- **What changed since the last comparable exam? Partially supported.** Published paper and section aggregates exist. `resultsRoutes.js` and the result publishing service govern publication; `results.view` applies. A longitudinal comparison must match papers and cohorts, and any weighted grade must reuse the report-card calculation.
- **Which diary posts, materials or portfolio notes should I review? Outside current implementation scope.** `diaryRoutes.js`, `lmsRoutes.js` and the student portfolio routes use distinct audience and owner scopes. A bounded title and status list requires preserving the grants and excluding raw narrative or private records unless authorized.

### Month-end finance and management

- **Approved expenses by category. Supported locally.** “Approved expenses by category last month” · “గత నెల ఆమోదించిన ఖర్చులు” · “पिछले महीने स्वीकृत खर्च”. `expenses` and `expenses.view`. Aggregate current approved and paid rows by recorded expense date, exact INR total and category, with status counts. Return at most 20 categories plus the complete total.
- **Balances over ₹5,000 by ledger. Partially supported.** School installment thresholds now work exactly, for example “Overdue school fees above ₹5,000”. Class narrowing preserves the threshold.  `feesRoutes.js`, `transportFeeRoutes.js` and `defaulterRoutes.js` hold separate ledgers with existing `fees.view` access rules. The existing overdue school installment list is available. Thresholds spanning ledgers, arrears aging and combined balances require agreed due dates and reconciliation rules per ledger.
- **Collection rate, reconciliation, concessions and reversals. Partially supported.** Posted fee totals use the existing exclusion logic. Settlement matching and fee collection rates need a verified expected collectible denominator and period assignment. Refund and void approvals and payroll processing remain outside the read-only scope.
- **Admission seats, offers and conversion year over year. Partially supported.** `admission_applications`, the pipeline and academic-year enrollment serve the current snapshot and submitted comparisons under `admissions.view` or `admin.manage`. Verified historical offer and confirmation transitions and authoritative class capacity are still needed for the corresponding conversion and seat counts.
- **What documents govern leave and trip safety? Partially supported.** Authorized event titles and indexed revisions are searchable under the existing event-document ACL. A school-wide current-policy report needs a school-owned approved revision source with document permissions and indexed text coverage.
- **Which regulatory records or certificates need action? Outside current implementation scope.** `udiseRoutes.js` uses `udise.view` for readiness, while certificate routes have separate issue and verification access. Expected read output is a readiness or status summary using the owning service. Issuing records is outside the compiler’s read boundary.

## Verification scope

Only registry entries with passing local checks are counted in [Implementation status](IMPLEMENTATION_STATUS.md). Live staging, production-sized data, device behavior and language copy review are tracked separately.


## 4. New verified question dimensions and owner access

- **Incomplete registers**, daily principal review: “Which classes have incomplete attendance today?” and “Incomplete attendance classes yesterday”. The existing register operation distinguishes zero marks from partial coverage and returns enrolled, marked and missing counts. Requires `attendance.view`; up to 30 classes; `http.test.js` covers a two-student class with one mark, closed dates, future admission and foreign relationships.
- **Exact school fee thresholds**, weekly finance review: “Overdue school fees above ₹5,000” and “Overdue school fees above 70.24 for Class 8 A”. Requires `fees.view` AND `students.view`; sums the authoritative positive installment balance, then applies a strict greater-than threshold. A balance of 70.25 passes 70.24 and fails 70.25. Current snapshot, 50 rows and full matching total.
- **Ledger × payment method**, month-end finance: “Fee collections by ledger and payment method this month” and “What did we collect last month by ledger and payment method?”. Requires `fees.view`; 18 possible groups across three ledgers and six methods. Reuses existing refund/void semantics and exact numeric sums. No-record groups are omitted, not reported as a verified zero.
- **Owner access audit**: `middleware/auth.js` treats `admin` as management. The RBAC migration `20260706_rbac_sod_permissions.sql` names admin/principal as management. SIC membership re-reads active tenant-scoped users, roles and permissions. A role literally named `owner` is not an authenticated entitlement and is denied in a fixture regression. No verified multi-school ownership relationship or cross-school comparison is enabled.
- **Monthly management follow-up**: changing the date after “Compare with last year” now preserves year-over-year comparison. Current-only stage and approval reports reject historical date follow-ups instead of silently using today's snapshot.

## 5. Remaining responsibility audit

These are not counted as supported operations merely because their source module exists.

| Responsibility / frequency | Example questions | Verified source/access | Status and blocking reason |
| --- | --- | --- | --- |
| Notices and acknowledgements / daily | Which notices reached Class 7? Which parents acknowledged the trip notice? | `noticesRoutes.js`, `notices.view`; `notification_logs` and inbox are separate | Blocked: intended recipients, acknowledgements and push delivery are different records; no verified join or denominator in SIC. |
| Events / weekly | Which events are published next week? Which events need documents? | `calendarRoutes.js` / `calendar_events`; `eventsRoutes.js` / event ACL | Partial: exam schedule and event-document search work. Generic event recurrence, audience and missing-document requirement rules are not compiled. |
| Visitors / daily safety | Who remains inside? Which visits await approval? | `visitorManagementRoutes.js`; inside/expected: manage/scan/checkin; analytics: manage/scan/view | Read capability not implemented. Preserve endpoint-specific and participant scopes; no blanket visitor grant inferred. |
| Complaints / weekly | Which complaints remain open? Which complaints are overdue? | `complaintsRoutes.js`, `complaints.view`; admin school-wide, others caller/student-owned | Blocked for a principal school-wide list by existing role scope; overdue SLA also undefined. Caller-scoped reads are possible future work. |
| Diary / parent meetings | Which diary posts target Class 8? Which parent replies need action? | `diaryRoutes.js`, `diary.view`, class/audience filters | Not implemented. Audience and parent-reply access need dedicated canonical queries and end-to-end tests. |
| LMS / academic review | Which materials are published for Class 8? Which students completed them? | `lmsRoutes.js`, `lms.view`, courses/materials and progress | Not implemented. Course access, published state and completion definition need verified aggregation. |
| Certificates / administration | Which issued certificates await pickup? Which requests need action? | `certificatesRoutes.js`; authenticated reads require `certificates.issue`; public verification is a separate route | Not implemented. Issue/verification rights cannot be treated as a generic student document entitlement. Issuing is outside the read-only scope. |
| Regulatory readiness / term | What UDISE fields are missing? Which classes have incomplete records? | `udiseRoutes.js`, `udise.view`, `getUdiseReadinessOverview` / student validation service | Existing service is available; SIC adapter, typed schema, localization and isolated fixtures remain unimplemented. This is an implementation gap, not proof of missing data. |
| Hostel / weekly | Which blocks have free beds? Which rooms exceed capacity? | `hostel.view`, blocks/rooms/allocations | Blocked by inconsistent active-block/room/year counting, described above. |
| Admissions / monthly | How many confirmed enrollments versus last year? What is offer conversion? | Applications and enrollment records under admissions.view/admin.manage | Current stage/submission metrics work. Dated completed admission conversions now support a prior-year comparison. Offer-to-confirmation rates still require an agreed cohort and denominator. |
| Finance / month-end | What is our collection rate? Which combined balances exceed ₹5,000? | Existing school, transport and arrears ledgers | School-only threshold works. Unified due dates, collectible denominator and allocation rules remain undefined. |

For each pending family, the expected initial answer is a bounded status/count summary with explicit source and window; names require the owning endpoint's grant and scope. No pending family is advertised as runnable.


### Dated confirmed enrollments, supported locally

“How do confirmed enrollments this month compare with the same period last year?” and “Compare confirmed enrollments last month with last year” now run through `admissions.enrollment_comparison`. Requires `admissions.view` OR `admin.manage`. Sources are `admission_applications.converted_at`, the completed conversion status and the same-school linked student. Up to 31 selected dates are compared with the matching prior-year endpoints. Output contains two counts, the absolute change and separate provenance. Missing conversion timestamps remain outside the dated cohort. The conversion fixture verifies distinct students, earlier confirmation stages, foreign links, midnight boundaries and leap dates. An offer-to-confirmation rate still requires a cohort and denominator.
