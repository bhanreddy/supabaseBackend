# Implementation status

## Android dictation and Copilot report expansion

Clients opting into the expanded Copilot contract can use 59 reports. The eight additions cover notices, issued certificates, class diary coverage, upcoming events, missing marks, syllabus coverage, assignment completion, and intervention status. Existing clients continue to receive the original catalog.

- **Android dictation pilot.** Use a native Android build with the Whisper runtime, then set `SIC_ANDROID_WHISPER_ENABLED=true` and the pilot school's `sic_android_whisper_enabled` school setting to `true`. The optional 59,707,625-byte model downloads inside Copilot. The original device microphone is still available. Start with the feature disabled until the physical-device speech evaluation passes.
- **Language assistance pilot.** Apply `20261211_sic_language_usage.sql` through the normal migration process. Set `SIC_LANGUAGE_ASSISTANCE_ENABLED=true`, supply `SIC_OPENAI_API_KEY` as a backend secret, and set `sic_language_assistance_enabled=true` in the pilot school's settings. Usage is reserved before a paid request and checked against an ₹8 monthly provider budget per signed-in account. Missing credentials, exhausted budgets, or model failures fall back to the local clarification. Both pilot settings default to disabled.
- **Online Telugu voice pilot.** Use an Android build with the Telugu recorder and the existing language-usage migration. Configure `SARVAM_API_KEY` as a backend secret, set `SIC_TELUGU_VOICE_ENABLED=true`, and set `sic_telugu_voice_enabled=true` only for pilot schools. If configured, the dedicated `SIC_SARVAM_API_KEY` takes precedence. Verify the Sarvam workspace's audio retention and model-training settings before enabling real school use. The Copilot Telugu tab asks the user to opt in and review the transcript. The device microphone remains available for a fresh recording. Sarvam and language assistance share the same ₹8 monthly allowance. SchoolIMS discards the audio after the transcription request.
- **Telugu release gate.** Score at least 100 held-out recordings from at least 10 speakers across Telangana and Andhra Pradesh, with 50 Telugu and 50 Telugu–English questions on target Android phones. Check the report, class, section and date. Release only after at least 95% exact matches in each group and zero incorrect scopes answered without clarification.
- **Verification.** Run the compiler suite with `SIC_COPILOT_WIRE_FIXTURES` set and give the same fixture path to the frontend Copilot Jest suite. The Android release AAR and emulator smoke test verify native integration. Validate real Telugu, Hindi, English, and mixed speech on target phones before enabling offline dictation for a school.

Updated 11 November 2026. Inspection established **43** registry operations, **71 passing backend tests** plus one skipped fixture export, and **16 passing Expo tests** plus one skipped wire test. The registry now contains **45 read operations**. Overdue library loans and dated enrollment comparisons are new capabilities. Incomplete registers, weekly workload, exact school-fee thresholds and ledger × payment-method groups extend existing operations.

## Voice input and spoken answers

The existing 45 operations now accept additional English, Telugu, Hindi and mixed-language wording. The compiler handles spoken admission digits, named dates with an explicit year, exact scaled rupee amounts, and date, section or amount clarification on supported reports. Ambiguous slots retain structural report context. A resolved exam comparison retains an internal subject record reference. Free-text lookup terms stay out of new conversation state.

The Expo composer supports local model checks, transcript editing, retries and explicit review of competing alternatives or low confidence. Playback uses localized amounts, bounded report details and device voices, with shared audio ownership across recording and narration. [Evaluation counts, timings, test commands and device limitations](TEST_STRATEGY.md#voice-and-language-verification-11-november-2026).

## Principal workflows

- Morning briefing reuses authorized attendance, staff marks, calendar-aware register checks, published exam schedules, recorded morning departures and permitted approvals. Historical briefings omit the current approval queue. The Expo schema and cards now match the API.
- Repeat absence reports count recorded absent working days and show coverage. Class narrowing preserves the date and threshold. A single-day absence count can drill into names after a fresh student permission check.
- Parent meeting briefs resolve admission numbers and exact display names, clarify duplicates without revealing candidates, and read configured terms. They include authorized individual published papers, attendance and limited intervention records. Results require a separate grant.
- Exam comparison uses a common published subject paper across two sections and separates graded, absent, missing and unknown. Approved plan gaps show stored expected and actual progress, coverage, and the metric timestamp.
- The monthly management report reuses the posted fee, recorded attendance and submitted admissions calculations. It supports a calendar year-over-year follow-up and native sharing of aggregate text. Academic progress has its own current snapshot date.
- Approved expenses use exact decimal amounts and the existing expense grant. Route capacity uses the assigned vehicle and current-year student assignments. Approval aging uses elapsed time by permitted request type. School-wide leave requires the existing leave viewing and approving grants.
- The uncovered-period report checks the school timetable, approved leave, recorded staff absence and active substitutions. It separates confirmed cover needs from half-day leave whose session was unrecorded.
- The Expo catalog refreshes permissions when opened. Advertised operations compile in English, Telugu and Hindi. Supported mixed-language fixtures cover Indic digits and English class tokens. Some report details and UI field labels remain in English.

See the [Principal question catalog](PRINCIPAL_QUESTION_CATALOG.md), [Intent catalog](INTENT_CATALOG.md) and [Metric definitions](METRIC_DEFINITIONS.md) for runnable examples, limits, and remaining questions.

## Verification

- **Local backend.** 92 SIC tests and 8 tenant-audit and transport-balance regression tests passed. Strict TypeScript, parser fixtures for all 45 operations in three languages, calculation and permission assertions, and the full Express and PGlite path against two fixture schools. The fixtures include tenant hints, corrupt joins, revoked grants, missing records, active calendar overrides, exact decimals and bounded results. The route receives an injected verified identity contract.
- **Local Expo.** 19 focused Jest tests passed. TypeScript and focused ESLint passed in this pass. Platform bundles were checked in the earlier pass only and have not been rebuilt for these additions. A fixture handoff runs 154 actual HTTP answers through the production Expo client validator and screen in Jest.
- **Local performance.** See [Performance](PERFORMANCE.md) for per-report p95 latency and SQL counts. The timings include membership SQL and exclude deployed authentication, network and pool contention.
- **Live staging.** Pending real principal and restricted Supabase JWTs, deployed schema and RLS validation, and the staged permission-revocation smoke test.
- **Production-sized datasets.** Pending representative query plans, concurrent load, live network latency and data-quality checks.
- **Devices.** Pending native device checks for speech, touch, sharing, and low-end Android performance. Telugu and Hindi wording still needs human review.

## Activation

Build with `npm run build:sic`. Set `SIC_ENABLED=true` and include `school_copilot` in `SCHOOLIMS_ENABLED_MODULES` for the backend. The release migration runner applies the [conversations](../../migrations/20261109_sic_conversations.sql), [event-document index](../../migrations/20261109_sic_event_document_pages.sql), [feedback](../../migrations/20261109_sic_feedback.sql) and [language usage](../../migrations/20261211_sic_language_usage.sql) migrations. Give the pilot school an active `school_copilot` feature override and enable its `sic_telugu_voice_enabled` setting.


## 11 November completed slices

- Attendance registers now distinguish zero marks and incomplete coverage, with expected, marked and missing counts. Exact current school-fee thresholds preserve the decimal amount on class narrowing. Ledger × payment method uses the same posted collection predicates.
- Workload ranks up to seven dates using two batched calendar reads and one SQL aggregate. The full Monday–Sunday interpretation applies to workload planning. Calendars, active/cancelled substitutions, leap boundaries, tenant isolation and live revocation have local fixture coverage.
- Library overdue loans require `library.view`. The report returns up to 20 loans, complete loan/borrower counts and due dates. Cross-school copy/book/person links, returned loans, due-today records, zero results and truncation are covered.
- Confirmed enrollment comparison counts distinct same-school linked students with a dated `CONVERTED_TO_STUDENT` application in the selected dates and matching dates a year earlier. Earlier `ADMISSION_CONFIRMED` stages and missing conversion timestamps remain excluded. School-local midnight boundaries and leap-day clamping are tested.
- Every query reply is validated on the backend within the transaction and by the mirrored Expo schema. Intent/format mismatches fail validation. The parity test keeps the schemas identical across the independent worktrees. Catalog entries cover all registry operations with source descriptions, periods, bounds and executable examples.
- Current-only reports reject historical follow-ups. Management reports preserve year-over-year mode when dates change. A non-attendance report cannot become an attendance comparison through a generic follow-up. Exact route lookup values are cleared from persisted context.
- The Expo screen has deterministic Telugu/Hindi loading, error and empty states plus translated source controls and new card labels. Existing report titles, metric details and many legacy card labels still include English. Human language review remains pending.
- No new dependencies or database migrations were introduced. Existing uncommitted changes remain in the same worktrees. Commit, push, deployment and production database changes still require user authorization.

## Outstanding implementation work

UDISE readiness is not registered. Its current service loads identifier-bearing rows and contains joins without complete tenant/soft-delete checks. A secure, bounded adapter and corrected source query require fixtures before exposure. Diary, LMS, notices, event recurrence, certificate status and caller-scoped complaint/visitor reports still need dedicated compiler paths. They are recorded as implementation gaps, not missing-data claims. The broader requested program remains incomplete.
