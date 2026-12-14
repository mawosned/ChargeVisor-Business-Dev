BEGIN;
SELECT pg_advisory_xact_lock(hashtext('cv-blitz-migration-003'));
ALTER TABLE blitz_app_reconnect
  ADD COLUMN IF NOT EXISTS request_reference text CHECK (request_reference ~ '^[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS uses_existing_session boolean NOT NULL DEFAULT false;
COMMIT;
