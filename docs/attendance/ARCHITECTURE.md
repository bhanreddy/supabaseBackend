# Attendance V2 extension architecture

## Components and ownership

`/my-attendance` is the shared guarded screen and maps to the existing school-wide attendance feature switch; dashboard/menu affordances respect that switch. The backend's existing schoolFeaturePolicy also gates /attendance/v2. AttendancePanel composes personal status, campus readiness, device enrollment, exceptions, a fixed primary action, and a virtualized monthly activity list. StaffTodayAttendanceCard preserves the old staff component contract; the old staff route redirects personal access and retains delegated history.

`useSelfAttendance` owns type-safe readiness/presentation state, focus/resume refresh, operation cancellation and identity checks. `attendanceLocation` checks foreground permission/services, acquires a short-lived high-accuracy watch and mirrors the server's distance/uncertainty rule for feedback. `staffAttendanceV2Client` owns the original challenge/sign/verify protocol. `attendancePendingRequest` persists the signed original request in SecureStore under school/person/staff scope. No generic offline attendance queue is used.

## Protocol and recovery

The canonical signing payload and existing /challenge and /verify bodies are unchanged. Every punch acquires new evidence before requesting a challenge. A stale biometric completion is discarded before verification. Persist the signed body before sending it; if secure storage fails, do not transmit.

New work is locked across official client punch/enrollment entry points. Enrollment, exceptions, challenges and verification reuse the API client's captured transport identity guard, so retries cannot inherit a newly selected account or context. Ambiguous network failures retain the exact request and idempotency key. A confirmation retry first reads the own-person receipt; it never invents a successful outcome or creates another challenge behind an uncertain operation.

The new receipt service obtains the same school/staff transaction advisory lock as verification. It returns confirmed event data, pending, or not_recorded when no matching event exists and the challenge is missing/expired. This permits reconciliation after phone revocation without bypassing signing for new punches. Student/Parent and delegated identities cannot read these receipts. A missing event with a still-valid challenge is not proof of failure.

## API additions and compatibility

- `GET /attendance/v2/status/today`: existing fields plus campus configuration/coordinates/radius, location policy, timezone, server time, attendance windows and blocking reasons. Unconfigured campus coordinates are null. `STAFF_PROFILE_REQUIRED` identifies eligible accounts needing setup.
- `GET /attendance/v2/receipt/:idempotencyKey?challenge_id=UUID`: own-person read-only reconciliation. Returns `{state: 'confirmed', receipt}` or `{state: 'pending'|'not_recorded'}` within the existing success envelope. Both identifiers are validated UUIDs. It creates no attendance event.
- `GET /attendance/staff/me`: same array response/date filters, plus punch times and verification flag. Adds limit 1–100 (default 100) and exclusive before_date cursor. Monthly consumers remain below the bound. Dates are strictly validated; every query has a school predicate.
- `GET /staff/profile-completion?after=UUID`: admin with staff.create; returns up to 50 eligible missing-profile accounts and next_cursor.
- `POST /staff/profile-completion/:userId`: same admin restriction; body `{staff_code, joining_date}`. Uses existing person, serializes per target user, returns an existing profile on repeat and audits creation. It changes no role or credential.

New self-service guards validate the active user/person, live tenant role membership and the selected context, reject family aliases and unresolved explicit context headers, and deny delegated mutations. Challenge/verify require fresh approved-device proof for every eligible role. Administrative management permissions and app-unlock fingerprint eligibility are separate.

## Manual and geofenced attendance coexistence

The existing Admin → Staff Attendance sheet at `/admin/attendance` remains the manual workflow. Its `POST /attendance/staff` endpoint retains `staff_attendance.manage`, the existing reason/idempotency requirements and school-scoped targets. It does not require GPS, a registered phone or an enabled campus policy. Geofenced self-service remains at `/my-attendance` and retains the signed challenge/device/location checks. Eligibility to punch does not grant manual management permission.

Both workflows use the existing `staff_attendance` daily summary and the same per-school/staff transaction lock. They do not create parallel attendance records or separate payroll totals. Existing admin correction, exception, finalization and reopening workflows remain available. `GET /attendance/staff` now also returns existing punch times, verification source, verification flag and finalization flag with tenant-scoped joins. The manual screen reloads the authoritative summary after a successful save.

For example, an administrator can mark an employee absent before the employee arrives; a later accepted signed check-in updates that same daily row. An administrator can also correct a day containing verified check-in/out to half-day; the summary becomes `admin_correction` with `is_verified=false`, while the original punch times and verified event evidence remain intact. Manual overrides never claim GPS verification.

## Privacy, performance and failure handling

Only a foreground permission is requested for this feature. A watch ends on a usable fix, 20-second deadline, cancellation, screen blur/unmount, identity change or application background. No attendance background task or automatic punch-out is added. Driver tracking remains its existing independent capability.

GPS evidence is retained encrypted only while a submission is unresolved; confirmed or definitively unrecorded attempts are cleared. Replacement-phone lookup can confirm an old receipt, but an old signed payload is never sent with a different registration's key. Network errors, missing permissions, invalidated keys and storage corruption remain visible; do not silently discard evidence.

Animations use existing Reanimated transform/opacity worklets, reduced-motion controls and separate entrance/press wrappers. Detection uses the native loading indicator, not a persistent decorative pulse. The clock updates in its own component. Location/network callbacks run outside animation worklets. No map, new animation library or app dependency was added.

## Operational boundaries

Device signing requires a native build with the existing biometric module and an approved physical phone. Web/desktop can view attendance history but cannot punch. An operator losing both the app's secure metadata and unresolved evidence must use the school's administrative review process; this feature does not manufacture an offline punch from a claimed timestamp.
