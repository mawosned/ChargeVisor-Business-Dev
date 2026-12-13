import { randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import { hashPassword } from "../auth.mjs";
import { newOcppIdentity, endpoint } from "../structure.mjs";
import {
  one,
  session,
  tokens,
  audit,
  digest,
  validSecret,
  derive,
  secret,
  uuid,
  fail,
} from "./common.mjs";

// Each pre-registered serial receives its own technical tenant. No portal user or PII is created.
export async function register(db, body, actor, activationCode = secret()) {
  const {
    serialNumber: serial,
    model,
    maxCurrentA: max,
    installationLimitA: limit,
  } = body;
  if (
    typeof serial !== "string" ||
    !/^[A-Za-z0-9._-]{1,100}$/.test(serial) ||
    typeof model !== "string" ||
    !model.trim() ||
    model.length > 100 ||
    ![16, 32].includes(max) ||
    !Number.isInteger(limit) ||
    limit < 6 ||
    limit > max
  )
    fail(400, "INVALID_INVENTORY");
  if (await one(db, "SELECT 1 FROM blitz_devices WHERE serial=$1", [serial]))
    fail(409, "ALREADY_REGISTERED");
  const [id, tenant, site, station, point] = Array.from({ length: 5 }, () =>
    randomUUID(),
  );
  const identity = "blz-" + newOcppIdentity();
  await db.query(
    "INSERT INTO cv_tenants(id,name,status,product) VALUES($1,'BLiTZ','active','blitz')",
    [tenant],
  );
  await db.query(
    "INSERT INTO cv_sites(id,tenant_id,name) VALUES($1,$2,'BLiTZ')",
    [site, tenant],
  );
  await db.query(
    "INSERT INTO cv_stations(id,tenant_id,site_id,name,topology,serial,ocpp_identity) VALUES($1,$2,$3,'BLiTZ','individual',$4,$5)",
    [station, tenant, site, serial, identity],
  );
  await db.query(
    "INSERT INTO cv_chargepoints(id,tenant_id,station_id,name,enabled,serial,ocpp_identity) VALUES($1,$2,$3,'BLiTZ',true,$4,$5)",
    [point, tenant, station, serial, identity],
  );
  await db.query(
    "INSERT INTO cv_ocpp_credentials(identity,tenant_id,station_id,password_hash) VALUES($1,$2,$3,$4)",
    [identity, tenant, station, "disabled"],
  );
  await db.query(
    "INSERT INTO blitz_devices(id,tenant_id,station_id,point_id,identity,serial,model,max_a,installation_a,name,activation_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'BLiTZ',$10)",
    [
      id,
      tenant,
      station,
      point,
      identity,
      serial,
      model,
      max,
      limit,
      digest(activationCode),
    ],
  );
  await audit(db, id, actor, "register");
  return { id, serialNumber: serial, activationCode };
}
// Inventory is issued out of band. Never trust model or current limits from a phone.
async function bleInventory(db, b, env) {
  const {serialNumber: serial, deviceProof, provisioningSecret: proof} = b;
  if (typeof serial !== "string" || !/^(?:ks|yt)[0-9]{13}$/i.test(serial) ||
      !validSecret(deviceProof) || !validSecret(proof) || "activationCode" in b)
    fail(403, "POSSESSION_REQUIRED");
  let inventory;
  try {
    inventory = JSON.parse(env.CV_BLITZ_BLE_INVENTORY || "{}");
  } catch {
    fail(503, "INVENTORY_UNAVAILABLE");
  }
  const item = inventory?.[serial];
  if (!validSecret(item?.verifier) ||
      (item.uniqueDeviceKey !== true && !item.phoneHash) ||
      (item.phoneHash !== undefined && item.phoneHash !== digest(proof)))
    fail(403, "POSSESSION_REQUIRED");
  const key = Buffer.from(item.verifier, "base64url");
  const mac = (label) => createHmac("sha256", key).update(label).digest("base64url");
  const expected = mac("blitz-start-v1/" + serial + "/" + proof);
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(deviceProof)))
    fail(403, "POSSESSION_REQUIRED");

  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["blitz:" + serial.toLowerCase()]);
  const activationCode = mac("blitz-inventory-v1/" + serial);
  const known = await one(db, "SELECT id FROM blitz_devices WHERE serial=$1", [serial]);
  if (!known) {
    if (await one(db, "SELECT 1 FROM cv_stations WHERE lower(serial)=lower($1) UNION ALL SELECT 1 FROM cv_chargepoints WHERE lower(serial)=lower($1)", [serial]))
      fail(409, "ALREADY_REGISTERED");
    await register(db, {...item, serialNumber: serial}, null, activationCode);
  }
  return {serialNumber: serial, provisioningSecret: proof, activationCode};
}

export async function start(db, req, b, env) {
  if ("deviceProof" in b) b = await bleInventory(db, b, env);
  if (
    !validSecret(b.activationCode) ||
    !validSecret(b.provisioningSecret) ||
    typeof b.serialNumber !== "string"
  )
    fail(403, "POSSESSION_REQUIRED");
  const install = bearerPresent(req) ? await session(db, req, true) : null;
  const d = await one(
    db,
    "SELECT * FROM blitz_devices WHERE serial=$1 AND activation_hash=$2 AND NOT blocked AND owned_at IS NULL FOR UPDATE",
    [b.serialNumber, digest(b.activationCode)],
  );
  if (!d) fail(403, "POSSESSION_REQUIRED");
  let p = await one(
    db,
    "SELECT * FROM blitz_provisioning WHERE device_id=$1 AND state='pending' AND expires_at>now() FOR UPDATE",
    [d.id],
  );
  if (
    p &&
    (p.proof_hash !== digest(b.provisioningSecret) ||
      (install && install !== p.installation_id))
  )
    fail(409, "ACTIVATION_IN_PROGRESS");
  const id = p?.id ?? randomUUID(),
    password = derive(b.provisioningSecret, id, "ocpp").slice(0, 20);
  const target = endpoint(env, d.identity);
  if (!target) fail(503, "WSS_NOT_CONFIGURED");
  if (!p) {
    await db.query(
      "UPDATE cv_ocpp_credentials SET password_hash=$2,rotated_at=now() WHERE identity=$1",
      [d.identity, await hashPassword(password)],
    );
    p = await one(
      db,
      `INSERT INTO blitz_provisioning(id,device_id,proof_hash,installation_id,state,expires_at)
      VALUES($1,$2,$3,$4,'pending',now()+interval '15 minutes') ON CONFLICT(device_id) DO UPDATE SET
      id=excluded.id,proof_hash=excluded.proof_hash,installation_id=excluded.installation_id,state='pending',expires_at=excluded.expires_at,boot_at=NULL RETURNING *`,
      [id, d.id, digest(b.provisioningSecret), install ?? randomUUID()],
    );
    await audit(db, d.id, install, "provisioning_start");
  }
  const url = new URL(target);
  return {
    provisioningId: id,
    chargerId: d.id,
    serialNumber: d.serial,
    status: "awaiting_connection",
    expiresAt: p.expires_at,
    ocpp: {
      host: url.hostname,
      port: Number(url.port || 443),
      path: url.pathname,
      wss: true,
      username: d.identity,
      password,
    },
  };
}
function bearerPresent(req) {
  return req.headers.authorization !== undefined;
}
export async function provisionAction(db, id, action, proof, bridge) {
  if (!uuid(id) || !validSecret(proof)) fail(404, "PROVISIONING_NOT_FOUND");
  const p = await one(
    db,
    `SELECT p.*,d.identity,d.blocked FROM blitz_provisioning p JOIN blitz_devices d ON d.id=p.device_id
    WHERE p.id=$1 AND p.proof_hash=$2 FOR UPDATE OF d,p`,
    [id, digest(proof)],
  );
  if (!p || p.blocked) fail(404, "PROVISIONING_NOT_FOUND");
  if (p.expires_at <= new Date()) fail(410, "PROVISIONING_EXPIRED");
  const ctx = bridge.active.get(p.identity);
  const booted = Boolean(
    p.boot_at && ctx?.blitzProvisionId === id && ctx.ws.readyState === 1,
  );
  if (action === "status")
    return {
      status:
        p.state === "pending"
          ? booted
            ? "boot_verified"
            : "awaiting_connection"
          : p.state,
      expiresAt: p.expires_at,
    };
  if (action === "cancel") {
    if (p.state === "completed") fail(409, "ALREADY_ACTIVATED");
    await db.query(
      "UPDATE blitz_provisioning SET state='cancelled' WHERE id=$1",
      [id],
    );
    await db.query(
      "UPDATE cv_ocpp_credentials SET password_hash='disabled' WHERE identity=$1",
      [p.identity],
    );
    ctx?.ws.close();
    return { status: "cancelled" };
  }
  if (p.state === "cancelled") fail(410, "PROVISIONING_CANCELLED");
  const recoveryCode = derive(proof, id, "recovery"),
    access = derive(proof, id, "access"),
    refresh = derive(proof, id, "refresh");
  if (p.state === "completed") {
    const owner = await one(
      db,
      "SELECT 1 FROM blitz_access WHERE installation_id=$1 AND device_id=$2 AND role='owner'",
      [p.installation_id, p.device_id],
    );
    if (!owner) fail(410, "PROVISIONING_EXPIRED");
  } else {
    if (!booted) fail(409, "BOOT_REQUIRED");
    if (
      !(await one(db, "SELECT id FROM blitz_installations WHERE id=$1", [
        p.installation_id,
      ]))
    )
      await tokens(db, p.installation_id, access, refresh);
    await db.query(
      "INSERT INTO blitz_access(id,device_id,installation_id,role) VALUES($1,$2,$3,'owner')",
      [randomUUID(), p.device_id, p.installation_id],
    );
    await db.query(
      "UPDATE blitz_devices SET owned_at=now(),activation_hash=NULL,recovery_hash=$2 WHERE id=$1",
      [p.device_id, digest(recoveryCode)],
    );
    await db.query(
      "UPDATE blitz_provisioning SET state='completed' WHERE id=$1",
      [id],
    );
    await audit(db, p.device_id, p.installation_id, "activated");
  }
  const initial = await one(
    db,
    "SELECT id FROM blitz_installations WHERE id=$1 AND refresh_hash=$2 AND NOT revoked",
    [p.installation_id, digest(refresh)],
  );
  return {
    status: "completed",
    chargerId: p.device_id,
    installationId: p.installation_id,
    recoveryCode,
    ...(initial ? { accessToken: access, refreshToken: refresh } : {}),
  };
}

// Factory QR proof binds the serial and electrical limits to the issuer.
// The signing key never leaves the issuer/backend.
export async function enroll(db, req, b, env) {
  const {serialNumber, activationCode, provisioningSecret, model, maxCurrentA, installationLimitA} = b;
  if (!validSecret(activationCode) || !validSecret(provisioningSecret) ||
      typeof serialNumber !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(serialNumber))
    fail(403, "POSSESSION_REQUIRED");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["blitz:" + serialNumber.toLowerCase()]);
  const existing = await one(db, "SELECT id FROM blitz_devices WHERE serial=$1", [serialNumber]);
  if (!existing) {
    const key = env.CV_BLITZ_ENROLLMENT_KEY;
    if (!validSecret(key)) fail(403, "POSSESSION_REQUIRED");
    const payload = JSON.stringify(["blitz-v1", serialNumber, model, maxCurrentA, installationLimitA]);
    const expected = createHmac("sha256", Buffer.from(key, "base64url")).update(payload).digest("base64url");
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(activationCode)))
      fail(403, "POSSESSION_REQUIRED");
    if (await one(db, "SELECT 1 FROM cv_stations WHERE lower(serial)=lower($1) UNION ALL SELECT 1 FROM cv_chargepoints WHERE lower(serial)=lower($1)", [serialNumber]))
      fail(409, "ALREADY_REGISTERED");
    await register(db, b, null, activationCode);
  }
  const plan = await start(db, req, b, env);
  const p = await one(db, "SELECT installation_id FROM blitz_provisioning WHERE id=$1", [plan.provisioningId]);
  const accessToken = derive(provisioningSecret, plan.provisioningId, "access");
  const refreshToken = derive(provisioningSecret, plan.provisioningId, "refresh");
  const installation = await one(db, "SELECT * FROM blitz_installations WHERE id=$1 FOR UPDATE", [p.installation_id]);
  if (installation && installation.revoked) fail(401, "ACCESS_TOKEN_INVALID");
  const reuse = installation && installation.refresh_hash !== digest(refreshToken);
  if (reuse && !bearerPresent(req))
    fail(409, "SESSION_CHANGED");
  const auth = reuse ? {installationId: installation.id} : installation
    ? {installationId: installation.id, accessToken, refreshToken,
       expiresIn: Math.max(0, Math.floor((installation.access_until - Date.now()) / 1000))}
    : await tokens(db, p.installation_id, accessToken, refreshToken);
  return {...plan, ...auth, deviceId: plan.chargerId, chargePointId: plan.ocpp.username,
    ocppVersion: "1.6J", wssUrl: endpoint(env, plan.ocpp.username)};
}
