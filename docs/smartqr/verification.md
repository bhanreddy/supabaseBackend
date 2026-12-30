# SmartQR verification record

## 19 December 2026 · Primary edition reservations

[Operator steps](README.md#reserve-a-whole-primary-edition) · [OpenAPI 2.4](contract/openapi.json) · [Backend catalog](../../services/curriculum/primaryCatalog.js)

An isolated proof database produced 80 workbooks with 100 distinct slots each. The tests checked all 8,000 QR values against their database rows. An independent ZIP and XML read verified eight classes, ten subjects, 800 Maths values, blank Video URL cells, proof labels and exact `SIMS1T-` values without duplicates. The Nursery Maths workbook accepted 50 YouTube rows and 50 direct video rows in a single import. All 100 stayed pending for review.

The second fixture added a primary General Knowledge offering, excluded a Class 6 offering and a withdrawn version, and verified 88 pools. Class 5 Science retained its original 60 values and added 40. Nursery Maths kept 125. The tests also exercised a real curriculum book and class entitlement, role removal, frozen pools, concurrent submissions, stale previews and a forced audit failure after slot insertion. No partial inventory survived the failure.

| Local check | Result |
|---|---|
| SchoolIMS-Backend media and NexMaxx suites | 27 and 28 tests passed |
| Disposable PostgreSQL rerun | 14 tests passed and both read-only inventory reports ran |
| Repository checks and generated OpenAPI | 23 migrations checked and 33 paths validated |
| SuperAdminFrontend selected media, SmartQR, route and workspace suites | 27 tests passed |
| SuperAdminFrontend lint, type check and offline Expo export | Passed for web, Android and iOS JavaScript bundles |
| SuperAdminBackend media gateway | 1 test passed including both new collection paths |

To reproduce the proof export, set `SMARTQR_TEST_WORKBOOKS` to a new local ZIP path and run `bash scripts/nexmaxx/test-smartqr-postgres.sh` in SchoolIMS-Backend. The test database is destroyed after the run. Its QR values cannot be activated in a live edition. Production catalog contents, physical proofs and signed-device playback remain unverified.

## 19 December 2026 · Excel workflow

[Designer instructions](README.md#share-qr-values-with-designers-in-excel) · [Migration](../../migrations/20261224_smartqr_excel.sql) · [OpenAPI 2.3](contract/openapi.json)

The video upload test filled 60 slots across two registered chapters, sorted the rows, previewed the changes and saved 60 drafts in a single transaction. Decrypting each stored source recovered its expected YouTube identity or signed CDN URL. A forced failure at version insertion left zero placements and zero sources. A fresh upload of the same rows proposed zero changes. The test also covered older workbook columns, invalid links, duplicate slots, changed files, unauthorised editors, formula cells and stale revisions. A published placement kept serving its current source after a replacement upload. All scans in these tests used simulated client evidence.

The proof database started with 50 Class 5 Science slots. A download before chapter registration returned one unique value per slot. Extending to 60 returned exactly ten additional rows and preserved the original 50. The tests also cover reordered rows, duplicate slots, altered values, assignments by other users, revoked or frozen access, automatic and CSV claims, a simulated older allocator, repeated downloads and a disabled placement. A separate test uses slot 007 from Excel to drive review, simulated scans, YouTube and CDN replacement, manifest comparison, rollback and revocation.

| Check | Result |
|---|---|
| SchoolIMS-Backend `npm run test:media` and `npm run test:nexmaxx` | 25 and 28 passed |
| SchoolIMS-Backend `bash scripts/nexmaxx/test-smartqr-postgres.sh` | 12 repeated tests passed on disposable PostgreSQL. Both read-only reports ran. To capture a sample set `SMARTQR_TEST_WORKBOOK` to a new local .xlsx path before running. |
| SchoolIMS-Backend `node scripts/nexmaxx/verifyRepository.js` and `node scripts/nexmaxx/smartQrContract.js` | 23 migrations checked. Swagger Parser validated the generated contract with 31 paths. |
| SuperAdminFrontend `node --test tests/{media-qr,smartqr,phase8-routes,workspace-consistency,workspace-design}.test.cjs` | 27 passed including reservation, Excel download, paste preview, workbook selection, cancellation and batch confirmation. Browser and native file APIs were mocked. |
| SuperAdminFrontend `npm run lint`, `npm run typecheck` and offline `expo export --platform all` | Passed. Web, Android and iOS JavaScript bundles exported. |
| SuperAdminBackend `node --test tests/media-gateway.test.cjs` | 1 passed including private Excel forwarding and caller key preservation |

Both workbook tabs were reopened and rendered. All 60 proof values matched between the service export and the formatted sample. Generating static H-correction symbols with a four-module margin and decoding them using jsQR at 520 px recovered all 60 values exactly. The sample database was disposable. Native Excel, real devices, production issuance, physical print and actual video playback remain unverified.

## 19 December 2026 · third-party video support

[Operator steps and release gates](README.md) · [URL migration](../../migrations/20261223_smartqr_video_links.sql) · [API 2.1](contract/openapi.json) · [Node client](contract/book-agent.mjs)

The link workflow supersedes the earlier DRM-only limitation. The original 18 December record below describes the earlier implementation and its proof files. The printed identifier, manifest version and scanner authorization rules remain unchanged.

**262 passing tests across selected suites.** The separate 10-test PostgreSQL rerun is excluded from this total. These results cover development code and fixtures. No real lesson was published, no production record was modified and no external media was fetched or downloaded.

| Repository | Command run in that repository | Result |
|---|---|---|
| SchoolIMS-Backend | `npm run test:media` | 23 passed |
| SchoolIMS-Backend | `npm run test:nexmaxx` | 28 passed |
| SchoolIMS-Backend | `node --experimental-test-module-mocks --test tests/authSessionReliability.test.js` | 21 passed |
| SchoolIMS-Backend | `bash scripts/nexmaxx/test-smartqr-postgres.sh` with PostgreSQL 17.12 and libpq tools on PATH | 10 passed. Inventory and recovery ran read-only. Temporary cluster stopped. |
| SchoolIMS-Frontend | `CI=1 ./node_modules/.bin/jest --runInBand src/features/media src/features/student-login-qr src/__tests__/qrLogin src/services/authService.qrLogin.test.ts src/services/authService.switchAccount.test.ts src/services/apiClient.accountSwitch.test.ts src/features/textbook` | 165 passed in 19 suites |
| SuperAdminFrontend | `node --test tests/{media-qr,smartqr,phase8-routes,workspace-consistency,workspace-design}.test.cjs` | 24 passed |
| SuperAdminBackend | `node --test tests/media-gateway.test.cjs` | 1 passed |

Both frontends exported Android, iOS and web bundles with `CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 ./node_modules/.bin/expo export --platform all --max-workers 2 --output-dir /tmp/sims2qa/links-fexport-bundle` for SchoolIMS and the same command with `/tmp/sims2qa/links-aexport-bundle` for SuperAdmin. Both `npm run typecheck` checks, SuperAdmin `npm run lint`, the mobile ESLint command below and `git diff --check` passed. The backend regenerated the contract using `node scripts/nexmaxx/smartQrContract.js`. Swagger Parser validated all 28 paths. The updated agent ZIP was opened and verified to contain the `proposeLink` client method, examples and API 2.1.

* Real SQL tests exercised proposal with a scoped agent, same-key replay, wrong book access, stale revision, review and publication without any DRM adapter. The same printed symbol resolved YouTube, then a signed HLS URL, then a reviewed rollback to YouTube. Tests checked review ticket renewal for an interrupted draft, wrong platform, changed duration, late events and disabled playback. URL sessions denied DRM licence issuance and generic session access. Original legacy bindings remained quarantined. The migration checker now stops at SQL statement boundaries and verifies each dynamic immutability trigger.
* The editor test saved a YouTube share link, a signed HLS playlist and an extensionless CDN URL. The mobile scanner tests used mock camera callbacks and player events to check embedded YouTube, native file, HLS and Android DASH selection, retry, progress, review completion and account changes. A whole-second playback clock exposed repeated-position undercounting, which was corrected. Invalid schemes, credentials and malformed YouTube links failed validation.
* **Still unverified** · Live Google and Apple evidence, signed-in scanner on physical phones, real YouTube embed permissions, CDN reachability, codecs, redirects, signatures, recording lengths, external playback behavior and paper approval. The URL path shares its player target with the authorized device. Host-side link sharing and direct access cannot be controlled by this scanner. Private DRM playback remains unavailable without a licence service and driver.

---

## Historical SmartQR 2.0 verification record

**18 December 2026 · development only · hold print and production**

The work used local repositories, isolated databases, synthetic identities and proof-only symbols. No store submission, remote migration, deployment, production allocation, real media publication, key provisioning or CDN purge was performed. [Operator guide, permissions and recovery](README.md) · [Agent API](contract/openapi.json) · [Proof PDF](contract/proof.pdf)

## Baseline and final runs

Node 24.18.0 on macOS arm64. Commands run in the named repository. The final selected suites produced 254 passing tests. Eight of the same SmartQR tests were run again using PostgreSQL. Those eight are not counted twice. These are targeted suites. No claim is made about unrelated repository tests.

| Repository | Command | Result |
|---|---|---|
| SchoolIMS-Backend | `npm run test:media` | Baseline 14, final 21 passed |
| SchoolIMS-Backend | `npm run test:nexmaxx` | 28 passed |
| SchoolIMS-Backend | `node --experimental-test-module-mocks --test tests/authSessionReliability.test.js` | 21 passed, including deleted Supabase sessions and identity-cache outage denial with mocked Auth |
| SchoolIMS-Backend | `bash scripts/nexmaxx/test-smartqr-postgres.sh` | 8 passed with real PostgreSQL 17.12, dump, restore, inventory and recovery queries |
| SchoolIMS-Frontend | `./node_modules/.bin/jest --runInBand src/features/media src/features/student-login-qr` | Baseline 55 passed in 11 suites |
| SchoolIMS-Frontend | `./node_modules/.bin/jest --runInBand src/features/media src/features/student-login-qr src/__tests__/qrLogin src/services/authService.qrLogin.test.ts` | Final 83 passed in 14 suites |
| SchoolIMS-Frontend | `./node_modules/.bin/jest --runInBand src/services/authService.switchAccount.test.ts src/services/apiClient.accountSwitch.test.ts src/features/textbook` | 76 passed in 5 suites |
| SuperAdminFrontend | `node --test tests/{media-qr,smartqr}.test.cjs` | Baseline 5 passed |
| SuperAdminFrontend | `node --test tests/{media-qr,smartqr,phase8-routes,workspace-consistency,workspace-design}.test.cjs` | Final 24 passed |
| SuperAdminBackend | `node --test tests/media-gateway.test.cjs` | Baseline and final 1 passed |

Additional successful commands follow. The mobile lint scope is deliberate. The web and native JavaScript exports do not build or sign a distributable app.

```sh
# Both frontends
npm run typecheck
# SchoolIMS-Frontend
./node_modules/.bin/eslint app/learning/scan.tsx 'app/q/[token].tsx' src/features/media src/components/lms/LMSVideoModal.tsx app/Screen/lms.tsx modules/smartqr-integrity/index.ts
CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 ./node_modules/.bin/expo export --platform all --max-workers 2 --output-dir /tmp/sims2qa/f-bundle
(cd android && ./gradlew :smartqr-integrity:compileDebugKotlin --max-workers=2 --console=plain)
# SuperAdminFrontend
npm run lint
CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 ./node_modules/.bin/expo export --platform all --max-workers 2 --output-dir /tmp/sims2qa/a-bundle
# SchoolIMS-Backend
node scripts/nexmaxx/smartQrContract.js
node -e "require('/tmp/sims2qa/node_modules/@apidevtools/swagger-parser').validate('docs/smartqr/contract/openapi.json').then(s=>console.log(Object.keys(s.paths).length))"
cmp services/media/contract/manifest.schema.json docs/smartqr/contract/manifest.schema.json
# All four repositories separately
git diff --check
```

The isolated Swagger Parser validated 28 OpenAPI paths. The generator copies the runtime schema because the deployment package excludes docs. The first SchoolIMS export started before Metro indexed the new file. Fresh exports passed all platforms. The initial large fixture backup exceeded the subprocess buffer. The final runner streams the dump to a private file and restores that file. A scanner transport test initially reset the storage mock implementation. It now clears call history and verifies that only the enrolment flag remains. Kotlin emitted the `isInsideSecureHardware` deprecation warning. The existing login suite emitted a SafeAreaView warning.

## Reproducing concurrency, backup and print checks

Use local PostgreSQL 17 server and client tools on PATH, plus the repository dependencies. The runner creates its own private Unix socket directory under `/tmp` with no TCP listener, stops that cluster and removes only its own directory. The test schema is a subset built from repository fixtures and migrations. It is not a restore of a customer database. The inventory query was exercised on this synthetic schema. Run it on a representative isolated pre-upgrade restore for release planning.

The QA run used an isolated PostgreSQL executable from `@embedded-postgres/darwin-arm64` and Homebrew libpq tools. The Python environment had PyMuPDF 2.3, Pillow 13.0.0 and zxing-cpp 3.2.2. These verification utilities live outside runtime dependencies. Reproduce from SchoolIMS-Backend with equivalents on PATH.

```sh
qa="$(mktemp -d /tmp/qrverify-XXXXXXXX)"
SMARTQR_TEST_EXPORT="$qa/PROOF-52.zip" bash scripts/nexmaxx/test-smartqr-postgres.sh
unzip -oq "$qa/PROOF-52.zip" -d "$qa/export"
python docs/smartqr/contract/check_pdf.py "$qa/export/manifest.json" "$qa/export/symbols.pdf" --sheet
python docs/smartqr/contract/check_pdf.py docs/smartqr/contract/proof.json docs/smartqr/contract/proof.pdf --sheet
```

The final run used `/tmp/sims2qa/verify/bin/python`. For the final book, run `python docs/smartqr/contract/check_pdf.py manifest.json final-book.pdf` without the sheet flag. This last command still requires the actual book file.

* Five distinct active contributors each claimed ten rows through concurrent service transactions using the PostgreSQL connection pool. All 50 payloads and ordinals were unique. These were concurrent database clients with fixture identities, not five signed-in humans or five independent HTTP connections. The default PGlite suite sequences these requests and cannot establish contention behavior.
* Same-key replay returned the stored response. Changed body, duplicate anchor, changed concept, wrong book, revoked grant, stale metadata, stale CSV snapshot, quota shrink and frozen new demand were rejected. A mixed known/new request for the 51st slot failed atomically with requested 1, available 0, additional 1. Extending to 70 preserved all 50 codes. Five simultaneous requests for one anchor yielded slot 51 once. A separately verified CSV apply took 52. Moving the first page to 33 retained its payload. Recovery compared 70 ordered rows including unclaimed inventory and the restored release hashes. Transient lock exhaustion and random collision were not force-injected.
* The supplied JSON payload rendered through the existing H-correction logo path and decoded through jsQR and independently through ZXing-C++ at 300 dpi as 39 bytes of plain text, `SIMS1T-4A29C176E5BC43F18246FD90A12E5738`. No link was present. The production parser rejected proof, staging, altered length, whitespace, extra bytes, lower case, unsupported versions and a Unicode lookalike. No production reservation occurred.
* A simulated 12-page PDF with the proof on physical page 12 passed the book-mode checker. A changed expected page, changed payload and inserted PDF hyperlink each failed. No authored book, paper, original kit image or production symbol was available.
* The exported 52-symbol ZIP at `SchoolIMS/output/smartqr-v2/PROOF-52.zip` is the final disposable PostgreSQL run. All 52 decoded in order and matched raw manifest bytes. Registry reconciliation returned `matches=true`, `approved=false`. New runs use fresh random identities and therefore different hashes.

| Artifact | SHA-256 |
|---|---|
| Supplied example JSON saved as `proof.json` | `9bcab9e727c8ab9a1790d49da5a43c5cd273695c32904b53fae4c06b97c93039` |
| Single-symbol `proof.pdf` | `cbb9d65c6bb53d9e125667612b054248bc0b1220adfa89270820024b3bc728df` |
| 52-symbol manifest | `05b2fde97b4112a3889efa2f6c7861d80dde49e04b838b89af96e75d4fd02808` |
| 52-symbol PDF | `ea4e37661935139bc54a781bdca9109c729859a6dda3ef95e85566495ce6d638` |
| `PROOF-52.zip` | `a4e00cbd64575c74060f8c00c1345f766fa582ea3b77542426b2f81441967ea0` |

## Security and alternate entry evidence

| Path | Exercised or inspected | Still required |
|---|---|---|
| Camera and identity | Component tests mock Expo Camera, the account and app state. First result locks repeats. Signed-out camera, account swap during a pending scan, missing native support, native timeout, offline start and response carrying a URL fail. Mock transport verifies canonical enrol, scan, licence, renewal and progress, in-memory use and close. | Real signed account and switch, physical permission and interruption tests, app reinstall and server key recovery, production assertion counters, stale client upgrade and device policy. |
| Challenge and entitlement | Real SQL and synthetic app proofs cover wrong user, school, learner and token, no entitlement, invalid proof, expired and replayed challenge, racing spend, pending state, copied session on another installation, closed and disabled sessions and revoked entitlements. Mock Play verdicts cover altered request hash, certificate, version, age and sideload. | Real Google decode, Apple attestations, permission to check the live Supabase session row, middleware and device round trip. |
| Privileged and student playback | Test-only injection provides synthetic verification and opaque CDM replies in isolated proof services. Students cannot consume review tickets. Revoked reviewers, reuse and unfinished reviews fail. One printed ID resolves A, then B, then reviewed rollback to a new revision of A. A stale A event cannot credit B. Expiry, renewal after revocation, invalid rollback and ordinary player/session requests fail. | No native player, actual licences, media, real progress, signed-in reviewer or allowed-device rescan was demonstrated. Measure cut-off using observable last video and audio after loss of entitlement, disabling, offline and licence expiry. |
| Upload and downgrade | Local Ed25519 signed synthetic inventory. Altered, public, wrong environment, wrong pool, missing protection and revoked records denied. YouTube ID/link, MP4, nonexistent or ineligible candidate and invalid restore denied. CSV can only carry placement data. | Verify actual copyright clearance, processing proofs, CDN policies, segment encryption, origin and cache restrictions. Check provider mappings for identical material under different identifiers. |
| Generic LMS, old clients and APIs | Normal mock YouTube lesson retains seek, retry, report and 95% + ENDED behavior. Real SQL covers ordinary media QR resolution, replacements and policy checks. Legacy migration fixture preserves the printed alias and quarantines shared YouTube references across schools. HTTP tests check neutral GET, old route and role denial, malformed requests and throttling. | Inspect existing device caches, deep links, URLs already shared externally, historic source copies and production data on a protected restore. No real browser or CDN audit occurred. |
| Manual, paste, gallery and routing | Inspected mobile scanner and generic route, tested absence of a text field and refusal of legacy deep-link playback. Android handoff narrowed to `/q/qr_`. Login QR import and textbook page lookup remain separate. No lesson launch from notifications, widgets, generic search, history, download or external routes was found in inspected code. | Exercise every target on installed old and new clients. Check deployed iOS association file and Android asset links, intent handlers, app caches, external scanners, screenshots, browser and web admin. iOS associated domain remains for ordinary links. |
| SuperAdmin | Mocked console and gateway tests plus both typechecks and exports. Media management is gated. No provider in the real factory. No sign-off via proof deployment. | Authenticated UI and backend round trip, representative backup rehearsal, privacy and access review, independent signing and approval of final book, physical QR tests. |

## Device and distribution matrix

Inspected SchoolIMS-Frontend `app.json`, `app.template.json`, `eas.json`, `package.json` and the native module. The current project is Expo 54 and React Native 0.81.5. The selected manifest is version 5.3.8, Android version code 5, package and bundle ID `com.nexsyrussims.geetanjalihighschool`. Per-school templates vary. These are build settings. Actual shipped versions, store certificates and provisioning were not verified. `adb devices -l` showed no attached devices. `xcodebuild -version` reported only Command Line Tools.

| Channel | Build evidence | Release decision |
|---|---|---|
| Android Google Play | `production` and `school-17-production` target store AAB. School 17 submission is configured for the internal track. Debug module compilation passed with min SDK 24, compile SDK 36, Integrity 1.5.0. | Hold until Play-installed signed release, certificate match, linked project, compatible physical devices and Widevine pass. |
| Android internal, school-managed and sideload | `internal` and `school-17-production-apk` include APK distribution. No verified managed-device alternative was present. | Unsupported unless a Play-installed build meets every check or a separately verified enrolment channel is implemented. |
| iOS App Store | Store configuration and Swift module, podspec minimum iOS 15.1, App Attest entitlement plugin. JavaScript exported. Swift and signing unavailable. | Hold for signed App Store build, App Attest support and FairPlay on real phones. |
| iOS internal, development, simulator and TestFlight | No verified approved distribution evidence. Production App Store checks exclude these categories. | Unsupported. No development-environment bypass. |
| Web, PWA, WebView and external QR apps | JavaScript bundles exported. The web client has no protected driver or native evidence. | No protected playback, including privileged preview. |

Before lifting the hold, record device model, OS, exact signed build and store channel, network, ticket, placement, revision, scan-to-first-frame time and measured residual playback for each supported device. Include at least a lower-end and recent Android phone and two supported iPhones. Test printed originals, photocopies and a second-screen photo, and disclose any successful rescan of a copy. Test captions, orientation, scrubbing, retries, account switching, interruptions, screen capture, casting, AirPlay, PiP and background playback. Require failed starts and renewals to return no usable media. Capture hashes of the evidence without storing student faces, camera frames, credentials or proof tokens.
