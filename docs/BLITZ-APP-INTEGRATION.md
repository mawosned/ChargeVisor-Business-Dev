# BLiTZ Consumer API integration

The Flutter app uses the versioned HTTPS API to commission and operate a single-connector BLiTZ charger. The existing ChargeVisor Node process accepts both product families on its authenticated OCPP 1.6J WebSocket listener. One technical tenant is allocated per pre-registered BLiTZ serial. The phone needs no email, name or portal login. Business users keep their existing web application.

**Integration status.** This is a feature-branch contract for an isolated test instance. The intended public base URL is `https://ocpp.chargevisor.de/api/blitz/v1/`. The feature needs a separately approved rollout before this address can serve consumer requests. Flutter currently constructs a `BlitzDemoStore`; the native BLE setup and secure mobile credential store are separate app integration work.

- [OpenAPI 3.1 contract with request and response schemas](api/blitz-v1.openapi.yaml)
- [Every operation, required role and corresponding app function](api/BLITZ-ENDPOINTS.md)
- [Flutter implementation handover](BLITZ-FLUTTER-HANDOVER.md)

## Architecture and reuse

| App area | Existing component | Implementation status |
|---|---|---|
| BLE commissioning | Private Flutter onboarding | App owns scanning and BLE writes. Real charger validation pending. |
| Inventory | Business site, station, connector and OCPP credential tables, identity generator and scrypt verifier | Extended with a consumer technical tenant and device inventory. Admin pre-registers a serial and supplies an activation code. |
| Device connections | Existing `/ocpp/{identity}` listener, active sockets, OCPP call dispatcher, timeout and reply handling | Shared. A consumer claim additionally requires an authenticated socket and accepted BootNotification. |
| Mobile access | Business portal uses cookies and named users | New opaque mobile tokens, per-installation grants, anti-replay rotation, shares, recovery and ownership transfer. |
| Dashboard | Existing per-connector state, current telemetry, OCPP meter events and transactions | Consumer projection reads stored data. Flosa voltage/temperature are nullable. |
| Commands | Existing remote start/stop, grant validation, transaction IDs and owned pause profile cleanup | Extended for device permissions, durable command IDs, verified capability gates and transaction-specific amp limits. |
| History | Existing OCPP start/stop rows and meter processing | One transaction record per session. A small adjacent row preserves reporting snapshots. Filtering, grouping and consumer file output are new. |
| RFID | Existing authorization and transaction handlers | Device-scoped HMAC lookup supports a person label without creating a portal user. The existing Business RFID table requires a portal user. |
| Scheduling | Existing command path and current WebSocket | New PostgreSQL calendar windows and execution keys. Real local profile and stop behavior require model-specific qualification. |
| Admin and installer | Existing authenticated Superadmin session | Separate API-only inventory. Model/firmware capability evidence gates control. Hardware configuration and firmware installation are reserved. |

## Automatic enrollment

Enable with CV_BLITZ_ENABLED=1 and CV_OCPP_WSS_BASE_URL=wss://ocpp.chargevisor.de/ocpp on the existing server. Keep CV_RFID_HMAC_KEY configured. For automatic inventory creation, generate a separate random 32-byte CV_BLITZ_ENROLLMENT_KEY (unpadded base64url) and keep it exclusively on the backend and trusted issuance system. An unset key permits only previously issued inventory codes. No shared BLE PIN or serial-only fallback exists.

For each device, the trusted issuer computes the activationCode as unpadded base64url HMAC-SHA256 with the decoded key over the UTF-8 bytes of JavaScript JSON.stringify(["blitz-v1", serialNumber, model, maxCurrentA, installationLimitA]). Print the code and these exact fields on a private commissioning card. Use integer limits approved for the device and installation. Treat the card as a bearer credential until activation. BLE may supply the serial, but the phone still needs the individual code. Compare the scanned and BLE serials when both exist.

Example request using placeholder values, with Content-Type application/json, to POST /api/blitz/v1/enroll:

```json
{"serialNumber":"SYNTHETIC-001","model":"BLiTZ","maxCurrentA":16,"installationLimitA":13,"activationCode":"<individual code>","provisioningSecret":"<fresh 32 random bytes as base64url>"}
```

Generate and securely persist provisioningSecret before the first call. Retry unchanged for 15 minutes. A different proof conflicts. First enrollment returns deviceId (=chargerId), chargePointId, ocppVersion, wssUrl, ocpp credentials, installationId, accessToken, refreshToken, expiresIn in seconds, provisioningId, status and expiresAt. For another device include the current access bearer and keep the existing token pair. Before boot the new installation has no rights to the pending charger. Follow steps 3–6 below, using the provisioning secret for status and completion. Refresh expired access tokens via auth/refresh. A completed enrollment consumes the activation code. Use recovery or ownership transfer thereafter. Only a live authenticated socket with an accepted boot can complete activation.

## Provisioning a pre-registered device

1. A WALECTRA Superadmin with a valid portal cookie posts to `admin/devices` with the exact configured portal Origin. Supply `serialNumber`, `model`, `maxCurrentA` (16 or 32) and the approved `installationLimitA`. Distribute the returned random activation code with that unit, for example in a sealed QR card.
2. On the phone, read the serial over BLE, acquire the individual activation code and generate a random 32-byte `provisioningSecret` encoded as unpadded base64url. Store the secret securely before sending the request. Send the following JSON to `POST provisioning/start`. An already signed-in installation includes its access bearer to add another wallbox.

   ```json
   {
     "serialNumber": "SYNTHETIC-001",
     "activationCode": "<individual code from the package>",
     "provisioningSecret": "<32 bytes generated on this phone>"
   }
   ```

3. Save `provisioningId`. Write the returned `ocpp.host`, `port`, `path`, TLS setting, username and password into the wallbox using the BLE adapter. Treat the returned path as complete. WLAN credentials travel directly between phone and charger. The REST API does not require them.
4. Poll `GET provisioning/{id}/status` with `Authorization: Bearer <provisioningSecret>`. Start at 2 seconds and back off if the app goes to the background. The claim window lasts 15 minutes. A retry of start with the same code and proof returns the same OCPP credentials during the window. A competing claim receives a conflict.
5. On `boot_verified`, send `POST provisioning/{id}/complete` with the same proof. Save installation ID, access token, refresh token and recovery code atomically. An existing installation keeps its mobile session. A retry recovers an initial completion response during the claim window while its tokens are still current. Present the recovery code for storage outside the phone. Clear transient provisioning/OCPP secrets from the app after commissioning. A cancelled or expired claim can be restarted with the unused activation code.
6. Read `GET chargers`, choose the returned ID and use `GET chargers/{id}/live`. Keep tokens in Keychain/Keystore-backed storage. Avoid recording bodies, QR data, Authorization headers or BLE credentials in analytics and crash reports.

## Mobile access lifecycle

Use the access token as an HTTPS bearer. Its lifetime is ten minutes. Send the refresh token in JSON to `POST auth/refresh` before expiry or once after a 401. Serialize refresh calls within the app and persist both replacements together. A lost refresh response can require recovery. `POST auth/logout` revokes the installation session.

Owners create single-use share codes for members or viewers. Codes expire in ten minutes. A second phone posts the code to `shares/{id}/accept`; an existing installation can present its bearer. Owners list and revoke grants under `chargers/{id}/access`. Members can operate the charger, viewers can read it, installers have a distinct technical grant issued by WALECTRA. A non-owner can leave through `DELETE chargers/{id}`.

### Reopen a wallbox from the same phone

When opening a known wallbox, BLiTZ checks `GET chargers` and runs the normal token refresh on HTTP 401. A WALECTRA superadmin can approve the dedicated app reconnect for an activated BLiTZ wallbox whose existing owner installation is revoked and still has an unexpired refresh token. The owner's phone must still hold that token in secure storage. This procedure works across BLiTZ firmware versions because it uses the app and server only. Other ChargeVisor products, new phones, and installations whose refresh token is missing or expired use their established access or recovery process.

1. As an authenticated WALECTRA superadmin, confirm the owner request and match the serial to the existing inventory entry returned by `GET admin/devices`. Send an empty JSON object to `POST admin/devices/{chargerId}/app-reconnect` under the portal session with the configured Origin. Record the returned expiry, which is 60 minutes after approval.
2. On the existing phone, tap the previously assigned wallbox or **Wallbox öffnen**. If the normal refresh was rejected, BLiTZ sends `serialNumber`, the retained `refreshToken`, and a separate random 32-byte base64url `requestSecret` to `POST auth/app-reconnect`. BLiTZ stores the request secret before sending and reuses it on retry.
3. ChargeVisor checks the approval and previous session proof, issues fresh tokens, and binds the existing owner grant and its schedules for that charger to the new installation. A retry with the same proof returns the same valid session during the initial token lifetime. Once BLiTZ saves the returned session, it opens **Start** for the returned charger ID.

Both approval and completion are audited. The endpoint returns the charger ID and app tokens only. Details on rollout and verification are in the [support runbook](BLITZ-APP-RECONNECT.md).

For a lost phone, send the serial and recovery code to `devices/recover`. Save the replacement recovery code and new tokens, then write the returned replacement OCPP credentials to the charger over BLE. Recovery replaces the owner's grant on this charger. Review other shared grants separately. For a sale, the owner creates an ownership-transfer invitation. Accept it while the charger has no active transaction or pending command. The new owner receives a recovery code and fresh OCPP credentials. Prior grants, invitations, schedules, cards and current tariffs are cleared for this charger. Reads of charging history are bounded to the new ownership epoch and high-water transaction ID.

## Live screen and controls

Poll live data while the screen is visible, for example every 10 seconds. Observe `online`, `stale`, measurement timestamps and individual nullable fields. Use W, Wh, A, V, degrees Celsius and seconds. Use `null` for the unavailable display state. Measured zero is a valid value. The active phase count requires current samples for all three phases. A heartbeat can be fresh while an energy or current sample is old.

Check `GET chargers/{id}/capabilities` before enabling a control. Only `true` means verified. WALECTRA can record tested flags for the individual device after boot. A firmware version change clears that device's verified flags. Current Flosa flags start unknown. Send a stable, random `Idempotency-Key` for each user action, reusing it for its retries. Poll the returned command ID. Example sequence:

```text
GET  chargers/{id}/capabilities
POST chargers/{id}/commands/start       Idempotency-Key: <operation A>
GET  commands/{commandId}
GET  chargers/{id}/live
PUT  chargers/{id}/current-limit        Idempotency-Key: <operation B>   {"amps":13}
POST chargers/{id}/commands/stop        Idempotency-Key: <operation C>
GET  commands/{commandId}
GET  sessions?chargerId={id}&limit=50
```

The app distinguishes the user's request, the backend request, OCPP acceptance, effective offered current and measured phase currents. Accepted 13 A and measured 6 A are compatible. `confirmedLimitA` remains null without independent profile-specific evidence. ChargeVisor never dispatches a queued offline start/stop on reconnect. A timeout means the outcome can be uncertain. Check the latest device state before initiating a new command. Pause/resume, remote unlock, current profiles and reset all have capability gates. Read the status in the command body even after an HTTP 200.

## History, reports and tariffs

Session IDs are decimal strings. The inclusive `from` and exclusive `to` boundaries select the **start** of a transaction. A session crossing midnight remains one record. Specify explicit timestamps with UTC offset, or use `period=7d|30d|month|year` and an IANA `timezone`. List, summary and exports share the same selection query. Use `offset` and the returned `nextOffset`. Session pages allow at most 100 records. Exports allow 2,000 rows and run on a worker thread with one report worker at a time.

`PUT chargers/{id}/tariff` accepts a decimal string, for example `{"pricePerKwh":"0.3500","currency":"EUR"}`. The tariff in effect at session start is snapshotted. Unknown charges remain null. Monetary totals are grouped by currency. Named RFID associations are snapshotted along with each transaction. CSV uses UTF-8 BOM, semicolons, German decimals and spreadsheet formula protection. XLSX uses typed dates and numbers, frozen headers and a filter. PDF uses the BLiTZ wordmark, per-session detail, totals and the WALECTRA footer.

## RFID, scheduling and installer

Open the RFID learn window, present the tag, poll the window and then submit its `learnId` with a label. A read during the 60-second window is captured without granting charging. The API returns a card UUID for filtering. It does not disclose the raw NFC identifier. Smartphone NFC scanning, charger-local authorization lists and offline revocation require hardware verification.

Schedules use ISO weekdays 1–7, local HH:mm start/end, an IANA zone and an amp limit. For overnight schedules the weekday is the start day. Overlapping enabled windows and conflicting time zones on one charger are rejected. The server ticks every 15 seconds. A unique local-date execution record prevents duplicate starts on retries or repeated wall-clock times. Missed start minutes are skipped. Server-side dispatch requires remote start/stop and a qualified embedded TxProfile. The planned transaction profile includes a terminal zero-amp period. Window closure targets the specific schedule-started transaction. Local behavior across complete server or network outages must be qualified on Flosa before enabling this capability.

Network/firmware/diagnostic reads report available evidence. Configuration writes and firmware update return `FEATURE_UNVERIFIED` for an installer. Phase switching, BLE proof of possession, local lists, EEBUS, PLC, ISO 15118 and §14a controls need an approved interface and hardware tests. No BLE protocol details or vendor credentials are part of this repository.

## Integration testing and operations

Set `CV_BLITZ_ENABLED=1` on an isolated instance with a configured database, HTTPS public URL, WSS base URL and existing RFID HMAC configuration. Initialization applies the additive SQL migration before the API accepts traffic. Tests use disposable loopback PostgreSQL, synthetic serials, an emulated charger and the existing OCPP implementation. Run the workflow `BLiTZ consumer integration` or supply an empty loopback `chargevisor_ci` database and run `npm ci`, `npm test`, then `node scripts/blitz-consumer-ci.mjs` with Python, PyYAML and jsonschema available. Never point fixtures at real hardware. Stable application failures use `error.code` and `error.requestId`; localize by code. Back off on 429. Treat a 409 as a state or capability conflict.

The phased rollout requires an isolated TLS deployment, Flutter integration, physical BLE provisioning, field confirmation of meter units and phase labels, hardware command and schedule qualification, and load testing. The production plan observed during development has one 0.5-CPU, 512-MiB Node instance. Existing hourly metrics for the 24 hours ending 7 Dec 2026 08:00 UTC reached about 164 MiB of memory. That baseline cannot establish capacity for hundreds of new WebSockets, polling phones and concurrent exports. Measure sockets, OCPP reply latency, RSS, pool wait, event growth and reporting latency under the intended load before rollout.

High-frequency consumer events are pruned in hourly batches after 90 days. The consumer audit log uses a 365-day window. These are engineering defaults for review. Owners can permanently erase completed sessions and their personal reporting snapshots for their own ownership period using the history endpoint. This requires the recovery code and explicit confirmation, and is blocked during charging or pending profile cleanup. Device telemetry, audit, access and cards have separate lifecycles. Organization-wide retention and erasure policy, field evidence for installer actions and fleet-scale qualification remain release items. Admin retirement blocks access and credentials while retaining historical records. The existing standalone BLiTZ service and data migration require a separate cutover decision and rollback plan.

Scheduled sessions retain their programmed end. A manual current-limit change during such a session is rejected. Before enabling pause/resume, verify that the firmware supports a higher-priority pause profile and restores the underlying limit on resume.

## Account-free BLE commissioning

The app can use POST `provisioning/start` with `serialNumber`, `provisioningSecret` and `deviceProof`. The legacy activation and signed enrollment paths stay available. No portal session is involved. ChargeVisor looks up an exact serial in the protected, server-only `CV_BLITZ_BLE_INVENTORY` JSON object and creates a station only after validating the proof. A serial on its own grants no rights. The model and electrical limits always come from approved inventory. A valid proof shows knowledge of a key. It cannot attest to genuine hardware.

For each sample, prepare a private JSON array outside the working tree. Each record contains the exact serialNumber without the BLE prefix, model, maxCurrentA (16 or 32), the installationLimitA approved for the site, deviceKey and phoneHash. The latter is the lowercase SHA-256 hex digest of the UTF-8 phone provisioning secret shown in the pilot diagnostics as Einrichtungskennung. Approve the fingerprint directly with the authorized tester. Never request the phone secret. If a key has been shared, is weak or has appeared in logs, require the phone binding. Only for a confirmed unique high-entropy factory key (at least 128 random bits) may the issuer omit phoneHash and set uniqueDeviceKey to true.

Run the following on a trusted issuance machine using private files and a new output path. Never log the input, output or API payloads.

```sh
umask 077
node scripts/blitz-inventory.mjs < "$PRIVATE_INPUT" > "$NEW_PRIVATE_OUTPUT"
```

The output contains the complete inventory to store as a backend secret. Preserve existing entries during updates. Keep the RFID, WSS and BLiTZ settings described above. Apply changes during an approved maintenance window because restarting the OCPP server interrupts sockets. Validate on a dedicated test device before rollout. The feature fails closed if no record matches. Do not remove the record during pending commissioning.

The verifier is HMAC-SHA256 with the UTF-8 device key over `blitz-device-v1/{serial}`. Keep this verifier as a secret. The phone signs `blitz-start-v1/{serial}/{provisioningSecret}` using the raw verifier bytes. Both outputs use unpadded base64url. Preserve exact case and send neither the original key nor the verifier. On first enrollment, persist the installation tokens from completion. Ownership requires an accepted boot on the live authenticated connection. The existing per-firmware capability checks still apply to remote commands.
