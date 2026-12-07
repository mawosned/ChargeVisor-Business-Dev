BEGIN;
SELECT pg_advisory_xact_lock(hashtext('cv-blitz-migration-001'));
ALTER TABLE cv_tenants ADD COLUMN IF NOT EXISTS product text NOT NULL DEFAULT 'business' CHECK(product IN ('business','blitz'));
CREATE TABLE IF NOT EXISTS blitz_devices (
  id uuid PRIMARY KEY, serial text NOT NULL UNIQUE, model text NOT NULL, max_a int NOT NULL CHECK(max_a IN (16,32)),
  installation_a int NOT NULL CHECK(installation_a BETWEEN 6 AND max_a), name text NOT NULL,
  tenant_id uuid NOT NULL UNIQUE REFERENCES cv_tenants, station_id uuid NOT NULL UNIQUE,
  point_id uuid NOT NULL UNIQUE, identity text UNIQUE NOT NULL REFERENCES cv_ocpp_credentials,
  FOREIGN KEY(station_id,tenant_id) REFERENCES cv_stations(id,tenant_id),
  FOREIGN KEY(point_id,tenant_id) REFERENCES cv_chargepoints(id,tenant_id),
  retired boolean NOT NULL DEFAULT false, verified_firmware text, activation_hash text UNIQUE, recovery_hash text UNIQUE, blocked boolean NOT NULL DEFAULT false,
  owned_at timestamptz, history_after bigint NOT NULL DEFAULT 0, capabilities jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS blitz_installations (
  id uuid PRIMARY KEY, access_hash text UNIQUE NOT NULL, refresh_hash text UNIQUE NOT NULL,
  access_until timestamptz NOT NULL, refresh_until timestamptz NOT NULL, revoked boolean DEFAULT false NOT NULL
);
CREATE TABLE IF NOT EXISTS blitz_access (
  id uuid PRIMARY KEY, device_id uuid REFERENCES blitz_devices NOT NULL,
  installation_id uuid REFERENCES blitz_installations NOT NULL, role text NOT NULL CHECK(role IN ('owner','member','viewer','installer')),
  UNIQUE(device_id,installation_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS blitz_owner ON blitz_access(device_id) WHERE role='owner';
CREATE INDEX IF NOT EXISTS blitz_installation_access ON blitz_access(installation_id);
CREATE TABLE IF NOT EXISTS blitz_provisioning (
  id uuid PRIMARY KEY, device_id uuid NOT NULL UNIQUE REFERENCES blitz_devices, proof_hash text NOT NULL,
  installation_id uuid NOT NULL, state text NOT NULL CHECK(state IN ('pending','completed','cancelled')),
  boot_at timestamptz, expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS blitz_invites (
  id uuid PRIMARY KEY, device_id uuid NOT NULL REFERENCES blitz_devices, code_hash text UNIQUE NOT NULL,
  role text NOT NULL CHECK(role IN ('owner','member','viewer')), expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS blitz_tariffs (
  id bigserial PRIMARY KEY, device_id uuid NOT NULL REFERENCES blitz_devices, price numeric(12,6) NOT NULL,
  currency char(3) NOT NULL, valid_from timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS blitz_tariff_time ON blitz_tariffs(device_id,valid_from DESC);
CREATE TABLE IF NOT EXISTS blitz_commands (
  id uuid PRIMARY KEY, device_id uuid NOT NULL REFERENCES blitz_devices, installation_id uuid NOT NULL REFERENCES blitz_installations,
  idem text NOT NULL, action text NOT NULL, requested_a int, status text NOT NULL, error text,
  transaction_id bigint, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(installation_id,device_id,idem)
);
CREATE UNIQUE INDEX IF NOT EXISTS blitz_command_inflight ON blitz_commands(device_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS blitz_device_commands_time ON blitz_commands(device_id,created_at DESC);
CREATE INDEX IF NOT EXISTS blitz_capability_meter_lookup ON cv_ocpp_events(identity,created_at DESC,id DESC) WHERE action='MeterValues';
CREATE TABLE IF NOT EXISTS blitz_audit (
  id bigserial PRIMARY KEY, device_id uuid REFERENCES blitz_devices, actor_id uuid, action text NOT NULL,
  happened_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS blitz_cards (
  id uuid PRIMARY KEY, device_id uuid NOT NULL REFERENCES blitz_devices, tag_hash text NOT NULL,
  label text NOT NULL, person text, enabled boolean NOT NULL DEFAULT true, UNIQUE(device_id,tag_hash)
);
CREATE TABLE IF NOT EXISTS blitz_learn (
  id uuid PRIMARY KEY, device_id uuid UNIQUE NOT NULL REFERENCES blitz_devices, expires_at timestamptz NOT NULL,
  tag_hash text
);
CREATE TABLE IF NOT EXISTS blitz_schedules (
  id uuid PRIMARY KEY, device_id uuid NOT NULL REFERENCES blitz_devices,
  settings jsonb NOT NULL, enabled boolean NOT NULL DEFAULT false
);
ALTER TABLE blitz_schedules ADD COLUMN IF NOT EXISTS installation_id uuid REFERENCES blitz_installations;
CREATE INDEX IF NOT EXISTS blitz_enabled_schedules ON blitz_schedules(device_id) WHERE enabled;
CREATE TABLE IF NOT EXISTS blitz_schedule_runs (
  schedule_id uuid NOT NULL REFERENCES blitz_schedules ON DELETE CASCADE,
  local_day date NOT NULL, command_id uuid REFERENCES blitz_commands,
  ends_at timestamptz NOT NULL, status text NOT NULL, PRIMARY KEY(schedule_id,local_day)
);
CREATE TABLE IF NOT EXISTS blitz_session_details (
  transaction_id bigint PRIMARY KEY REFERENCES cv_ocpp_transactions, card_label text, person text, charger_name text,
  peak_w numeric, currency char(3), command_id uuid REFERENCES blitz_commands
);
COMMIT;
