# Class 1 English · NexMaxx SmartQR

## Using the lesson builder

In SuperAdmin, open **NexMaxx SmartQR** and select the English pool for the correct class and edition. Register the book and chapter under **Access** and grant access to the appropriate school and class. For a new pool with 100 free slots, select the chapter under **Placements** and use **Select 001–100 → Assign learning activities**. Excel-held rows also support **Map Excel rows → Map as multi-activity lessons**. See [the all-subject guide](all-subjects.md) for other classes and subjects. An unbound English page can opt in through **Edit placement → English lesson builder**. Eligible scanner-only assignments can [add activities](flexible-lessons.md) while retaining their access policy.

1. Open a placement, add activities and choose a layout. Drag on web or use the arrows. Hidden activities remain editable. **Open first** puts the chosen activity first and starts it automatically after child confirmation. **Steps** enforces prerequisites on the server. A single visible activity opens directly.
2. Set the print caption, scan cue and treatment. The symbol always retains four clear modules. A standalone code is 29 mm square. Compact and monochrome cards are 73 × 33 mm and illustrated cards are 150 × 38 mm. Inspect any shortened labels before approving a page. Changing digital content does not update words already printed.
3. Use a change ticket such as ENG-001. Save a draft. A saved template can create up to 100 drafts in the same book. Bulk changes reject stale revisions, duplicates, cross-book pages and existing drafts together. An excerpt tied to one placement requires a matching source for each target.
4. Enter the assigned reviewer's SchoolIMS user and school IDs. **Request review QR** generates a single-use code valid for three minutes. Staff open **Scan Book** on the intended phone, check every visible activity in the actual player and tap **Approve this version**. The web layout is an outline. Staff review has its own temporary checklist and writes no student history.
5. Choose **Check review status**, then **Publish reviewed draft**. Publication checks the same revision and active reviewer. A failed edit leaves the last published pointer intact. **Disable lesson** ends access. To roll back or re-enable, restore a prior version as a draft, review it and publish again.
6. **Print → Export plain** includes the workbook, mapping, contact sheet, individual SVG and PNG symbols, and selected artwork. Proof packs include all four treatments. The Excel sheet tracks editorial work. Authoring and publication happen in SuperAdmin. A pending placement returns a preparation message on scan and stays out of the library.

## Test inventory

The attached archive belongs to an isolated proof registry. Its fixture uses a synthetic parent, pupil, reviewer, school and book. Page numbers are blank pending the coordinator's map. The archive contains no production inventory. Keep the database fixture separate from print assets.

| Codes | Test configuration |
| --- | --- |
| 001 | Video-only first, then video and Read with Nexy using the same scanned symbol |
| 002 | Direct reading of “I see a red ball.” |
| 003 | Reading and video choices in a grid |
| 004 | Picture, pronunciation and multiple choice |
| 005 | Guided story, reading and quiz |
| 006 | Text, vocabulary and practice with a hidden quiz |
| 007–098 | Assigned to this book, with no lesson configured |
| 099–100 | Word-practice template drafts awaiting review |

The video is an external player test link. Replace it with a rights-cleared English lesson for classroom use. Use MP4 or HLS for both platforms. DASH is Android-only. The sample pronunciation uses an installed offline English voice on compatible Android phones and partner practice when unavailable. A reviewed HTTPS recording works across platforms. Use stable public image and audio files without credentials or query strings. The app loads these assets directly from the configured host.

## Implementation and release

Apply the registered migrations to the intended development environment before running the updated service. The lesson migration follows the standalone Nexy migration. The fluency feature and its retention worker also require the fluency schema. Roll out backend support before sending the new capability from mobile. The existing gateway forwards the authoring requests. No new public URL opens a code.

- The 2.0 manifest describes the scanner payload. The companion destinations file records the per-placement policy. Only a learning activity placement can acquire **schoolims_scan_and_library**. The database allows a single reviewed upgrade from a standalone assignment to a lesson. Legacy video and reading placements remain scanner-only.
- Both Scan Book and E-Content use the existing LMS and identity checks, device evidence and single-use challenges. POST **/media/smartqr/lesson** supports list, open, select, complete and staff approval. The active child, guardian or student, school, class, book, version and installation are checked again when selecting or completing an activity. Access requires SMARTQR_PLAYBACK and lessons containing reading require the student's fluency feature.
- The server returns the menu first, then the selected content. It withholds quiz solutions until a correct response. The lesson expires after 15 minutes. The server records video completion only after a valid end event with at least 95% watched. Non-video progress requires an explicit completion. The progress key includes school, student, placement, version and element. A new publication starts fresh progress.
- A disconnected reader can finish a local attempt and optionally save a receipt to private history. Saved attempts retry within seven days. The app stores no recordings or transcripts. Progress expires after 90 days. Other activities need connectivity to start and save. Automatic speech judgement remains disabled.
- Free-form reading samples are restricted to proof. Import approved source text, phrase turns, revision, edition, placement and any licensed cues using the [Nexy source workflow](../nexy/README.md). Editing a bound reading clears its binding. Publication and selection verify the reviewed source. The sample contains no official King 6.1 artwork or approved book pagination.
- Production issuance and coordinator-approved book proofs remain separate. Obtain the approved book values and map before layout. Independently decode the final PDF and scan the paper on physical Android and iPhone devices. Verify sign-in, child switching, playback, reading, retry and progress on both. Record the Android, iOS and final PDF evidence in the existing signed approval workflow. Never promote test payloads.

## Reproduce the verification

From SchoolIMS-Backend with the sibling mobile dependencies installed, use Node 24, PostgreSQL tools, bash and unzip. The disposable runner creates a socket-only database and removes it after the tests. Use only a trusted synthetic dump generated by this runner. It contains no real accounts and is unsuitable for an application database.

```sh
node --experimental-test-module-mocks --test tests/fluency.test.js tests/mediaQr*.test.js
env NEXY_MOBILE_PROOF=1 bash scripts/nexmaxx/test-smartqr-postgres.sh
env NEXY_MOBILE_PROOF=1 NEXMAXX_ENGLISH_REPLAY="/absolute/path/to/Class1-English" bash scripts/nexmaxx/test-smartqr-postgres.sh
```

The replay reads Class1-English-TEST.zip and proof-registry.dump, verifies the release and workbook, decodes the delivered PNGs, submits all 100 to the scanner service and compares every published menu to the library. NEXMAXX_ENGLISH_EXPORT pointed at a fresh output directory creates a separate proof set with different values. The app tests use simulated camera callbacks and integrity evidence. They do not establish native attestation, real media availability or physical print quality.
