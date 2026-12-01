# Attendance verification record

Implementation and verification completed across 17–18 November 2026 (Asia/Kolkata). Code is implemented; the physical-device acceptance gate remains outstanding. No production deployment, migration, policy update or production attendance operation was performed.

## Automated results

- Frontend: **233 tests passed across 15 suites**. Includes the previous manual administrator sheet and student/class attendance, attendance client/controller, permission and GPS lifecycle, direct route exclusion, role eligibility, pending confirmations, UI actions, API device headers, account switching, authentication/session security and role navigation.
- Backend: **109 tests passed**. Includes real PostgreSQL attendance integration, canonical signing and geofence rules, authentication reliability, View As path protection, attendance risk/streaks, payroll summaries, leave/payroll compatibility and notification payload regressions.
- Successful HTTP check-in and check-out were exercised for staff, teacher, principal, admin, accounts, driver, librarian, both gatekeeper spellings, applicant and a registered custom employee role, with actual P-256 fixture signatures and approved device registrations.
- Family aliases, unknown/unregistered roles, unresolved contexts, missing device proof, delegated mutations, live membership revocation, missing profiles and cross-school reads were rejected.
- Verification replay, concurrent duplicates, failed location evidence, expired/tampered challenges, policy changes, device replacement/revocation, finalized records and safe receipt reconciliation were exercised.
- Production Expo web export succeeded. Output was written outside the repository under /private/tmp/schoolims-attendance-web.
- Full TypeScript check still reports **five unrelated errors** in the existing `src/features/fluency/tests/screen.test.tsx`: missing react-test-renderer declarations and implicit-any callback parameters. It reported no errors in the attendance additions. Those unrelated files were not changed.
- Diff whitespace checks for this task's tracked changes pass. Repository-wide checks still identify existing whitespace in unrelated staff layout, fees and user-route changes; those were preserved.

The integration cluster was a disposable PostgreSQL 18.6 fixture from a temporary embedded-postgres runtime. It bound only to 127.0.0.1. Each suite created/dropped its own fixture database; test configuration explicitly disabled application .env loading and external service configuration. Test-only runtimes were not added to either application's dependencies.

## Previous manual attendance compatibility

The follow-up regression run verified all of the following:

- The legacy administrator endpoint saves manual attendance without GPS evidence or a device registration in disabled, pilot and enforced campus modes. Replaying the same manual operation creates one event.
- Personal punch eligibility does not grant manual management access. Unauthenticated callers, roles without the management grant and cross-school targets are rejected. An explicitly authorized Accounts manager can still save the old sheet.
- Manual absent → verified check-in/check-out → manual half-day correction leaves one daily summary. Both the administrative sheet and personal history read the same record. The correction retains punch times and all existing verified events, while accurately labeling the current summary as an unverified administrative correction.
- The real manual React screen submits the legacy API contract, reloads server source/times after confirmation, retains its idempotency key when a response fails and does not report success on that failure.

The HTTP integration fixture supplies authenticated identities and models permission grants at its authentication boundary; it does not perform real Supabase login. Routes, cryptographic punch verification, device approvals, transactions, event evidence and PostgreSQL queries are real. Authentication/session regressions run separately in the same backend command.

## Reproduction

In SchoolIMS-Frontend:

```sh
./node_modules/.bin/jest --watchman=false --runInBand \
  src/__tests__/adminManualAttendance.test.tsx src/__tests__/staffStudentAttendance.test.tsx \
  src/hooks/useSelfAttendance.test.tsx src/__tests__/selfAttendanceRoute.test.tsx \
  src/config/schoolFeatureRoutes.attendance.test.ts \
  src/services/staffAttendanceV2Client.test.ts src/services/attendanceLocation.test.ts \
  src/utils/selfAttendanceEligibility.test.ts src/components/StaffTodayAttendanceCard.test.tsx \
  src/components/StaffAttendanceQuickCard.test.tsx src/services/apiClient.staffAttendance.test.ts \
  src/services/apiClient.accountSwitch.test.ts \
  src/services/authService.security.test.ts src/hooks/useAuth.session.test.tsx \
  src/__tests__/roleTabHistory.test.tsx
```

For backend tests, supply an explicitly isolated localhost PostgreSQL admin URL as STAFF_ATTENDANCE_TEST_DATABASE_URL. The integration fixture creates and drops a uniquely named database. DATABASE_URL must also be an explicit localhost URL with a database name ending in `_test` for the unit-test safety guard. Set DOTENV_CONFIG_PATH=/dev/null, SUPABASE_URL=http://127.0.0.1:54321, and dummy local SUPABASE_ANON_KEY/SUPABASE_SERVICE_ROLE_KEY values. Never run these checks against a school's connection string.

```sh
node --experimental-test-module-mocks --test --test-timeout=30000 \
  tests/staffAttendanceV2.test.js tests/staffAttendanceV2.integration.js \
  tests/authSessionReliability.test.js tests/staffPortalAccess.test.js \
  tests/attendanceStreak.test.js tests/attendanceRisk.test.js \
  tests/payrollAttendanceSummary.test.js tests/leavePayrollContext.test.js \
  services/attendanceNotificationService.test.js services/attendanceNotificationSound.test.js
```

## Visual QA and limits

The real attendance React components were rendered through React Native Web at 390×844 with an isolated fixture supplying fake status/history and service boundaries. Light/dark layout, text wrapping, status hierarchy and fixed bottom action were inspected. These captures do not prove native layout, actual GPS/biometrics, reduced-motion behavior or frame rate; animations were disabled by the fixture.

![Light web fixture](evidence/schoolims-web-fixture-light.png)

![Dark web fixture](evidence/schoolims-web-fixture-dark.png)

The web action is intentionally disabled; approved native mobile hardware is required for punching. No Attendo assets appear in the SchoolIMS component fixtures.

## Remaining acceptance gate

ADB device enumeration returned no connected Android device. No physical low-end Android or iOS device was available. Therefore the following are unverified and must be completed before claiming full production acceptance:

1. Use a configured school test build with the existing native biometric module on a physical low-end Android phone. Verify real enrollment, approval, biometric cancel/invalidation and signed punches against a test tenant.
2. Exercise first permission, denial, permanent denial, location-off Settings recovery, Android approximate location, weak indoor GPS, stale readings, fresh fixes and school boundaries. Repeat relevant permission/key checks on supported iOS hardware.
3. Measure release-build frame timing, press response and memory/subscription cleanup while opening/closing, scrolling history and submitting on weak networks. A 60 FPS target is not a measured result.
4. Enable system reduced motion and large text before and during use; verify readable status transitions, touch targets and fixed-action visibility with the keyboard/safe areas.
5. Interrupt connectivity before transmission, during verification and after server commit. Restart, switch accounts and revoke/replace the phone; verify exact-operation recovery and no cross-account UI/result leakage.
6. Reconfirm administrative history, device approvals, manual corrections, finalization, payroll and pre-existing school policy modes on staging before broad school rollout.

Examples of required outcomes: a 90 m distance plus 10 m accuracy is eligible at a 100 m radius; 90 m plus 11 m requires a better reading. A lost committed response resolves to its original receipt; an expired uncommitted attempt is retired only after the locked server lookup proves it was not recorded.
