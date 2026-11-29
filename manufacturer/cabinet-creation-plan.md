# Cabinet Creation — Secure Implementation Plan

## Status
Design only. This document does not add a live database connection, callable function, or write operation. The manufacturer portal's **Add cabinet** action must remain disabled until the server implementation is available and emulator tests pass.

## Existing data observed in the production site's main branch
The existing `index.html` uses the legacy Realtime Database layout:
- `/cabinets/{cabinetId}` — existing cabinet record. The production code reads/writes fields including `cabinetName`, `orgId`, `clientEmail`, and `suspended`.
- `/organizations/{organizationUid}/cabinets/{cabinetId}` — organization-to-cabinet link. The production code writes `name` and `addedAt` here.

This is separate from the newer security namespace discussed in the manufacturer backend work (`/skc/security/...`). The current manufacturer portal scaffold has referred to `/skc/cabinets` and `/skc/organizations`, with only `active` and `orgId` treated as known there. These layouts must not be silently mixed or migrated.

## Firmware v3.4 — source inspection findings
The previously supplied `SmartKeyCabinet_v3.4.ino` was located and inspected:
- `generateCabinetId()` calls `esp_read_mac(mac, ESP_MAC_WIFI_STA)` and formats the last three MAC bytes as `SKC-XXXXXX`.
- `connectToSavedOrPortalWiFi()` reads the saved router SSID/password from Preferences namespace `skc_wifi`.
- If saved Wi-Fi credentials fail or are absent, it creates the setup network through `wm.autoConnect("SKC_Setup")`.
- The call supplies no AP password, so the current setup network is not configured with a WPA2 password by this code.
- The setup portal timeout is 300 seconds.
- The technician information screen shows Cabinet ID and local IP, but the inspected source does not show the setup AP password there.
- The firmware supports changing the connected router credentials through Nextion command `WIFI:SSID|PASS` and a remote Wi-Fi update mechanism. These are router credentials, not the setup AP password.

The source inspection confirms the above for v3.4 only. Do not assume a later firmware version has the same behavior without inspecting that source.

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

### Security requirements
1. Every controller must have its own strong, unique setup Wi-Fi password; do not use a shared default password across all cabinets.
2. Do not use the `Cabinet ID` or MAC address alone as the password, or rely on a publicly known formula based only on either value. The ID is an identifier, not a secret.
3. The portal must be able to recover the actual password. A one-way password hash alone is insufficient.
4. The browser must request the password from a server-authorized endpoint. The server must verify the caller's role and cabinet scope on every request; hiding a button in the UI is not authorization.
5. Do not expose passwords in public cabinet records, ordinary list responses, logs, audit payloads, URLs, or analytics. Audit the credential-view event without recording the password itself.
6. Display the password only after authorization, with an explicit reveal action and a copy action. Do not display it in general cabinet tables.
7. The controller and portal must use the same agreed credential-provisioning process. Verify with local tests and Firebase Emulator before production use.

### Recommended provisioning design — pending approval
Recommended approach: generate a cryptographically random password for each controller during factory provisioning, then securely provision the same value to both:
- the controller's non-volatile Preferences storage, used by `WiFiManager` as the password for `SKC_Setup`; and
- a protected backend credential record associated with that controller's stable Cabinet ID, so authorized portal users can retrieve it.

This avoids a public, predictable password formula based on the MAC address. The backend should store the credential encrypted with a key kept outside the database; the authorized server endpoint decrypts it only after role and cabinet-scope checks. Do not store the plaintext password in ordinary cabinet records.

Important workflow implication: because the controller's setup AP is needed before the installer can configure the customer's router Wi-Fi, the factory-provisioning step must happen before field installation. The portal record must be created/associated during that same controlled provisioning process. A portal lookup cannot magically know a randomly generated password unless the credential was securely registered beforehand.

The Nextion technician screen may also show the setup password as a local fallback, subject to a technician-only access step. Do not expose it on an ordinary user screen or serial logs.

This design is a recommendation, not yet implemented or approved as a final manufacturing procedure. Confirm how factory provisioning is performed before coding.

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
- Firmware setup AP uses the exact per-device password provisioned for its Cabinet ID.
- A fresh controller and a rebooted controller use the same provisioned setup password.
- The portal returns the same password provisioned to the controller, and rejects unauthorized lookups.

## Decisions needed before implementation
1. **Canonical database layout:** retain the production legacy paths `/cabinets` and `/organizations`, or use the newer `/skc/cabinets` and `/skc/organizations` layout? Do not dual-write until a migration plan exists.
2. **Cabinet ID:** the v3.4 firmware derives it from the last three bytes of the ESP32-S3 Wi-Fi station MAC in format `SKC-XXXXXX`. Confirm whether this exact format remains the permanent identifier.
3. **Cabinet name:** should the manufacturer enter a display name at creation, or should it be edited later?
4. **Organization selection:** should the form list all active organizations, or only organizations assigned to this manufacturer if that relationship exists in the current security records?
5. **Factory provisioning:** confirm that each controller can receive a random unique setup password during production and that the same credential can be securely registered to the backend before field installation.
6. **Technician fallback:** confirm whether the Nextion technician screen should display the setup password after technician authentication.

## Cost and deployment boundary
All implementation and verification should first run locally with Firebase Emulator Suite. Do not enable Identity Platform, upgrade Firebase billing, deploy Functions, or deploy the website without explicit approval.
