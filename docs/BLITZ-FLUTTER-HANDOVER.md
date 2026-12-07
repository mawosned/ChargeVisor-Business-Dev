# Prompt for the private Flutter project

Integrate the native BLiTZ Flutter app with the Consumer v1 API on the ChargeVisor feature branch. Read [the app integration guide](BLITZ-APP-INTEGRATION.md), [the endpoint map](api/BLITZ-ENDPOINTS.md) and [the OpenAPI contract](api/blitz-v1.openapi.yaml). Use a configurable test base URL. Start with the existing BlitzDemoStore and identify every demo-only consumer before replacing it with a typed API repository. Preserve the native UI and existing private BLE adapter.

Implement registration-free commissioning, Keychain/Keystore-backed token rotation, owned/shared charger selection, stale-aware dashboard, command idempotency, history and exports, RFID learning, tariffs, schedules and capability-gated installer controls. Preserve the exact WSS path returned by provisioning. Keep a recoverable commissioning secret across interruptions. Treat a timeout as an unknown outcome. Reuse an existing installation bearer to add additional devices. Handle recovery and transfer by reconfiguring the rotated device credentials over BLE. Display unavailable measurements as unknown.

Start with synthetic data and a disposable backend. Verify Flutter contract tests and the device lifecycle before producing test builds. Conduct BLE, OCPP, report and current-control acceptance tests on an explicitly designated BLiTZ test unit. Report app changes, test results and outstanding hardware gates. Production rollout, shutdown of the old backend and migration of any real records require separate approval.

Keep history erasure separate from removing a shared charger. Only present it to the owner, require explicit confirmation and the current recovery code, then call the documented DELETE history endpoint. Never log the recovery header.
