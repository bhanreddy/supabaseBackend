# NexMaxx SmartQR · Keep the printed code

**Use the 2027–28 production export.** A verified production QR can keep the same printed value as its lesson changes. The first assignment fixes its book and chapter. Check the page mapping before making that assignment.

## Registry check on 23 December 2026

| Inventory | Verified | Decision |
| --- | --- | --- |
| Production-2027-28 · `SIMS1P-` | 8,000 unique values across 80 workbooks. All matched the CSV, JSON and production registry by value, pool, class, subject and slot. | Keep each matching symbol. All 8,000 were reserved, with zero assigned, published or cleared for print in the registry. |
| All-Subjects-v1 · `SIMS1T-` | 8,000 proof values. Zero overlap with production. The 100 Class 1 English test values belong to this set. | Keep for testing. Replace any test symbol found in print artwork with the intended production value. |

Both sets cover Nursery, LKG, UKG and Classes 1–5. Each level has 10 subjects with 100 slots each. The production ZIP matched its recorded SHA-256. The database check was read-only. These results cover the exported files and registry. Final textbook PDFs, printed copies and signed phones need separate checks.

## Scan and edit on a phone

1. In the SuperAdmin dashboard, select **Scan & edit a book QR**. Point the rear camera at one printed symbol. If the camera is unavailable, use **Enter QR value instead**. On the web, camera access requires HTTPS or localhost. Images are decoded on the device.
2. Check the environment, edition, class, subject and slot in the sheet. An assigned code opens the matching editor. For an unused code, choose or register the chapter, select **Assign this QR**, then **Confirm assignment**. This binds just that slot. The first scan alone does nothing to the registry.
3. Edit an activity or choose **Add activity**. Use **Layout** for presentation changes. For example, change the story text and add a quiz, or replace the video and select the opening activity. **Page details** changes the catalogue record. Edit the **Lesson heading** to change the title learners see.
4. **Save lesson draft** keeps the current publication available. For a standard learning activity, a Founder or SuperAdmin with author, review and publish access can select **Preview & publish**, review the visible activities, then **Save & publish**. This explicit action publishes directly, including a first publication. It creates an audited version and replaces any pending draft. The editor reads back the version before reporting success.
5. In SchoolIMS, use **Scan Book** again with an eligible account. Reopen an older session to pick up the new version. Existing class access, enrollment and device checks still apply. If the editor flags missing book access, use **NexMaxx SmartQR → Access** to grant the intended school and class. A classroom scan never grants access.

A scan opens a pending draft when one exists. Check the draft and published version numbers before saving. Concurrent edits are rejected. Copy any unsaved work you need, scan again and reconcile it with the latest version. Use **Scan another** for the next book. The editor asks before discarding changes.

The quick publish action is unavailable during a standalone video or reading conversion, for disabled placements and when playback is off. Use the existing review process for those changes. Restore an earlier version as a draft through **Version history**. Confirm the restored content before publishing it.

## Check a page in the registry and use staff review

1. Decode the QR as plain text. Compare all 39 characters with column B of the intended production workbook and the recorded class, subject and slot. A prefix alone cannot confirm the correct page. Never edit a prefix. A staging code starts with `SIMS1S-`.
2. After deployment, open **SuperAdmin → Management → NexMaxx SmartQR → Placements → Find printed QR**. Paste the exact value. The lookup only searches the current environment. It selects the matching pool and slot without making an assignment.
3. For a reserved slot, register the book, chapter and eligible classes under **Access**. Confirm the chapter and use **Assign learning activities**. For nonconsecutive slots, use **Map Excel rows → Map as multi-activity lessons**. Save the page and topic. For an assigned slot, use **Edit placement**.
4. For an eligible standalone linked video or Nexy reading, choose **Add activities to this QR**. The editor starts with the saved draft when one exists, otherwise the published material. Use **Cancel expansion** with a change ticket to reinstate the previous standalone draft before publishing.
5. Save a draft with a change ticket. Request a review QR for the designated reviewer. In SchoolIMS, the reviewer scans it, completes all visible activities and approves that revision. **Publish reviewed draft** changes what the original QR opens. During review, students keep the current published version.
6. Scan the actual page using an entitled account. Confirm the intended lesson and access. Reconcile every symbol in the final PDF against the approved map and test printed samples on signed Android and iOS builds before print sign-off.

## What editors control

The builder supports up to 24 elements per lesson across 12 types. Choose 3D explanation, matching, ordering, Nexy reading, video, audio, picture, text, story, vocabulary, quiz or practice. Set visibility, order, first activity and layout. A single visible activity opens directly. Use steps for a required sequence. Optional hints can explain individual wrong quiz choices in up to 300 characters.

| Same printed page | First publication | Later update |
| --- | --- | --- |
| Class 3 Maths | Video on fractions | Rotate a fraction model, then answer a quiz with a hint for confusing the numerator and denominator. |
| Class 1 English | Read a line with Nexy | Listen to the line, read it and match words to meanings. |

New library lessons are available through Scan Book and E-Content. Expanding a scanner-only placement preserves its original audience and keeps it out of E-Content and shared templates. Publication makes the upgrade one-way. To return to one activity, publish a single visible element. Older lesson versions can be restored as drafts and reviewed again. Private DRM, retired URL codes and placements without a fixed slot have no automatic conversion.

## Release and future changes

The local backend environment did not provide the expected SmartQR settings. Confirm the deployed environment separately. For production, verify `SMARTQR_ENV=production`, the intended mobile build, device verification and playback readiness. Binding reserved slots also requires `SMARTQR_ISSUANCE=enabled`, `SMARTQR_PLAYBACK=enabled` and a configured delivery provider. Leave the existing media keys in place. Lookup works without issuance.

Test on a restored copy first. Apply [the expansion migration](../../migrations/20261228_smartqr_expand.sql) after the registered subject migration, then deploy the SchoolIMS API and SuperAdmin client. Confirm the student app supports lessons before publishing any conversion. Ship the SchoolIMS client update to display choice-specific hints. Older lesson-capable clients retain their generic retry message. This audit did not deploy changes or modify production records.

The symbol identifies a fixed slot. SchoolIMS loads the published lesson for that slot and fetches individual activities on demand. The API sends a quiz hint only after a matching wrong answer. It keeps the answer key on the server. A new activity type requires schema validation, editor controls and a compatible app renderer. Test older clients and arrange the app rollout before publishing that type. Keep the slot and printed value unchanged.

### Scan editor rollout

Deploy the SchoolIMS API with the SmartQR 2.7 operations before the new SuperAdmin build. The existing media gateway forwards both operations. The camera requires a new native SuperAdmin build on iOS and Android. No SchoolIMS update is required for an existing lesson-capable scanner to fetch new versions. The scan editor adds no database migration beyond the one listed above.

The dashboard passes only a scan-mode flag to the route. The editor sends the printed value in a private `POST /pools/lookup` request with `editor: true`. The response contains only the selected page and its editing data. `POST /pools/{pool}/lessonSavePublish` validates publisher permissions, placement, revision, media and lesson schema. The version, publication pointer, audit event and retry receipt are written in one transaction. Neither operation reissues the symbol.

## Local verification

All 22 PostgreSQL checks passed with the optional proof replays. Upgrading a disposable copy preserved 8,000 proof values. The scanner tests decoded 100 English PNGs and checked the supplied workbook. The mobile tests exercised Maths, EVS and English using simulated device evidence. Both standalone conversion tests kept the same symbol and original audience through review and publication. No production content was published.
