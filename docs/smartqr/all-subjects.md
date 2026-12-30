# NexMaxx SmartQR · Primary textbook guide

**Edition v1 is a development proof. Keep its values out of printed textbooks.** This saved test registry contains 8,000 distinct values across Nursery, LKG, UKG and Classes 1–5. Each of the 10 subjects has 100 values per class and 800 in total. New subjects from the primary curriculum catalogue appear on the next edition preview. Review the proposed additions before reserving them.

## What the textbook agent needs

Use `Textbook-agent/values.json` or `Textbook-agent/values.csv` from the approved export. Keep the registry dump private. The spreadsheet equivalent is column B of each subject workbook. These three files describe the same inventory. Keep the JSON as the reference when a spreadsheet strips leading zeroes.

1. Find the exact environment, edition, `class_code`, `subject_code` and three-digit `slot`. For example, `1 / math / 001` and `2 / math / 001` have separate values. So do `1 / eng / 001` and `1 / evs / 001`. Nursery uses `NURSERY`.
2. Copy only the 39 ASCII characters in `payload`. Generate a square static QR as plain text with error correction H and at least four white modules on every edge. Preserve case. Never add a link, prefix, space, line break, page number or activity type.
3. Record book ID, chapter ID, printed page, topic and slot for the coordinator. A reserved row still needs an assignment. An assigned row belongs to its recorded placement. Never reuse a blocked row. An assignment alone does not publish content.
4. Decode every symbol from the final PDF and compare the exact bytes to the designated row. Reject missing, duplicate or swapped values. Keep illustration and captions outside the clear margin. Check the final paper with both SchoolIMS mobile apps before sign-off.

The separate `SmartQR-Explorer.html` in this delivery works offline. It looks up the fixed values and shows an independent demonstration of the Maths models. Its example buttons and selectors do not edit a lesson.

## SuperAdmin workflow

1. Open **NexMaxx SmartQR → All classes & subjects**. Enter the edition and select **Preview edition**. Check the environment and totals. Reserve missing codes once. In the delivered registry the next preview needs zero additions. **Download Excel ZIP** returns 80 workbooks and the textbook-agent folder. Downloading protects rows 001–100 from automatic claims.
2. Select the class, subject and edition. Under **Access**, register the book and chapters, then grant the book to the correct school and class. A single class and subject share one sequence across all their chapters in this edition.
3. Under **Placements → Assign fixed QR values**, choose a registered chapter and a free number or range, then **Assign learning activities**. For example, assign 010–018 to Addition and 019–023 to Shapes. Use **Select 001–100** only if the entire range belongs to one chapter. A collision rejects the entire range. For nonconsecutive slots use **Map Excel rows** with **Map as multi-activity lessons** selected. Existing assignments open directly for editing.
4. Open **Edit placement → lesson builder** for the selected subject. Choose an editable example or add individual elements. Set the title, instructions, page details, icons, colours, type, first activity and layout. Add video inside the builder to give it library access. **Upload Excel** with video links creates scanner-only video drafts. Use [Add activities to this QR](flexible-lessons.md) to expand an eligible video or reading. It stays scanner-only.
5. Combine up to 24 elements. Use cards or a grid for choice, a page for emphasis or steps for enforced order. A single visible activity opens directly. Hide, duplicate, drag or move elements with arrows. Apply a saved template to up to 100 eligible placements in the same book. Existing drafts and stale revisions block the batch.
6. Save the draft with a change ticket. The web outline shows layout. Request a review QR and have the assigned reviewer check the actual lesson using **Scan Book**, complete each activity and select **Approve this version**. Check review status, then **Publish reviewed draft**. Saving a draft leaves the published version available. Disable to stop access. Restore a previous version as a draft and review it again before publishing.
7. For a new library lesson, sign in as an entitled student or linked parent. Use **Scan Book** and **LMS → E-Content → subject** for the same child. Check that the two routes agree on the published activities and completed steps. Opening a menu earns no credit. Progress belongs to a school, child, placement, version and activity. A new publication starts its own progress.

## Subject ideas

The builder supplies 32 editable starting activities across these ten subjects. Each subject also supports text, stories, vocabulary, pictures, audio, video, questions, practice, matching, ordering and 3D models. Choose examples appropriate to the actual book and class.

| Subject and code | Editable starting activities | Another lesson to assemble |
| --- | --- | --- |
| Maths · math | Add 3 + 2 with blocks, turn a cube, count equal groups, shade 3/4, stack layers | Rotate a cuboid, then answer a question about faces |
| English · eng | Build a sentence, find rhymes, choose a verb | Read a reviewed story with Nexy, then check its meaning |
| Environmental Studies · evs | Match animal homes, order plant growth, name water uses | Pair a garden photo with a spoken observation prompt |
| Science · sci | Order changes in water, match senses, rotate a sphere | Watch a melting demonstration and predict the next change |
| Social Studies · soc | Match community helpers, order places by size, draw a map | Read a local map and choose the correct landmark |
| Computer Science · comp | Order saving steps, match devices to jobs, continue a pattern | Show a drawing tool and put its actions in order |
| Telugu · tel | Match words to meanings, build a sentence, count to three | Listen to a Telugu recording and match words to meanings |
| Hindi · hin | Match words to meanings, order a sentence, count aloud | Hear a Hindi rhyme and identify the repeating word |
| Visual & Performing Arts · art | Mix paint colours, rotate and draw a pyramid, order a leaf print | Listen to a beat and practise a pattern |
| Physical & Health Education · pe | Match sports equipment, sequence a relay, clap a rhythm | Watch a teacher demonstration and recall two rules |

For **Nursery–UKG**, start with a spoken picture prompt or two large choices. For **Classes 1–2**, try counting blocks or matching three animals to homes. For **Classes 3–5**, use a fraction challenge or volume followed by a quiz. These are editorial suggestions. The class setting does not automatically rewrite the material.

### Maths controls

The app generates geometry from the teacher’s settings. Addition, equal groups, fractions, volume and solid shapes have three steps and can be turned by touch or button. Available solids are cube, cuboid, square pyramid, cone, cylinder and sphere. Choose a colour and relevant dimensions. The first two numbers range from 1 to 8. Layers range from 1 to 5 with at most 80 cubes in total. A fraction needs at least two equal parts and cannot exceed one whole. Edit the instructions if you change the numbers. The app calculates the result and step captions.

Nexy Read Aloud uses reviewed English sources. For Hindi and Telugu use editable text and licensed recordings. Automatic speech scoring remains off. External media needs rights clearance and a working HTTPS source.

## What is in the test registry

The first 100 Class 1 English values were retained exactly. English 001–006 are published examples, 007–098 are assigned without content and 099–100 have drafts. Class 1 slot 001 in each of the other nine subjects is a published example. Maths opens 3 + 2. Environmental Studies offers animal homes, plant growth and water use. The remaining 7,891 rows are unassigned. In total 109 rows have placements and 15 have published examples.

**Production requires a separate approved inventory.** Use the production allocator, record coordinator approval, reconcile the final PDF, test on physical Android and iPhone devices and keep the approval evidence with the edition. Test identifiers cannot be promoted by changing their prefix. Once approved, keep those production values fixed while publishing digital updates.

## Technical verification

Apply the registered database migrations in order, including `20261226_smartqr_lessons.sql`, `20261227_smartqr_subjects.sql` and `20261228_smartqr_expand.sql`. Use the configured SmartQR environment, issuance and playback flags. A lesson containing Nexy also needs the student fluency feature. Keep the existing device evidence, enrollment and book entitlement checks. Deploy the compatible backend before enabling the new app flows.

With local PostgreSQL tools and the SchoolIMS app dependencies installed, run the following from SchoolIMS-Backend. Use the directory containing the trusted test dump and the Textbook-agent folder. This test restores into a disposable local cluster and uses simulated device evidence.

```sh
NEXY_MOBILE_PROOF=1 NEXMAXX_SUBJECT_REPLAY="/path/to/All-Subjects-v1" bash scripts/nexmaxx/test-smartqr-postgres.sh
```

The check compares every issued slot in the dump against the handoff and exercises the SchoolIMS scanner and library with test accounts. Physical camera performance, production signing and real classroom content require separate verification.
