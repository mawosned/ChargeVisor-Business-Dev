import { randomUUID } from "node:crypto";
import { one, uuid, fail, audit } from "./common.mjs";

// Resolve calendar windows in PostgreSQL so each installation uses the same tzdata.
// A repeated local start has one (schedule, local date) key. A missing minute is skipped.
export function settings(input, d) {
  const { name, days, start, end, timezone, amps } = input;
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 80 ||
    !Array.isArray(days) ||
    !days.length ||
    days.length > 7 ||
    !days.every((i) => Number.isInteger(i) && i >= 1 && i <= 7) ||
    new Set(days).size !== days.length ||
    ![start, end].every(
      (t) => typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t),
    ) ||
    start === end ||
    typeof timezone !== "string" ||
    !timezone ||
    !Number.isInteger(amps) ||
    amps < 6 ||
    amps > d.installation_a
  )
    fail(400, "INVALID_SCHEDULE");
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    fail(400, "INVALID_TIMEZONE");
  }
  return { name, days, start, end, timezone, amps };
}
function minutes(s) {
  const [h, m] = s.split(":").map(Number);
  return h * 60 + m;
}
function slots(s) {
  const spans = [];
  for (const day of s.days) {
    const from = (day - 1) * 1440 + minutes(s.start);
    let to = (day - 1) * 1440 + minutes(s.end);
    if (to <= from) to += 1440;
    spans.push([from, Math.min(to, 10080)]);
    if (to > 10080) spans.push([0, to - 10080]);
  }
  return spans;
}
export async function schedule(db, d, actor, method, id, b) {
  if (method === "GET" && !id)
    return {
      items: (
        await db.query(
          `SELECT s.id,settings,enabled,r.local_day AS "lastRunDay",r.status AS "lastRunStatus",n.at AS "nextExecution"
    FROM blitz_schedules s LEFT JOIN LATERAL (SELECT local_day,status FROM blitz_schedule_runs WHERE schedule_id=s.id ORDER BY local_day DESC LIMIT 1) r ON true
    LEFT JOIN LATERAL (SELECT min(v.at) AS at FROM generate_series(0,7) delta
      CROSS JOIN LATERAL (SELECT ((now() AT TIME ZONE (settings->>'timezone'))::date+delta) AS day) d
      CROSS JOIN LATERAL (SELECT (day+(settings->>'start')::time) AT TIME ZONE (settings->>'timezone') AS at) v
      WHERE settings->'days' @> to_jsonb(extract(isodow FROM day)::int) AND v.at>now() AND s.enabled) n ON true WHERE device_id=$1`,
          [d.id],
        )
      ).rows,
    };
  if (d.role !== "owner") fail(403, "PERMISSION_DENIED");
  const old =
    id && uuid(id)
      ? await one(
          db,
          "SELECT * FROM blitz_schedules WHERE id=$1 AND device_id=$2 FOR UPDATE",
          [id, d.id],
        )
      : null;
  if (id && !old) fail(404, "SCHEDULE_NOT_FOUND");
  if (old && method === "DELETE") {
    await db.query("DELETE FROM blitz_schedules WHERE id=$1", [id]);
    await audit(db, d.id, actor, "schedule_delete");
    return {};
  }
  if (!(old ? method === "PATCH" : method === "POST"))
    fail(404, "ROUTE_NOT_FOUND");
  const s = settings({ ...old?.settings, ...b }, d),
    enabled = b.enabled ?? old?.enabled ?? false;
  if (typeof enabled !== "boolean") fail(400, "INVALID_SCHEDULE");
  if (
    enabled &&
    !(
      d.capabilities.remoteStart &&
      d.capabilities.remoteStop &&
      d.capabilities.scheduledStartProfile
    )
  )
    fail(409, "FEATURE_UNVERIFIED");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    "blitz-schedule/" + d.id,
  ]);
  const peers = await db.query(
    "SELECT settings,enabled FROM blitz_schedules WHERE device_id=$1 AND id IS DISTINCT FROM $2",
    [d.id, id ?? null],
  );
  if (!old && peers.rowCount >= 32) fail(409, "SCHEDULE_LIMIT");
  for (const other of peers.rows.filter((p) => enabled && p.enabled)) {
    if (
      other.settings.timezone !== s.timezone ||
      slots(other.settings).some(([a, z]) =>
        slots(s).some(([b, y]) => a < y && b < z),
      )
    )
      fail(409, "SCHEDULE_CONFLICT");
  }
  await audit(db, d.id, actor, "schedule_save");
  return one(
    db,
    `INSERT INTO blitz_schedules(id,device_id,installation_id,settings,enabled) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(id) DO UPDATE SET settings=excluded.settings,enabled=excluded.enabled,installation_id=excluded.installation_id RETURNING id,settings,enabled`,
    [id ?? randomUUID(), d.id, actor, s, enabled],
  );
}

export async function tick(pool, bridge, instant = new Date()) {
  const { rows } = await pool.query(
    `SELECT s.*, d.identity,d.tenant_id,d.point_id,d.station_id,d.capabilities,d.installation_a,
    to_char(local_at,'YYYY-MM-DD') AS day, ((local_at::date+(CASE WHEN settings->>'end'<=settings->>'start' THEN 1 ELSE 0 END)
       +(settings->>'end')::time) AT TIME ZONE (settings->>'timezone')) AS ends_at
    FROM blitz_schedules s JOIN blitz_devices d ON d.id=s.device_id JOIN blitz_access a ON a.device_id=d.id AND a.installation_id=s.installation_id
    CROSS JOIN LATERAL (SELECT $1::timestamptz AT TIME ZONE (settings->>'timezone') AS local_at) t
    WHERE s.enabled AND NOT d.blocked AND a.role='owner'
    AND settings->'days' @> to_jsonb(extract(isodow FROM local_at)::int)
    AND settings->>'start'=to_char(local_at,'HH24:MI')
    AND NOT EXISTS(SELECT 1 FROM blitz_schedule_runs r WHERE r.schedule_id=s.id AND r.local_day=local_at::date)`,
    [instant],
  );
  for (const s of rows) {
    const amps = s.settings.amps,
      id = randomUUID();
    const available =
      bridge.active.get(s.identity)?.ws.readyState === 1 &&
      s.capabilities.remoteStart &&
      s.capabilities.remoteStop &&
      s.capabilities.scheduledStartProfile &&
      amps <= s.installation_a;
    const run = await pool.query(
      "INSERT INTO blitz_schedule_runs(schedule_id,local_day,ends_at,status) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [s.id, s.day, s.ends_at, available ? "starting" : "skipped"],
    );
    if (!run.rowCount || !available) continue;
    const cmd = await pool.query(
      `INSERT INTO blitz_commands(id,device_id,installation_id,idem,action,requested_a,status)
      VALUES($1,$2,$3,$4,'start',$5,'pending') ON CONFLICT DO NOTHING`,
      [
        id,
        s.device_id,
        s.installation_id,
        "schedule/" + s.id + "/" + s.day,
        amps,
      ],
    );
    let status = "skipped";
    if (cmd.rowCount) {
      await pool.query(
        "UPDATE blitz_schedule_runs SET command_id=$3 WHERE schedule_id=$1 AND local_day=$2",
        [s.id, s.day, id],
      );
      const r = await bridge.control(
        {
          id: s.point_id,
          station_id: s.station_id,
          tenant_id: s.tenant_id,
          ocpp_identity: s.identity,
          connector_number: 1,
        },
        {
          id: null,
          role: "consumer",
          blitzInstallation: s.installation_id,
          blitzCommandId: id,
          scheduleEnd: s.ends_at,
        },
        "start",
        amps,
      );
      status = r.code === 200 ? "accepted" : "failed";
      await pool.query(
        "UPDATE blitz_commands SET status=$2 WHERE id=$1 AND status='pending'",
        [id, status],
      );
    }
    await pool.query(
      "UPDATE blitz_schedule_runs SET status=$3 WHERE schedule_id=$1 AND local_day=$2",
      [s.id, s.day, status],
    );
  }
  // Stop only the exact transaction acquired by this schedule, during its closing minute.
  const endings = await pool.query(
    `SELECT r.schedule_id,r.local_day,d.identity,d.point_id,d.station_id,d.tenant_id,x.transaction_id
    FROM blitz_schedule_runs r JOIN blitz_session_details x ON x.command_id=r.command_id
    JOIN cv_ocpp_transactions t ON t.id=x.transaction_id AND t.stopped_at IS NULL
    JOIN blitz_schedules s ON s.id=r.schedule_id JOIN blitz_devices d ON d.id=s.device_id AND NOT d.blocked
    WHERE r.status='accepted' AND r.ends_at<=$1::timestamptz AND r.ends_at>$1::timestamptz-interval '1 minute'`,
    [instant],
  );
  for (const e of endings.rows) {
    const won = await pool.query(
      "UPDATE blitz_schedule_runs SET status='ending' WHERE schedule_id=$1 AND local_day=$2 AND status='accepted'",
      [e.schedule_id, e.local_day],
    );
    if (!won.rowCount) continue;
    const r = await bridge.control(
      {
        id: e.point_id,
        station_id: e.station_id,
        tenant_id: e.tenant_id,
        ocpp_identity: e.identity,
        connector_number: 1,
      },
      { id: null, role: "consumer", expectedTransaction: e.transaction_id },
      "stop",
    );
    await pool.query(
      "UPDATE blitz_schedule_runs SET status=$3 WHERE schedule_id=$1 AND local_day=$2",
      [
        e.schedule_id,
        e.local_day,
        r.code === 200 ? "stop_accepted" : "stop_failed",
      ],
    );
  }
}
