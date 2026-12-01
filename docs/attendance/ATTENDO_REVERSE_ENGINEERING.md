# Attendo public-evidence investigation

Investigated 17 November 2026 using REA 6.9.0. The user explicitly selected public evidence only: no APK extraction, authenticated observation, or device inspection of Attendo was authorized or performed.

## Identity, versions and provenance

Targets: Attendo Employee (`com.petpooja.employeepayroll`) and Attendo Admin (`com.petpooja.attendance`). Exact installed Android versionName/versionCode, signing certificates and binary hashes are unknown because no APK was supplied. Store update dates and marketing screenshots do not identify a verified binary version.

Primary sources:

- [Employee listing](https://play.google.com/store/apps/details?id=com.petpooja.employeepayroll&hl=en).
- [Admin listing](https://play.google.com/store/apps/details?id=com.petpooja.attendance&hl=en).
- [Official feature page](https://attendohr.com/features).
- [Publisher auto punch-out release note and setup walkthrough](https://attendo-hr.noticeable.news/publications/new-user-management-auto-punch-out).
- [Publisher geofencing explanation](https://blog.petpooja.com/glossary/geo-fencing-attendance/).
- [Official Employee marketing screenshot](https://attendohr.com/_astro/employee-app.C9icFgni_ZA6rYK.webp).

## REA capabilities and diagnostic evidence

The host Node 24.18.0 is unsupported by REA 6.9.0. The diagnostic ran with a temporary Node 24.22.1 runtime, without replacing system/project Node. `evidence/REA_DOCTOR.json` records the result: Codex registration and matching skill are absent, JADX is unavailable. Android Studio's existing JDK 21 and the Android SDK's ADB are present. The official setup dry-run proposed the Codex config and shared skill directory only; no global setup was applied. No APK engine, Java, Hopper, Ghidra or IDA was installed.

REA CLI browser inspection works without permanent MCP registration. A bounded provider-owned Chrome scenario loaded the public feature page, waited 1.5 seconds, and retained DOM/accessibility evidence. The scenario reports complete selected sections and successful termination of its owned browser; it did not capture Android runtime behavior.

Evidence: `evidence/attendo-public-features.json`, record `ev_e5f1bb404f7c85c336ac6bb3b030a978092f9fca6b173d36b23a92a4a1ccd89d`. Preserve the bundle's limitations and Unknown entries. Browser version was Chromium 157.0.8103.79. Evidence is an observation of a public website, not proof that every advertised mobile function operates as described.

## Confirmed observations

The Employee listing describes personal punches, calendar/history, corrections, leave and payslips. The public feature page contains distinct geofencing, tracking and automatic punch-out descriptions. The inspected Employee marketing image shows a calendar and an attendance correction with old/new punch times and an explanation. Although reused under a Geo Track section, that image does not demonstrate GPS readiness, distance, or a map.

The inspected Admin store screenshot presents attendance totals, employee-status categories, date/shift filters and a list of checked-in people. It supports compact hierarchy and separation of personal attendance from management; it does not prove filter behavior or animation.

## Publisher-described workflow (not Android runtime confirmation)

The publisher describes workplace centre/radius configuration, a live coordinate check on a punch, and rejection outside the allowed boundary. Its public release note describes automatic punch-out for leaving the fence or turning location off; configuration depends on geofencing being enabled. For that separate capability, the note describes background location, battery exemption and notifications as setup prerequisites.

The walkthrough documents a setup-warning banner → setup checklist → permission guidance → recheck → activation sequence. This supports clear readiness guidance in SchoolIMS, but does not justify requesting those extra permissions for manual foreground punching.

The publisher's setup screenshot was also inspected: it shows a bottom-sheet checklist with distinct pass/fail items, expandable guidance, a recheck action and disabled activation while requirements are incomplete. This is a published still image, not observation of Android permission dialogs. [Setup screenshot](https://storage.noticeable.io/projects/pS2QYghCNcIAsaHChEGv/publications/CeCZOscKGoss6vwJInH0/01kwe4ncpxrbpd2mhwpz5sqr2z-image.png).

## Strongly supported design inferences

Personal status, a dominant punch action, visible setup requirements, and adjacent history reduce uncertainty before and after a punch. Separate geofencing and continuous-tracking descriptions support treating them as independent capabilities. SchoolIMS adopts the foreground readiness and confirmation pattern while retaining its own biometric protocol and school policies.

These are design interpretations of public material; they do not establish Attendo's component tree, state machine, networking, server authorization or native location implementation.

## Unknown and unverified

Android manifest permissions/components, SDK declarations, classes/methods, location API choice, distance formula, backend eligibility checks, offline consistency, mock detection implementation, accuracy/freshness thresholds, exact geofence transitions, denied/permanently-denied dialog behavior, battery handling implementation and permission prompting order remain unverified.

No suitable authorized public recording establishing the exact employee punch transition was obtained. Animation durations, easing, springs, gestures, haptics, frame rates and loading continuity are unknown. No static screenshot, marketing statement or web animation is treated as Android runtime evidence.

## SchoolIMS interpretation

Use original SchoolIMS tokens and components. Motion timings (90 ms press, short spring recovery, 180–250 ms fades/entrances) are our implementation choices. Do not describe them as measured Attendo timings. No Attendo logo, palette, icon, screenshot, illustration or branding asset was placed in the product.

SchoolIMS continues manual foreground punching with fresh location, hardware biometrics and server confirmation. It adds no selfie collection, background tracking, battery exemption, notification prerequisite or automatic punch-out.
