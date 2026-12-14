# BLiTZ app endpoint map

Base path `/api/blitz/v1/`. The feature branch implements the following contract. Configuration writes and firmware updates currently return a hardware capability error.

| Method | Relative path | App operation | Permission |
|---|---|---|---|
| POST | `enroll` | Automatic inventory and commissioning | Individual signed activation proof or inventory code, optional existing mobile bearer |
| POST | `provisioning/start` | Start or resume onboarding | Device proof for approved BLE inventory or legacy activation proof |
| GET | `provisioning/{id}/status` | Status onboarding | One-time provisioning session proof |
| POST | `provisioning/{id}/complete` | Complete onboarding | One-time provisioning session proof |
| POST | `provisioning/{id}/cancel` | Cancel onboarding | One-time provisioning session proof |
| POST | `auth/refresh` | Rotate both mobile tokens | Valid refresh token |
| POST | `auth/app-reconnect` | Open one approved charger with a new app session | Active support approval and the retained refresh token of the revoked owner installation |
| POST | `auth/logout` | Revoke this installation session | Owner, Member or Viewer or Installer |
| POST | `devices/recover` | Recover ownership and rotate credentials | Device recovery code |
| GET | `chargers` | List accessible chargers | Owner, Member or Viewer or Installer |
| GET | `chargers/{id}` | Read charger | Owner, Member or Viewer or Installer |
| PATCH | `chargers/{id}` | Rename charger | Owner |
| DELETE | `chargers/{id}` | Leave shared charger | Member, Viewer or Installer |
| POST | `chargers/{id}/share` | Create single-use share | Owner |
| POST | `chargers/{id}/ownership-transfer` | Create transfer invitation | Owner |
| POST | `shares/{id}/accept` | Accept shares | Holder of a valid code |
| POST | `ownership-transfers/{id}/accept` | Accept ownership-transfers | Holder of a valid code |
| GET | `chargers/{id}/access` | List access grants | Owner |
| DELETE | `chargers/{id}/access/{accessId}` | Revoke delegated access | Owner |
| GET | `chargers/{id}/live` | Read cached OCPP measurements | Owner, Member or Viewer or Installer |
| POST | `chargers/{id}/commands/start` | Request start | Owner or Member |
| POST | `chargers/{id}/commands/stop` | Request stop | Owner or Member |
| POST | `chargers/{id}/commands/pause` | Request pause | Owner or Member |
| POST | `chargers/{id}/commands/resume` | Request resume | Owner or Member |
| POST | `chargers/{id}/commands/reset` | Request reset | Owner or Installer |
| POST | `chargers/{id}/commands/unlock` | Request unlock | Owner or Installer |
| PUT | `chargers/{id}/current-limit` | Request current-limit | Owner or Member |
| GET | `commands/{id}` | Check command outcome | Owner, Member or Viewer or Installer |
| DELETE | `chargers/{id}/history` | Permanently erase completed sessions for the current ownership period | Owner with recovery proof and explicit confirmation |
| GET | `sessions` | List sessions | Owner, Member or Viewer |
| GET | `sessions/{transactionId}` | Read one charging session | Owner, Member or Viewer |
| GET | `sessions/summary` | Summarize matching sessions | Owner, Member or Viewer |
| GET | `sessions/export` | Export up to 2,000 matching sessions | Owner, Member or Viewer |
| GET | `chargers/{id}/rfid` | List authorized RFID cards | Owner, Member or Viewer |
| POST | `chargers/{id}/rfid` | Add a manual or learned card | Owner |
| PATCH | `chargers/{id}/rfid/{tagId}` | Update card | Owner |
| DELETE | `chargers/{id}/rfid/{tagId}` | Remove a card | Owner |
| POST | `chargers/{id}/rfid/learn` | Open 60-second learning window | Owner |
| GET | `chargers/{id}/rfid/learn/{learnId}` | Read learning status | Owner |
| POST | `chargers/{id}/rfid/learn/{learnId}/cancel` | Close learning window | Owner |
| GET | `chargers/{id}/schedules` | List calendar windows | Owner, Member or Viewer |
| POST | `chargers/{id}/schedules` | Save calendar window | Owner |
| PATCH | `chargers/{id}/schedules/{scheduleId}` | Save calendar window | Owner |
| DELETE | `chargers/{id}/schedules/{scheduleId}` | Remove calendar window | Owner |
| GET | `chargers/{id}/tariff` | Read latest tariff | Owner, Member or Viewer |
| PUT | `chargers/{id}/tariff` | Append tariff effective now | Owner |
| GET | `chargers/{id}/tariff/history` | Read up to 500 prior tariffs | Owner, Member or Viewer |
| GET | `chargers/{id}/capabilities` | Read capabilities | Owner, Member or Viewer or Installer |
| GET | `chargers/{id}/configuration` | Read configuration | Owner, Member or Viewer or Installer |
| GET | `chargers/{id}/network` | Read network | Owner, Member or Viewer or Installer |
| GET | `chargers/{id}/diagnostics` | Read diagnostics | Owner or Installer |
| GET | `chargers/{id}/firmware` | Read firmware | Owner, Member or Viewer or Installer |
| PATCH | `chargers/{id}/configuration` | Reserved hardware operation | Installer |
| POST | `chargers/{id}/firmware/update` | Reserved hardware operation | Installer |
| GET | `admin/devices` | List consumer inventory | WALECTRA Superadmin with a portal session |
| POST | `admin/devices` | Register a consumer device | WALECTRA Superadmin with a portal session |
| PATCH | `admin/devices/{id}` | Block, reactivate or record verified capabilities | WALECTRA Superadmin with a portal session |
| POST | `admin/devices/{id}/activation-code` | activation-code | WALECTRA Superadmin with a portal session |
| POST | `admin/devices/{id}/installer` | installer | WALECTRA Superadmin with a portal session |
| POST | `admin/devices/{id}/app-reconnect` | Approve app access for 60 minutes | WALECTRA Superadmin with a portal session and exact portal origin |
| POST | `admin/devices/{id}/retire` | retire | WALECTRA Superadmin with a portal session |
