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

## Initial setup Wi-Fi password — agreed design
The initial setup access point (`SKC_Setup`) will use one fixed password on all SKC cabinets and controllers:

- **Password: `10203040`**
- This is the password for connecting a phone/tablet to the controller's temporary setup Wi-Fi network.
- It is not the customer's router password, a portal login password, or an authorization credential for manufacturer/technician actions.
- No per-device password generation, factory credential synchronization, or backend password vault is required for this initial setup network.

### Intended connection flow
1. When the controller has no usable saved router credentials, or cannot connect using them, it starts the `SKC_Setup` access point through WiFiManager.
2. The installer connects to `SKC_Setup` using the shared password `10203040`.
3. The installer enters the customer's router SSID and password in the setup portal.
4. After the controller successfully joins the customer's router Wi-Fi, the temporary setup access point/configuration portal should stop.
5. The existing 300-second setup portal timeout from firmware v3.4 should remain unless deliberately changed and tested.

The expected AP shutdown after successful Wi-Fi configuration must be verified in the actual firmware implementation and on hardware; this document records the intended behavior, not a completed firmware change.

### Security boundary and limitations
The shared password is intentionally simple and is not treated as a meaningful secret. Anyone within Wi-Fi range who knows it may be able to join the setup network while it is active. Therefore:
- The setup portal must be limited to configuring the controller's network connection; it must not expose cabinet administration, key access, user data, or manufacturer functions.
- Do not use this shared password as proof of technician identity or as authorization for any backend/API operation.
- Keep manufacturer and technician portal authentication and server-side role/cabinet-scope checks independent of the setup Wi-Fi password.
- Do not log the customer's router password or expose it in ordinary portal records.

This decision removes the need to store or retrieve a per-controller setup AP password in Firebase. The manufacturer/technician portal credential-retrieval feature described in the earlier proposal is therefore not needed for the initial setup AP.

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
- Firmware setup AP uses `10203040` as its WPA2 password.
- A phone/tablet can join `SKC_Setup` using `10203040` while setup mode is active.
- The setup portal accepts the customer's router SSID/password and the controller joins that network.
- The setup AP/configuration portal stops after successful router connection.
- The setup AP is not exposed after a normal reboot when valid saved router credentials connect successfully.
- The setup portal exposes no cabinet administration, key access, or customer data.

## Decisions needed before implementation
1. **Canonical database layout:** retain the production legacy paths `/cabinets` and `/organizations`, or use the newer `/skc/cabinets` and `/skc/organizations` layout? Do not dual-write until a migration plan exists.
2. **Cabinet ID:** the v3.4 firmware derives it from the last three bytes of the ESP32-S3 Wi-Fi station MAC in format `SKC-XXXXXX`. Confirm whether this exact format remains the permanent identifier.
3. **Cabinet name:** should the manufacturer enter a display name at creation, or should it be edited later?
4. **Organization selection:** should the form list all active organizations, or only organizations assigned to this manufacturer if that relationship exists in the current security records?
5. **Setup-mode activation:** agreed — start setup mode automatically when saved router Wi-Fi credentials are missing or repeated connection attempts fail. Do not open the setup AP after a single transient failure. Proposed recovery sequence:
   - Try the saved router credentials for a bounded retry period (for example, 3 attempts with a short delay between attempts).
   - If all attempts fail, start `SKC_Setup` with password `10203040` and allow the customer/technician to enter updated router credentials.
   - Keep the existing 300-second setup portal timeout from v3.4 for each setup window.
   - If no new credentials are entered before the portal times out, retry the saved credentials; if they still fail, reopen setup mode. This provides another opportunity to recover without requiring a physical reset.
   - After new credentials are saved, attempt connection and stop the setup AP/portal only after a successful router connection.
   - A Wi-Fi recovery cycle must not erase cabinet configuration, users, key assignments, RFID data, or other stored application data.
   - Exact retry count/delay and timeout/retry behavior must be verified against the WiFiManager library and on hardware before firmware implementation.

## Cost and deployment boundary
All implementation and verification should first run locally with Firebase Emulator Suite. Do not enable Identity Platform, upgrade Firebase billing, deploy Functions, or deploy the website without explicit approval.
