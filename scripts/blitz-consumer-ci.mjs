// Run with the loopback-only disposable Postgres service from blitz-consumer.yml.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import WebSocket from "ws";
import { spawnSync } from "node:child_process";
import { tick } from "../backend/blitz/schedules.mjs";

const dburl = new URL(process.env.CV_DATABASE_URL);
assert(
  ["127.0.0.1", "localhost"].includes(dburl.hostname) &&
    dburl.pathname === "/chargevisor_ci",
);
const pool = new Pool({ connectionString: dburl.href });
const origin = "http://127.0.0.1:10000",
  base = origin + "/api/blitz/v1/";
const bleSerial = "yt0000000000001";
const phone = randomBytes(32).toString("base64url");
const bleVerifier = createHmac("sha256", "synthetic-device-secret")
  .update("blitz-device-v1/" + bleSerial).digest();
const password = randomBytes(32).toString("hex"),
  env = {
    ...process.env,
    CV_INIT_DB: "1",
    CV_BOOTSTRAP_EMAIL: "owner@example.test",
    CV_BOOTSTRAP_PASSWORD: password,
    CV_BLITZ_ENROLLMENT_KEY: randomBytes(32).toString("base64url"),
    CV_BLITZ_BLE_INVENTORY: execFileSync(process.execPath, ["scripts/blitz-inventory.mjs"], {
      input: JSON.stringify([{serialNumber: bleSerial, model: "CI", maxCurrentA: 16,
        installationLimitA: 10, deviceKey: "synthetic-device-secret",
        phoneHash: createHash("sha256").update(phone).digest("hex")}]),
      encoding: "utf8",
    }),
    CV_BLITZ_ENABLED: "1",
    CV_PUBLIC_URL: origin,
    CV_OCPP_WSS_BASE_URL: "wss://ocpp.example.test/ocpp",
    CV_RFID_HMAC_KEY: randomBytes(32).toString("base64"),
    PORT: "10000",
  };
let server,
  ws,
  cookie = "",
  token = "",
  ocpp,
  tag,
  acceptedLimit;
async function boot() {
  server = spawn(process.execPath, ["server.mjs"], {
    env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  for (let n = 0; n < 100; n++) {
    if ((await fetch(origin + "/health").catch(() => null))?.ok) return;
    await delay(100);
  }
  throw Error("Server unavailable");
}
async function stop() {
  if (server?.exitCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
}
const observations = [];
async function api(
  path,
  method = "GET",
  b,
  auth = token,
  status = 200,
  headers = {},
) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(auth ? { Authorization: "Bearer " + auth } : {}),
      ...headers,
    },
    body: b === undefined ? undefined : JSON.stringify(b),
  });
  const data = await res.json();
  assert.equal(res.status, status, path + " " + JSON.stringify(data?.error));
  observations.push({ path, method, status, data });
  return data;
}
const post = (p, b, t, status) => api(p, "POST", b, t, status);
const admin = (p, method, b) =>
  api("admin/devices" + p, method, b, "", 200, { cookie, origin });
let pending = new Map();
async function connect() {
  ws = new WebSocket("ws://127.0.0.1:10000" + ocpp.path, "ocpp1.6", {
    auth: ocpp.username + ":" + ocpp.password,
  });
  await once(ws, "open");
  ws.on("message", (message) => {
    const [type, id, action, payload] = JSON.parse(message);
    if (type === 2) {
      if (action === "RemoteStartTransaction") tag = payload.idTag;
      if (action === "SetChargingProfile")
        acceptedLimit =
          payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0]
            .limit;
      ws.send(JSON.stringify([3, id, { status: "Accepted" }]));
      return;
    }
    const cb = pending.get(id);
    pending.delete(id);
    cb?.(type === 3 ? action : new Error("OCPP " + action));
  });
}
function call(action, payload) {
  return new Promise((resolve, reject) => {
    const id = randomUUID(),
      timer = setTimeout(() => reject(Error(action + " timed out")), 5000);
    pending.set(id, (r) => {
      clearTimeout(timer);
      r instanceof Error ? reject(r) : resolve(r);
    });
    ws.send(JSON.stringify([2, id, action, payload]));
  });
}
const stamp = () => new Date().toISOString();
try {
  await boot();
  execFileSync(process.execPath, ["scripts/seed-ocpp-ci.mjs"], {
    env: { ...env, CV_ALLOW_CI_SEED: "1" },
  });
  const business = new WebSocket(
    "ws://127.0.0.1:10000/ocpp/cvci000001",
    "ocpp1.6",
    { auth: "cvci000001:K7M4R8T2V9H3P6WA" },
  );
  await once(business, "open");
  const businessReply = once(business, "message");
  business.send(
    JSON.stringify([
      2,
      "boot",
      "BootNotification",
      { chargePointVendor: "CI", chargePointModel: "Business CI" },
    ]),
  );
  assert.equal(JSON.parse((await businessReply)[0])[2].status, "Accepted");
  const login = await fetch(origin + "/api/auth/login", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ email: env.CV_BOOTSTRAP_EMAIL, password }),
  });
  assert.equal(login.status, 200);
  cookie = login.headers.get("set-cookie").split(";")[0];
  const serialNumber = "SYNTHETIC-" + randomUUID();
  const p = {
    serialNumber, model: "CI fixture", maxCurrentA: 16, installationLimitA: 13,
    activationCode: createHmac("sha256", Buffer.from(env.CV_BLITZ_ENROLLMENT_KEY, "base64url"))
      .update(JSON.stringify(["blitz-v1", serialNumber, "CI fixture", 16, 13])).digest("base64url"),
    provisioningSecret: randomBytes(32).toString("base64url"),
  };
  await post("enroll", {serialNumber}, "", 403);
  await post("enroll", {...p, installationLimitA: 16}, "", 403);
  const [pt, retry] = await Promise.all([post("enroll", p, ""), post("enroll", p, "")]);
  const id = pt.deviceId, dev = "chargers/" + id;
  ocpp = pt.ocpp;
  assert.deepEqual(retry.ocpp, ocpp);
  assert.equal(retry.accessToken, pt.accessToken);
  assert.equal(pt.wssUrl, "wss://ocpp.example.test" + ocpp.path);
  assert.equal(pt.chargePointId, ocpp.username);
  await post("enroll", {...p, provisioningSecret: randomBytes(32).toString("base64url")}, "", 409);
  await api(dev, "GET", undefined, pt.accessToken, 404);
  assert.deepEqual((await post("provisioning/start", p, "")).ocpp, ocpp);
  const provisioning = "provisioning/" + pt.provisioningId + "/";
  await post(provisioning + "complete", {}, p.provisioningSecret, 409);
  await connect();
  const bootData = {
    chargePointVendor: "Synthetic",
    chargePointModel: "CI fixture",
    chargePointSerialNumber: serialNumber,
    firmwareVersion: "ci",
  };
  assert.equal((await call("BootNotification", {...bootData, chargePointSerialNumber:"OTHER"})).status,"Rejected");
  await post(provisioning + "complete", {}, p.provisioningSecret, 409);
  assert.equal((await call("BootNotification", bootData)).status, "Accepted");
  assert.equal(
    (await api(provisioning + "status", "GET", undefined, p.provisioningSecret))
      .status,
    "boot_verified",
  );
  const owner = await post(provisioning + "complete", {}, p.provisioningSecret);
  assert.equal(pt.accessToken, owner.accessToken);
  assert.equal(pt.refreshToken, owner.refreshToken);
  await post("enroll", p, "", 403);
  token = owner.accessToken;
  assert.equal(
    (await post(provisioning + "complete", {}, p.provisioningSecret))
      .refreshToken,
    owner.refreshToken,
  );
  assert.equal((await api("chargers")).items.length, 1);
  await api("chargers/" + randomUUID(), "GET", undefined, token, 404);
  await post("provisioning/start", p, "", 403);
  const businessPoint = (
    await pool.query(
      "SELECT id FROM cv_chargepoints WHERE ocpp_identity='cvci000001' LIMIT 1",
    )
  ).rows[0].id;
  await api(
    "chargers/" + businessPoint + "/live",
    "GET",
    undefined,
    token,
    404,
  );
  assert.equal(business.readyState, WebSocket.OPEN);
  business.terminate();
  const tenants = await (
    await fetch(origin + "/api/tenants", { headers: { cookie } })
  ).json();
  assert(!tenants.tenants.some((t) => t.name === "BLiTZ"));
  const role = await post(dev + "/share", { role: "viewer" });
  const viewer = await post(
    "shares/" + role.id + "/accept",
    { code: role.code },
    "",
  );
  await post("shares/" + role.id + "/accept", { code: role.code }, "", 403);
  await api(dev + "/commands/start", "POST", {}, viewer.accessToken, 403, {
    "Idempotency-Key": "CI-start-0001",
  });
  const rotated = await post(
    "auth/refresh",
    { refreshToken: owner.refreshToken },
    "",
  );
  token = rotated.accessToken;
  await post("auth/refresh", { refreshToken: owner.refreshToken }, "", 401);
  await api(dev + "/live", "GET", undefined, owner.accessToken, 401);
  const doCmd = (act, key, b = {}, status = 200) =>
    api(
      dev + (act === "current-limit" ? "/current-limit" : "/commands/" + act),
      act === "current-limit" ? "PUT" : "POST",
      b,
      token,
      status,
      { "Idempotency-Key": key },
    );
  assert.equal((await doCmd("start", "first-disabled")).status, "unsupported");
  await admin("/" + id, "PATCH", {
    capabilities: {
      remoteStart: true,
      remoteStop: true,
      smartCharging: true,
      phaseMeasurements: true,
      scheduledStartProfile: true,
    },
  });
  await call("StatusNotification", {
    connectorId: 1,
    status: "Preparing",
    errorCode: "NoError",
  });
  await api(dev + "/tariff", "PUT", { currency: "EUR", pricePerKwh: "0.3500" });
  const started = await doCmd("start", "CI-start-0001");
  assert.equal(started.status, "accepted");
  const tx = (
    await call("StartTransaction", {
      idTag: tag,
      connectorId: 1,
      meterStart: 1000,
      timestamp: stamp(),
    })
  ).transactionId;
  assert(tx > 0);
  assert.equal((await api("commands/" + started.id)).status, "confirmed");
  assert.equal((await doCmd("start", "CI-start-0001")).id, started.id);
  await doCmd("current-limit", "limit-invalid", { amps: 16 }, 400);
  assert.equal(
    (await doCmd("current-limit", "limit-000013", { amps: 13 })).status,
    "accepted",
  );
  assert.equal(acceptedLimit, 13);
  await doCmd("current-limit", "limit-000013", { amps: 8 }, 409);
  await call("MeterValues", {
    transactionId: tx,
    connectorId: 1,
    meterValue: [
      {
        timestamp: stamp(),
        sampledValue: [
          { value: "1500", unit: "Wh" },
          { value: "1380", measurand: "Power.Active.Import", unit: "W" },
          { value: "6", measurand: "Current.Import", phase: "L1", unit: "A" },
          { value: "13", measurand: "Current.Offered", unit: "A" },
          { value: "230", measurand: "Voltage", phase: "L1-N", unit: "V" },
        ],
      },
    ],
  });
  const live = await api(dev + "/live");
  assert.equal(live.sessionEnergyWh, 500);
  assert.equal(live.currentL1A, 6);
  assert.equal(live.activePhases, null);
  assert.equal(live.confirmedLimitA, null);
  assert.equal(live.effectiveLimitA, 13);
  assert.equal(live.voltageL1V, 230);
  const stopped = await doCmd("stop", "CI-stop-000001");
  await call("StopTransaction", {
    transactionId: tx,
    meterStop: 2000,
    timestamp: stamp(),
  });
  assert.equal((await api("commands/" + stopped.id)).status, "confirmed");
  await api(dev + "/tariff", "PUT", { currency: "EUR", pricePerKwh: "0.8000" });
  assert.equal((await api("sessions/" + tx)).cost, "0.35");
  assert.equal((await api("sessions/" + tx)).peakPowerW, 1380);
  assert.equal((await api("sessions/summary")).totals[0].energyWh, 1000);
  assert.equal(
    (await api("sessions?from=2100-01-01T00:00:00Z")).items.length,
    0,
  );
  const learn = await post(dev + "/rfid/learn", {});
  assert.equal(
    (await call("Authorize", { idTag: "CI-TEST" })).idTagInfo.status,
    "Invalid",
  );
  assert.equal((await api(dev + "/rfid/learn/" + learn.id)).status, "captured");
  const card = await post(dev + "/rfid", {
    learnId: learn.id,
    label: "CI Card",
    person: "=Test",
  });
  assert.equal(
    (await call("Authorize", { idTag: "CI-TEST" })).idTagInfo.status,
    "Accepted",
  );
  const tx2 = (
    await call("StartTransaction", {
      idTag: "CI-TEST",
      connectorId: 1,
      meterStart: 2000,
      timestamp: stamp(),
    })
  ).transactionId;
  assert(tx2 > 0);
  await call("StopTransaction", {
    transactionId: tx2,
    meterStop: 2200,
    timestamp: stamp(),
  });
  await api(dev + "/rfid/" + card.id, "DELETE");
  assert.equal((await api("sessions/" + tx2)).cardLabel, "CI Card");
  const exported = async (format) => {
    const res = await fetch(base + "sessions/export?format=" + format, {
      headers: { Authorization: "Bearer " + token },
    });
    assert.equal(res.status, 200);
    return Buffer.from(await res.arrayBuffer());
  };
  const csv = await exported("csv");
  assert.equal(csv.subarray(0, 3).toString("hex"), "efbbbf");
  assert(csv.toString().includes("'=Test"));
  const sheetCheck = spawnSync(
    "python3",
    [
      "-c",
      `import io, sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
 root=ET.fromstring(z.read('xl/worksheets/sheet1.xml'))
 assert root.find('.//{*}autoFilter') is not None
 cell=root.find(".//{*}c[@r='L2']")
 assert cell.get('t', 'n')=='n' and float(cell.find('{*}v').text)==200
`,
    ],
    { input: await exported("xlsx") },
  );
  assert.equal(sheetCheck.status, 0, sheetCheck.stderr.toString());
  assert((await exported("pdf")).subarray(0, 4).equals(Buffer.from("%PDF")));
  const sched = await post(dev + "/schedules", {
    name: "Late",
    days: [7],
    start: "23:30",
    end: "02:10",
    amps: 9,
    timezone: "Europe/Berlin",
    enabled: true,
  });
  assert((await api(dev + "/schedules")).items[0].nextExecution);
  await api(dev + "/schedules/" + sched.id, "DELETE");
  await tick(pool, { active: new Map() });
  const dst = await post(dev + "/schedules", {
    name: "Sunday clock change",
    days: [7],
    start: "02:15",
    end: "03:05",
    amps: 9,
    timezone: "Europe/Berlin",
    enabled: true,
  });
  const starts = [];
  const clockBridge = {
    active: new Map([[ocpp.username, { ws: { readyState: 1 } }]]),
    async control(point, actor, action, amps) {
      starts.push({ action, amps, end: actor.scheduleEnd });
      return { code: 200, status: "Accepted" };
    },
  };
  for (const utc of ["2026-03-29T00:15:05Z", "2026-03-29T01:15:05Z"])
    await tick(pool, clockBridge, new Date(utc));
  assert.equal(starts.length, 0);
  for (const utc of ["2026-10-25T00:15:05Z", "2026-10-25T01:15:05Z"])
    await tick(pool, clockBridge, new Date(utc));
  assert.deepEqual(starts, [
    { action: "start", amps: 9, end: new Date("2026-10-25T02:05:00Z") },
  ]);
  assert.equal(
    (
      await pool.query(
        "SELECT status FROM blitz_schedule_runs WHERE schedule_id=$1",
        [dst.id],
      )
    ).rows[0].status,
    "accepted",
  );
  await api(dev + "/schedules/" + dst.id, "DELETE");
  const recover = await post(
    "devices/recover",
    { serialNumber, recoveryCode: owner.recoveryCode },
    "",
  );
  await api(dev, "GET", undefined, token, 404);
  token = recover.accessToken;
  await post(
    "devices/recover",
    { serialNumber, recoveryCode: owner.recoveryCode },
    "",
    403,
  );
  const t = await post(dev + "/ownership-transfer", {});
  const next = await post(
    "ownership-transfers/" + t.id + "/accept",
    { code: t.code },
    "",
  );
  await api(dev, "GET", undefined, viewer.accessToken, 404);
  await api("sessions/" + tx, "GET", undefined, next.accessToken, 404);
  token = next.accessToken;
  ocpp = next.ocpp;
  if (ws.readyState !== WebSocket.CLOSED) {
    const closed = once(ws, "close");
    ws.close();
    await closed;
  }
  await stop();
  await boot();
  assert.equal((await api(dev + "/live")).online, false);
  assert.equal(
    (await doCmd("start", "offline-command")).errorCode,
    "CHARGER_OFFLINE",
  );
  await connect();
  await call("BootNotification", bootData);
  assert.equal((await api(dev + "/live")).online, true);
  const erase = (status, credential, as = token) =>
    api(dev + "/history", "DELETE", undefined, as, status, {
      "X-Confirm-Erasure": "history",
      "X-Recovery-Code": credential,
    });
  await erase(403, owner.recoveryCode);
  await erase(404, next.recoveryCode, recover.accessToken);
  await post(dev + "/rfid", { tag: "NEW-CARD", label: "New owner" });
  const tx3 = (
    await call("StartTransaction", {
      idTag: "NEW-CARD",
      connectorId: 1,
      meterStart: 2200,
      timestamp: stamp(),
    })
  ).transactionId;
  assert(tx3 > 0);
  await erase(409, next.recoveryCode);
  await call("StopTransaction", {
    transactionId: tx3,
    meterStop: 2500,
    timestamp: stamp(),
  });
  assert.equal((await erase(200, next.recoveryCode)).erasedSessions, 1);
  assert.equal((await erase(200, next.recoveryCode)).erasedSessions, 0);
  assert.equal((await api("sessions")).items.length, 0);
  assert.equal(
    (
      await pool.query(
        "SELECT id FROM cv_ocpp_transactions WHERE id=ANY($1::bigint[])",
        [[tx, tx2]],
      )
    ).rowCount,
    2,
  );
  ws.terminate();
  const second = await admin("", "POST", {
    serialNumber: "SECOND-" + randomUUID(), model: "CI", maxCurrentA: 16, installationLimitA: 16,
  });
  const proof = randomBytes(32).toString("base64url");
  const extra = await post("enroll", {serialNumber: second.serialNumber,
    activationCode: second.activationCode, provisioningSecret: proof}, token);
  assert.equal(extra.installationId, next.installationId);
  assert.equal(extra.accessToken, undefined);
  ocpp = extra.ocpp;
  await connect();
  await call("BootNotification", {...bootData, chargePointSerialNumber: second.serialNumber});
  await post("provisioning/" + extra.provisioningId + "/complete", {}, proof);
  assert.equal((await api("chargers")).items.length, 2);
  await api("chargers/" + extra.deviceId + "/live", "GET", undefined, recover.accessToken, 404);
  await post("auth/logout", {});
  await api(dev, "GET", undefined, token, 401);
  const reconnect = {
    serialNumber: second.serialNumber,
    refreshToken: next.refreshToken,
    requestSecret: randomBytes(32).toString("base64url"),
  };
  const reconnectPath = "auth/app-reconnect";
  const approvePath = "admin/devices/" + extra.deviceId + "/app-reconnect";
  await post(reconnectPath, reconnect, "", 403);
  await api(approvePath, "POST", {}, "", 403, { origin });
  await api(approvePath, "POST", {}, "", 403, { cookie, origin: "https://example.test" });
  const approve = () => admin("/" + extra.deviceId + "/app-reconnect", "POST", {});
  assert.equal((await approve()).chargerId, extra.deviceId);
  await post(reconnectPath, { ...reconnect, refreshToken: recover.refreshToken }, "", 403);
  await post(reconnectPath, { ...reconnect, serialNumber }, "", 403);
  await pool.query("UPDATE blitz_app_reconnect SET expires_at=now() WHERE device_id=$1", [extra.deviceId]);
  await post(reconnectPath, reconnect, "", 403);
  await approve();
  const ocppHash = async () => (await pool.query(
    "SELECT password_hash FROM cv_ocpp_credentials WHERE identity=$1", [extra.ocpp.username],
  )).rows[0].password_hash;
  const priorHash = await ocppHash();
  const scheduleId = randomUUID();
  await pool.query(
    "INSERT INTO blitz_schedules(id,device_id,installation_id,settings) VALUES($1,$2,$3,'{}')",
    [scheduleId, extra.deviceId, next.installationId],
  );
  const [reopened, retried] = await Promise.all([
    post(reconnectPath, reconnect, ""),
    post(reconnectPath, reconnect, ""),
  ]);
  assert.equal(reopened.chargerId, extra.deviceId);
  assert.notEqual(reopened.installationId, next.installationId);
  assert.equal(retried.installationId, reopened.installationId);
  assert.equal(retried.accessToken, reopened.accessToken);
  assert.equal(retried.refreshToken, reopened.refreshToken);
  assert.equal(reopened.ocpp, undefined);
  assert.equal(await ocppHash(), priorHash);
  const reboundSchedule = (await pool.query(
    "SELECT installation_id FROM blitz_schedules WHERE id=$1", [scheduleId],
  )).rows[0];
  assert.equal(reboundSchedule.installation_id, reopened.installationId);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal((await api("chargers/" + extra.deviceId + "/live", "GET", undefined, reopened.accessToken)).online, true);
  assert.deepEqual((await api("chargers", "GET", undefined, reopened.accessToken)).items.map((item) => item.id), [extra.deviceId]);
  await api(dev, "GET", undefined, reopened.accessToken, 404);
  await post("auth/refresh", { refreshToken: next.refreshToken }, "", 401);
  await post(reconnectPath, { ...reconnect, requestSecret: randomBytes(32).toString("base64url") }, "", 403);
  await api(approvePath, "POST", {}, "", 409, { cookie, origin });
  const renewed = await post("auth/refresh", { refreshToken: reopened.refreshToken }, "");
  await post(reconnectPath, reconnect, "", 403);
  const supportChallenge = (serial) => {
    const requestSecret = randomBytes(32).toString("base64url");
    const requestReference = createHash("sha256")
      .update("blitz-app-reconnect-v1/" + serial.toLowerCase() + "/" + requestSecret).digest("hex");
    return { requestSecret, requestReference };
  };
  const attached = supportChallenge(serialNumber);
  await admin("/" + owner.chargerId + "/app-reconnect", "POST", { requestReference: attached.requestReference });
  const attachBody = { serialNumber, requestSecret: attached.requestSecret };
  const attachedResult = await post(reconnectPath, attachBody, renewed.accessToken);
  assert.deepEqual(attachedResult, { chargerId: owner.chargerId, installationId: renewed.installationId });
  assert.deepEqual(await post(reconnectPath, attachBody, renewed.accessToken), attachedResult);
  await post(reconnectPath, attachBody, "", 403);
  assert.equal((await api("chargers", "GET", undefined, renewed.accessToken)).items.length, 2);
  ws.terminate();
  const wrongPhone = randomBytes(32).toString("base64url");
  await post("provisioning/start", {serialNumber: bleSerial, provisioningSecret: wrongPhone,
    deviceProof: createHmac("sha256", bleVerifier).update("blitz-start-v1/" + bleSerial + "/" + wrongPhone).digest("base64url")}, "", 403);
  const ble = {serialNumber: bleSerial, provisioningSecret: phone,
    deviceProof: createHmac("sha256", bleVerifier)
      .update("blitz-start-v1/" + bleSerial + "/" + phone).digest("base64url")};
  const begin = "provisioning/start";
  await post(begin, {serialNumber: bleSerial, provisioningSecret: phone}, "", 403);
  await post(begin, {...ble, provisioningSecret: randomBytes(32).toString("base64url")}, "", 403);
  await post(begin, {...ble, serialNumber: "yt0000000000002"}, "", 403);
  await post(begin, {...ble, deviceProof: randomBytes(32).toString("base64url")}, "", 403);
  const plan = await post(begin, {...ble, installationLimitA: 32}, "");
  assert.deepEqual((await post(begin, ble, "")).ocpp, plan.ocpp);
  const finish = "provisioning/" + plan.provisioningId + "/complete";
  await post(finish, {}, phone, 409);
  ocpp = plan.ocpp;
  await connect();
  assert.equal((await call("BootNotification", {...bootData, chargePointSerialNumber: bleSerial})).status, "Accepted");
  const session = await post(finish, {}, phone);
  const devices = (await api("chargers", "GET", undefined, session.accessToken)).items;
  assert.equal(devices.length, 1);
  assert.equal(devices[0].installationLimitA, 10);
  await post(begin, ble, "", 403);
  await post("auth/logout", {}, session.accessToken);
  const missingToken = supportChallenge(bleSerial);
  const refBody = { serialNumber: bleSerial.toUpperCase(), requestSecret: missingToken.requestSecret };
  await post(reconnectPath, refBody, "", 403);
  const phoneApprovalPath = "/"+session.chargerId+"/app-reconnect";
  await api("admin/devices" + phoneApprovalPath, "POST", { requestReference: "bad" }, "", 400, { cookie, origin });
  await pool.query("UPDATE blitz_installations SET refresh_until=now() WHERE id=$1", [session.installationId]);
  await admin(phoneApprovalPath, "POST", { requestReference: missingToken.requestReference });
  await post(reconnectPath, { ...refBody, requestSecret: randomBytes(32).toString("base64url") }, "", 403);
  const referenceGrant = await post(reconnectPath, refBody, "");
  assert.equal(referenceGrant.chargerId, session.chargerId);
  assert.equal(referenceGrant.ocpp, undefined);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal((await api("chargers/" + session.chargerId + "/live", "GET", undefined, referenceGrant.accessToken)).online, true);
  execFileSync("python3", ["scripts/blitz-contract-ci.py"], {
    input: JSON.stringify(observations),
    stdio: ["pipe", "inherit", "inherit"],
  });
  console.log(
    "BLiTZ consumer HTTP, PostgreSQL, OCPP and export integration passed",
  );
} finally {
  ws?.terminate();
  await stop();
  await pool.end();
}
