# Profile pictures on Cloudflare R2

The API still accepts `photo` multipart uploads on `PATCH /users/me/photo`
and `POST /students/:id/photo`, with the corresponding DELETE endpoints.
Sharp normalization and the 100 KiB stored-image ceiling remain unchanged.
The parent setting and student edit permissions remain enforced by the routes.

## Storage and delivery

Set `AVATAR_STORAGE_PROVIDER=r2` only after installing the cleanup schema
and verifying the delivery Worker. Missing/invalid configuration fails startup
when R2 writes are enabled. The default remains `supabase` for safe deployment.

Use the existing application `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_PREFIX`, and `NEXMAXX_ENVIRONMENT`.
Add `R2_AVATAR_PUBLIC_BASE_URL=https://schoolims-avatars.nexsyrus.workers.dev`.
Never use backup credentials. The S3 API endpoint is not the delivery URL.

Objects live at `<R2_PREFIX>/avatars/<schoolId>/<personId>/<version>.jpg`.
Uploads use random UUID versions; migration uses the source SHA-256 as version.
An existing version can only be reused when the stored bytes match.

`cloudflare/avatar-worker.js` binds the private application bucket as `AVATARS`.
`AVATAR_PREFIX` is `production/nexmaxx/avatars`. It serves only canonical
school/person/version JPEG paths, rejects listing and mutation requests, and
never exposes signatures, curriculum prefixes or backup objects. The R2 binding
itself is bucket-wide: its serving restriction is enforced in Worker code.
Do not enable public bucket access. The worker preserves the existing public
avatar model: anyone possessing a photo URL can read it. It is not authenticated
photo delivery. CORS permits image/PDF reads without sending credentials.

The Worker HTTPS `workers.dev` address is a production Worker endpoint, distinct
from R2's development-only `r2.dev` public bucket endpoint. A custom Worker domain
can be added later; changing the URL requires migrating stored references again.

## Consistency and cleanup

New upload intent is committed to `avatar_object_cleanup` before writing bytes.
The person row is updated only when its original URL and database timestamp
still match. The materialized portal contexts update in the same transaction,
including guardian contexts for the same child. Uploaded objects from failed or
conflicted requests stay tracked for cleanup after one day.

Removed photos clear the person and context references before cleanup. Replaced
R2 objects are retained for 30 days, so existing snapshots and offline clients
can refresh. A minute-level pg-boss worker leases due cleanup rows, checks live
references, and retries failed deletes. Active school-story snapshots postpone
deletion. Photo responses cache for five minutes; native/offline caches can keep
bytes longer, but current screens stop using the URL when synced to a removal.

Original Supabase photos are retained throughout this release for rollback.
Principal signatures still use Supabase's `avatars/school-assets` namespace and
the existing bucket setup helper. Do not delete the whole Supabase bucket.

## Deployment and migration

1. Apply this feature's schema without running unrelated pending migrations:
   `node scripts/migrate_avatar_schema.js --apply`.
2. Deploy the delivery Worker and its explicit bucket binding.
3. Run `node scripts/migrate_avatar_photos.js` for a read-only inventory.
4. Run `node scripts/migrate_avatar_photos.js --copy-only --school 1` for a pilot.
   This verifies R2 and public delivery SHA-256 checksums without changing URLs.
5. Deploy the backend with `AVATAR_STORAGE_PROVIDER=r2` and the delivery URL.
   Preserve all existing Cloud Run settings and supply R2 credentials through
   the backend's existing secret-management mechanism.
6. Verify `/api/v1/healthz` reports `avatar_storage: r2` and the correct
   `avatar_delivery`. Verify a disposable staging profile's upload, replacement,
   and removal. Do not modify real users just for a smoke test.
7. Run the pilot cutover:
   `node scripts/migrate_avatar_photos.js --apply --school 1 --health-url https://simsapi.nexsyrus.com/api/v1/healthz`.
8. Run the same command without `--school` for remaining schools.
9. Inspect the final counts and every failed/conflicted manifest entry.
   Re-run safely to retry failures; already migrated URLs are skipped.

The apply command refuses cutover until the deployed backend confirms R2 writes.
Keep a homogeneous backend revision during cutover; do not leave old Supabase
writers receiving traffic. This prevents mutable legacy objects from racing
with migration. Migration also checks source bytes a second time and uses
compare-and-set database updates. It updates exact copied school-story URLs;
other live reads derive photos from persons and refreshed access contexts.

Manifests default to ignored `backups/avatar-r2-production.jsonl`, with restricted
file permissions. Preserve them securely: they contain original references,
destination references, checksums, and per-person status. Copy failures leave
database references unchanged. Legacy JPEGs over 100 KiB are copied byte-for-byte
up to 1 MiB and marked in the manifest; new uploads remain capped at 100 KiB.

## Rollback

First stop migration; retain Worker and R2 reads. To restore unchanged migrated
rows, run `node scripts/migrate_avatar_photos.js --rollback --apply --manifest
backups/avatar-r2-production.jsonl`. The tool verifies original source bytes
and restores only rows still holding that migration's destination URL. A later
replacement/removal is never overwritten. It also restores affected contexts
and copied school-story references.
Copy-intent records also cover a crash between the database commit and writing
the final manifest status; reference and checksum checks still apply.

Changing the write-provider flag does not roll back data. New R2 uploads must
remain readable even if future writes return to Supabase. Keep the R2 cleanup
worker operating for existing queued objects. Supabase source retirement and
unreferenced migration-copy cleanup are separate operations after the agreed
retention period and manifest review; neither is performed by this migration.

## Verification

Run `node --test tests/avatarR2.test.js tests/profilePhotoService.test.js
tests/avatarMigrationManifest.test.js tests/parentProfilePhotoPolicy.test.js tests/assetRecovery.test.js
tests/nexmaxxStorageGuards.test.js`, plus `npm run audit:tenants`.
Frontend auth tests cover persisted session, vault, and context refresh behavior.
Absolute R2 URLs already work in `getMediaUrl`, native Image, expo-image, and
existing export consumers; relative legacy references continue to use Supabase.
