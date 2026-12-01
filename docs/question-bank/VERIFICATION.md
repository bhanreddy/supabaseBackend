# Local verification — 16 November 2026

## Boundary incident — read first

Two legacy regression files were accidentally run against the configured non-local school database before their imports were inspected. They performed test writes and teardown. Production versus staging classification was not established. A targeted read-only audit found **five retained import-run receipts** and no remaining checked synthetic domain records; it does not prove absence of all side effects. No subsequent remote cleanup was attempted. See [ISOLATION_INCIDENT.md](ISOLATION_INCIDENT.md) and [the read-only audit](remote-test-incident-readonly.json).

The new feature migration, Nutrition bundle import, review fixtures, object uploads and demonstrations described below ran in disposable local fixtures. No feature deployment occurred. `productionWrites: 0` inside the demonstration report describes that demonstration only, not the entire task.

## Implemented repositories

* **SchoolIMS-Backend:** one shared-schema migration, named bundle adapter, canonical revision/asset relationships, secure ZIP/JSON preview, durable import/retry/cancel jobs, review/approval, protected media, release/assignment integration, stable school projections, frozen snapshots, safe student serializers, evaluator corrections and shared A4 renderer.
* **SuperAdminBackend:** existing workforce-authoring client and permission model extended with a bounded multipart proxy; no independent writer or database.
* **SuperAdminFrontend:** existing Expo route/navigation/components, filtered bank, destination/dry-run/import history/recovery, structured editor, optimistic conflict recovery, review checks/history, protected figures, usage and paper selection/preview.
* **SchoolIMS-Frontend:** assigned bank selection and existing-assessment publication, frozen paper/figure view, authenticated student attempt start/resume/save/submit, and teacher-authorized A4/key downloads. Native temporary paper files are deleted after sharing finishes.

Worktrees were already dirty. [baseline-status.json](baseline-status.json) records the starting state; unrelated changes were not reset or committed. Several existing curriculum dependencies were already untracked. Packaging must include the reviewed dependency migration/service chain, not just this task's new files.

## Exact acceptance bundle

Input: `10_biology_ch01_nutrition/output/NEXMAXX_Class10_Biology_Chapter1_Nutrition_Review_Bundle.zip`, with the independently validated local directory producing the same package hash.

* **100 valid drafts:** 30 MCQ, 25 VSA, 30 SA, 15 LA; zero blocked; zero human academic approvals.
* **10 visual questions / 20 logical assets.** Each has verified PNG serving bytes and retained SVG/hash provenance. PNGs are 2000×1000 student and 2000×1260 teacher; manifest SVG canvases are half that size.
* A second unchanged import adds **0 question identities, 0 question revisions and 0 asset revisions**.
* Q002 option C becomes canonical answer index **2**, then runtime answer ID `C`. Q031 remains subjective `short_answer` / VSA with accepted equivalents and teacher marking.
* Q061 reloads V01 student leaf mask and a separate annotated teacher figure. Q094 reloads V09 enzyme matrix with its readable columns/signs and separate teacher annotation.
* All 100 canonical revisions were projected through real release/assignment services in the disposable fixture. The reusable bank was not imported through a fake 100-question assessment.

Evidence: [dry-run](evidence/dry-run.json), [draft mappings](evidence/draft-import-report.json), [replay](evidence/replay-report.json), [runtime demonstration](evidence/evidence.json).

The demonstration first records the real 100-draft/zero-approval import. It then creates **synthetic independent reviewer/approver actors only inside the disposable database** to exercise publication, school assignment and rendering. This is integration evidence, not educational approval. The ten-visual coverage paper records explicit overlap-resolution reasons and is labelled as a fixture, not a recommended examination.

## Executed checks

* **30/30 guarded backend tests passed**, including exact directory/ZIP mapping, secure ZIP rejection, real multipart HTTP, workforce JWT/session/permission overrides, actor-scoped receipts, replay/corrected drafts/stale edits, missing/wrong assets, upload expiry, failure/restart recovery, revocation, RLS/grant assertions, release/assignment/media boundaries, immutable projections/snapshots, student-safe serialization, evaluator encodings and saved-answer resume. Existing isolated chapter/book/resource/release/tenant/asset recovery regressions are included. [Log](isolated-tests.log).
* **2/2 SuperAdmin proxy/client tests passed:** permission gates, multipart bytes, token/request/idempotency forwarding, path allowlist and conflict-token preservation. Authorization/client dependencies are explicitly stubbed for the proxy test; client fetch is intercepted. [Log](superadmin-proxy-tests.log).
* **4/4 SuperAdmin UI logic tests passed:** portable hashes, three-way editor merge, retained conflict edits/double-submit/permission-loss handling, and offline retry. [Log](superadmin-ui-tests.log).
* **Browser checks passed at 1440px and 390px:** real React Native Web screen/components with mocked API/auth/file-picker boundaries; bank/editor/import/destination, offline recovery, retained conflict input and permission denial. No page errors or horizontal document overflow. [Measurements](evidence/ui/ui-checks.json), [screenshots](evidence/ui), [log](superadmin-browser.log).
* **Full SuperAdmin TypeScript check passed.** [Log](superadmin-typecheck.log).
* **Scoped SchoolIMS TypeScript check passed**, including new screens/services and their imported application dependencies. [Log](school-typecheck.log).
* **Both Expo web exports passed.** [SuperAdmin log](superadmin-build.log), [SchoolIMS log](school-build.log).
* **38 JavaScript syntax checks passed.** [Results](syntax-checks.json).
* The real migration was applied by disposable PGlite fixtures. Its read-only plan records checksum `a6eb6d1fae0c77a29dc7d9811b9725945444a00629f35b87e63290963d3063bc`. [Plan](migration-plan.json).

The full SchoolIMS TypeScript check **fails** in the pre-existing `src/features/fluency/tests/screen.test.tsx`: missing `react-test-renderer` declarations and four implicit-any callbacks. Those unrelated tests were not modified or hidden. [Exact compiler output](school-full-typecheck.log).

## Actual A4 output

The real shared application renderer consumes frozen snapshots, resolves protected assets at render time and generates the same HTML contract used by authoring preview and school paper download. Local Chrome 157 / Playwright printed four actual PDFs:

* Four-format sample student paper: **2 pages / 2 student images**.
* Matching teacher key: **3 pages / 2 annotated images**.
* All ten visual categories, student: **6 pages / 10 student images**.
* Matching visual key: **10 pages / 10 annotated images**.

All pages measure A4. Automated checks found zero characters outside pages or replacement/square missing-glyph markers. The teacher sample contains the explicit font probe `C₆H₁₂O₆`, `CO₂`, `→`, `±`, `μm`, `α`. PNGs loaded at original resolution. Student output has no teacher-key headings; deeper student JSON/media exclusions are tested separately. [PDF checks and hashes](evidence/pdf-verification.json).

Final contact sheets and full representative Q061/Q094 pages were visually inspected: no clipped content, readable linework/matrix labels, and essential figures retained with their stems. PDF text extraction alone is not treated as visual proof. Portable HTML and original PNGs are under `evidence/student` and `evidence/teacher`; these are local evidence artifacts containing protected teacher material, not public hosting assets.

## Reproduce safely

Run these from **SchoolIMS-Backend**. Do not replace the guarded runner with a broad legacy test command.

```sh
npm run question-bank:validate -- '/Users/bhanureddy/Desktop/Telangana Class 10 Textbooks - English Medium/_work/10_biology_ch01_nutrition'
node scripts/question_bank_migration.mjs --plan
npm run test:question-bank
QUESTION_BANK_PLAYWRIGHT_MODULE='/Users/bhanureddy/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs' \
QUESTION_BANK_CHROME='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
node --experimental-test-module-mocks scripts/question_bank_isolated_demo.mjs --pdf
'/Users/bhanureddy/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/bin/python3' scripts/question_bank_verify_pdfs.py
```

The guarded runner overwrites inherited DB URLs with unreachable loopback values, blocks `.env` loading and removes R2 credentials. Services receive disposable PGlite/local store dependencies. The demo mocks the DB module before loading the existing snapshot service. The two dangerous legacy files now refuse execution unless `SCHOOLIMS_ISOLATED_TEST_DATABASE_URL` explicitly names a loopback test database; their guard also replaces alternate DB/Supabase targets and blocks `.env` loading.

From **SuperAdminBackend**:

```sh
node --test test/questionBankProxy.test.cjs
```

From **SuperAdminFrontend**:

```sh
node --test tests/question-bank.test.cjs
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/expo export -p web --max-workers 2 --output-dir /private/tmp/question-bank-superadmin-web
QUESTION_BANK_PLAYWRIGHT_MODULE='/Users/bhanureddy/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright' \
QUESTION_BANK_CHROME='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
node tests/question-bank-preview.cjs --capture
```

From **SchoolIMS-Frontend**:

```sh
./node_modules/.bin/tsc --noEmit -p tsconfig.question-bank-check.json
./node_modules/.bin/expo export -p web --max-workers 2 --output-dir /private/tmp/question-bank-school-web
```

Sandbox execution required permission to bind loopback for HTTP fixtures/Chrome. No isolated-test permission authorized remote writes.

## Exact remaining rollout work

No native PostgreSQL server or isolated Cloudflare R2 environment was available. PGlite and the temporary disk-backed private HTTP store prove local service/SQL/transport behavior; they do **not** prove native PostgreSQL lock races, deployed RLS roles, pg-boss process recovery, R2 durability or browser PUT/GET CORS. Run those checks against an explicitly authorized disposable staging environment before rollout.

Native release-device performance, native share-sheet cleanup and an authenticated integrated staging browser session remain untested. Browser UI evidence uses mocked API/auth boundaries; workforce HTTP evidence separately uses real JWT/session middleware with fixture SQL. No claim of 60fps or live end-to-end browser authentication is made.

Human academic review, real catalogue destination selection, migration/deployment, actual Nutrition draft import, curriculum publication and school assignment remain separately authorized actions. The feature flag defaults off. The [operating guide](README.md) documents environment names, migration gates/order, required storage checks and rollback/forward-fix behavior. The five remote incident receipts require an operator retention decision; do not silently delete them.
