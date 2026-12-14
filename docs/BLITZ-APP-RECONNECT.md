# BLiTZ app access for a previously assigned wallbox

BLiTZ grants access to the app installation under roles such as owner and member. Users can commission and use a BLiTZ wallbox with an installation credential. Portal accounts serve the separate WALECTRA support workflow. The wallbox uses its own OCPP credentials to connect to ChargeVisor, and the dashboard uses the phone's access token to call the consumer API.

## Support procedure

1. Verify the owner's request through the existing support channel. Match the serial to one record under the authenticated `GET /api/blitz/v1/admin/devices` inventory. Use its BLiTZ charger UUID as `{id}`.
2. With the WALECTRA superadmin portal session and exact portal Origin, send `POST /api/blitz/v1/admin/devices/{id}/app-reconnect`. The response contains the charger ID and the 60-minute expiry. The server requires an activated, unblocked charger and a revoked owner installation whose refresh token is still in its validity window.
3. Ask the owner to open the existing wallbox in an up-to-date BLiTZ app on the same phone. The app attempts normal renewal first and uses the approved reconnect if renewal returns HTTP 401. The owner can then use **Start** for the existing charger.
4. Confirm the completion audit event `app_reconnect_completed` for the same charger as the `app_reconnect_approved` event. Verify access from the phone and confirm the existing ChargeVisor OCPP connection.

For an unavailable approval, check the selected charger, approval expiry and app version. A different phone or a fresh installation with an empty credential store needs a separately authorized access path. A valid existing app session continues to open its authorized chargers through the usual inventory API. The reconnect approval covers one BLiTZ owner grant. Restoring several grants on a retired app installation requires a separate support workflow.

## Data and deployment

Migration `002-app-reconnect.sql` adds a table for expiring approvals and completion state. Each successful request runs in a transaction. It issues a fresh app installation, moves one existing owner grant and rebinds that grant's schedule references. It retains the existing ownership period and identity. The endpoint returns the charger ID and the app session. The old installation remains revoked. A retry is tied to both original secrets and the original issued session, so it cannot create a second grant or reset tokens after they rotate.

Release the backend and verify its live commit before relying on the flow from a released app. The backend integration fixture checks that the original charger socket stays open during app reconnect, that its OCPP credential hash is identical, and that unrelated chargers stay inaccessible. For an application rollback, use the previous verified Render deploy. The additive table can remain in place. Check the service's OCPP reconnections and telemetry after the Render rollout.

Use the [OpenAPI contract](api/blitz-v1.openapi.yaml) for request and response fields. Keep portal cookies, refresh tokens and app request secrets in their authorized credential stores.
