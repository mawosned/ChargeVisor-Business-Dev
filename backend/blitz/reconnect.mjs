import { randomUUID } from "node:crypto";
import { audit, derive, digest, fail, one, session, tokens, validSecret } from "./common.mjs";

export async function approveAppReconnect(db, charger, actor, reference = null) {
  if (reference !== null && (typeof reference !== "string" || !/^[0-9a-f]{64}$/.test(reference)))
    fail(400, "INVALID_APP_REFERENCE");
  if (!charger.owned_at || charger.blocked || charger.retired)
    fail(409, "APP_RECONNECT_UNAVAILABLE");
  const owner = await one(
    db,
    `SELECT i.id FROM blitz_access a JOIN blitz_installations i ON i.id=a.installation_id
    WHERE a.device_id=$1 AND a.role='owner' AND i.revoked AND ($2 OR i.refresh_until>now())
    FOR SHARE OF a,i`,
    [charger.id, reference !== null],
  );
  if (!owner) fail(409, "APP_RECONNECT_UNAVAILABLE");
  const approval = await one(
    db,
    `INSERT INTO blitz_app_reconnect(device_id,previous_installation_id,expires_at,request_reference)
    VALUES($1,$2,now()+interval '60 minutes',$3)
    ON CONFLICT(device_id) DO UPDATE SET previous_installation_id=excluded.previous_installation_id,
      expires_at=excluded.expires_at,next_installation_id=NULL,retry_hash=NULL,
      request_reference=excluded.request_reference,uses_existing_session=false
    RETURNING expires_at AS "expiresAt"`,
    [charger.id, owner.id, reference],
  );
  await audit(db, charger.id, actor, "app_reconnect_approved");
  return { chargerId: charger.id, ...approval };
}

export async function reconnectApp(db, req, body) {
  const { serialNumber, refreshToken, requestSecret } = body;
  const denied = () => fail(403, "APP_RECONNECT_UNAVAILABLE");
  if (typeof serialNumber !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(serialNumber) ||
      (refreshToken !== undefined && !validSecret(refreshToken)) || !validSecret(requestSecret)) denied();
  const charger = await one(
    db,
    `SELECT id FROM blitz_devices WHERE lower(serial)=lower($1) AND owned_at IS NOT NULL
    AND NOT blocked AND NOT retired
    AND (SELECT count(*) FROM blitz_devices WHERE lower(serial)=lower($1))=1 FOR UPDATE`,
    [serialNumber],
  );
  if (!charger) denied();
  const approval = await one(
    db,
    `SELECT r.* FROM blitz_app_reconnect r JOIN blitz_installations i ON i.id=r.previous_installation_id
    WHERE r.device_id=$1 AND r.expires_at>now() AND i.revoked
    AND ((r.request_reference IS NULL AND i.refresh_hash=$2 AND i.refresh_until>now())
      OR r.request_reference=$3) FOR UPDATE OF r`,
    [charger.id, refreshToken ? digest(refreshToken) : null,
      digest("blitz-app-reconnect-v1/" + serialNumber.toLowerCase() + "/" + requestSecret)],
  );
  if (!approval) denied();

  const signedIn = approval.request_reference && req.headers.authorization
    ? await session(db, req, true) : null;
  const installationId = approval.next_installation_id ?? signedIn ?? randomUUID();
  const proof = approval.request_reference ? requestSecret : refreshToken + requestSecret;
  const accessToken = derive(proof, installationId, "app-reconnect/access");
  const nextRefreshToken = derive(proof, installationId, "app-reconnect/refresh");
  const retryHash = digest(requestSecret);
  if (approval.next_installation_id) {
    if (approval.retry_hash !== retryHash) denied();
    if (approval.uses_existing_session) {
      if (signedIn !== installationId) denied();
      const owner = await one(
        db, "SELECT 1 FROM blitz_access WHERE device_id=$1 AND installation_id=$2 AND role='owner'",
        [charger.id, installationId],
      );
      if (!owner) denied();
      return { chargerId: charger.id, installationId };
    }
    const active = await one(
      db,
      `SELECT floor(extract(epoch FROM (i.access_until-now())))::int AS "expiresIn"
      FROM blitz_installations i JOIN blitz_access a ON a.installation_id=i.id
      WHERE i.id=$1 AND i.access_hash=$2 AND i.refresh_hash=$3 AND NOT i.revoked AND i.access_until>now()
      AND a.device_id=$4 AND a.role='owner' FOR SHARE OF a,i`,
      [installationId, digest(accessToken), digest(nextRefreshToken), charger.id],
    );
    if (!active) denied();
    return { chargerId: charger.id, installationId, accessToken, refreshToken: nextRefreshToken, ...active };
  }

  const issued = signedIn
    ? { installationId }
    : await tokens(db, installationId, accessToken, nextRefreshToken);
  const moved = await db.query(
    `UPDATE blitz_access SET installation_id=$3
    WHERE device_id=$1 AND installation_id=$2 AND role='owner'`,
    [charger.id, approval.previous_installation_id, installationId],
  );
  if (moved.rowCount !== 1) denied();
  await db.query(
    `UPDATE blitz_schedules SET installation_id=$3 WHERE device_id=$1 AND installation_id=$2`,
    [charger.id, approval.previous_installation_id, installationId],
  );
  await db.query(
    `UPDATE blitz_app_reconnect SET next_installation_id=$2,retry_hash=$3,uses_existing_session=$4
    WHERE device_id=$1`,
    [charger.id, installationId, retryHash, Boolean(signedIn)],
  );
  await audit(db, charger.id, installationId, "app_reconnect_completed");
  return { chargerId: charger.id, ...issued };
}
