# SchoolIMS compatibility release

## Release evidence

- GitHub backend source at the audit was `4b32217dfa256f23153fd87bd333f801b10307d8`. The deployed revision and its image digest still require verification.
- [Route contracts](route-contracts.json) records the nine GitHub school sources and local frontend. It includes declared app versions and channels, static frontend calls, handler references, and request and response details visible in source. The Play Console release inventory, live schema state, and device replays are pending.
- Capture the current traffic map, image digest for each revision serving traffic, deployed environment flag values, and migration history. Keep secret values and student data out of release records.
- Record every active Android package and versionCode on each supported Play track, its Expo update channel, and the version the test device actually installed. Compare the device's calls with the contract inventory and resolve every reachable unmatched path before promotion.

Use the Cloud Run control plane to capture configuration before a deployment.

```sh
gcloud run services describe simsbackend --region=asia-south1 \
  --format='json(status.traffic,status.latestReadyRevisionName)'
gcloud run revisions describe "$PREVIOUS_REVISION" --region=asia-south1 \
  --format='value(status.imageDigest)'
```

## Staging and schema

1. Build the reviewed candidate and provision an isolated staging snapshot with test accounts, masked data, isolated delivery adapters, and no production notification destinations. Keep the current production image available for side-by-side tests.
2. Run `node scripts/migrate_release.js --compatibility-release` with the staging direct database connection. The compatibility migration installs the leave trigger and constraint together. An existing record with mixed-day leave in production blocks release verification.
3. Use `SCHOOLIMS_ENABLED_MODULES` to select staging modules. Add an active override in `school_feature_overrides` for the verified test school and the same key. Fluency also uses the existing student toggle. Copilot requires the compiled bundle and `SIC_ENABLED=true`. Rerun the release check with the same module settings after applying the feature schema.
4. Compare baseline and candidate API operations on the migrated snapshot. Test old leave creates and edits, explicit morning and afternoon sessions, payroll totals, repeat attendance verification and assessment submission, unchanged fees and receipts, and cross-school and portal-role denials. Route the former image to the same migrated snapshot and repeat the old writes.
5. Run the Android smoke matrix across active Play builds and the local build. Use approved test-device or test-tenant routing to direct the unchanged Play binary to the tagged candidate through its configured API origin. Record both the installed build and the revision handling its requests. Keep promotion blocked if this routing or the necessary test accounts are unavailable.

## Candidate deployment

1. Take and verify a backup. Confirm the stage checks and rollback rehearsal passed. Confirm the live storage configuration is the expected Supabase configuration.
2. Apply the reviewed forward compatibility migration to production while the previous revision is serving. Run the read-only schema check with `NODE_ENV=production` and the candidate flags. Record the migration evidence without storing credentials.
3. Submit the reviewed commit to the Cloud Build trigger. It builds the commit-tagged image, checks the schema, and creates a tagged Cloud Run revision with zero production traffic. Record the resolved image digest and require a healthy `/api/v1/readyz` on that revision.
4. Verify login and refresh, portal switching, attendance and history, fee collection, transport start and finish, diary and photos, results, leave, and push deep links on test accounts. Verify the success envelope, school identifier, and saved state. Confirm all new production module switches are off.

## Traffic and rollback

- Route 5% for 30 minutes, 25% for 60 minutes, and 100% with 24 hours of observation. Compare metrics by revision for successful requests, unexpected 401/403/404 and 5xx responses, duplicate writes, and scheduled job lag. Use test traffic before promotion if real traffic is too sparse for comparison.
- Restore the recorded traffic map immediately for a confirmed critical-flow or tenant-isolation failure, incorrect financial result, duplicate write, or candidate 5xx rate more than one percentage point above the previous revision for five minutes.
- Restore traffic using the previously recorded revision percentages. Leave the compatible database expansion in place. Verify the previous revision's readiness and repeat its half-day write test. Keep mixed-day leave disabled and retain the current storage paths. Check the rollback revision's leave alert behavior using the [leave notification rollout](../leave-submission-notifications.md).
- Enable subsequent workflows individually after the 24-hour observation window. Apply and verify their stage-tested schemas before adding the matching environment module and school grant. Keep the experimental learning demo disabled outside disposable local fixture environments.

[Cloud Run rollout and rollback reference](https://docs.cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration)

## Audit remediation releases

Apply and qualify each release independently. Keep the current Android API origin and keep v1 aliases and payloads available for the six-day Play update window and afterward for supported installed builds.

1. **Audit redaction.** The audit-only candidate changes generic event metadata capture. Check Cashfree administrator credential setup and status with synthetic values. Have the authorized incident owner assess historical audit records using counts and metadata, then record any credential rotation and retention decisions. The rollback image must also retain audit redaction.
2. **Diary privacy.** Apply the additive ownership migration with `--diary-private-attachments`. Verify the provider and exact object coverage before enabling `DIARY_PRIVATE_ATTACHMENTS=true`. For an isolated Supabase-only bucket, keep logical paths and set the bucket private while testing the signed-URL bridge. For production, qualify the bridge and fallback first. Inventory R2 objects, copy any still-served historical objects to their identical logical paths in the private Supabase bucket, and verify bytes before retiring the old R2 URLs. Purge stale public cache entries for migrated objects. The backend will reject the flag against an existing public Supabase bucket. Preserve older queued upload/publish, photo history after reconnect, and app behavior after an issued URL expires. Private uploads are tied to their uploader. Existing references can be reused by their recorded diary author. An older orphaned upload without ownership evidence requires a re-upload or an approved data-reconciliation step. Hold the cutover if a supported Play build cannot complete this workflow. Validate signed responses and legacy URL withdrawal against synthetic media before changing live access.
3. **Receipts and records.** Apply `--receipt-number-width` ahead of the candidate. Confirm the runtime database role can execute the allocator. The current image must still post payments on the expanded schema. During the traffic split, direct any scheduled academic-year transition through the verified revision after the rollback rehearsal. Validate legacy fee conflicts, combined tuition and fines, receipt printing past the four-digit boundary, and partial marks results during publish/write overlap.
4. **Runtime and worker reliability.** Use the supported runtime image with the updated production lockfile. For a tagged smoke revision, set `SCHOOLIMS_BACKGROUND_WORKERS_ENABLED=false` while the current worker owner continues running. Rehearse normal requests and worker handoff on isolated staging. Apply `--support-notification-leases`, drain older workers, and then enable `SUPPORT_OUTBOX_LEASES_ENABLED=true` on the designated worker revision. An expired lease can cause a retry after an ambiguous provider acknowledgement. Check for repeat delivery and confirm the worker does not abandon a claimed job.

### Android promotion evidence

Run the gate with the Node 24 build runtime before changing any traffic percentage.

```sh
node scripts/verify_android_release_evidence.js play-inventory.json device-evidence.json "$CANDIDATE_DIGEST"
```

The inventory has source `play-console` and a nonempty builds list with packageId and numeric versionCode. Record every installed production or otherwise supported track version. For every package and version, record two runs with identical unchanged Play builds, one against the current digest and one against the candidate digest. Capture channel, runtimeVersion, the observed imageDigest, an evidenceReference from the unchanged device run, unchangedPlayBinary set to true, and each check as pass. The nine keys are login-refresh, portal-switch, attendance-offline-replay, fees-receipts, results-pdfs, diary-media-offline, leave, transport, and push-deep-links. Where a build lacks a role or module, record and verify its expected authorization or disabled behavior. The evidence file defines baselineDigest, candidateDigest, runs, rollback set to pass, and schemas with current-on-current, current-on-expanded and candidate-on-expanded marked pass.

Keep production traffic at zero when Play Console inventory, installed binary tests, migration evidence, or a safe rollback is missing. An independently prepared current-build artifact can be used for source-level testing. Promotion requires the installed Play binary evidence.
