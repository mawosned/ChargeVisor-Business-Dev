import { one } from "./common.mjs";

export async function live(db, bridge, d) {
  const values = await one(
    db,
    `SELECT l.last_seen,l.firmware,c.status,c.energy_wh,c.power_w,c.power_updated_at,c.error_code,
    t.id AS tx,t.started_at,t.meter_last_wh-t.meter_start_wh AS session_wh,
    e.payload->'currentTelemetry' AS currents, e.payload->'blitzReadings' AS readings
    FROM blitz_devices d LEFT JOIN cv_ocpp_live l ON l.identity=d.identity
    LEFT JOIN cv_ocpp_connector_live c ON c.identity=d.identity AND c.connector_id=1
    LEFT JOIN cv_ocpp_transactions t ON t.identity=d.identity AND t.connector_id=1 AND t.stopped_at IS NULL AND t.id>d.history_after
    LEFT JOIN LATERAL (SELECT payload FROM cv_ocpp_events WHERE identity=d.identity AND action='MeterValues'
      AND payload->>'connectorId'='1' AND created_at>=d.owned_at ORDER BY created_at DESC,id DESC LIMIT 1) e ON true
    WHERE d.id=$1`,
    [d.id],
  );
  const cmd = await one(
    db,
    `SELECT requested_a,status FROM blitz_commands WHERE device_id=$1 AND action='current-limit'
    AND created_at >= $2 ORDER BY created_at DESC LIMIT 1`,
    [d.id, d.owned_at],
  );
  const online = bridge.active.get(d.identity)?.ws.readyState === 1;
  const currents = values.currents,
    phases = ["L1", "L2", "L3"].map((p) => currents?.importedA?.[p] ?? null);
  const stamps = [
    currents?.sampleMs,
    values.readings?.sampleMs,
    values.power_updated_at?.getTime(),
  ].filter(Number.isFinite);
  const at = stamps.length ? Math.max(...stamps) : null;
  const n = (v) => (v == null ? null : Number(v));
  return {
    online,
    status: values.status,
    firmware: values.firmware,
    lastCommunication: values.last_seen,
    measuredAt: at === null ? null : new Date(at),
    stale: !online || at === null || Date.now() - at > 120000,
    currentsMeasuredAt: currents ? new Date(currents.sampleMs) : null,
    powerMeasuredAt: values.power_updated_at,
    currentL1A: phases[0],
    currentL2A: phases[1],
    currentL3A: phases[2],
    activePhases: phases.every((v) => v !== null)
      ? phases.filter((v) => v > 0).length
      : null,
    voltageL1V: values.readings?.volts?.L1 ?? null,
    voltageL2V: values.readings?.volts?.L2 ?? null,
    voltageL3V: values.readings?.volts?.L3 ?? null,
    temperatureC: values.readings?.temperatureC ?? null,
    errorCode: values.error_code,
    vendorErrorCode: null,
    powerW: n(values.power_w),
    meterWh: n(values.energy_wh),
    sessionEnergyWh: n(values.session_wh),
    transactionId: values.tx,
    durationSeconds: values.started_at
      ? Math.max(0, Math.floor((Date.now() - values.started_at) / 1000))
      : null,
    userLimitA: cmd?.requested_a ?? null,
    requestedLimitA:
      cmd &&
      ["accepted", "confirmed", "timeout", "rejected"].includes(cmd.status)
        ? cmd.requested_a
        : null,
    acceptedLimitA:
      cmd && ["accepted", "confirmed"].includes(cmd.status)
        ? cmd.requested_a
        : null,
    confirmedLimitA: null,
    effectiveLimitA:
      online && currents && Date.now() - currents.sampleMs <= 120000
        ? currents.offeredA
        : null,
  };
}

export function additionalReadings(rows) {
  let latest = null;
  for (const row of (Array.isArray(rows) ? rows : []).slice(-3)) {
    const stamp = Date.parse(row?.timestamp);
    if (
      !Number.isFinite(stamp) ||
      stamp > Date.now() + 30000 ||
      (latest && stamp < latest.sampleMs)
    )
      continue;
    const volts = {};
    let temperatureC = null;
    for (const s of (Array.isArray(row.sampledValue)
      ? row.sampledValue
      : []
    ).slice(0, 16)) {
      if (
        s?.format === "SignedData" ||
        typeof s?.value !== "string" ||
        !s.value.trim()
      )
        continue;
      const n = Number(s.value);
      if (!Number.isFinite(n)) continue;
      const phase = /^(L[123])(?:-N)?$/.exec(s.phase || "")?.[1];
      if (s.measurand === "Voltage" && phase && s.unit === "V" && n >= 0)
        volts[phase] = n;
      if (
        s.measurand === "Temperature" &&
        ["Celsius", "Celcius"].includes(s.unit)
      )
        temperatureC = n;
    }
    if (Object.keys(volts).length || temperatureC !== null)
      latest = { volts, temperatureC, sampleMs: stamp };
  }
  return latest;
}
