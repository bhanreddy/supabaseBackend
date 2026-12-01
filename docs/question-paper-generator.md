# Admin Question Paper Generator — reusable banks

In Admin → Question Papers, select a class and subject, then select one or more assigned chapters. A bank paper uses one board and language and includes at least one question from every selected chapter. The blueprint shows eligible counts by question type and marks. Turn on **Include image-based questions** to require at least one question with a student figure. The generator defaults to text-only papers. PaperForge AI uses its own school entitlement and supports a catalogue or custom scope.

Drag the section grip or use its arrow buttons to change the order. For an internal choice, two alternatives share a question number and the student answers one. For external choice, extra questions are printed and the student answers the configured number. The bank format controls question availability. The marks field controls exam scoring and accepts up to two decimal places. Only the answers required by the choice rule count toward the paper total.

## Applied database state — 17 November 2026

Production migration `20261117_paperforge_reusable_banks.sql` is applied to the configured SchoolIMS database. Its registered SHA-256 is `5db604df607936d883b299c5c8ce94437f7bbebb67fd4354a645904a70fe7f78`. Do not edit an applied migration or overwrite its registered checksum.

Bank `bdf510d2-d5d1-5c85-a621-f4f1593c5aa5` contains SCERT Telangana, Class 10, Biological Science, English, Chapter 1 Nutrition (2026–27): 30 MCQ, 25 VSA, 30 SA, 15 LA. There are 10 visual questions and 20 private PNG assets: 10 student figures and 10 annotated teacher figures. Every PNG was uploaded and read back with its exact checksum before the import transaction committed. All 100 persisted question-document checksums were verified afterward.

Active assignments exist for school IDs 1, 12, 13, 14, 15, 16, 17, 18, 19 and 20. This includes the active Default School (1). Schools created later require an explicit assignment; rerunning the operator import with `--all-schools` safely adds current active schools without duplicating an unchanged bank.

Review state is `READY_FOR_REVIEW`, with zero human academic approvals. Generated bank papers carry a draft/review-pending notice. No human approval events were invented. The user chose to deploy separately; no API/frontend deployment or CLI installation was performed.

## Deploy

1. Deploy the updated SchoolIMS backend routes and services, including the runtime dependencies listed below. The database migration has already run. No curriculum/content-authoring migration chain is required for this generator bank.
2. Deploy each school's web app from the updated shared SchoolIMS frontend, preserving its own school ID, API URL and branding. For example, school 12 must retain school ID 12; school 17 must retain school ID 17. The repository's current Wrangler target is school 17, not an all-school deployment configuration. The external school-app drive was not mounted during this work. Native apps need their normal app release/update process.
3. Open Admin → Question Papers → Question bank. Choose Class 10, Biological Science and Nutrition. Generate a draft, review overlapping objectives when prompted, inspect figures, then use **Print / Save PDF** or **Print teacher key**. To test multi-chapter generation in the UI, assign a second bank for the same class, subject, board and language.
4. Verify a second school's account sees the same bank and only that school's saved papers. Confirm student output contains unannotated figures and no answer key; teacher output contains the marking key and annotated figures.

Runtime environment uses the existing `DATABASE_URL`, `NEXMAXX_ENVIRONMENT=production`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` and `R2_PREFIX`. Keep the existing school JWT/auth configuration. Bank generation does not need `PAPERFORGE_ENGINE_URL` or an enabled AI subscription flag. AI operations retain their original engine and per-school feature gates. No credentials belong in frontend builds or this document.

Existing npm dependencies used: `express`, `express-rate-limit`, `zod`, `postgres`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`; the import adapter also uses `sharp`. Frontend printing uses the existing `expo-print`. No new package was installed. The generator's R2 transport uses a bounded IPv4 HTTPS agent because the advertised IPv6 path timed out on this network. TLS and request signing remain enabled.

Runtime shared files required alongside `services/paperforge/*`:

- `services/questionBank/serializers.js` and `services/questionBank/paperRenderer.js`
- `services/curriculum/chapterFrameworkSchema.js` and `services/curriculum/documentSchemaVersions.js`
- `services/content/r2ObjectStore.js` and `config/r2.js`

The operator CLI additionally reuses the existing full `services/questionBank/bundleReader.js` adapter and its authoring-schema dependencies. Keep those local source modules if importing another bank; they do not require their curriculum tables for this import path.

## Algorithm and routes

School identity comes from verified SchoolIMS authentication. A school must have an active bank assignment. Student/parent contexts cannot access keys even when they have a broad academics-view permission.

- `GET /api/v1/paperforge/banks?limit=100&offset=0` returns the school's assigned catalogue with question and image counts by type and mark value. Schools with no assignments receive an empty list.
- `POST /api/v1/paperforge/generate` accepts `blueprint.source="question_bank"`, `blueprint.question_bank.bankIds` (1–20 distinct chapters), `blueprint.include_image_questions` and `Idempotency-Key`. Existing single-bank clients can send `bankId`. The server validates that every bank is assigned to the school and matches class, subject, board and language. Sections may specify a subset of the selected chapters. Multi-chapter settings and source provenance are stored in the existing paper snapshot, so this update requires no new migration.
- Existing `/papers` and `/papers/:id` hold bank papers in the normal school paper history. Saved bank snapshots are frozen; changes require a new paper.
- `GET /papers/:id/print?teacher_key=false|true` returns compact A4 HTML with the tenant's school name, separate student/key outputs and verified PNG bytes embedded from private storage. Web printing waits for the figures and fonts. Use the print dialog's Save PDF action for a PDF.
- `GET /papers/:id/figures/:assetId`: resolves an exact student image from a saved, school-scoped paper.

Selection matches question format and marks exactly, avoids duplicate questions across sections, uses a stable request seed, and prefers requested difficulty/Bloom levels without relabelling source questions. It returns actual distributions. Source overlap constraints require an explicit teacher reason if an independent selection cannot fill the requested blueprint. Insufficient inventory produces an actionable shortage, not fabricated questions. For example, a two-mark VSA request fails when the bank contains only one-mark VSA questions; a ten-mark LA request does not silently reuse a five-mark LA question.

Each bank represents one chapter. Classes and subjects become selectable as their banks are imported and assigned to a school. The existing Nutrition and Progressions banks belong to different subjects, so selecting both requires separate papers.

## Import and checks

From the backend, dry-run without reading `.env` or connecting to a DB:

```sh
node scripts/paperforge_bank_import.mjs /path/to/review-bundle.zip
node scripts/test_paperforge_banks.mjs
```

An operator import requires an explicitly supplied `PAPERFORGE_IMPORT_DATABASE_URL`, existing R2 configuration, `--apply --all-schools --expected-database=postgres --operator=YOUR_OPERATOR_LABEL`, and `--production-authorized` for production. Keep credentials out of shell history. Do not use the incomplete historical 90-record API export; the validated review ZIP supplies all 100 records and the images.

The focused backend suite uses PGlite and isolated object storage. It covers multi-chapter coverage, section scope, text-only output, mixed-source student and teacher printing, catalogue pagination, retry keys, tenant isolation, pending review and legacy single-bank requests. The earlier production import used PostgreSQL and R2 and verified bytes and checksums.

Frontend focused TypeScript checking reports the existing `src/features/app-tour/TourUI.tsx:153` React Native `tabIndex` typing error; the changed generator files add no type errors. Browser/native end-to-end deployment verification and release-device performance remain pending with the user's deployment.

## Recovery

Before deployment, current production API behavior remains unchanged. To stop future bank selection, disable the corresponding `paperforge_school_banks.active` assignments through a privileged, audited operation. Keep bank rows, successful imports, private objects and saved snapshots. Do not delete referenced assets or edit frozen records. Route/source backups and the installed-file manifest are in the chapter workspace's `paperforge_integration` directory. No unrelated project changes were reset or committed.

## Staff templates and shared formats

Teaching staff open **Staff → Paper Templates** to choose their class, subject and syllabus scope. Shared presets contain section counts, exam and source marks, choice rules, duration and the image setting. A saved template keeps the selected preset revision. The preset creator or a school admin can edit or archive the shared preset.

School admins and principals open **Admin → Question Papers → Submitted templates** to generate a paper or return the submission with feedback. Each new version has a distinct question set, and all saved versions remain available to admins for printing. Staff can see the submission status and version count.

### Telangana exam references and historical imports

The Class 10 Telangana catalogue shows the verified written-paper totals and language-track codes from the [March 2027 Directorate of Government Examinations circular, Annexure I](https://bse.cgg.gov.in/sscapi/api/circulars/view/2#page=16). The regular written papers carry 80 marks. Physical Science and Biological Science carry 40 marks each. Telugu and Hindi each have different first- and second-language codes. English is the third language.

The editable **March 2026 SSC Part A** starter uses the section counts, response marks, duration and answer choices observed in the archived papers. Mathematics and Social Studies use 60 marks with four answers from six in the final section. Each science component uses 30 marks with two answers from three in the final section. Telugu, Hindi and English show their observed Part A allocations. Full language layouts still need the linked reading passages, language-track rules and writing choices. The archived copies omit detached Part B and some separate map sheets. See the [2026 board examination schedule and paper codes](https://image-static.collegedunia.com/public/image/Telangana_10_8605b26223e2c9697f24a30941fcae45.pdf).

Historical questions use the existing chapter review bundle. Under `teacher/question_metadata.json`, give each source-backed question an `exam_origins` array. Each entry records `jurisdiction`, `issuing_authority`, `exam_type`, `exam_date`, `session`, `source_id`, `source_sha256`, `pdf_page_1_based` and `question_number`, plus `paper_code` when available. Give every question a `primary_concept` from the chapter's `concept_map.json`. Repeated appearances of a question can use multiple origins. Dry-run reports `historicalOccurrencesByYear`, and the database import verifies that each historical question was indexed under a topic. The checksum identifies the referenced source file and is checked against the retained PDF during source review.

The local reference archive under `Telangana Class 10 Textbooks - English Medium/_work/ssc_past_papers_2024_2026` contains 23 selected scans across 24 subject/year entries. Its `research_manifest.json` records the original URL and SHA-256 for each scan. These Nutrition mappings were checked against printed pages in that archive.

| Source paper | Question | PDF page | Primary concept |
| --- | --- | ---: | --- |
| March 2025 Biological Science, 20E(A) | 1 | 1 | C05 · Carbon dioxide investigation |
| March 2025 Biological Science, 20E(A) | 4 | 2 | C08 · Chloroplast structure and photosynthetic phases |
| March 2026 Biological Science, 20E(A), in the combined Science PDF | 6 | 5 | C14 · Intestinal digestion and enzyme specificity |

Use `summative_assessment` for Classes 6–9 papers obtained from schools or districts. Use the [SCERT assessment guidance](https://scert.telangana.gov.in/PDF/publication/moduls/ENG_HB_VIII_IX.pdf) for those grades. For 2012 through 1 June 2014, record `undivided_andhra_pradesh` as the exam jurisdiction when the original paper supports that attribution. The current chapter mapping still uses the target syllabus. [Telangana state formation date](https://www.telangana.gov.in/about/state-profile/).

### Staging setup

1. Set `DATABASE_URL_DIRECT` to the verified staging database connection and run `node scripts/migrate_release.js --paperforge-templates` from the backend. This installs the bank schema when needed and applies the additive template migration. The runner verifies existing PaperForge migration checksums.
2. Check the Nutrition bank in staging. Its source bundle should produce 18 topic rows and 100 primary question mappings. Verify an assigned teacher sees the bank and a colleague without the class and subject assignment does not.
3. If a bank has ambiguous or different class and subject labels, map its existing active school assignment with the operator CLI. Supply the staging connection through `PAPERFORGE_IMPORT_DATABASE_URL` and replace each example identifier with the school's actual ID.

   ```sh
   node scripts/paperforge_bank_import.mjs --map-bank=BANK_UUID --school=SCHOOL_ID \
     --class=CLASS_UUID --subject=SUBJECT_UUID --apply --expected-database=STAGING_DATABASE --operator=OPERATOR
   ```

4. Test staff submission and admin generation with each role, including an attempted generation from the staff account. Verify that the same request key reopens its saved version and a new version preserves all selected scope.
5. Deploy the backend before exposing the updated web and native screens through the normal release process.
