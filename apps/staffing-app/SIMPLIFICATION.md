# Wezen Staffing iPhone simplification — October 25, 2026

## Product requirements

1. Workers submit availability for a whole month or individual days.
2. Facilities first see available workers who completed shifts there or have shift approvals recorded for that facility. If no familiar workers match the dates, role and shifts, offer an explicit search of other Wezen-approved workers. Favorites are not approvals. Name filtering must not unlock the wider pool.
3. Workers receive posted-shift alerts within their saved mileage radius.
4. Alerts are prominent, colorful and actionable; gentle pulse respects reduced motion.
5. Facility administrators see requests clearly and approve or reject in the app.
6. Facility administrators post shifts simply and reliably.

## First source pass applied

- Worker landing screen is availability. Month presets add day/evening/night slots to every upcoming day, weekdays, or weekends. Calendar allows individual adjustments. Save protection includes load failures, month switching, and link navigation with unsaved changes.
- Worker tabs: Availability, Shifts, My shifts, Alerts, Account. Account exposes radius/alert settings.
- Facility tabs: Home, Workers, Post shift, Review, Alerts. Account remains in the header. Home promotes available workers.
- Public shift posting is one labeled form with batch totals and progress. Invitations use the existing available-workers workflow. Confirmed success requires an explicit new-post action. A failed POST stops the batch and directs the administrator to verify posted shifts because the server may have accepted the last request.
- Requests default to Needs review. Rejection uses an inline reason field.
- Native push registration listeners attach before registration and clean up after unmount. Foreground alerts show an accessible colored banner. Notification navigation stays within the signed-in role. Worker shift links open shift detail.
- Reading one notification refreshes the actual unread badge count.

## Remaining implementation and validation

- Facility availability policy is implemented in source: RELATED search by default; explicit WEZEN search only when no familiar workers are available for the same dates/role/shift types. Matching names are filtered after pool choice. Result metadata and relationship badges clarify the pool.
- Work history means an APPROVED request on a past COMPLETED shift. Facility approval uses APPROVED or CANCELLATION_REQUESTED requests on non-cancelled shifts at that facility. There is no separate permanent facility-worker approval registry in the existing schema; favorites do not qualify.
- Both pools require active, non-system, Wezen-approved workers. Facility DNRs and conflicting approved shifts are excluded. Invitation IDs and selected availability are revalidated before writes; requests cannot use a wider pool while familiar matches exist.
- Invitation creation still uses the existing sequence of writes/notifications. Concurrent changes and multi-slot failures require integration testing; a whole batch is not an atomic transaction.
- Radius matching in staffing-api/src/index.ts currently falls back to same ZIP and same city when coordinates are missing. This cannot guarantee a selected mileage radius. Resolve location quality and matching rules before claiming completion.
- Worker notifications need explicit shift identifiers in push payloads and persisted notification links for reliable per-shift deep links. The app currently handles identifiers when supplied and falls back to the worker shift list.
- The second source pass updates staffing-api availability search and invitation validation. Website source is untouched; the shared API changes require regression testing with website callers before deployment. Nothing has been deployed.
- Verify calendar persistence, availability visibility, posting, request approvals/rejections, foreground/background/terminated push behavior, denied permissions, badges, and saved radius on physical iPhones with test accounts.
- Xcode setup and the updated Apple Developer Program agreement were completed by the user. Version 1.0 build 6 was archived and uploaded successfully on October 26, 2026. Apple processing and final tester access are being verified. Public App Store submission has not occurred.
- App and API TypeScript checks passed after the relationship changes. Eight facility policy tests and the earlier notification routing tests passed. The availability screen was checked at 390×844 with fictional data, including empty familiar search, wider pool, familiar badges and selection. SQL has not been executed against a test/live database, and push/device QA is still pending. The full production build succeeded on October 26 using clean local dependencies (45 static pages and TypeScript passed). The native archive and App Store Connect upload succeeded. ESLint remains unverified.

## Routing test command

Compile `lib/notification-route.ts` and `lib/notification-route.test.ts` with the installed TypeScript compiler to a temporary directory using CommonJS, ES2020, skipLibCheck, and esModuleInterop, then run the emitted test with `node --test`.

Original changed files were backed up to `/private/tmp/wezen-staffing-before-simplification` during this session. That temporary directory is not permanent version control.

## Facility policy tests

Compile `apps/staffing-api/src/services/facilityAvailability.ts` and its `.test.ts` with TypeScript to a temporary directory using CommonJS, ES2022, skipLibCheck, and esModuleInterop; run the emitted test with `node --test`. Tests cover pool priority, explicit expansion, bypass attempts, search behavior, stale and arbitrary selection IDs, date validation and query parameter binding. SQL integration and real invitation delivery are not exercised by these unit tests.

## TestFlight build 6 — October 26, 2026

Bundle ID `com.wezenstaffing.app`, version `1.0`, build `6`, app ID `6767379041`. The user authorized all four existing testers in the Everyone internal group; its existing distribution setting is Automatic for Xcode Builds. The archive was built from the same app source with the production API URL and is stored with upload evidence in the chat artifact folder. The repository build number and generated web assets have been synced to build 6. Next upload must use a higher build number.

Build 6 still depends on the separate facility-availability API changes before that new search feature can be tested. Uploading the iOS app did not deploy the shared API.

## Build 7 signup repair — October 26, 2026

The production API now requires Turnstile verification and a form-start timestamp for signup; its hostname policy accepts the website domain. The old native signup forms omitted these fields and failed validation. Build 7 replaces professional and facility signup with explicit links to the existing protected website forms, plus a return-to-app sign-in link. No API verification or hostname policy was weakened. Obsolete native registration helpers were removed; authentication errors now use readable recovery messages.

Six signup/error regression tests, the production build, TypeScript, Capacitor sync, and native archive passed. The new screen was inspected at iPhone width. No real account was created during verification; physical iPhone signup and return-to-app sign-in remain for the tester. Version 1.0 build 7 uploaded successfully and was observed as Processing in App Store Connect. The existing Everyone group automatically receives Xcode builds for its four authorized testers. The source build number and generated iOS assets are synchronized with build 7.

The Info.plist records the previously established exemption for OS-provided encryption to avoid the recurring export-compliance prompt. The separately prepared facility availability API update remains undeployed.
