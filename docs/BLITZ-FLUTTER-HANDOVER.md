# Prompt for the private Flutter project

Integrate the native BLiTZ Flutter app with the Consumer v1 API on the ChargeVisor feature branch. Read [the app integration guide](BLITZ-APP-INTEGRATION.md), [the endpoint map](api/BLITZ-ENDPOINTS.md) and [the OpenAPI contract](api/blitz-v1.openapi.yaml). Use a configurable test base URL. Start with the existing BlitzDemoStore and identify every demo-only consumer before replacing it with a typed API repository. Preserve the native UI and existing private BLE adapter.

Implement registration-free commissioning, Keychain/Keystore-backed token rotation, owned/shared charger selection, stale-aware dashboard, command idempotency, history and exports, RFID learning, tariffs, schedules and capability-gated installer controls. Preserve the exact WSS path returned by provisioning. Keep a recoverable commissioning secret across interruptions. Treat a timeout as an unknown outcome. Reuse an existing installation bearer to add additional devices. Handle recovery and transfer by reconfiguring the rotated device credentials over BLE. Display unavailable measurements as unknown.

To open an assigned wallbox after a rejected normal refresh, use the [support-approved app reconnect](BLITZ-APP-INTEGRATION.md#reopen-a-wallbox-from-the-same-phone). Persist the request secret until the replacement tokens are saved in Keychain or Keystore. If support approval is unavailable, display the missing online grant and keep the verified Bluetooth view available.

Start with synthetic data and a disposable backend. Verify Flutter contract tests and the device lifecycle before producing test builds. Conduct BLE, OCPP, report and current-control acceptance tests on an explicitly designated BLiTZ test unit. Report app changes, test results and outstanding hardware gates. Production rollout, shutdown of the old backend and migration of any real records require separate approval.

Keep history erasure separate from removing a shared charger. Only present it to the owner, require explicit confirmation and the current recovery code, then call the documented DELETE history endpoint. Never log the recovery header.
Use POST enroll for automatic commissioning with the individual signed activation card. Save the first token pair securely, then verify boot and complete provisioning with the original phone proof. See the integration guide.

## BLE inventory flow

For the account-free pilot use the deviceProof variant of provisioning/start described in the integration guide. Retain the same per-serial phone secret and provisioning ID in secure storage until the recovery code is saved. Check status and completion before a new write. The initial token pair arrives on completion. Keep the previous token pair when adding a charger to an existing installation. No administrator credentials or electrical ratings belong in this flow on the phone.
