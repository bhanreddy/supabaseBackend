# Test strategy

## Voice and language verification, 11 November 2026

The registry has **45 read operations**. The voice pass uses three distinct checks.

- The development suite includes the request examples, the existing 42-phrase corpus, additional localized school reports, and named dates. It checks supported commands, protected data, and single-day restrictions.
- The fixed transcript evaluation in `services/intelligenceCompiler/tests/voiceHoldout.test.js` contains 45 separately authored cases. Expectations were recorded before this implementation. They specify the full canonical query, including locale, section, exact amount, date window, or the required clarification or rejection. Follow-up cases supply an independently specified prior turn.
- The diagnostic in `multilingualEvaluation.test.js` supplies ten synthetic reference/transcript pairs. Two have no transcript, three change the amount, section or negation, and five retain usable meaning. All five usable transcripts compiled correctly. These are injected outcomes, so they cannot estimate microphone accuracy. The Expo screen test supplies two competing amounts, verifies Send is blocked, and checks that the edited amount alone reaches the client.

| Fixed evaluation outcome | Before | After |
| --- | ---: | ---: |
| Exact canonical interpretation | 18/28 (64.3%) | 28/28 (100%) |
| Correct clarification code | 4/10 (40%) | 10/10 (100%) |
| Correct unsupported rejection | 7/7 (100%) | 7/7 (100%) |
| Emitted an incorrect executable IR | 5/45 (11.1%) | 0/45 (0%) |

An incorrect executable IR includes a wrong answer locale. Two of the five baseline errors changed only the locale, one mis-scaled a decimal fee threshold, and two changed student lookup names. A rejected or misunderstood phrase without an executable IR does not enter this numerator. SQL was not executed for this parser-only evaluation.

The final local run passed 101 compiler tests, eight tenant-audit and transport fee regression tests, and 36 focused Expo/audio tests. The normal Express query route used a verified-identity fixture and PGlite. The Expo handoff validated and rendered 165 HTTP replies (161 answers and four clarifications). Scope, publication, permissions and provenance were checked on the same paths. Parser p50/p95 were 0.19/1.28 ms across 45 cases. Loopback HTTP p95 was 11.81 ms for attendance summary and 12.10 ms for the combined absence/fee report (20 samples each). These measurements exclude Supabase sign-in and mobile network time.

### Repeat the local handoff

From the backend worktree, use a private temporary directory for the synthetic replies and pass the same filename to both suites.

```sh
sic_fixture_dir=$(mktemp -d)
export SIC_COPILOT_WIRE_FIXTURES="$sic_fixture_dir/wire.json"
npm run test:sic
node --test tests/tenantQueryAudit.test.js tests/transportFeeAdjustments.test.js
cd ../SchoolIMS-Frontend
npm run test:jest -- --watchman=false --runInBand src/features/intelligence-compiler src/services/audioOwner.test.ts src/features/app-tour/narration.test.ts
```

Android API 33+ needs the chosen locale installed in the on-device recognizer. The native module requests up to five results and may pass approved catalog vocabulary as a hint. The recognizer can ignore hints or omit confidence. Web requires local recognition support and an installed model. iOS uses typing and installed speech synthesis voices. Android speech synthesis checks the selected voice on the same engine that speaks, including its network and installation flags. The 0.65 confidence cutoff requests manual review; it is an uncalibrated UI setting. Audio stays on the device.

Backend and frontend TypeScript, focused ESLint, Android debug Kotlin compilation, and Expo exports for Android, iOS and web passed. No authorized recorded-speech set or physical device was used. Accent accuracy, noisy-room performance, actual multilingual pronunciation, live sign-in and deployed network latency remain unmeasured.


Run `npm run test:sic` from the backend. It compiles strict TypeScript before running the Node test suites. The corpus checks exact IR for documented phrases and all 45 advertised operations and three languages. Tests cover anchored follow-ups, metric inheritance, Indic digits, permitted mixed-language phrasing, malformed dates, SQL-like input, unsafe IR and half-day rounding.

The HTTP suite mounts the production Express route factory against local PGlite PostgreSQL. It applies the real conversation migration to a representative baseline-derived schema. The two schools contain independent data and intentionally inconsistent cross-school relationships. Tests cover forged school hints, cross-owner reads and deletes, corrupt grants, live permission revocation, deleted/expired state, direct table denial, rate limiting, output provenance and the complete parser-to-HTTP pipeline. The fixture injects the existing authentication middleware's verified identity contract. Live Supabase authentication, deployed schema parity, pooler concurrency and production-size query plans are release gates.

Run the frontend focused suites with `npm run test:jest -- --watchman=false --runInBand src/features/intelligence-compiler`. The screen test renders the real route with an injected API client and tests submitting a question, opening its provenance and gating a teacher. Voice tests simulate browser and Android APIs to verify exact-locale capability checks, interim transcript, cancellation and permission denial. The Android module compiled against the local SDK. A live device pass needs Expo native builds and supported web browsers.

## Staging release checks

1. Run the existing Supabase token path with two verified principals in different schools. Revoke one principal's attendance grant while their session is active and repeat the call. Attempt to open School A's conversation with both a second School A user and the School B principal.
2. Compare the recorded percentage against the existing attendance formula on rows that include late marks, half days, a pre-admission row and a closed enrollment. Capture school-wide and scoped query plans on the largest representative attendance fixture.
3. Open the Expo entry on Android, iOS and web using the same fixture. Exercise text and language switching. Check each voice control with installed and missing voices, deny microphone access, and switch accounts while a request is pending. Record native device and browser versions alongside the results.
4. Measure the full request on representative staging networks with authorization and concurrent users. Separate parser, database and total latency from cold starts. Use the 3-second simple-query target for the initial slice and the 5-second target when a cross-module adapter is available.

Fee fixtures cover an ordinary negative tuition refund, VOID pairs, a later-dated reversal, a forged cross-school reversal, partial ledger amounts, arrears, exact decimals, empty periods, multi-day windows and inclusive/exclusive school-local boundaries. The frontend fee test checks the displayed amount and fee-specific provenance. The existing transport balance suite also passed after extracting the shared collection predicate.


The expanded suite additionally exercises shared fee installment balances, combined attendance and fees, rule thresholds, admission growth, timetable holiday and substitute handling, student lookup, weighted-by-maximum subject percentages, notification recipient scope, event document permissions and versions, and feedback ownership. PDF and DOCX tests use generated local fixtures. Tests skip PDF extraction when Poppler or Python is unavailable.

Run `node scripts/verify_sic_staging.js` against the explicitly authorized HTTPS staging origin. Supply `SIC_STAGING_ORIGIN`, `SIC_STAGING_A_TOKEN`, `SIC_STAGING_B_TOKEN`, `SIC_STAGING_DENIED_TOKEN`, `SIC_STAGING_A_SCHOOL`, and `SIC_STAGING_B_SCHOOL` through the process environment. The two principals need attendance, fees, and student-view access. The script verifies real authentication, role denial, forged tenant hints, cross-owner conversation access, and both p95 targets at concurrency two. It creates and closes one staging test conversation. It logs status and timing rather than tokens or student data. Larger load runs and RLS checks remain separate staging tasks.


The trend and breakdown tests cover blank attendance dates, class and student isolation, complete calendar periods, exact decimal fee changes, and reconciliation across payment methods. The class scope and fee period tests assert one database query for each batched operation. The frontend catalog test verifies that searching finds the permitted fee report and that selecting it fills the composer without running it.

## Expo wire validation

Set `SIC_COPILOT_WIRE_FIXTURES` to the same private temporary file for both commands. Run the backend suite first, then the frontend suite. The backend writes only synthetic replies from the local PGlite router. Jest passes 14 replies through the normal Expo client parser and screen. This check covers all eight added operations and the affected briefing, capacity, leave and approval formats.

The performance samples assert the SQL statement count as well as reporting local HTTP p95. Each benchmark uses its own fixture account so that it does not compete with the rate-limit fixture.


## 11 November local evidence

The baseline passed 71 backend tests with the optional wire export skipped and 16 Expo tests with the handoff skipped. The expanded suite runs 92 backend tests, then feeds 154 actual fixture HTTP replies across all 45 operations through the real Expo query client and renderer. It also asserts visible values for library, fee dimensions and partial registers. Screen language switches and deterministic error controls have two focused locale tests. The final commands and timing sample sizes are in PERFORMANCE.md.

A local listener requires sandbox escalation in this environment. Jest uses `--watchman=false` to avoid the restricted Watchman state directory. These are environment execution constraints. The HTTP fixture injects the verified identity middleware contract and uses two isolated school tenants. Real Supabase JWT validation and deployed RLS still need staging credentials and the existing staging script. Production-sized plans and physical Android/iOS verification remain separate.
