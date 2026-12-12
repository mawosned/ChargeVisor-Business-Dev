import { createHash, createHmac, randomBytes } from "node:crypto";

export const uuid = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
export const secret = () => randomBytes(32).toString("base64url");
export const digest = (value) =>
  createHash("sha256").update(value).digest("hex");
export const derive = (proof, id, label) =>
  createHmac("sha256", proof)
    .update(id + "/" + label)
    .digest("base64url");
export const bearer = (req) =>
  /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "")?.[1];
export const validSecret = (s) =>
  typeof s === "string" && /^[A-Za-z0-9_-]{43}$/.test(s);
export function fail(status, code) {
  throw Object.assign(new Error(code), { status, code });
}
export async function one(db, sql, args = []) {
  return (await db.query(sql, args)).rows[0];
}
export async function atomic(pool, work) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
export async function session(db, req, lock = false) {
  const token = bearer(req);
  if (!token) fail(401, "ACCESS_TOKEN_REQUIRED");
  const row = await one(
    db,
    "SELECT id FROM blitz_installations WHERE access_hash=$1 AND NOT revoked AND access_until>now()" +
      (lock ? " FOR SHARE" : ""),
    [digest(token)],
  );
  if (!row) fail(401, "ACCESS_TOKEN_INVALID");
  return row.id;
}
export async function tokens(
  db,
  id,
  accessToken = secret(),
  refreshToken = secret(),
) {
  await db.query(
    `INSERT INTO blitz_installations(id,access_hash,refresh_hash,access_until,refresh_until)
    VALUES($1,$2,$3,now()+interval '10 minutes',now()+interval '30 days')
    ON CONFLICT(id) DO UPDATE SET access_hash=excluded.access_hash,refresh_hash=excluded.refresh_hash,
    access_until=excluded.access_until,refresh_until=excluded.refresh_until,revoked=false`,
    [id, digest(accessToken), digest(refreshToken)],
  );
  return { installationId: id, accessToken, refreshToken, expiresIn: 600 };
}
export function audit(db, device, actor, action) {
  return db.query(
    "INSERT INTO blitz_audit(device_id,actor_id,action) VALUES($1,$2,$3)",
    [device, actor, action],
  );
}
export function descriptor(d, online = false) {
  return {
    id: d.id,
    serialNumber: d.serial,
    name: d.name,
    model: d.model,
    maxCurrentA: d.max_a,
    installationLimitA: d.installation_a,
    manufacturer: d.vendor ?? null,
    firmware: d.firmware ?? null,
    status: d.status ?? null,
    online,
    lastCommunication: d.last_seen ?? null,
    maxPowerW: d.max_a === 16 ? 11000 : 22000,
    role: d.role,
  };
}
export const featureNames = [
  "remoteStart",
  "remoteStop",
  "reset",
  "scheduledStartProfile",
  "pauseResume",
  "smartCharging",
  "phaseSwitching",
  "phaseMeasurements",
  "modbusTcp",
  "digitalInput",
  "eebus",
  "iso15118",
  "firmwareUpdate",
  "unlockConnector",
  "localAuthorizationList",
];
export function features(device) {
  return Object.fromEntries(
    featureNames.map((key) => [key, device.capabilities[key] ?? null]),
  );
}
