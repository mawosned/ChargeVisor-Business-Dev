import { hashPassword } from "../auth.mjs";
import { endpoint } from "../structure.mjs";
import { randomUUID } from "node:crypto";
import {
  one,
  session,
  tokens,
  audit,
  digest,
  validSecret,
  secret,
  uuid,
  fail,
} from "./common.mjs";

export async function device(db, id, installation, roles) {
  if (!uuid(id)) fail(404, "CHARGER_NOT_FOUND");
  const d = await one(
    db,
    `SELECT d.*,a.role FROM blitz_devices d JOIN blitz_access a ON a.device_id=d.id
    WHERE d.id=$1 AND a.installation_id=$2 AND NOT d.blocked FOR SHARE OF d,a`,
    [id, installation],
  );
  if (!d) fail(404, "CHARGER_NOT_FOUND");
  if (roles && !roles.includes(d.role)) fail(403, "PERMISSION_DENIED");
  return d;
}
export async function refresh(db, b) {
  if (!validSecret(b.refreshToken)) fail(401, "REFRESH_INVALID");
  const i = await one(
    db,
    "SELECT id FROM blitz_installations WHERE refresh_hash=$1 AND refresh_until>now() AND NOT revoked FOR UPDATE",
    [digest(b.refreshToken)],
  );
  if (!i) fail(401, "REFRESH_INVALID");
  return tokens(db, i.id);
}
async function recipient(db, req) {
  if (req.headers.authorization)
    return { installationId: await session(db, req, true) };
  return tokens(db, randomUUID());
}
export async function invite(db, d, actor, role) {
  if (!["viewer", "member", "owner"].includes(role)) fail(400, "INVALID_ROLE");
  const code = secret(),
    id = randomUUID();
  const row = await one(
    db,
    `INSERT INTO blitz_invites(id,device_id,code_hash,role,expires_at)
    VALUES($1,$2,$3,$4,now()+interval '10 minutes') RETURNING expires_at`,
    [id, d.id, digest(code), role],
  );
  await audit(db, d.id, actor, "invite_" + role);
  return { id, code, expiresAt: row.expires_at };
}
async function replaceOwner(db, deviceId, installation, transfer) {
  await db.query("DELETE FROM blitz_invites WHERE device_id=$1", [deviceId]);
  await db.query(
    "DELETE FROM blitz_access WHERE device_id=$1 AND (role='owner' OR installation_id=$2 OR $3)",
    [deviceId, installation, transfer],
  );
  await db.query(
    "INSERT INTO blitz_access(id,device_id,installation_id,role) VALUES($1,$2,$3,'owner')",
    [randomUUID(), deviceId, installation],
  );
  const recoveryCode = secret();
  await db.query("UPDATE blitz_devices SET recovery_hash=$2 WHERE id=$1", [
    deviceId,
    digest(recoveryCode),
  ]);
  // A completed onboarding proof must never regain access after recovery or sale.
  await db.query("DELETE FROM blitz_provisioning WHERE device_id=$1", [
    deviceId,
  ]);
  return recoveryCode;
}
async function rotateDevicePassword(db, d, env) {
  const target = endpoint(env, d.identity);
  if (!target) fail(503, "WSS_NOT_CONFIGURED");
  const password = secret().slice(0, 20),
    url = new URL(target);
  await db.query(
    "UPDATE cv_ocpp_credentials SET password_hash=$2,rotated_at=now() WHERE identity=$1",
    [d.identity, await hashPassword(password)],
  );
  return {
    host: url.hostname,
    port: Number(url.port || 443),
    path: url.pathname,
    wss: true,
    username: d.identity,
    password,
  };
}
export async function recover(db, req, b, env) {
  if (!validSecret(b.recoveryCode)) fail(403, "RECOVERY_INVALID");
  const d = await one(
    db,
    "SELECT id,identity FROM blitz_devices WHERE serial=$1 AND recovery_hash=$2 AND NOT blocked FOR UPDATE",
    [b.serialNumber, digest(b.recoveryCode)],
  );
  if (!d) fail(403, "RECOVERY_INVALID");
  const next = await recipient(db, req);
  const recoveryCode = await replaceOwner(db, d.id, next.installationId, false);
  await audit(db, d.id, next.installationId, "recover");
  return {
    ...next,
    chargerId: d.id,
    recoveryCode,
    ocpp: await rotateDevicePassword(db, d, env),
  };
}
export async function accept(db, req, id, code, transfer, env) {
  if (!uuid(id) || !validSecret(code)) fail(403, "INVITATION_INVALID");
  const found = await one(
    db,
    `SELECT d.* FROM blitz_devices d JOIN blitz_invites i ON i.device_id=d.id
    WHERE i.id=$1 AND i.code_hash=$2 AND i.expires_at>now() AND (i.role='owner')=$3 AND NOT d.blocked FOR UPDATE OF d`,
    [id, digest(code), transfer],
  );
  if (!found) fail(403, "INVITATION_INVALID");
  const inv = await one(
    db,
    "DELETE FROM blitz_invites WHERE id=$1 AND expires_at>now() RETURNING role",
    [id],
  );
  if (!inv) fail(403, "INVITATION_INVALID");
  const next = await recipient(db, req);
  if (transfer) {
    if (
      await one(
        db,
        "SELECT 1 FROM cv_ocpp_transactions WHERE identity=$1 AND stopped_at IS NULL",
        [found.identity],
      )
    )
      fail(409, "CHARGING_ACTIVE");
    await db.query(
      "UPDATE blitz_commands SET status='timeout',error='OUTCOME_UNKNOWN' WHERE device_id=$1 AND status='pending' AND created_at<now()-interval '30 seconds'",
      [found.id],
    );
    if (
      await one(
        db,
        "SELECT 1 FROM blitz_commands WHERE device_id=$1 AND status='pending'",
        [found.id],
      )
    )
      fail(409, "COMMAND_PENDING");
    // Move the entire hardware identity to a fresh ownership epoch. Hide old history even for future-dated readings.
    await db.query(
      `UPDATE blitz_devices SET owned_at=clock_timestamp(), name='BLiTZ',
      history_after=COALESCE((SELECT max(id) FROM cv_ocpp_transactions WHERE identity=$2),0) WHERE id=$1`,
      [found.id, found.identity],
    );
    await db.query("DELETE FROM blitz_tariffs WHERE device_id=$1", [found.id]);
    await db.query("UPDATE cv_tenants SET price_per_kwh=NULL WHERE id=$1", [
      found.tenant_id,
    ]);
    await db.query("DELETE FROM blitz_cards WHERE device_id=$1", [found.id]);
    await db.query("DELETE FROM blitz_learn WHERE device_id=$1", [found.id]);
    await db.query("DELETE FROM blitz_schedules WHERE device_id=$1", [
      found.id,
    ]);
    next.ocpp = await rotateDevicePassword(db, found, env);
    next.recoveryCode = await replaceOwner(
      db,
      found.id,
      next.installationId,
      true,
    );
  } else {
    await db.query(
      "INSERT INTO blitz_access(id,device_id,installation_id,role) VALUES($1,$2,$3,$4) ON CONFLICT(device_id,installation_id) DO NOTHING",
      [randomUUID(), found.id, next.installationId, inv.role],
    );
  }
  await audit(
    db,
    found.id,
    next.installationId,
    transfer ? "transfer" : "share_accept",
  );
  return { ...next, chargerId: found.id };
}
