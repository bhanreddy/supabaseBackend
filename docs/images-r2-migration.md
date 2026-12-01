# All-image migration to Cloudflare R2

This release extends the earlier avatar migration. It covers images in every
Supabase bucket, including unreferenced files. It does not move audio, video,
PDFs, authentication, or PostgreSQL. Supabase originals are retained indefinitely
until a separate source-retirement review.

## Interfaces and storage

Existing upload endpoints and URL fields are unchanged. `persons.id`, student,
user, gallery, media, document and evidence IDs remain unchanged. The registry
retains each Supabase object UUID and original bucket/path; copying a file does
not transfer Supabase's internal metadata row into R2.

Registered image writers are avatars/signatures, website gallery/hero/story/content
images and thumbnails, diary attachments, admission documents, and anecdote
evidence. Existing validation/compression limits remain in their respective
helpers. In mixed buckets, images write to R2 while PDFs/audio keep using Supabase.

Public access stays public for known public image categories. Admissions and
anecdote evidence remain private, authorized through existing resource endpoints
and signed for one hour and fifteen minutes respectively. R2 signing uses its S3
API endpoint. No public URL is persisted for private objects.

Unknown buckets or unknown school ownership are copied to private R2 keys and
marked `private-review`; they are never automatically exposed or activated.
For example, a school logo in the known website bucket can remain public, while
an unclassified package image remains private. Review classification before
cutover if any application reference consumes an unclassified object. Extend
the explicit bucket policy and the corresponding writer/reader before enabling
a newly discovered category; never make the entire bucket public.

`image_storage_objects` records immutable versions, checksum, source identity,
destination, visibility and the active logical pointer. `storage_path` remains
the logical identity, so old callers need no provider field. All registry and
migration-ledger tables have RLS and no anonymous/authenticated grants. Only
backend/operator credentials access them.

Existing canonical avatar keys and delivery URLs remain supported. Other objects
use `<R2_PREFIX>/images/<public|private>/<school|unassigned>/<bucket>/<path-hash>/<content-hash>.<ext>`.
Unusual bucket names are hashed to safe key components. Public URLs include the
logical path as a hash-checked query parameter for diary validation/retention.
The Worker serves only canonical avatars and `/images/public/...`; it cannot
list objects or serve private, backup, or curriculum keys. The R2 bucket itself
stays private. SVG delivery has a sandboxed CSP.

New generic R2 image versions, failed-upload intents and removed versions remain
recorded and retained; automatic generic R2 byte reclamation is deliberately
deferred to a separate reference-aware cleanup release. Existing avatar cleanup
still follows its original 30-day replacement policy. Never apply a broad R2
lifecycle rule to the shared application prefix.

## Configuration

Use existing application R2 credentials, never backup credentials. Supply secrets
through the deployment's existing secret management. Do not print or commit them.

```dotenv
NEXMAXX_ENVIRONMENT=production
R2_PREFIX=production/nexmaxx
AVATAR_STORAGE_PROVIDER=r2
IMAGE_STORAGE_PROVIDER=r2
IMAGE_STORAGE_REGISTRY_ENABLED=true
R2_AVATAR_PUBLIC_BASE_URL=https://schoolims-avatars.nexsyrus.workers.dev
R2_IMAGE_PUBLIC_BASE_URL=https://schoolims-avatars.nexsyrus.workers.dev
```

Both providers default to `supabase`. `IMAGE_STORAGE_PROVIDER=r2` requires the
avatar provider to be R2 too. `R2_IMAGE_PUBLIC_BASE_URL` falls back to the avatar
URL, and must be a stable HTTPS Worker origin, not an R2 development endpoint.
Keep `IMAGE_STORAGE_REGISTRY_ENABLED=true` if future writes are rolled back to
Supabase: existing private R2 images still need provider-aware signing.

Set Worker variables `AVATAR_PREFIX=production/nexmaxx/avatars` and
`IMAGE_PREFIX=production/nexmaxx/images`, binding `AVATARS` to the private
application bucket. Staging must use isolated credentials/prefixes and its own
Worker configuration; never deploy production `wrangler.jsonc` to staging.
Merge the read-only rule in `cloudflare/image-read-cors.json` into the bucket's
existing CORS rules for browser reads of signed private images. Preserve existing
curriculum upload rules; do not replace the shared bucket's CORS configuration.
This permits GET/HEAD without cookies, while possession of a valid signed URL is
still required for private objects. Worker public-image CORS is handled in code.

`/api/v1/healthz` and `/api/v1/readyz` include `image_storage` and, when enabled,
`image_delivery`. Readiness also verifies the additive registry schema and ledger.

## Preparation and rollout

1. Prepare a reviewed release from the current application revision. The
   September avatar worktree is historical; do not deploy it as the current
   application. Preserve unrelated local edits and reconcile deployment changes.
2. Confirm the actual production hosting target, deployment access, R2 binding,
   and source credentials. Earlier notes refer to Cloud Run; the current checkout
   also has Catalyst deployment configuration. Do not assume either is live.
3. Back up the database normally. Validate this release on a disposable staging
   database and isolated R2 prefix first, using two schools and synthetic records.
4. Inventory production without changing its database or storage. The command
   reads storage metadata, file signatures and public-table reference locations;
   only its local, mode-0600 manifest is written:

   ```sh
   node scripts/migrate_images.js --inventory --manifest backups/images-inventory.jsonl
   ```

   Inspect failures, unknown classifications, missing source references and
   transform/private-consumer blockers. Inventory placeholders are never written
   into application records. Unknown image signatures block completion.
   To resume a signature inventory without downloading unchanged file headers,
   add `--resume-inventory backups/images-inventory.jsonl`. Source IDs, versions,
   paths and sizes must still match the live metadata; new/changed objects are
   inspected again. Cached signatures are never accepted for apply/copy modes.
5. Apply only the reviewed image and avatar schemas, not unrelated migrations:

   ```sh
   node scripts/migrate_avatar_schema.js --apply
   node scripts/migrate_image_schema.js --apply
   node scripts/migrate_image_schema.js --check
   ```

6. Deploy the Worker, then copy a school-1 pilot with provider flags still on
   Supabase. Copy-only writes R2 and the staging registry, never application URLs:

   ```sh
   node scripts/migrate_images.js --copy-only --school 1 --manifest backups/images-pilot.jsonl
   ```

7. Deploy compatible backend/frontend code. Enable both R2 providers and registry
   reads. Keep all backend traffic and scheduled jobs on a compatible revision;
   stop legacy Supabase image writers. Preserve other deployment settings.
8. Check readiness and exercise upload/replacement/removal with disposable staging
   profiles and image attachments. Never edit a real user's photo for smoke tests.
9. Generate a UUID and retain it as the migration run ID. Apply the school-1 pilot
   using the actual deployed readiness URL, then remaining schools:

   ```sh
   node scripts/migrate_images.js --apply --school 1 --run-id RUN_UUID --ready-url https://API/api/v1/readyz --manifest backups/images-cutover.jsonl
   node scripts/migrate_images.js --reconcile --run-id RUN_UUID --ready-url https://API/api/v1/readyz --manifest backups/images-cutover.jsonl
   node scripts/migrate_images.js --verify --manifest backups/images-verification.jsonl
   ```

   Replace `RUN_UUID`/`API` with the retained run ID and verified application URL.
   Optional `--bucket NAME` narrows inventory/copy/apply/verify to one bucket.
   Do not run independent cutovers concurrently. Preserve manifests securely.
10. Require zero unexplained failures, conflicts, active legacy references or
    missing copies. Every source image must have a checksum-verified copy;
    unclassified copies stay private. Observe delivery/signing errors, cleanup
    backlog and source-reference counts for 48 hours before closing rollout.

Transfers use four concurrent operations, source timeouts and retry limits.
Downloaded bytes are spooled to restricted temporary files and removed afterward.
SHA-256 is verified against R2 reads and public delivery. Apply re-reads source
bytes before activation; new R2 versions cannot be overwritten by an old copy.

Reference migration inspects text/JSON/array columns in primary-keyed public
tables. Database-catalog identifiers are validated and quoted; all values are
bound parameters. Changes use exact source identities and compare-and-set
updates, not hostname-wide SQL replacement. Profile and linked guardian/portal
contexts change in one transaction. Every changed value has an atomic database
rollback record, including commits that outlive a local manifest write.
Append-only audit tables are recorded separately as historical evidence and are
never rewritten. Their source image objects are still copied; retained original
URLs preserve the facts of the original event. Audit references are excluded
from the count of active application references requiring cutover.

Tables without primary keys are inventoried but cannot be changed safely.
Supabase transformation URLs are reported rather than silently losing resize
behavior. An image reference without a readable source is a blocker; do not mark
it migrated. External image hosts are outside this project's migration.

## Rollback

Stop cutover commands first. Retain R2 reads and the compatible backend. Restore
only unchanged references for the original run:

```sh
node scripts/migrate_images.js --rollback --run-id RUN_UUID --manifest backups/images-rollback.jsonl
```

`--school ID` can narrow rollback. Bucket-scoped rollback is rejected. Retained
Supabase bytes are checksum-verified before rollback. Later photo replacements,
removals or changed reference values become conflicts instead of being overwritten.
New R2 uploads remain readable. A provider flag alone does not roll back data.

Do not revert to an old Supabase-only backend: it cannot sign existing private
R2 images. If future writes return to Supabase, leave registry reads enabled and
keep the Worker available. Source deletion and generic R2 reclamation are excluded
from this release.

## Verification

Never inherit production `.env` when running tests. The repository records an
earlier live-database test incident. The focused runner clears cloud credentials,
disables dotenv, and supplies dummy Supabase credentials and a loopback `_test`
database URL:

```sh
npm run test:images
npm run audit:tenants
```

Tests use PGlite fixtures and injected object clients; they do not copy production
images or exercise real cloud permissions. Real PostgreSQL advisory-lock contention,
staging access/signing, released native builds, and the 48-hour production window
remain deployment acceptance checks. Frontend tests cover cached legacy/R2 URLs,
metadata refresh without unnecessary token rotation, newer photo removals, and
account-switch/token races.

An old app that fetches URLs from the API sees R2 after metadata refresh. An old
binary constructing Supabase URLs keeps requesting Supabase. Keeping originals
preserves those old links; it does not make them show subsequent R2 uploads.
