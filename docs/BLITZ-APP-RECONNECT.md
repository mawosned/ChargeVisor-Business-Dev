# BLiTZ app access for a previously assigned wallbox

BLiTZ grants access to the app installation under roles such as owner and member. Users can commission and use a BLiTZ wallbox with an installation credential. Portal accounts serve the separate WALECTRA support workflow. The wallbox uses its own OCPP credentials to connect to ChargeVisor, and the dashboard uses the phone's access token to call the consumer API.

## Support procedure

1. Verify the owner's request through the existing support channel. Match the serial to one record under the authenticated `GET /api/blitz/v1/admin/devices` inventory. Use its BLiTZ charger UUID as `{id}`.
2. On the iPhone, the owner taps **Wallbox öffnen**. BLiTZ first checks its usual app session and attempts any existing reconnect approval. If online access is unavailable, the owner chooses **Freigabe-Referenz kopieren** and sends that reference through the verified support channel.
3. With the WALECTRA superadmin portal session and exact portal Origin, send `POST /api/blitz/v1/admin/devices/{id}/app-reconnect` with `{"requestReference":"<reference from the phone>"}`. The response contains the charger ID and the 60-minute expiry. The server requires an activated, unblocked charger and a revoked owner installation. The owner taps **Wallbox öffnen** again on the same iPhone and lands on **Start** for the existing charger.
4. Confirm the completion audit event `app_reconnect_completed` for the same charger as the `app_reconnect_approved` event. Verify access from the phone and confirm the existing ChargeVisor OCPP connection.

For an unavailable approval, check the selected charger, approval expiry and app version. A support approval applies to the app that generated its reference. After an app reinstall, gather the new reference through the verified owner channel. The earlier reconnect route still accepts an empty approval body for the previous owner installation with an unexpired retained refresh token.

## Data and deployment

Migration `003-app-reconnect-reference.sql` adds the reference and the session mode to the expiring-approval table created by migration 002. The reference is SHA-256 over `blitz-app-reconnect-v1/<lowercase serial>/<request secret>`, with the random 32-byte request secret held in the app's secure store. Support receives the reference for comparison. Proving possession of the separate secret is required to redeem it.

Each successful redemption runs in a transaction. It moves one owner grant and rebinds that grant's schedule references. ChargeVisor can add the grant to the verified phone's current app session or issue a fresh app installation. The response on a new session includes app tokens and the existing charger ID. Retries use the original proof and session. The old installation remains revoked.

Release the backend and verify its live commit before relying on the flow from a released app. The backend integration fixture checks that the original charger socket stays open during app reconnect, that its OCPP credential hash is identical, and that unrelated chargers stay inaccessible. For an application rollback, use the previous verified Render deploy. The additive table can remain in place. Check the service's OCPP reconnections and telemetry after the Render rollout.

Use the [OpenAPI contract](api/blitz-v1.openapi.yaml) for request and response fields. Keep portal cookies, refresh tokens and app request secrets in their authorized credential stores.
