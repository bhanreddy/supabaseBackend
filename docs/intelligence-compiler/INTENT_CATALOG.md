# Verified intent and question catalog

Updated 11 November 2026. **45 registered read operations.** This snapshot comes from the active registry and report metadata; paraphrases and query dimensions do not increase the count.

Regenerate after `npm run build:sic` with `node scripts/document_sic_catalog.mjs`.

Every entry below is supported within its stated definition by local parser and Express/PGlite fixtures, including equivalent factual answers in English, Telugu and Hindi. Actual replies also pass the Expo validator and renderer. This does not establish real JWT/RLS, production performance or native-device behavior.

Intended roles: a verified school principal with the listed current grants, or the existing school administrator management role. No independent owner role or cross-school entitlement was found. An owner with the existing school admin role follows that role; an owner label alone grants nothing.

Each factual source includes tables, date window, eligible count, retrieval time and calculation version. See [Metric definitions](METRIC_DEFINITIONS.md) for denominators, nulls, current snapshots and truncation. See [Principal and owner responsibilities](PRINCIPAL_QUESTION_CATALOG.md) for broader questions and [Known limitations](KNOWN_LIMITATIONS.md) for blockers.

## admissions.enrollment_comparison

- Job/frequency: Financial/admissions review; weekly and month-end.
- Principal permission: `admissions.view OR admin.manage`.
- Source tables: `admission_applications`, `students`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Distinct students linked to dated completed admission conversions, selected window versus the same calendar dates last year. Undated conversions and earlier confirmation stages are excluded.
- Calculation: `converted_students_same_calendar_dates_prior_year`, version 1.0. Maximum output: 2.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “compare confirmed enrollments yesterday with last year”
- te-IN: “నిన్న విద్యార్థులుగా మారిన ప్రవేశాలను గత సంవత్సరంతో పోల్చు”
- hi-IN: “बीते कल हुए पुष्ट नामांकन की पिछले वर्ष से तुलना करें”

## library.overdue_loans

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `library.view`.
- Source tables: `library_loans`, `library_copies`, `library_books`, `persons`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current unreturned loans past their due date, with borrower, copy, due date and elapsed calendar days. No estimated fines.
- Calculation: `unreturned_library_loans_past_due_date`, version 1.0. Maximum output: 20.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “overdue library loans”
- te-IN: “గడువు దాటిన గ్రంథాలయ పుస్తకాల రుణాలు”
- hi-IN: “पुस्तकालय की अतिदेय पुस्तकें”

## academics.uncovered_periods

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `academics.manage`.
- Source tables: `calendar_events`, `timetable_slots`, `timetable_substitutions`, `leave_applications`, `staff_attendance`, `periods`.
- Date interpretation: One date.
- Definition / expected answer: Scheduled periods affected by approved leave or recorded staff absence with no active cover.
- Calculation: `scheduled_periods_without_active_cover`, version 1.0. Maximum output: 24.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “which periods still need cover yesterday”
- te-IN: “నిన్న ప్రత్యామ్నాయ ఉపాధ్యాయుడు అవసరమైన పీరియడ్లు”
- hi-IN: “बीते कल किन पीरियडों के लिए वैकल्पिक शिक्षक चाहिए”

## academics.plans_behind

- Job/frequency: Academic review or parent meeting; weekly/term/on demand.
- Principal permission: `academic_planner.risk OR academics.manage`.
- Source tables: `academic_plans`, `academic_plan_metrics`, `class_sections`, `subjects`, `academic_years`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current approved or active plans with actual progress below expected progress.
- Calculation: `stored_approved_plan_progress_gap`, version 1.0. Maximum output: 24.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “subjects behind the approved teaching plan in Class 8 A”
- te-IN: “Class 8 A లో ఆమోదిత బోధన ప్రణాళిక కంటే వెనుకబడిన విషయాలు”
- hi-IN: “Class 8 A में स्वीकृत शिक्षण योजना से पीछे चल रहे विषय”

## accounts.approved_expenses

- Job/frequency: Financial/admissions review; weekly and month-end.
- Principal permission: `expenses.view`.
- Source tables: `expenses`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Approved and paid expense amounts by recorded expense date and category.
- Calculation: `approved_and_paid_expenses_by_category`, version 1.0. Maximum output: 20.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “approved expenses yesterday”
- te-IN: “నిన్న ఆమోదించిన ఖర్చులు”
- hi-IN: “बीते कल स्वीकृत खर्च”

## school.management_report

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view AND fees.view AND (admissions.view OR admin.manage) AND (academic_planner.risk OR academics.manage); planner enabled`.
- Source tables: `daily_attendance`, `fee_transactions`, `transport_fee_payments`, `defaulter_payments`, `admission_applications`, `academic_plan_metrics`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Attendance, posted fees and submitted applications for a month or selected window, plus a current academic snapshot.
- Calculation: `monthly_management_indicators`, version 1.0. Maximum output: 4.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “monthly management report”
- te-IN: “నెలవారీ యాజమాన్య నివేదిక”
- hi-IN: “मासिक प्रबंधन रिपोर्ट”

## exams.compare_sections

- Job/frequency: Academic review or parent meeting; weekly/term/on demand.
- Principal permission: `results.view`.
- Source tables: `exams`, `exam_subjects`, `marks`, `student_enrollments`.
- Date interpretation: One date.
- Definition / expected answer: The latest published subject exam common to two sections, with graded counts, averages, passes, absences and missing marks.
- Calculation: `common_published_subject_paper`, version 1.0. Maximum output: 2.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “compare Class 8 A and Class 8 B in the latest published maths exam”
- te-IN: “Class 8 A మరియు Class 8 B తాజా ప్రచురిత గణితం పరీక్ష పోలిక”
- hi-IN: “Class 8 A और Class 8 B की नवीनतम प्रकाशित गणित परीक्षा की तुलना”

## attendance.repeated_absences

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view AND students.view`.
- Source tables: `daily_attendance`, `calendar_events`, `student_enrollments`, `academic_years`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Students with at least the requested number of recorded absent working days in a window of up to 31 days.
- Calculation: `recorded_absent_working_days`, version 1.0. Maximum output: 50.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “which students missed 3 working days yesterday”
- te-IN: “నిన్న కనీసం 3 పని రోజులు గైర్హాజరైన విద్యార్థులు”
- hi-IN: “बीते कल कम से कम 3 कार्य दिवस अनुपस्थित विद्यार्थी”

## exams.schedule

- Job/frequency: Academic review or parent meeting; weekly/term/on demand.
- Principal permission: `exams.view`.
- Source tables: `exams`, `exam_subjects`, `subjects`, `class_sections`, `academic_years`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Dated papers in the current published timetable revision, grouped by exam and class or section.
- Calculation: `published_exam_timetable`, version 1.0. Maximum output: 24.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “scheduled exams yesterday”
- te-IN: “నిన్న షెడ్యూల్ చేసిన పరీక్షలు”
- hi-IN: “बीते कल निर्धारित परीक्षाएँ”

## transport.morning_trip_exceptions

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `transport.view`.
- Source tables: `transport_routes`, `trips`, `buses`.
- Date interpretation: One date.
- Definition / expected answer: Recorded morning departure exceptions and active routes with no trip record.
- Calculation: `recorded_morning_route_departures`, version 1.0. Maximum output: 20.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “morning bus departure exceptions yesterday”
- te-IN: “నిన్న ఉదయం బయలుదేరని బస్సులు”
- hi-IN: “बीते कल सुबह किन बसों का प्रस्थान दर्ज नहीं है”

## attendance.unmarked_classes

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `class_sections`, `academic_years`.
- Date interpretation: One date.
- Definition / expected answer: Class registers with zero marks or incomplete coverage, including expected, marked and missing counts for one date.
- Calculation: `unmarked_class_registers`, version 1.0. Maximum output: 30.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “unmarked attendance classes yesterday”
  - Additional runnable form: “Which classes have incomplete attendance today?”
- te-IN: “నిన్న హాజరు నమోదు చేయని తరగతులు”
  - Additional runnable form: “ఈరోజు హాజరు నమోదు అసంపూర్తిగా ఉన్న తరగతులు”
- hi-IN: “बीते कल किन कक्षाओं की उपस्थिति दर्ज नहीं हुई”
  - Additional runnable form: “आज किन कक्षाओं की उपस्थिति अधूरी है”

## staff.on_leave

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `leaves.view AND leaves.approve`.
- Source tables: `leave_applications`, `staff`, `users`, `persons`.
- Date interpretation: One date.
- Definition / expected answer: Approved leave entries and half-day status for one date.
- Calculation: `approved_staff_leave`, version 1.0. Maximum output: 25.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “staff on approved leave yesterday”
- te-IN: “నిన్న ఆమోదిత సెలవులో ఉన్న సిబ్బంది”
- hi-IN: “बीते कल स्वीकृत छुट्टी पर कर्मचारी”

## admissions.stage_summary

- Job/frequency: Financial/admissions review; weekly and month-end.
- Principal permission: `admissions.view OR admin.manage`.
- Source tables: `admission_applications`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current application counts by recorded stage, including unknown status.
- Calculation: `admission_pipeline_stages`, version 1.0. Maximum output: 10.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “admission applications by stage”
- te-IN: “దశల వారీగా ప్రవేశ దరఖాస్తులు”
- hi-IN: “चरण के अनुसार प्रवेश आवेदन”

## transport.route_capacity

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `transport.view`.
- Source tables: `transport_routes`, `buses`, `student_transport`, `students`, `academic_years`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current academic-year route assignments and the active vehicle’s recorded capacity.
- Calculation: `transport_route_capacity`, version 1.0. Maximum output: 20.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “transport route capacity”
- te-IN: “రవాణా మార్గాల సామర్థ్యం”
- hi-IN: “परिवहन मार्ग और बस क्षमता”

## administration.approvals_breakdown

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `fee.underpayment.approve OR approvals.manage OR leaves.approve`.
- Source tables: `approval_requests`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current pending requests by allowed type and elapsed age.
- Calculation: `pending_approvals_by_type_and_elapsed_age`, version 1.0. Maximum output: 10.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “pending approvals by type and age”
- te-IN: “రకం మరియు వయస్సు వారీగా పెండింగ్ ఆమోదాలు”
- hi-IN: “प्रकार और अवधि के अनुसार लंबित अनुमोदन”

## students.parent_meeting_brief

- Job/frequency: Academic review or parent meeting; weekly/term/on demand.
- Principal permission: `students.view AND attendance.view`.
- Source tables: `students`, `academic_terms`, `academic_years`, `daily_attendance`, `exams`, `marks`, `student_interventions`.
- Date interpretation: Current academic year, this term or last term.
- Definition / expected answer: A limited student profile, recorded attendance, permitted results and recorded interventions for an academic period.
- Calculation: `parent_meeting_brief`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “parent meeting brief for admission number ADM-123”
- te-IN: “అడ్మిషన్ నంబర్ ADM-123 కోసం తల్లిదండ్రుల సమావేశ నివేదిక”
- hi-IN: “प्रवेश संख्या ADM-123 के लिए अभिभावक बैठक विवरण”

## school.morning_briefing

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view OR exams.view OR transport.view OR fee.underpayment.approve OR approvals.manage OR leaves.approve`.
- Source tables: `daily_attendance`, `staff_attendance`, `class_sections`, `exam_subjects`, `trips`, `approval_requests`.
- Date interpretation: One date.
- Definition / expected answer: Student and staff attendance, unmarked registers, exams, morning routes and permitted approvals for one date.
- Calculation: `school_morning_briefing`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “morning briefing yesterday”
- te-IN: “నిన్న ఉదయపు పాఠశాల బ్రీఫింగ్”
- hi-IN: “बीते कल स्कूल मॉर्निंग ब्रीफिंग”

## attendance.daily_trend

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `academic_years`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Every date in the window, including dates with no recorded marks.
- Calculation: `recorded_attendance`, version 1.0. Maximum output: 31.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “daily attendance yesterday”
- te-IN: “నిన్న రోజువారీ హాజరు”
- hi-IN: “बीते कल दिनवार उपस्थिति”

## fees.payment_methods

- Job/frequency: Financial/admissions review; weekly and month-end.
- Principal permission: `fees.view`.
- Source tables: `fee_transactions`, `transport_fee_payments`, `defaulter_payments`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Net posted collections by payment method, optionally split by tuition, transport and arrears ledger.
- Calculation: `posted_fee_collections`, version 1.0. Maximum output: 6.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “fee collections by payment method yesterday”
  - Additional runnable form: “Fee collections by ledger and payment method this month”
- te-IN: “నిన్న చెల్లింపు పద్ధతి వారీగా ఫీజు వసూళ్లు”
  - Additional runnable form: “ఈ నెల లెడ్జర్ మరియు చెల్లింపు పద్ధతి వారీగా ఫీజు వసూళ్లు”
- hi-IN: “बीते कल भुगतान विधि के अनुसार फीस संग्रह”
  - Additional runnable form: “इस महीने खाते और भुगतान विधि के अनुसार फीस संग्रह”

## attendance.class_breakdown

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `classes`, `academic_years`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Recorded attendance grouped by class with the full class count and output cap.
- Calculation: `recorded_attendance`, version 1.0. Maximum output: 20.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “class attendance breakdown yesterday”
- te-IN: “నిన్న తరగతుల వారీగా హాజరు”
- hi-IN: “बीते कल कक्षावार उपस्थिति”

## attendance.period_trend

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `academic_years`.
- Date interpretation: Two complete calendar months or quarters.
- Definition / expected answer: Recorded attendance across the two most recent complete months or quarters.
- Calculation: `recorded_attendance`, version 1.0. Maximum output: 2.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “monthly attendance trend”
- te-IN: “నెలవారీ హాజరు పోలిక”
- hi-IN: “मासिक उपस्थिति तुलना”

## fees.period_trend

- Job/frequency: Financial/admissions review; weekly and month-end.
- Principal permission: `fees.view`.
- Source tables: `fee_transactions`, `transport_fee_payments`, `defaulter_payments`.
- Date interpretation: Two complete calendar months or quarters.
- Definition / expected answer: Net posted collections for the two most recent complete months or quarters.
- Calculation: `posted_fee_collections`, version 1.0. Maximum output: 2.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “monthly fee collection trend”
- te-IN: “నెలవారీ ఫీజు వసూళ్ల పోలిక”
- hi-IN: “मासिक फीस संग्रह तुलना”

## attendance.student_summary

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view AND students.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `students`, `academic_years`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Recorded attendance for one admission number over the requested window.
- Calculation: `recorded_attendance`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “attendance for admission number ADM-123 yesterday”
- te-IN: “నిన్న అడ్మిషన్ నంబర్ ADM-123 హాజరు”
- hi-IN: “बीते कल प्रवेश संख्या ADM-123 की उपस्थिति”

## academics.teacher_workload

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `academics.view AND staff.view`.
- Source tables: `timetable_slots`, `timetable_substitutions`, `calendar_events`, `staff`, `persons`, `academic_years`, `schools`.
- Date interpretation: One to seven dates; this week is Monday–Sunday, including scheduled future dates.
- Definition / expected answer: Assigned periods ranked by teacher over one to seven days; this week means the full Monday–Sunday schedule.
- Calculation: `scheduled_teacher_periods`, version 1.0. Maximum output: 50.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “which teachers have the highest workload yesterday”
  - Additional runnable form: “Which teachers have the highest workload this week?”
- te-IN: “నిన్న ఉపాధ్యాయుల పీరియడ్ల సంఖ్య”
  - Additional runnable form: “ఈ వారం ఉపాధ్యాయుల పీరియడ్ల సంఖ్య”
- hi-IN: “बीते कल शिक्षकों के निर्धारित पीरियड”
  - Additional runnable form: “इस हफ्ते शिक्षकों के निर्धारित पीरियड”

## admissions.application_growth

- Job/frequency: Financial/admissions review; weekly and month-end.
- Principal permission: `admissions.view OR admin.manage`.
- Source tables: `admission_applications`.
- Date interpretation: Two complete calendar months or quarters.
- Definition / expected answer: Submitted applications in two complete calendar months or quarters; no conversion-rate inference.
- Calculation: `submitted_application_growth`, version 1.0. Maximum output: 2.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “monthly admission application growth”
- te-IN: “నెలవారీ ప్రవేశ దరఖాస్తుల వృద్ధి”
- hi-IN: “मासिक प्रवेश आवेदन वृद्धि”

## exams.section_performance

- Job/frequency: Academic review or parent meeting; weekly/term/on demand.
- Principal permission: `admin.manage AND results.view`.
- Source tables: `exams`, `exam_subjects`, `marks`, `student_enrollments`.
- Date interpretation: One date.
- Definition / expected answer: Published subject averages for one section and publication date.
- Calculation: `published_subject_averages`, version 1.0. Maximum output: 24.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “published exam performance for Class 8 A yesterday”
- te-IN: “నిన్న Class 8 A ప్రచురిత పరీక్ష ప్రతిభ”
- hi-IN: “बीते कल Class 8 A का प्रकाशित परीक्षा प्रदर्शन”

## attendance.warning_summary

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `school_automation_rules`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Recorded attendance evaluated using the enabled school warning rule.
- Calculation: `configured_attendance_warning`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “attendance warnings yesterday”
- te-IN: “నిన్న హాజరు హెచ్చరికల సారాంశం”
- hi-IN: “बीते कल उपस्थिति चेतावनी का सारांश”

## academics.progress

- Job/frequency: Academic review or parent meeting; weekly/term/on demand.
- Principal permission: `academic_planner.risk OR academics.manage`.
- Source tables: `academic_plans`, `academic_plan_metrics`, `academic_years`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current academic-year approved plan progress, expected progress and risk counts.
- Calculation: `stored_academic_plan_progress`, version 1.0. Maximum output: 4.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “academic progress summary”
- te-IN: “విద్యా ప్రణాళిక పురోగతి”
- hi-IN: “शैक्षणिक योजना की प्रगति”

## notifications.unread

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `Authenticated management; caller-owned records`.
- Source tables: `notifications`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Caller-owned current unread notifications.
- Calculation: `own_unread_notifications`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “unread notifications”
- te-IN: “చదవని నోటిఫికేషన్లు”
- hi-IN: “अपठित सूचनाएँ”

## students.profile

- Job/frequency: Academic review or parent meeting; weekly/term/on demand.
- Principal permission: `students.view`.
- Source tables: `students`, `persons`, `student_enrollments`, `class_sections`, `academic_years`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: School-owned admission record and current enrollment for an exact admission number.
- Calculation: `school_student_record`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “student profile for admission number ADM-123”
- te-IN: “అడ్మిషన్ నంబర్ ADM-123 విద్యార్థి వివరాలు”
- hi-IN: “प्रवेश संख्या ADM-123 का विद्यार्थी विवरण”

## academics.timetable

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `academics.view`.
- Source tables: `timetable_slots`, `timetable_substitutions`, `calendar_events`, `subjects`, `staff`, `academic_years`, `schools`.
- Date interpretation: One date.
- Definition / expected answer: One section and date, using current timetable slots, published calendar overrides and active substitutions.
- Calculation: `calendar_adjusted_timetable`, version 1.0. Maximum output: 24.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “timetable for Class 8 A yesterday”
- te-IN: “నిన్న Class 8 A టైమ్‌టేబుల్”
- hi-IN: “बीते कल Class 8 A की समय सारणी”

## documents.search_events

- Job/frequency: Event preparation and authorized document lookup; on demand.
- Principal permission: `events.manage OR admin.manage`.
- Source tables: `event_documents`, `events`, `sic_event_document_pages`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current authorized event-document titles and extracted pages; title-only hits indicate missing extraction.
- Calculation: `event_document_text_and_titles`, version 1.0. Maximum output: 20.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “search event documents for sports”
- te-IN: “ఈవెంట్ పత్రాల్లో వెతుకు sports”
- hi-IN: “कार्यक्रम के दस्तावेज़ खोजें sports”

## school.overview

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `students.view AND staff.view`.
- Source tables: `students`, `staff`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current active student and staff inventory.
- Calculation: `current_school_roster`, version 1.0. Maximum output: 2.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “school overview”
- te-IN: “పాఠశాల సారాంశం”
- hi-IN: “स्कूल का सारांश”

## transport.summary

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `transport.view`.
- Source tables: `buses`, `transport_routes`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current active bus and route inventory.
- Calculation: `active_transport_inventory`, version 1.0. Maximum output: 2.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “transport summary”
- te-IN: “రవాణా సారాంశం”
- hi-IN: “परिवहन का सारांश”

## admissions.submitted_summary

- Job/frequency: Financial/admissions review; weekly and month-end.
- Principal permission: `admissions.view OR admin.manage`.
- Source tables: `admission_applications`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Applications with a recorded submission during the selected dates.
- Calculation: `submitted_applications`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “admission applications yesterday”
- te-IN: “నిన్న ప్రవేశ దరఖాస్తుల సారాంశం”
- hi-IN: “बीते कल प्रवेश आवेदनों का सारांश”

## staff.attendance_summary

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view`.
- Source tables: `staff_attendance`, `staff`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Recorded staff attendance marks by status during the selected dates.
- Calculation: `recorded_staff_marks`, version 1.0. Maximum output: 4.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “staff attendance yesterday”
- te-IN: “నిన్న సిబ్బంది హాజరు సారాంశం”
- hi-IN: “बीते कल कर्मचारियों की उपस्थिति का सारांश”

## exams.publication_summary

- Job/frequency: Academic review or parent meeting; weekly/term/on demand.
- Principal permission: `exams.view`.
- Source tables: `exams`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Exams with published results in the requested school-local window.
- Calculation: `published_exam_results`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “exam results published yesterday”
- te-IN: “నిన్న ప్రచురించిన పరీక్ష ఫలితాలు”
- hi-IN: “बीते कल प्रकाशित परीक्षा परिणाम”

## administration.pending_approvals

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `fee.underpayment.approve OR approvals.manage OR leaves.approve`.
- Source tables: `approval_requests`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current pending approvals limited to request types the caller may approve.
- Calculation: `permitted_pending_requests`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “pending approvals”
- te-IN: “పెండింగ్ ఆమోదాలు”
- hi-IN: “लंबित अनुमोदन”

## fees.overdue_school_fees

- Job/frequency: Financial/admissions review; weekly and month-end.
- Principal permission: `fees.view AND students.view`.
- Source tables: `student_fees`, `fee_structures`, `schools`, `students`, `student_enrollments`.
- Date interpretation: Current snapshot only.
- Definition / expected answer: Current overdue school installments, optionally strictly above an exact INR balance and narrowed by class.
- Calculation: `overdue_school_fees_balance`, version 1.0. Maximum output: 50.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “overdue school fees”
  - Additional runnable form: “Overdue school fees above ₹5,000”
- te-IN: “గడువు దాటిన పాఠశాల ఫీజులు”
  - Additional runnable form: “౫౦౦౦ కంటే ఎక్కువ గడువు దాటిన పాఠశాల ఫీజులు”
- hi-IN: “बकाया स्कूल फीस”
  - Additional runnable form: “५००० से अधिक बकाया स्कूल फीस”

## attendance.absent_with_overdue_school_fees

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view AND fees.view AND students.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `student_fees`, `fee_structures`, `schools`.
- Date interpretation: One date.
- Definition / expected answer: One historical absence date joined to current overdue school installments.
- Calculation: `overdue_school_fees_balance`, version 1.0. Maximum output: 50.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “list absent students yesterday with overdue school fees”
- te-IN: “నిన్న గైర్హాజరైన గడువు దాటిన పాఠశాల ఫీజులు ఉన్న విద్యార్థులు”
- hi-IN: “बीते कल बकाया स्कूल फीस वाले अनुपस्थित विद्यार्थी”

## fees.collection_summary

- Job/frequency: Financial/admissions review; weekly and month-end.
- Principal permission: `fees.view`.
- Source tables: `fee_transactions`, `transport_fee_payments`, `defaulter_payments`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Posted net tuition, transport and arrears collections over up to 31 days.
- Calculation: `posted_fee_collections`, version 1.0. Maximum output: 3.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “fee collection yesterday”
- te-IN: “నిన్న ఫీజు వసూళ్ల సారాంశం”
- hi-IN: “बीते कल फीस संग्रह का सारांश”

## attendance.count_absent

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `students`, `academic_years`.
- Date interpretation: One date.
- Definition / expected answer: Recorded absences for one date.
- Calculation: `recorded_absences`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “how many students were absent yesterday”
- te-IN: “నిన్న ఎంతమంది విద్యార్థులు గైర్హాజరయ్యారు”
- hi-IN: “बीते कल कितने विद्यार्थी अनुपस्थित थे”

## attendance.summary

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `academic_years`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Recorded student attendance by school, class or section across up to 31 days.
- Calculation: `recorded_attendance`, version 1.0. Maximum output: 1.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “attendance summary yesterday”
- te-IN: “నిన్న హాజరు సారాంశం”
- hi-IN: “बीते कल की उपस्थिति का सारांश”

## attendance.list_absent

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view AND students.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `students`, `persons`, `academic_years`.
- Date interpretation: One date.
- Definition / expected answer: Bounded named absences for one date; requires student access.
- Calculation: `recorded_absences`, version 1.0. Maximum output: 50.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “list absent students yesterday”
- te-IN: “నిన్న గైర్హాజరైన విద్యార్థుల జాబితా”
- hi-IN: “बीते कल अनुपस्थित विद्यार्थियों की सूची”

## attendance.compare_classes

- Job/frequency: Morning operations; daily or on demand.
- Principal permission: `attendance.view`.
- Source tables: `daily_attendance`, `student_enrollments`, `classes`, `sections`, `academic_years`.
- Date interpretation: Up to 31 calendar dates.
- Definition / expected answer: Recorded attendance percentages or absence counts for two non-overlapping cohorts.
- Calculation: `recorded_attendance`, version 1.0. Maximum output: 2.
- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.
- en-IN: “compare Class 8 A and Class 7 A attendance yesterday”
- te-IN: “నిన్న Class 8 A మరియు Class 7 A హాజరును పోల్చు”
- hi-IN: “बीते कल Class 8 A और Class 7 A की उपस्थिति की तुलना करें”
