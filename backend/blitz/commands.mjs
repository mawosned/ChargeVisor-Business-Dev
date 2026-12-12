import { randomUUID } from "node:crypto";
import { atomic, one, session, audit, fail } from "./common.mjs";
import { device } from "./access.mjs";

const capabilities = {
  start: "remoteStart",
  stop: "remoteStop",
  pause: "pauseResume",
  resume: "pauseResume",
  reset: "reset",
  unlock: "unlockConnector",
  "current-limit": "smartCharging",
};
const output = (c) => ({
  id: c.id,
  action: c.action,
  status: c.status,
  errorCode: c.error,
  requestedLimitA: c.requested_a,
  createdAt: c.created_at,
});
export async function command(pool, bridge, req, charger, action, body) {
  if (!Object.hasOwn(capabilities, action)) fail(404, "ROUTE_NOT_FOUND");
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[A-Za-z0-9._-]{8,100}$/.test(key))
    fail(400, "IDEMPOTENCY_KEY_REQUIRED");
  const amps = action === "current-limit" ? body.amps : null;
  const job = await atomic(pool, async (db) => {
    const actor = await session(db, req, true);
    const d = await device(
      db,
      charger,
      actor,
      action === "reset" || action === "unlock"
        ? ["owner", "installer"]
        : ["owner", "member"],
    );
    if (
      action === "current-limit" &&
      (!Number.isInteger(amps) ||
        amps < 6 ||
        amps > d.installation_a ||
        amps > d.max_a)
    )
      fail(400, "LIMIT_OUT_OF_RANGE");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "blitz-cmd/" + charger,
    ]);
    const old = await one(
      db,
      "SELECT * FROM blitz_commands WHERE installation_id=$1 AND device_id=$2 AND idem=$3",
      [actor, charger, key],
    );
    if (old) {
      if (old.action !== action || old.requested_a !== amps)
        fail(409, "IDEMPOTENCY_CONFLICT");
      return { result: output(old) };
    }
    const unsupported = d.capabilities[capabilities[action]] !== true;
    const online = bridge.active.get(d.identity)?.ws.readyState === 1;
    const status = unsupported ? "unsupported" : !online ? "failed" : "pending";
    const error = unsupported
      ? "FEATURE_UNVERIFIED"
      : !online
        ? "CHARGER_OFFLINE"
        : null;
    const id = randomUUID();
    await db.query(
      "UPDATE blitz_commands SET status='timeout',error='OUTCOME_UNKNOWN' WHERE device_id=$1 AND status='pending' AND created_at<now()-interval '30 seconds'",
      [charger],
    );
    if (
      await one(
        db,
        "SELECT 1 FROM blitz_commands WHERE device_id=$1 AND status='pending'",
        [charger],
      )
    )
      fail(409, "COMMAND_PENDING");
    const row = await one(
      db,
      `INSERT INTO blitz_commands(id,installation_id,device_id,idem,action,requested_a,status,error,transaction_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,(SELECT id FROM cv_ocpp_transactions WHERE identity=$9 AND stopped_at IS NULL AND connector_id=1 LIMIT 1)) RETURNING *`,
      [id, actor, charger, key, action, amps, status, error, d.identity],
    );
    await audit(db, charger, actor, "command_" + action);
    return status === "pending" ? { id, actor, d } : { result: output(row) };
  });
  if (job.result) return job.result;
  const { d, actor, id } = job;
  let status = "failed",
    error = "COMMAND_FAILED";
  try {
    const reply = await bridge.control(
      {
        id: d.point_id,
        tenant_id: d.tenant_id,
        ocpp_identity: d.identity,
        station_id: d.station_id,
        connector_number: 1,
      },
      {
        id: null,
        role: "consumer",
        blitzInstallation: actor,
        blitzCommandId: id,
      },
      action,
      amps,
    );
    if (reply.code === 200) {
      status = reply.status === "Unlocked" ? "confirmed" : "accepted";
      error = null;
    } else if (reply.status === "Timeout") {
      status = "timeout";
      error = "OCPP_TIMEOUT";
    } else if (reply.status === "NotSupported") {
      status = "unsupported";
      error = "UNSUPPORTED";
    } else if (reply.status === "Rejected") {
      status = "rejected";
      error = "OCPP_REJECTED";
    }
  } finally {
    await pool.query(
      "UPDATE blitz_commands SET status=$2,error=$3 WHERE id=$1 AND status='pending'",
      [id, status, error],
    );
  }
  return output(
    await one(pool, "SELECT * FROM blitz_commands WHERE id=$1", [id]),
  );
}
export async function readCommand(db, actor, id) {
  const c = await one(
    db,
    `SELECT c.* FROM blitz_commands c JOIN blitz_devices d ON d.id=c.device_id
    JOIN blitz_access a ON a.device_id=d.id WHERE c.id=$1 AND a.installation_id=$2 AND NOT d.blocked AND c.created_at>=d.owned_at`,
    [id, actor],
  );
  if (!c) fail(404, "COMMAND_NOT_FOUND");
  if (c.status === "pending" && Date.now() - c.created_at > 30000) {
    c.status = "timeout";
    c.error = "OUTCOME_UNKNOWN";
  }
  if (
    c.action === "stop" &&
    c.status === "accepted" &&
    (await one(
      db,
      "SELECT 1 FROM cv_ocpp_transactions WHERE id=$1 AND stopped_at IS NOT NULL",
      [c.transaction_id],
    ))
  )
    c.status = "confirmed";
  return output(c);
}
