# Question bank operations and API contract

Implemented locally on 16 November 2026. Read `AUDIT.md`, `VERIFICATION.md` and `ISOLATION_INCIDENT.md` before rollout. No feature migration or Nutrition bundle import has been applied to a remote database. A separate legacy-test isolation incident occurred and is documented explicitly.

## Ownership and scope

SchoolIMS-Backend owns the shared schema and the canonical `curriculum_questions` / `curriculum_question_revisions` rows. SuperAdmin forwards its workforce token through `curriculumAuthoringClient`; it does not write a second question database. `question_bank_items` contains immutable, reproducible school projections, with canonical ID/revision/checksum. A projection is accessible only through an active school assignment containing that exact released revision. A master draft is never implicitly school 1 content.

The additive migration is `migrations/20261116_question_bank_bundle.sql`. It requires the existing curriculum authoring migration chain and assessment migration `20260925_v460_assessment_pipeline_core.sql`. The dedicated runner uses the existing checksum-verified `schema_migrations` history. It audits duplicate legacy `(school_id,code)` scopes but imposes no new uniqueness on those legacy codes. New identity-ledger uniqueness is `(chapter_id,source_namespace,language,external_code)`.

New tables hold chapter identity mappings, immutable question/asset relationships, append-only academic review events, import jobs, immutable successful record receipts, and asset checkpoints/leases. Images retain the established R2 quarantine/confirmed-revision path. Audience is immutable; teacher assets cannot be linked as student figures, including at the database boundary. Source SVGs stay inside the controlled immutable import ZIP and its hash provenance; only verified PNGs are uploaded for serving.

## Validate without connecting to any database

From SchoolIMS-Backend:

```sh
npm run question-bank:validate -- '/path/to/10_biology_ch01_nutrition'
npm run question-bank:validate -- '/path/to/NEXMAXX_Class10_Biology_Chapter1_Nutrition_Review_Bundle.zip'
npm run question-bank:migration-plan
npm run test:question-bank
```

The validation CLI never loads `.env`, imports the DB client or follows manifest paths/URLs. Required JSON companions and allowlisted student/teacher SVG/PNG representations are read as data. Source PDF bytes, extracted text and source-page PNGs are not required. Directory reading is a trusted local-operator CLI mode; HTTP accepts uploads, never arbitrary server paths.

The ZIP reader rejects traversal, absolute/drive/UNC paths, symlinks, executable modes/files, duplicate normalized/case-folded names, encryption, ZIP64/multi-disk formats, overlapping headers, invalid CRC/lengths and expansion limits. Limits: 60 MB upload, 120 MB expanded, 1,200 entries, 25 MB per representation, bounded compression ratio. It never extracts or executes bundled tools.

## Adapter and preservation rules

`telangana-review-bundle/v1` reads all 100 `draft/questions.json` records, not the incomplete 90-record export. It validates the companion metadata, manifests, student alternatives, source references, rubrics and selection policies. Each asset role is one logical asset; its SVG and PNG are representations of it. The prepared PNGs are 2x the SVG canvas resolution. Both hashes are checked and full PNG decoding verifies dimensions and aspect ratio; actual PNG dimensions are stored.

* Q002 option C maps to zero-based canonical answer **2**, and projects back to runtime key `['C']`, preserving original option IDs.
* Q031 stays `short_answer` with VSA subtype, accepted equivalents and teacher marking. Subjective answers are never literal-string auto-graded.
* MCQ/VSA/SA/LA, marks, rubric totals, partial credit, equivalents, Bloom, difficulty, concepts, source/page mappings, source issues, diagram specifications and self-review provenance are retained. Full source companions remain in the private immutable package. Successful record receipts bind canonical revision to the exact job/package hash without revising every question merely because an unrelated record changed.
* Both primary-objective groups and additional incompatible sets require teacher resolution when co-selected. A pool is not an unchecked examination.

The optional JSON upload contract is `{ "adapter": "telangana-review-bundle/v1", "files": { "draft/questions.json": [...], "teacher/question_metadata.json": {...}, ... } }`. Values are structured JSON companions. It contains no base64 image bytes. Questions with missing PNG/SVG dependencies are blocked individually; use the review ZIP for the complete visual import. A bare 90-record API array is rejected rather than presented as a complete bank.

Destination must identify a real chapter/version/language. Board, grade, biological subject, chapter title, English language and 2026-27 edition are validated against the real curriculum context. Ambiguous catalogue matches are displayed for explicit selection. Local concepts are namespaced metadata, not invented curriculum FKs. Bibliographic rights statements/checksums are preserved as supplied; importing a prepared bundle grants no textbook reproduction rights.

## Authoring HTTP contract

SchoolIMS base: `/api/v1/curriculum/authoring/question-bank`. SuperAdmin base: `/api/super-admin/question-bank`. Responses retain `{success,data}` and `{success:false,code,error,details,current}`. Sensitive responses are `private, no-store`.

* `GET /destinations`, `/questions`, `/questions/:id?revision=N`, `/assets`, `/assets/:id/usage`.
* `PUT /questions/:id`: `{document,base:{revision,checksum}}`, stable `Idempotency-Key`. Stale bases return 409 with the current token. Save creates a revision and does not approve it. Typed links pin asset ID/revision/checksum, audience, placement/order, accessible text, print dimensions and logical student/teacher pairing. Above/below-stem and option placements are supported; unsupported structured subparts fail explicitly.
* `POST /imports/preview`: multipart `bundle` plus JSON `destination` containing `chapterId`, `versionId`, `language`; stable `Idempotency-Key`. Returns a durable PREVIEW job, distribution/counts, row/field errors, existing mappings, optimistic bases and explicit diffs. No questions are committed by preview.
* `POST /imports/:id/commit`, `/retry`, `/cancel`: JSON `{acceptUpdates:boolean}` and stable key. Commit returns promptly; the worker performs the import. Same key/different payload conflicts. Job IDs and reports are actor-scoped.
* `GET /imports`, `/imports/:id`, `/imports/:id/report`: status/checkpoints and downloadable report. The report is private and contains teacher authoring provenance.
* `POST /questions/:id/reviewed`, `/approved`, `/changes_requested`: `{revision,base,reason,contentChecked,assetsChecked}` and stable key. Approval requires prior review, complete checks and an approver other than the revision author. Import self-review flags do not create academic approval events.
* `POST /assets/uploads`, `/assets/uploads/:id/confirm`: existing verified upload contract, with optional immutable `audience`. `GET /questions/:id/assets/:assetId/:revision/download?questionRevision=N` authorizes the exact saved link and resolves a short-lived URL.
* `POST /paper-preview`: title, `questions:[{id,revision}]`, `teacherKey`, and optional explicit `{groupId,reason}` resolutions. Student output uses an allowlist; teacher output is workforce-protected. Draft previews are labelled. Image URLs are resolved at render time.

Permissions reuse workforce roles, active sessions, JWT issuer/audience/token version and overrides: `curriculum.questions.read`, `.author`, `.import`, `.review`, `.approve`; existing `curriculum.publish` and `curriculum.deploy` retain release/publication and school-assignment authority. Generic question endpoints also enforce the narrow question permissions. A target school is not accepted as authorization.

## Jobs and recovery

Enable `NEXMAXX_QUESTION_BANK_ENABLED=true` only after migration. Existing pg-boss startup registers a once-per-minute import drain and five-minute cleanup. No Redis or extra storage service is introduced. Each job has a two-minute renewable lease; expired RUNNING jobs are reclaimed. Claiming uses PostgreSQL `FOR UPDATE SKIP LOCKED`. Logical asset mappings have separate leases and transaction-scoped locks. Storage I/O occurs outside DB locks.

Each confirmed PNG, canonical question revision and successful import record has a checkpoint. A crash after asset confirmation or question commit is reconciled on retry. Identical content reuses identity/revision. Corrected drafts require diff acceptance and optimistic bases; author/reviewer edits since import are blocked rather than overwritten. Existing identities in released chapters can receive new **draft** corrections; released manifests/papers remain pinned. New identities belong in a draft edition.

Cancellation prevents later record commits; already committed drafts remain recoverable. PARTIAL/FAILED jobs expose precise reasons and support explicit retry. Transient storage failures do not falsely mark a question eligible. The worker rechecks actor status, token generation and import permission, including after work resumes. Cleanup deletes expired quarantine objects and uncommitted immutable objects only after a grace period and proof that no asset revision references them. Confirmed/shared/frozen assets are retained. Original private import ZIPs are retained for provenance/recovery; no network calls fetch textbook sources.

## School selection, delivery and printing

Teacher routes under `/api/v1/question-bank`: `GET /assigned/destinations`, `GET /assigned`, `GET /assessments`, `POST /selection/preview`, `POST /assigned/resolve`. Scope comes from school authentication. Only exact published/assigned revisions are selectable. `/learning/question-bank` is linked from school staff/admin navigation and publishes a selected paper into an existing school-owned draft assessment.

Assessment publication freezes canonical provenance, options/key/rubric, accepted alternatives, source references, constraints and exact asset links. It rejects unavailable selections and enforces co-selection decisions. Published snapshots and canonical projections are immutable. Student attempt identity is resolved from the authenticated person/student link; save operations verify attempt and snapshot ownership atomically.

`GET /api/v1/curriculum/assessments/:id/snapshots` uses explicit student/teacher serializers. Student access requires an available assigned assessment; student payloads omit keys, solutions, rubrics, distractor explanations, teacher media/captions and private metadata. Figure access at `/assessments/:id/figures/:assetId/:revision/download` repeats the scope/link check. Generic assigned question/chapter/media readers also protect teacher data.

`GET /api/v1/curriculum/assessments/:id/paper?teacher_key=true|false` is teacher-authorized and uses the same A4 HTML renderer as preview. The school assessment screen provides download/print actions, student figures, MCQ selection and subjective responses. Teacher keys use the annotated member of a typed pair; student papers use the student member. Dimensions/aspect ratio and source PNG resolution are preserved. Unicode/plain-text formula rendering is checked in Chrome. This is not an adapter for arbitrary PaperForge schemas or arbitrary LaTeX.

## Isolated evidence and rollout

`scripts/question_bank_isolated_demo.mjs --pdf` reproduces the complete import/replay, then exercises real authoring/publication/assignment/projection/snapshot/rendering services with **synthetic review actors in the disposable test DB**. Set `QUESTION_BANK_PLAYWRIGHT_MODULE` and `QUESTION_BANK_CHROME` to installed local tools, or omit `--pdf` for service evidence only. `QUESTION_BANK_ACCEPTANCE_BUNDLE` and `QUESTION_BANK_EVIDENCE_DIR` override input/output. The evidence output directories named student/teacher/pdf/qa are generated outputs and replaced on rerun. No environment file authorizes a remote write.

Rollout order, after separate authorization:

1. Review migration SQL, catalogue ownership, dependency versions, existing duplicate audit and backups. Resolve the five test receipts described in the incident report according to the operator's audit-retention policy; do not silently delete them.
2. Configure a disposable native PostgreSQL and isolated R2 staging bucket. Run native concurrency/RLS, pg-boss restart/lease, real S3 byte persistence and browser PUT/GET CORS checks. These remain unperformed locally because the native PostgreSQL server and staging credentials were not available/authorized.
3. Run `node scripts/question_bank_migration.mjs --plan`. For an authorized staging migration, explicitly set `QUESTION_BANK_MIGRATION_DATABASE_URL`, `NEXMAXX_ENVIRONMENT=staging`, then run `node scripts/question_bank_migration.mjs --apply --expected-database=<reviewed-name>`. The runner does not load `.env`. Production additionally requires its separately authorized `--production-authorized` flag. Historical prerequisite checksum discrepancies must be reconciled against deployment evidence, not auto-adopted.
4. Deploy SchoolIMS backend first, then SuperAdmin proxy/backend and both Expo frontends; enable the feature flag after storage, auth and job checks. Required existing environment names: `DATABASE_URL`, `DATABASE_URL_DIRECT`, `SCHOOL_DATABASE_URL`, `SCHOOL_CURRICULUM_API_URL`, `SUPERADMIN_JWT_SECRET`, `NEXMAXX_ENVIRONMENT`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_PREFIX`. No values/secrets belong in client code.
5. Dry-run the exact ZIP against the selected real destination. Commit drafts only when separately authorized. Human academic review, curriculum release publication and privileged school assignment are separate operations. Validate Q061/V01 and Q094/V09, then all ten visual categories in real school output before wider use.

Rollback stops new imports by disabling the flag and hiding the new entry point. Retain migrations, canonical revisions, import receipts and object bytes. **Do not roll the backend back to the old shallow student serializer after new snapshots exist**: it would expose newly frozen private fields. Keep the protection/snapshot readers and forward-fix the worker/UI. Never delete referenced asset revisions or mutate released snapshots to undo a draft import.
