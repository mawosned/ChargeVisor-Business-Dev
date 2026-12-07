import { audit, digest, fail, uuid, validSecret } from "./common.mjs";

// The same base query is used for reporting, pagination and exports.
export async function history(db, actor, route, q) {
  const values = [actor],
    clauses = [
      "a.installation_id=$1",
      "a.role<>'installer'",
      "NOT d.blocked",
      "t.id>d.history_after",
      "t.started_at>=d.owned_at",
    ];
  function where(sql, value) {
    values.push(value);
    clauses.push(sql.replace("?", "$" + values.length));
  }
  for (const [key, column] of [
    ["chargerId", "d.id"],
    ["tagId", "t.card_id"],
    ["person", "x.person"],
  ]) {
    if (q.has(key)) {
      const value = q.get(key);
      if (key !== "person" && !uuid(value)) fail(400, "INVALID_FILTER");
      where(column + "=?", value);
    }
  }
  for (const [key, op] of [
    ["from", ">="],
    ["to", "<"],
  ]) {
    if (!q.has(key)) continue;
    const value = q.get(key);
    if (
      !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))
    )
      fail(400, "INVALID_DATE");
    where("t.started_at" + op + "?::timestamptz", value);
  }
  if (
    q.has("from") &&
    q.has("to") &&
    Date.parse(q.get("from")) >= Date.parse(q.get("to"))
  )
    fail(400, "INVALID_DATE");
  const zone = q.get("timezone") || "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
  } catch {
    fail(400, "INVALID_TIMEZONE");
  }
  const period = q.get("period");
  if (period) {
    if (["7d", "30d"].includes(period))
      where("t.started_at>=now()-(?::int*interval '1 day')", parseInt(period));
    else if (["month", "year"].includes(period)) {
      values.push(zone);
      const tz = "$" + values.length;
      clauses.push(
        "t.started_at >= date_trunc('" +
          period +
          "',now() AT TIME ZONE " +
          tz +
          ") AT TIME ZONE " +
          tz,
      );
    } else fail(400, "INVALID_FILTER");
    clauses.push("t.started_at<=now()");
  }
  const startType =
    "CASE WHEN c.idem LIKE 'schedule/%' THEN 'schedule' WHEN x.command_id IS NOT NULL THEN 'app' WHEN t.authorization_kind='rfid' THEN 'rfid' WHEN t.authorization_kind='freecharge' THEN 'automatic' ELSE 'unknown' END";
  if (q.has("startType")) where(startType + "=?", q.get("startType"));
  if (q.has("status")) {
    if (!["active", "completed"].includes(q.get("status")))
      fail(400, "INVALID_FILTER");
    clauses.push(
      q.get("status") === "active"
        ? "t.stopped_at IS NULL"
        : "t.stopped_at IS NOT NULL",
    );
  }
  if (route && !["export", "summary"].includes(route)) {
    if (!/^[1-9]\d{0,17}$/.test(route)) fail(404, "SESSION_NOT_FOUND");
    where("t.id=?", route);
  }
  const base = `SELECT t.id AS "transactionId", d.id AS "chargerId",d.serial AS "serialNumber",coalesce(x.charger_name,d.name) AS "chargerName",
    x.peak_w::float8 AS "peakPowerW",t.started_at AS "startedAt", t.stopped_at AS "endedAt",t.meter_start_wh::float8 AS "meterStartWh", t.meter_stop_wh::float8 AS "meterStopWh",
    floor(extract(epoch from COALESCE(t.stopped_at,now())-t.started_at))::int AS "durationSeconds",
    COALESCE(t.meter_stop_wh,t.meter_last_wh)-t.meter_start_wh AS energy,
    t.price_per_kwh AS "pricePerKwh",x.currency,t.stop_reason AS "stopReason",t.card_id AS "tagId",x.card_label AS "cardLabel",x.person,
    ${startType} AS "startType",CASE WHEN t.stopped_at IS NULL THEN 'active' ELSE 'completed' END AS status
    FROM blitz_devices d JOIN blitz_access a ON a.device_id=d.id JOIN cv_ocpp_transactions t ON t.identity=d.identity AND t.tenant_id=d.tenant_id
    LEFT JOIN blitz_session_details x ON x.transaction_id=t.id LEFT JOIN blitz_commands c ON c.id=x.command_id WHERE ${clauses.join(" AND ")}`;
  if (route === "summary") {
    const unit = q.get("groupBy") || "month";
    if (
      !["day", "week", "month", "year", "charger", "person", "rfid"].includes(
        unit,
      )
    )
      fail(400, "INVALID_FILTER");
    let group = {
      charger: '"chargerId"::text',
      person: "person",
      rfid: '"tagId"::text',
    }[unit];
    if (!group) {
      values.push(zone);
      group =
        "date_trunc('" +
        unit +
        '\',"startedAt" AT TIME ZONE $' +
        values.length +
        ")::date::text";
    }
    const totals = `count(*)::int AS count,sum(energy)::float8 AS "energyWh",avg(energy)::float8 AS "averageEnergyWh",
      round(sum(energy*"pricePerKwh"/1000),2) AS "knownCost",count(*) FILTER(WHERE energy*"pricePerKwh" IS NULL)::int AS "unpricedSessions"`;
    return {
      items: (
        await db.query(
          "WITH s AS (" +
            base +
            ") SELECT " +
            group +
            " AS bucket,currency," +
            totals +
            " FROM s GROUP BY 1,2 ORDER BY 1,2",
          values,
        )
      ).rows,
      totals: (
        await db.query(
          "WITH s AS (" +
            base +
            ") SELECT currency," +
            totals +
            " FROM s GROUP BY currency ORDER BY currency",
          group.includes("$") ? values.slice(0, -1) : values,
        )
      ).rows,
    };
  }
  const exportMode = route === "export",
    limit = exportMode ? 2000 : Number(q.get("limit") || 50),
    offset = exportMode ? 0 : Number(q.get("offset") || 0);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > (exportMode ? 2000 : 100) ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    fail(400, "INVALID_PAGE");
  values.push(limit + 1, offset);
  const rows = (
    await db.query(
      `WITH s AS (${base}) SELECT s.*,energy::float8 AS "energyWh",round(energy*"pricePerKwh"/1000,2) AS cost,
    CASE WHEN "endedAt" IS NOT NULL AND "durationSeconds">0 THEN (energy*3600/"durationSeconds")::float8 END AS "averagePowerW"
    FROM s ORDER BY "startedAt" DESC,"transactionId" DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    )
  ).rows;
  for (const row of rows) delete row.energy;
  if (route && !exportMode) {
    if (!rows.length) fail(404, "SESSION_NOT_FOUND");
    return rows[0];
  }
  if (exportMode && rows.length > limit) fail(422, "NARROW_EXPORT_PERIOD");
  return {
    items: rows.slice(0, limit),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

export async function eraseHistory(db, d, actor, headers) {
  const proof = headers["x-recovery-code"];
  if (
    headers["x-confirm-erasure"] !== "history" ||
    !validSecret(proof) ||
    !(
      await db.query(
        "SELECT 1 FROM blitz_devices WHERE id=$1 AND recovery_hash=$2",
        [d.id, digest(proof)],
      )
    ).rowCount
  )
    fail(403, "ERASURE_PROOF_REQUIRED");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    "cv-ocpp-start:" + d.identity + ":1",
  ]);
  const scope = `FROM cv_ocpp_transactions t JOIN blitz_devices d ON t.tenant_id=d.tenant_id AND t.identity=d.identity
    WHERE d.id=$1 AND t.id>d.history_after AND t.started_at>=d.owned_at`;
  if (
    (
      await db.query(
        "SELECT 1 " +
          scope +
          " AND (t.stopped_at IS NULL OR EXISTS (SELECT 1 FROM cv_ocpp_owned_pause_profiles p WHERE p.transaction_id=t.id)) LIMIT 1",
        [d.id],
      )
    ).rowCount
  )
    fail(409, "TRANSACTION_BUSY");
  await db.query(
    "DELETE FROM blitz_session_details WHERE transaction_id IN (SELECT t.id " +
      scope +
      ")",
    [d.id],
  );
  const deleted = await db.query(
    "DELETE FROM cv_ocpp_transactions WHERE id IN (SELECT t.id " + scope + ")",
    [d.id],
  );
  await audit(db, d.id, actor, "history_erase");
  return { erasedSessions: deleted.rowCount };
}
