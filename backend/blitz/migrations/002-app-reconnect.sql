BEGIN;
SELECT pg_advisory_xact_lock(hashtext('cv-blitz-migration-002'));
CREATE TABLE IF NOT EXISTS blitz_app_reconnect (
  device_id uuid PRIMARY KEY REFERENCES blitz_devices,
  previous_installation_id uuid NOT NULL REFERENCES blitz_installations,
  expires_at timestamptz NOT NULL,
  next_installation_id uuid REFERENCES blitz_installations,
  retry_hash text,
  CHECK ((next_installation_id IS NULL) = (retry_hash IS NULL))
);
COMMIT;
