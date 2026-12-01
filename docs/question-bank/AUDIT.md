# Question bank implementation audit — 16 November 2026

Local source findings, not deployed-state claims. Baseline worktree status is in `baseline-status.json`; pre-existing work is retained.

* Schema owner: SchoolIMS-Backend `migrations/`. SuperAdmin uses SCHOOL_DATABASE_URL for school tables, and delegates curriculum writes through curriculumAuthoringClient to `/curriculum/authoring`. No second database or SuperAdmin migration.
* Auth: platform JWT issuer/audience, ACTIVE internal user, token version, live workforce session and permission overrides in platformAuthorAuth. School requireAuth + curriculumTenantGuard derive the tenant. Platform NULL scope is not school permission. Extend the existing curriculum capability map.
* Canonical storage: curriculum_questions/question_revisions, immutable triggers; assets/uploads/asset_revisions with quarantine, byte hashes, Sharp dimensions and R2 immutable writes. Reuse PNG upload confirmation. SVG remains controlled provenance only.
* Existing QuestionSchema takes string options and one zero-based MCQ answer or option text. Bundle takes labelled options and ID arrays. Add named `telangana-review-bundle/v1` conversion; preserve source objects, rubrics, subtype, alternatives, constraints and provenance. Q002 C maps to 2; Q031 remains subjective VSA.
* Learning-content library has different kinds and replaces topic children. It is not an identity-preserving question bank and will not own these records.
* Assessment runtime: question_bank_items -> assessment_question_snapshots; current snapshot field copying loses attachments. Add reproducible immutable canonical projections, typed revision asset pins and explicit student serializers. Existing assignedArtifact question/media reads also need protection from teacher data.
* Release collector currently discovers only chapter/book pins. Include question companion assets in exact release pins; retain approval and assignment gates. Chapter bank is not a fake assessment.
* Jobs: reuse pg-boss registration and PostgreSQL lease/checkpoint conventions, with bounded workers. ZIP is data, never executable. Use a strict bounded ZIP reader and isolated allowlisted directory reader for the local CLI.
* API envelopes: platform `{success,data}` / `{success:false,code,error,details,current}`; School curriculum envelope remains intact. SuperAdmin proxy forwards workforce authorization and idempotency keys, not SQL writes.
* UI: existing Expo Router, superAdminClient, ThemeContext, Button/Input/MotionPressable. Extend current calm clay surfaces, no new theme/framework. Bounded lists, lazy signed image detail, explicit conflict recovery and resumable jobs.

## Concrete implementation plan

1. Add chapter/external-code identity ledger, immutable question-to-asset pins, import jobs/asset checkpoints, review events and frozen runtime provenance in one ordered SchoolIMS migration. New tables are platform private with RLS and revoked public access.
2. Add authoring `/question-bank` routes: destinations, bank list/detail/save/history/review, ZIP/JSON dry-run job creation, commit/retry/cancel/status/report, paper preview, and protected asset downloads. Scope receipts to actor, chapter and package hash. SuperAdmin proxies the same boundary.
3. Import all draft/questions.json records. Stage/confirm PNGs with existing verified upload service, checkpoint each immutable identity, then commit draft revisions and typed asset links. Unchanged retries reuse IDs/revisions; changed revisions require explicit diff acceptance and optimistic bases.
4. Connect release/assignment to deterministic school projections; snapshots freeze canonical revision and asset references. Shared A4 HTML renderer uses student-safe payloads and separately authorized teacher keys, with authorized URLs resolved at render time.
5. Isolated adapter, ZIP security, worker/recovery, HTTP auth, snapshot/evaluator and rendering tests; frontend typecheck/build and focused regressions. Record actual PostgreSQL/object-store/browser availability and all unperformed checks without claiming mocks prove deployed behavior.

Production migrations, storage, imports, academic approval and deployment remain separately authorized operations. Existing environment files are not write authorization.
