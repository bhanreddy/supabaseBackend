# Existing geofenced attendance audit

Audited 17 November 2026. This workspace contains separate frontend and backend Git repositories plus older Backend-GitHub and Avatar-R2 copies. Implementation targets SchoolIMS-Frontend and SchoolIMS-Backend; the older copies were not changed. Existing unrelated working-tree changes were retained.

## Actual request path

Staff dashboard quick card → staff attendance route → StaffTodayAttendanceCard → staffAttendanceV2Client → Expo foreground location → single-use /attendance/v2/challenge → native StaffBiometrics signature → /attendance/v2/verify → staffAttendanceV2Service transaction → Supabase PostgreSQL → verified receipt → authoritative status refresh.

The backend mounts V2 before legacy /attendance. Authentication identifies the user; activeContext can narrow portal roles; staffPortalAccess can rewrite the effective identity for delegated administration; schoolId validates the authenticated tenant. Device proof previously ran during identifyUser, before these context changes, and applied only to staff/teacher/principal with an Admin exemption. The upgrade runs it at the self-attendance route boundary after context resolution for every eligible role.

## Reused implementation

- `staff_attendance` daily summaries remain the payroll/reporting source. Existing check-in/out columns, finalized records, and historical rows are retained.
- `campus_attendance_policies` supplies the school-specific campus, radius, accuracy/freshness thresholds, time windows, timezone, rollout mode and challenge lifetime. Absence defaults to disabled; no school is activated automatically.
- `staff_device_registrations`, device-session keys/nonces, `attendance_challenges`, `staff_attendance_events`, exceptions and audit logs remain the V2 system. No replacement attendance table or migration was added.
- The native module signs canonical P-256 attendance payloads following strong biometric authentication. Device-session proof and attendance signatures are separate; the app-unlock fingerprint allowlist is unrelated and unchanged.
- `campusPolicyService` validates finite coordinates, timestamp freshness/future skew, mock-location evidence, accuracy and Haversine distance. It requires distance + accuracy <= radius, not merely a point inside the circle. The server remains final authority.
- Verification obtains a per-school/staff transaction advisory lock, handles idempotent replay before challenge expiry checks, validates action order and policy version, appends the event and updates the daily summary atomically. Administrative corrections, reopening, finalization and separate device approval remain intact.
- Exceptions support biometric/GPS/device failures through existing administrator review. They do not imply successful verified attendance.
- Existing /attendance/staff/me history and monthly staff reporting are reused. Class/student attendance uses a different service and offline queue; that queue is not suitable for signed, expiring employee punches.

## Frontend audit and changes

The old card owned status, registration, exception forms and separate duplicated punch handlers. Location was acquired only after action initiation with requestForegroundPermissionsAsync and a Promise.race around getCurrentPositionAsync. Denied states were merged; a timeout did not cancel native GPS work. Live accuracy, distance, stale-preview state and Settings recovery were missing.

The new attendanceLocation service owns short-lived cancellable watches; useSelfAttendance owns lifecycle and presentation state; staffAttendanceV2Client retains signing/network orchestration. One service-level lock covers enrollment and official punch methods. Signed verification evidence is saved in SecureStore before transmission and scoped to school/person/staff. Account/context changes cannot publish a receipt into another portal.

The old /staff/attendance URL now opens the shared personal experience for normal access. Its existing administrative View As monthly history remains available, with personal actions disabled. Dashboard quick-card route parameters do not automatically initiate biometric operations.

Expo SDK 54, React Native, Reanimated 4.1, Gesture Handler, expo-haptics, expo-location, react-native-svg and NetInfo were already present. No new application dependency was added. MapLibre exists for transport, but attendance does not depend on a map, tiles, or transport tracking.

The existing SchoolTheme supplies school colors, type scale, spacing, borders and radii. The new screen uses restrained surfaces, native loading feedback and UI-thread opacity/transform animation. The quick card's entrance and press transforms now use separate wrappers.

## Role and profile findings

The repository uses staff/teacher/principal, admin, accounts (frontend accountant), driver, librarian, gate_keeper/gatekeeper and applicant, with tenant-defined roles possible. Family access uses student and parent aliases. Eligibility uses validated registered role memberships and rejects family roles; mixed family/employee identities need an explicit eligible active context.

All employee attendance tables reference staff.id. Generic account creation can create a person/user/role without a staff row. The new admin completion action reuses that person and requires the real staff code and joining date. An old Manage Staff GET-side auto-heal generated Administrator staff rows with today's joining date; it was removed so missing profiles now follow the explicitly selected manual-completion policy. Existing staff rows, including previously healed rows, are unchanged.

## Verification boundaries

The first baseline passed 78 frontend and 25 backend unit tests. Expanded suites use real disposable local PostgreSQL for SQL, tenancy, signatures, concurrency and role tests. The test auth middleware supplies fixture identities; these tests do not establish a production Supabase session or device attestation. See VERIFICATION.md for final results and remaining physical-device acceptance checks.
