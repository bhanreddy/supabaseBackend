# Administration assistant extension

The existing SchoolIMS Copilot was partial when this extension started. The UI, query API, persisted conversations, tenant guard, report catalog and many SQL reports existed. Five new report intents were declared without parser or execution handlers; TypeScript compilation failed. This change completes those handlers and adds document-review reporting using deterministic algorithms only. Student tutoring in `routes/aiRoutes.js` is a different feature.

## End-to-end path

Admin layout → `CompilerEntry` (capability-gated) → `/admin/copilot` → `compilerClient` → authenticated `/api/v1/intelligence/query` → fresh database membership → deterministic multilingual grammar → canonical schema → permission planner → fixed parameterized report queries → validated wire response → `AnswerCard`.

Copilot uses fixed language rules, aliases, date resolution, canonical query validation and deterministic answer templates. Recognized prompts run directly against school records. Unrecognized wording returns an unsupported-question clarification and may offer a grammar-based suggestion. Ambiguous dates and filters require clarification. It never calls an LLM, needs no model API key and has no per-token or per-question LLM charges. Hosting, database and storage still consume resources; total operating cost is not guaranteed to be zero. New phrasing must be added to the grammar and tested explicitly.

Examples: “What did we collect in fees this month?” resolves to the fee-collection tool with a school-local month-to-date window. “How many students are absent today, by class?” resolves to recorded attendance grouped by class. Neither question needs an AI provider.

Conversation context is actor/school scoped, expires after 30 minutes, and is permission-checked again on each request. Existing limits remain: 300-character question, 30 requests/minute per actor/school per process, bounded conversations and detail rows. Existing structured request logs contain outcome/intent/latency, not question text or report content. Conversation/feedback bookkeeping is the only write; operational records cannot be changed by assistant tools.

## Supported operational reports and access

Membership is intentionally restricted to active **admin and principal** accounts using the admin context. Other staff roles are denied even if they have an individual report grant; extending this requires a separate scope policy, not simply removing the role guard. Admin follows the existing role bypass. Principals require the corresponding grants below.

- Student attendance: `attendance.view`; named absentees and repeated absences also require `students.view`. Counts reflect recorded marks, not inferred attendance. Missing marks are distinct from recorded zero absences. Examples: “How many students are absent today, by class?”; “Which classes have incomplete attendance today?”
- Fees: `fees.view`; named overdue students also require `students.view`. Collections reuse the three-ledger report and existing refund/void rules. Class dues reuse the shared balance expression and school fee mode, aggregate before limiting to 20 classes, and select one current enrollment to avoid double-counting. Outstanding includes future installments and old school balances; transport and legacy arrears are excluded explicitly. Examples: “What did we collect in fees this month?”; “Which classes have the highest outstanding dues?”
- Admissions: `admissions.view` or `admin.manage`. Existing application-status reports plus enquiries and document-review count. Enquiries and document review are snapshots across academic years. Document review counts distinct applications with an UPLOADED or UNDER_REVIEW latest document version; missing/unsubmitted documents do not count. Examples: “Admission enquiries summary”; “How many admission applications are awaiting document review?”
- Staff: recorded attendance requires `attendance.view`. Pending leave requires `leaves.view`; `leaves.view` alone returns the caller's own requests. Approvers/admin see school requests. Leave reasons are excluded from the response (the legacy wire field is blank). Examples: “Staff attendance summary today”; “Which leave requests need attention?”
- Complaints/support: `complaints.view`; only admin sees all complaints, principals see their own, matching the complaints screen. Support tickets mean the complaints register, not an external helpdesk. Approvals reuse `allowedApprovalTypes` and existing approval reports. Combined attention requires `leaves.view`, `leaves.approve`, `complaints.view` and `approvals.manage` for principals; scope is explicit. Examples: “Pending complaints”; “Which leave requests and complaints need attention?”

Responses show reporting dates, class filters, exact decimal money, scope, bounded-list notices and links to existing report screens. Links open screens; they do not apply assistant filters automatically. The combined attention report fails as a whole when any component fails; it never substitutes zeros. A missing table or schema mismatch returns the existing service-unavailable response. A valid empty dataset returns zero. Snapshot reports reject historical-date follow-ups. Student reports continue to resolve academic years through stored date boundaries; today and collection-day boundaries use the school's configured timezone, defaulting to Asia/Kolkata.

## Setup and verification

Set `SIC_ENABLED=true` to mount the existing compiler router and run `npm run build:sic` before starting the backend. No LLM credentials or provider flags are required. The former `SIC_AI_ENABLED` flag has no effect; there is no provider fallback. No client secrets or new dependencies were added.

This extension adds no production migrations. Existing prerequisites remain the conversation, event-document index and feedback migrations dated 20261109, plus the existing fee/admissions/leave/complaints schemas. No migration or deployment was run.

```sh
SIC_COPILOT_WIRE_FIXTURES=/tmp/school-assistant-wire.json npm run test:sic
# Run from the frontend repository after the backend exports the fixtures:
SIC_COPILOT_WIRE_FIXTURES=/tmp/school-assistant-wire.json npm run test:jest -- --watchman=false --runInBand src/features/intelligence-compiler
```

Database tests use PGlite with deliberately corrupt cross-tenant joins. HTTP tests supply a mocked verified-identity middleware contract; they do not verify live JWT issuance. Algorithm tests reject injected SQL/actions/tenant instructions, verify follow-up filters and verify that unsupported wording makes no network calls even when the obsolete provider flag is set. Exported HTTP replies exercise the real frontend query client/validator/rendering with mocked network transport. These checks do not verify production PostgreSQL, production auth or physical-device behavior.

## Parallel development coordination

Inspected local backend main `24076d4` and frontend main `906135b`, including staged, unstaged and untracked work. Initial network checks failed; a later fetch found backend remote `e8752b6` and frontend remote `76da516`. Neither remote was merged. Backend remote changes concern transport/notifications and do not overlap this extension. Frontend remote changes include auth/session/config/release files with pre-existing local edits; preserve and reconcile those independently.

Most existing Copilot sources are still untracked, including the backend router/services and frontend feature directory/screen. This extension modifies those existing files; do not submit only newly created report files. Coordinate the whole Copilot bundle, its existing package/build/server/auth registration and mirrored wire schemas. Other work was preserved. No reset, overwrite of unrelated work, commit, push or deployment was performed.

## Verification recorded for this extension

- Backend build and complete assistant suite: **106 passed**, including existing reporting regressions, tenant/permission revocation, timezone/date/academic-period behavior, all five exact requested prompts and new operational SQL tests.
- Frontend assistant suite: **30 passed**, including fixture HTTP responses for all 51 operations through the real client/validator/rendering path (network mocked).
- Full frontend typecheck: fails in the unrelated `src/features/fluency/tests/screen.test.tsx` because `react-test-renderer` declarations are missing and two callback parameters are implicitly `any`. No assistant type errors were reported.
- Mirrored backend/frontend wire schemas match. The extension diff was reviewed against pre-edit file snapshots; no whitespace errors were introduced in changed feature files. Existing unrelated working-tree changes were preserved.
- No production database/JWT or device visual/performance verification was performed. LLM verification is inapplicable: Copilot contains no LLM integration.
