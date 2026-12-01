# Geofenced attendance implementation and rollout

## Implemented sequence

1. Reuse V2 and document its security/data path; preserve public REA evidence and explicit research limits.
2. Move self-service authorization/device proof after context resolution and recheck live role membership, user activity and authenticated person/school.
3. Add configured campus/threshold/window metadata to the existing status response; harden self-history pagination and tenant scope.
4. Add explicit administrative completion of missing staff profiles against existing accounts. Do not generate fictitious joining dates or create another login.
5. Add cancellable foreground GPS, original-request persistence, shared operation locking, authoritative confirmation and read-only receipt reconciliation.
6. Share the personal attendance panel across eligible portals, keep existing staff URLs and administrative history, and isolate motion from acquisition/network work.
7. Verify SQL/signatures/concurrency in a disposable local database; run frontend, authorization and payroll regressions; compile the production web bundle and review narrow-screen light/dark fixtures.
8. Preserve the previous manual administrator sheet alongside geofenced self-service. Verify manual saves in disabled/pilot/enforced modes without GPS/device enrollment, shared summaries in both directions, source/evidence retention, permission checks and idempotent retries. Reload the manual sheet after confirmed saves.

## Release order

Deploy the backend compatibility changes first, then the frontend through the existing school release workflow. Do not build a school APK directly from this master template. Use an appropriately configured school copy/development build that includes StaffBiometrics.

No migration or school configuration update is required. Existing disabled/pilot/optional/enforced policies stay as configured. A missing geofence remains unconfigured. Administrators complete missing profiles and approve phones through existing permissions; self-approval remains forbidden.

Before broad rollout, finish the physical Android/iOS checks in VERIFICATION.md. Do not claim the full physical-device acceptance criteria are met while those checks remain outstanding.

Rollback the frontend independently if presentation regresses; the backend additions are compatible with existing signed payloads. Keep receipt reconciliation available for any unresolved attempt. Do not erase local pending evidence, rewrite history, or disable security checks as a rollback shortcut.
