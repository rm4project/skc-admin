# Cabinet Creation — Secure Implementation Plan

## Status
Design only. This document does not add a live database connection, callable function, or write operation. The manufacturer portal's **Add cabinet** action must remain disabled until the server implementation is available and emulator tests pass.

## Existing data observed in the production site's main branch
The existing `index.html` uses the legacy Realtime Database layout:
- `/cabinets/{cabinetId}` — existing cabinet record. The production code reads/writes fields including `cabinetName`, `orgId`, `clientEmail`, and `suspended`.
- `/organizations/{organizationUid}/cabinets/{cabinetId}` — organization-to-cabinet link. The production code writes `name` and `addedAt` here.

This is separate from the newer security namespace discussed in the manufacturer backend work (`/skc/security/...`). The current manufacturer portal scaffold has referred to `/skc/cabinets` and `/skc/organizations`, with only `active` and `orgId` treated as known there. These layouts must not be silently mixed or migrated.

## Proposed callable contract (not implemented)
Callable name: `skcCreateCabinet`

The callable must:
1. Require an authenticated caller.
2. Verify the caller is an active manufacturer administrator using the server-side manufacturer role record.
3. Require a valid manufacturer TOTP-authenticated session using the existing manufacturer-only MFA helper.
4. Validate the organization ID against an active organization record on the server.
5. Validate the cabinet identifier format and reject an existing identifier atomically.
6. Create the cabinet and organization link as one atomic Realtime Database multi-location update or transaction, using only the final schema approved for this project.
7. Write an audit event identifying the actor, operation, cabinet ID, organization ID, and server timestamp. The audit path/schema must be confirmed against the existing audit implementation before coding.
8. Return a small success result containing the created cabinet ID; never accept role, organization ownership, or authorization claims from the browser as trusted facts.

Suggested request fields, subject to schema approval:
- `cabinetId`: identifier supplied or confirmed by the manufacturer.
- `organizationId`: selected organization identifier.
- `cabinetName`: optional display name only if the chosen schema supports it.

Do not generate a cabinet ID automatically until its format and relationship to the physical controller's configured ID have been confirmed.

## Cabinet Wi-Fi credentials — approved access requirements
The manufacturer and technician portals must provide a way to retrieve a cabinet's setup Wi-Fi password by its `Cabinet ID`, so a technician can still connect when the controller display is unavailable or difficult to read.

Role permissions agreed:
- **Manufacturer (`manufacturer`)**: may retrieve credentials for any cabinet.
- **Technician (`systemAdmin`)**: may retrieve credentials only for cabinets currently assigned to that technician.
- **Organization administrator (`primaryAdmin`)**: must not be allowed to retrieve setup Wi-Fi credentials.

Security requirements:
1. Every controller should have its own strong, unique setup Wi-Fi password; do not use a shared default password across all cabinets.
2. Do not use the `Cabinet ID` or MAC address alone as the password, or rely on a publicly known formula based only on either value. The ID is an identifier, not a secret.
3. The password must be available to the authorized portal lookup, which means the design must support secure recovery (for example, protected encrypted storage or a securely derived per-device secret). A one-way password hash alone is insufficient because the actual password must be shown to the technician.
4. The browser must request the password from a server-authorized endpoint. The server must verify the caller's role and cabinet scope on every request; hiding a button in the UI is not authorization.
5. Do not expose passwords in public cabinet records, ordinary list responses, logs, audit payloads, URLs, or analytics. Audit the credential-view event without recording the password itself.
6. Display the password only after authorization, with an explicit reveal action and a copy action. Do not display it in general cabinet tables.
7. The controller and portal must use the same agreed credential-generation/storage process. The implementation must be verified with Firebase Emulator and firmware tests before production use.

The exact credential provisioning, encryption/key-management approach, and server endpoint are not yet selected. Choose an approach that does not require enabling a paid Firebase product or changing the billing plan without the user's explicit approval.

## UI behavior once the callable exists
- Keep the form closed or disabled until organization data is loaded from a server-authorized source.
- Require a cabinet ID and organization selection.
- Show a confirmation summary before submitting.
- Disable the submit button while the request is pending.
- Display a success message only after the callable confirms success.
- On duplicate ID, show a clear conflict message without overwriting the existing cabinet.
- Do not write directly to Realtime Database from the browser.

## Required emulator tests
- Unauthenticated caller is rejected.
- Primary admin and system admin are rejected by this manufacturer-only operation.
- Manufacturer without a valid TOTP claim is rejected.
- Inactive manufacturer is rejected.
- Unknown or inactive organization is rejected.
- Duplicate cabinet ID is rejected without changing either record.
- Successful creation writes both sides of the relationship consistently.
- Failed/partial operations do not leave an orphaned cabinet or organization link.
- Audit event is written only for a successful creation.
- Existing cabinet access checks continue to work.
- Manufacturer can retrieve a Wi-Fi password for any cabinet.
- Technician can retrieve a Wi-Fi password only for an assigned cabinet.
- Technician is denied for an unassigned cabinet.
- Primary admin is denied for every cabinet.
- Credential lookup does not leak passwords to logs, ordinary API responses, or audit records.

## Decisions needed before implementation
1. **Canonical database layout:** retain the production legacy paths `/cabinets` and `/organizations`, or use the newer `/skc/cabinets` and `/skc/organizations` layout? Do not dual-write until a migration plan exists.
2. **Cabinet ID:** is it entered from the physical controller/label, or generated by the portal? The ID must match the identifier used by the firmware. The current proposal is to derive the stable ID from the controller's MAC address, but the exact firmware algorithm must be confirmed from the current `.ino` source before implementation.
3. **Cabinet name:** should the manufacturer enter a display name at creation, or should it be edited later?
4. **Organization selection:** should the form list all active organizations, or only organizations assigned to this manufacturer if that relationship exists in the current security records?
5. **Wi-Fi credential provisioning:** decide how a unique password is generated, stored/recovered securely, and synchronized between firmware and backend. This must not be inferred from the Cabinet ID alone.

## Cost and deployment boundary
All implementation and verification should first run locally with Firebase Emulator Suite. Do not enable Identity Platform, upgrade Firebase billing, deploy Functions, or deploy the website without explicit approval.
