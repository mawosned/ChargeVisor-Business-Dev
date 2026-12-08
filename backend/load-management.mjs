import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validUuid} from './test-rfid.mjs';
import {
  allocateCurrent, leaseSeconds, loadError, parseLoadPlan, profileId, profileStack,
  renewalMs, settlingMs, stationProfile, verifiesStationProfile
} from './load-management-policy.mjs';

const configKeys = [
  'SupportedFeatureProfiles', 'ChargingScheduleAllowedChargingRateUnit',
  'ChargeProfileMaxStackLevel', 'ChargingScheduleMaxPeriods', 'NumberOfConnectors'
];
const compositeRequest = {connectorId: 0, duration: leaseSeconds + 30, chargingRateUnit: 'A'};
const sleepBetweenRuns = 4000;
const maxConnections = 64;
const fieldTestSeconds = 120;

export async function ensureLoadManagementSchema(pool) {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cv_load_plans (
      site_id uuid PRIMARY KEY,
      tenant_id uuid NOT NULL,
      plan jsonb NOT NULL,
      state text NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','arming','active','releasing')),
      revision integer NOT NULL DEFAULT 1,
      proof jsonb,
      checked_at timestamptz,
      worker_token uuid,
      worker_until timestamptz,
      last_run_at timestamptz,
      UNIQUE(site_id,tenant_id),
      FOREIGN KEY(site_id,tenant_id) REFERENCES cv_sites(id,tenant_id) ON DELETE CASCADE
    );
    ALTER TABLE cv_load_plans ADD COLUMN IF NOT EXISTS field_test_until timestamptz;
    CREATE INDEX IF NOT EXISTS cv_load_plans_active ON cv_load_plans(last_run_at) WHERE state<>'draft';
    CREATE INDEX IF NOT EXISTS cv_load_plans_tenant ON cv_load_plans(tenant_id);
    CREATE TABLE IF NOT EXISTS cv_load_units (
      site_id uuid NOT NULL,
      tenant_id uuid NOT NULL,
      station_id uuid NOT NULL,
      identity text NOT NULL,
      group_index integer NOT NULL,
      point_count integer NOT NULL,
      fingerprint jsonb NOT NULL,
      demand integer NOT NULL DEFAULT 0,
      reserved_a integer NOT NULL DEFAULT 0 CHECK(reserved_a>=0),
      confirmed_a integer,
      confirmed_at timestamptz,
      settled_at timestamptz,
      connection_key uuid,
      attempted_at timestamptz,
      error text,
      touched boolean NOT NULL DEFAULT false,
      PRIMARY KEY(site_id,identity),
      FOREIGN KEY(site_id,tenant_id) REFERENCES cv_load_plans(site_id,tenant_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS cv_load_plan_changes (
      id bigserial PRIMARY KEY,
      site_id uuid NOT NULL,
      tenant_id uuid NOT NULL,
      actor_id uuid NOT NULL,
      revision integer NOT NULL,
      action text NOT NULL,
      plan jsonb NOT NULL,
      occurred_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

async function atomic(pool, run) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const value = await run(db);
    await db.query('COMMIT');
    return value;
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
}

async function first(db, sql, args) {
  return (await db.query(sql, args)).rows[0];
}

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 20000) loadError(413, 'Lastmanagement-Anfrage zu groß.');
    chunks.push(chunk);
  }
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    loadError(400, 'Ungültiges JSON.');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input))
    loadError(400, 'Ungültige Lastmanagement-Anfrage.');
  return input;
}

async function inventory(db, tenantId, siteId, plan) {
  const groups = new Map(plan.groups.flatMap((group, index) => group.stationIds.map(id => [id, index])));
  const {rows} = await db.query(`
    SELECT s.id AS station_id,s.tenant_id,s.name,s.is_simulator,s.topology,p.ocpp_identity AS identity,
      count(p.id)::int AS point_count, min(p.connector_number) AS first_connector,
      max(p.connector_number) AS last_connector,c.identity IS NOT NULL AS provisioned
    FROM cv_stations s LEFT JOIN cv_chargepoints p ON p.tenant_id=s.tenant_id AND p.station_id=s.id
    LEFT JOIN cv_ocpp_credentials c ON c.identity=p.ocpp_identity AND c.tenant_id=s.tenant_id AND c.station_id=s.id
    WHERE s.tenant_id=$1 AND s.site_id=$2
    GROUP BY s.id,p.ocpp_identity,c.identity ORDER BY s.id, p.ocpp_identity`, [tenantId, siteId]);
  const assigned = rows.filter(row => groups.has(row.station_id));
  if (new Set(assigned.map(row => row.station_id)).size !== groups.size)
    loadError(400, 'Alle ausgewählten Ladestationen müssen zum Standort gehören.');
  if (plan.siteLimitA && assigned.length !== rows.length)
    loadError(400, 'Für ein Standortlimit müssen alle Ladestationen einer Ladegruppe angehören.');
  if (assigned.length > maxConnections)
    loadError(400, 'Maximal 64 OCPP-Verbindungen je Standortplan.');
  if (new Set(assigned.map(row => row.is_simulator)).size > 1)
    loadError(400, 'Teststationen und physische Stationen benötigen getrennte Standortpläne.');
  return assigned.map(row => ({...row, group_index: groups.get(row.station_id)}));
}

function configurationList(value) {
  const text = String(value ?? '').trim();
  if (!text.startsWith('[')) return text.split(',').map(token => token.trim().toLowerCase());
  try {
    const list = JSON.parse(text);
    return Array.isArray(list) ? list.filter(token => typeof token === 'string')
      .map(token => token.trim().toLowerCase()) : [];
  } catch {
    return [];
  }
}

function compositeUnit(result) {
  const response = result.response;
  const schedule = response?.chargingSchedule;
  if (response?.status !== 'Accepted' || response.connectorId !== 0 ||
      !Array.isArray(schedule?.chargingSchedulePeriod) || !schedule.chargingSchedulePeriod.length)
    return null;
  return schedule.chargingRateUnit;
}

function checkConfiguration(result, unit) {
  const problems = [], warnings = [], details = [];
  const config = result.response?.configurationKey;
  if (!Array.isArray(config))
    return {problems:['OCPP-Konfiguration nicht lesbar' + (result.error ? ' (' + result.error + ').' : '.')],
      warnings, details, supportsWatts:false};
  const fields = new Map(config.map(item => [item?.key, item?.value]));
  if (!configurationList(fields.get('SupportedFeatureProfiles')).includes('smartcharging'))
    problems.push('Die Wallbox meldet keine Smart-Charging-Unterstützung.');

  const units = fields.get('ChargingScheduleAllowedChargingRateUnit')?.trim();
  const rates = configurationList(units);
  details.push('Gemeldete Ladeeinheiten ' + (units ? '„' + units.slice(0,100) + '“' : 'fehlen') + '.');
  if (!rates.includes('current') && !rates.includes('a'))
    problems.push('Der Master meldet keine Unterstützung für Ladeprofile in Ampere.');

  const maxStack = fields.get('ChargeProfileMaxStackLevel')?.trim();
  const level = Number(maxStack);
  const stackLevel = /^\d+$/.test(maxStack || '') && Number.isSafeInteger(level) ? Math.min(profileStack, level) : null;
  details.push('Gemeldete maximale Profilstufe ' + (maxStack ? '„' + maxStack.slice(0,32) + '“' : 'fehlt') + '.');
  if (stackLevel === null) problems.push('Die maximale Profilstufe fehlt oder ist ungültig.');
  else details.push('ChargeVisor verwendet für das gemeinsame Ladeprofil Stufe ' + stackLevel + '.');

  if (!(Number(fields.get('ChargingScheduleMaxPeriods')) >= 2))
    problems.push('Mindestens zwei Profilperioden werden nicht bestätigt.');

  const reported = fields.get('NumberOfConnectors')?.trim();
  const count = Number(reported);
  const shared = unit.topology === 'shared' && unit.point_count > 1;
  // A verified connector-0 cap also covers temporarily unavailable slaves.
  if (!reported && shared) {
    warnings.push('Der Master meldet keine Connector-Anzahl. In ChargeVisor eingerichtet: ' + unit.point_count + '.');
  } else if (!/^\d+$/.test(reported || '') || !Number.isSafeInteger(count) || count < 1) {
    problems.push('Die Wallbox meldet keine gültige Connector-Anzahl.');
  } else if (count !== unit.point_count) {
    const message = 'OCPP meldet ' + count + ' Connectoren. In ChargeVisor eingerichtet: ' + unit.point_count + '.';
    if (shared && count < unit.point_count) warnings.push(message);
    else problems.push(message);
  }
  return {problems, warnings, details, stackLevel, supportsWatts: rates.includes('power') || rates.includes('w')};
}

function checkResults(proof) {
  return (proof || []).map(({identity,error,warnings,details}) => ({identity,error,warnings,details}));
}

function send(res, status, data) {
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end(JSON.stringify(data));
}

export function createLoadManagement({pool, getActor, bridge, env = process.env}) {
  const origin = String(env.CV_PUBLIC_URL || '').trim().replace(/[/]+$/, '');
  const online = unit => {
    const ctx = bridge.active.get(unit.identity);
    return ctx?.loadKey && ctx.ws.readyState === 1 && ctx.tenantId === unit.tenant_id &&
      ctx.stationId === unit.station_id ? ctx : null;
  };
  const fingerprint = ctx => [ctx.vendor, ctx.model, ctx.firmware];
  const validFirmware = (ctx, unit) =>
    ctx && JSON.stringify(fingerprint(ctx)) === JSON.stringify(unit.fingerprint);
  const confirmed = (unit, ctx, now) => Boolean(validFirmware(ctx, unit) &&
    ctx.loadKey === unit.connection_key && unit.confirmed_at && !unit.error &&
    (unit.confirmed_a === 0 || now - unit.confirmed_at < (leaseSeconds - 10) * 1000));

  async function list(tenantId, technical, includeTest = false) {
    const {rows: plans} = await pool.query(
      "SELECT * FROM cv_load_plans WHERE tenant_id=$1 AND ($2 OR NOT COALESCE((plan->>'simulation')::boolean,false)) ORDER BY site_id", [tenantId, technical || includeTest]);
    if (!plans.length) return [];
    const {rows: units} = await pool.query(
      'SELECT * FROM cv_load_units WHERE tenant_id=$1 ORDER BY identity', [tenantId]);
    const bySite = new Map();
    for (const unit of units) {
      if (!bySite.has(unit.site_id)) bySite.set(unit.site_id, []);
      bySite.get(unit.site_id).push(unit);
    }
    const instant = Date.now();
    return plans.map(row => {
      const siteUnits = bySite.get(row.site_id) || [];
      const groups = row.plan.groups.map((group, index) => {
        const members = siteUnits.filter(unit => unit.group_index === index);
        return {...group,
          reservedA: members.reduce((total, unit) => total + unit.reserved_a, 0),
          waiting: members.reduce((total, unit) =>
            total + (confirmed(unit, online(unit), instant) && unit.confirmed_a === 0 ? unit.demand : 0), 0)};
      });
      const unconfirmed = siteUnits.filter(unit => !confirmed(unit, online(unit), instant)).length;
      const status = row.state === 'active' && unconfirmed ? 'degraded' : row.state;
      return {siteId: row.site_id, status, groups, siteLimitA: row.plan.siteLimitA,
        ...(technical ? {
          revision: row.revision, state: row.state, checkedAt: row.checked_at, checks: checkResults(row.proof),
          connections: siteUnits.map(unit => ({identity: unit.identity, reservedA: unit.reserved_a,
            confirmedA: confirmed(unit, online(unit), instant) ? unit.confirmed_a : null,
            lastConfirmedAt: unit.confirmed_at, error: online(unit) && !validFirmware(online(unit), unit) ? 'FirmwareChanged' : unit.error}))
        } : {})};
    });
  }

  async function beforeTopologyChange(db, {tenantId, siteId, stationId}) {
    const row = await first(db, 'SELECT state,plan,field_test_until FROM cv_load_plans WHERE site_id=$1 AND tenant_id=$2',
      [siteId, tenantId]);
    if (row && (row.state !== 'draft' || row.field_test_until > new Date()) && (row.plan.siteLimitA ||
        row.plan.groups.some(group => group.stationIds.includes(stationId))))
      loadError(409, 'Lastmanagement für den betroffenen Anschluss vor der Erweiterung deaktivieren.');
  }

  async function preflight(row) {
    const units = await inventory(pool, row.tenant_id, row.site_id, row.plan);
    return Promise.all(units.map(async unit => {
      const ctx = online(unit);
      if (!unit.provisioned || unit.first_connector !== 1 || unit.last_connector !== unit.point_count ||
          !ctx?.vendor || !ctx.model || !ctx.firmware)
        return {identity: unit.identity, error: 'OCPP-Bootdaten oder vollständige Connector-Zuordnung fehlen.'};
      const key = ctx.loadKey;
      const result = await bridge.loadManagementCommand(unit, key, 'GetConfiguration', {key: configKeys});
      const {problems, warnings, details, stackLevel, supportsWatts} = checkConfiguration(result, unit);
      if (Array.isArray(result.response?.configurationKey)) {
        const schedule = await bridge.loadManagementCommand(unit, key, 'GetCompositeSchedule', compositeRequest);
        const rate = compositeUnit(schedule);
        if (rate === 'A') details.push('Gesamtprofil auf Connector 0 in Ampere lesbar.');
        else {
          const reportedStatus = schedule.response?.status;
          const reason = schedule.error || (reportedStatus === 'Accepted'
            ? 'Antwort ohne auswertbaren Ampere-Ladeplan' : reportedStatus || 'keine Antwort');
          problems.push('OCPP-Gesamtprofil für Connector 0 in A nicht lesbar (' + reason + ').');
          if (rate === 'W') details.push('Der Master hat in Watt geantwortet.');
          else if (supportsWatts && online(unit)?.loadKey === key &&
              (schedule.response || schedule.error === 'NotSupported')) {
            const watts = await bridge.loadManagementCommand(unit, key, 'GetCompositeSchedule',
              {...compositeRequest, chargingRateUnit:'W'});
            if (compositeUnit(watts) === 'W') details.push('Gesamtprofil auf Connector 0 in Watt lesbar.');
          }
        }
        if (online(unit)?.loadKey !== key) problems.push('OCPP-Verbindung hat sich während der Prüfung geändert.');
      }
      if (problems.length) return {identity: unit.identity, error: problems.join(' '), warnings, details};
      return {identity: unit.identity, stationId: unit.station_id, pointCount: unit.point_count,
        key, fingerprint: fingerprint(ctx), stackLevel, warnings, details};
    }));
  }

  async function change(tenantId, siteId, actor, input) {
    const {action, revision} = input;
    if (!['save', 'check', 'enable', 'disable', 'field-test'].includes(action) || !Number.isInteger(revision) || revision < 0)
      loadError(400, 'Aktion oder Versionsstand ungültig.');
    const next = action === 'save' ? parseLoadPlan(input) : null;
    let proof;
    if (action === 'check') {
      const row = await first(pool,
        "SELECT * FROM cv_load_plans WHERE site_id=$1 AND tenant_id=$2 AND state='draft' AND revision=$3",
        [siteId, tenantId, revision]);
      if (!row) loadError(409, 'Bitte die aktuell gespeicherten Einstellungen laden.');
      proof = await preflight(row);
    }

    let fieldTest;
    await atomic(pool, async db => {
      const tenant = await first(db, 'SELECT status FROM cv_tenants WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [tenantId]);
      if (!tenant || (tenant.status !== 'active' && action !== 'disable'))
        loadError(403, 'Kundenkonto nicht freigeschaltet.');
      const site = await first(db, 'SELECT id FROM cv_sites WHERE id=$1 AND tenant_id=$2', [siteId, tenantId]);
      if (!site) loadError(404, 'Standort gehört nicht zum Kunden.');
      const row = await first(db,
        'SELECT * FROM cv_load_plans WHERE site_id=$1 AND tenant_id=$2 FOR UPDATE', [siteId, tenantId]);
      if ((row?.revision || 0) !== revision) loadError(409, 'Einstellungen wurden geändert. Bitte erneut öffnen.');
      if (action !== 'save' && !row) loadError(404, 'Lastmanagement zuerst einrichten.');
      if (action !== 'disable' && row && row.state !== 'draft')
        loadError(409, 'Lastmanagement vor Änderungen deaktivieren.');
      if (action === 'disable' && !['arming','active'].includes(row.state))
        loadError(409, 'Lastmanagement läuft bereits aus oder ist deaktiviert.');

      if (row?.field_test_until > new Date())
        loadError(409, 'Der befristete Profiltest läuft noch.');
      const plan = next || row.plan;
      if (action === 'save') {
        const units = await inventory(db, tenantId, siteId, plan);
        plan.simulation = units[0].is_simulator;
        if (row && isDeepStrictEqual(row.plan, plan)) return;
        await db.query(`INSERT INTO cv_load_plans(site_id,tenant_id,plan) VALUES($1,$2,$3)
          ON CONFLICT(site_id) DO UPDATE SET plan=EXCLUDED.plan,proof=NULL,checked_at=NULL,
            revision=cv_load_plans.revision+1`, [siteId, tenantId, plan]);
      } else if (action === 'check') {
        await db.query(`UPDATE cv_load_plans SET proof=$3,
          checked_at=CASE WHEN $4 THEN now() ELSE NULL END WHERE site_id=$1 AND tenant_id=$2`,
          [siteId, tenantId, JSON.stringify(proof), proof.every(unit => !unit.error)]);
      } else if (action === 'field-test') {
        const units = await inventory(db, tenantId, siteId, plan);
        const [unit] = units;
        const ctx = unit && online(unit);
        if (units.length !== 1 || unit.topology !== 'shared' || unit.point_count < 2 ||
            !unit.provisioned || unit.first_connector !== 1 || unit.last_connector !== unit.point_count || !ctx)
          loadError(409, 'Profiltest benötigt eine verbundene Ladekette mit mindestens zwei zugeordneten Ladepunkten.');
        const caps = plan.groups[unit.group_index].limitA.concat(plan.siteLimitA || []);
        if (input.confirmed !== true || !Number.isInteger(input.testAmps) ||
            input.testAmps < 6 || input.testAmps > Math.min(...caps))
          loadError(400, 'Bestätigung und ein Testlimit zwischen 6 A und dem kleinsten gespeicherten Phasenlimit sind erforderlich.');
        const now = Date.now();
        const payload = stationProfile(input.testAmps, now, 0);
        payload.csChargingProfiles.validTo = new Date(now + fieldTestSeconds * 1000).toISOString();
        payload.csChargingProfiles.chargingSchedule.duration = fieldTestSeconds + 5;
        payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod = [{startPeriod: 0, limit: input.testAmps}];
        await db.query(`UPDATE cv_load_plans SET field_test_until=$3 WHERE site_id=$1 AND tenant_id=$2`,
          [siteId, tenantId, payload.csChargingProfiles.validTo]);
        fieldTest = {unit, key: ctx.loadKey, payload};
      } else if (action === 'enable') {
        if (input.confirmed !== true || !row.checked_at || Date.now() - row.checked_at > 900000)
          loadError(409, 'OCPP-Prüfung und Bestätigung der Inbetriebnahme erforderlich.');
        const units = await inventory(db, tenantId, siteId, plan);
        const prepared = new Map((row.proof || []).map(unit => [unit.identity, unit]));
        if (units.length !== prepared.size || !units.every(unit => {
          const checked = prepared.get(unit.identity);
          const ctx = online(unit);
          return checked && ctx?.loadKey === checked.key && checked.stationId === unit.station_id &&
            checked.pointCount === unit.point_count;
        })) loadError(409, 'Verbindung oder Topologie geändert. OCPP-Prüfung wiederholen.');
        const charging = await first(db, `SELECT 1 FROM cv_ocpp_transactions
          WHERE tenant_id=$1 AND identity=ANY($2::text[]) AND stopped_at IS NULL LIMIT 1`,
          [tenantId, units.map(unit => unit.identity)]);
        if (charging) loadError(409, 'Für die Erstaktivierung laufende Ladevorgänge an diesen Stationen beenden.');
        for (const unit of units) {
          await db.query(`INSERT INTO cv_load_units(site_id,tenant_id,station_id,identity,group_index,point_count,fingerprint)
            VALUES($1,$2,$3,$4,$5,$6,$7)`, [siteId, tenantId, unit.station_id, unit.identity, unit.group_index,
            unit.point_count, JSON.stringify(prepared.get(unit.identity).fingerprint)]);
        }
        await db.query(`UPDATE cv_load_plans SET state='arming',revision=revision+1,last_run_at=NULL
          WHERE site_id=$1 AND tenant_id=$2`, [siteId, tenantId]);
      } else {
        if (input.confirmed !== true) loadError(409, 'Lokalen Grenzwert vor dem Deaktivieren bestätigen.');
        await db.query(`UPDATE cv_load_plans SET state='releasing',revision=revision+1,last_run_at=NULL,
          checked_at=NULL,proof=NULL WHERE site_id=$1 AND tenant_id=$2`, [siteId, tenantId]);
      }
      const newRevision = revision + (['check', 'field-test'].includes(action) ? 0 : 1);
      await db.query(`INSERT INTO cv_load_plan_changes(site_id,tenant_id,actor_id,revision,action,plan)
        VALUES($1,$2,$3,$4,$5,$6)`, [siteId, tenantId, actor.id, newRevision, action, fieldTest ? {...plan, testAmps: input.testAmps, testUntil: fieldTest.payload.csChargingProfiles.validTo} : plan]);
      await db.query('INSERT INTO cv_audit(actor_id,tenant_id,action,target_id) VALUES($1,$2,$3,$4)',
        [actor.id, tenantId, 'load_management_' + action, siteId]);
    });
    let testResult;
    if (fieldTest) {
      const result = await bridge.loadManagementCommand(fieldTest.unit, fieldTest.key, 'SetChargingProfile', fieldTest.payload);
      testResult = {status: result.response?.status || result.error || 'InvalidResponse',
        until: fieldTest.payload.csChargingProfiles.validTo};
    }
    return {plans: await list(tenantId, true), ...(testResult ? {testResult} : {}), ...(proof ? {checks: checkResults(proof)} : {})};
  }

  async function handle(req, res, path) {
    try {
      if (!pool) loadError(503, 'Datenbank nicht verfügbar.');
      const actor = await getActor(req);
      if (!actor) loadError(401, 'Nicht angemeldet.');
      if (!['superadmin', 'admin'].includes(actor.role)) loadError(403, 'Keine Berechtigung.');
      const search = new URL(req.url, 'http://localhost').searchParams;
      if (path === '/api/load-management' && req.method === 'GET') {
        const tenantId = actor.role === 'superadmin' ? search.get('tenantId') : actor.tenant_id;
        if (!validUuid(tenantId)) loadError(400, 'Kundenkonto auswählen.');
        return send(res, 200, {plans: await list(tenantId, actor.role === 'superadmin', env.CV_SHOW_TEST_TOOLS === '1')});
      }
      const siteId = path.match(/^\/api\/load-management\/([a-f0-9-]+)$/i)?.[1];
      if (!validUuid(siteId) || req.method !== 'POST') loadError(404, 'Endpunkt nicht vorhanden.');
      if (actor.role !== 'superadmin' || req.headers['x-cv-preview-role'] ||
          req.headers['x-cv-preview-user'] || req.headers['x-cv-preview-tenant'])
        loadError(403, 'Nur Walectra darf Lastmanagement konfigurieren.');
      if (!origin || req.headers.origin !== origin ||
          req.headers['content-type']?.split(';')[0] !== 'application/json')
        loadError(403, 'Ungültige Anfragequelle.');
      const input = await readBody(req);
      if (!validUuid(input.tenantId)) loadError(400, 'Kundenkonto auswählen.');
      return send(res, 200, await change(input.tenantId, siteId, actor, input));
    } catch (err) {
      if (!err.status) console.error('ChargeVisor load management request:', err.code || err.message);
      return send(res, err.status || 500, {error: err.status ? err.message : 'Lastmanagement momentan nicht verfügbar.'});
    }
  }

  async function readUnits(row) {
    return (await pool.query(`
      SELECT u.*, COALESCE(d.count,0)::int AS current_demand
      FROM cv_load_units u LEFT JOIN LATERAL (
        SELECT count(*) AS count FROM cv_chargepoints p
        LEFT JOIN cv_ocpp_connector_live l ON l.identity=u.identity AND l.tenant_id=u.tenant_id
          AND l.connector_id=p.connector_number
        LEFT JOIN cv_ocpp_transactions t ON t.identity=u.identity AND t.tenant_id=u.tenant_id
          AND t.connector_id=p.connector_number AND t.stopped_at IS NULL
        WHERE p.tenant_id=u.tenant_id AND p.station_id=u.station_id AND p.ocpp_identity=u.identity
          AND p.enabled
          AND ((t.id IS NULL AND l.status='Preparing' AND l.last_seen>=now()-interval '3 minutes')
          OR (t.id IS NOT NULL AND NOT t.remote_paused AND COALESCE(l.status NOT IN ('Unavailable','Faulted','Finishing','Available'),true)))
      ) d ON true
      WHERE u.site_id=$1 AND u.tenant_id=$2 ORDER BY u.identity`, [row.site_id, row.tenant_id])).rows;
  }

  async function command(row, unit, target) {
    const ctx = online(unit);
    if (!ctx || (target !== null && !validFirmware(ctx, unit))) return;
    if (ctx.pendingCommand || ctx.controlling || ctx.configuringFreecharge ||
        ctx.advancedInProgress || ctx.firmwareInProgress) return;
    const key = ctx.loadKey;
    const args = [row.site_id, unit.identity, row.worker_token];
    // Commit the upper reservation before sending. A lost reply or restart
    // leaves the full potentially applied limit accounted for.
    const write = await pool.query(`UPDATE cv_load_units u SET
        reserved_a=greatest(reserved_a,$4),attempted_at=now(),touched=true,error='pending'
      FROM cv_load_plans p WHERE u.site_id=$1 AND u.identity=$2 AND p.site_id=u.site_id
        AND p.worker_token=$3 AND p.worker_until>now() AND p.state=$5`, [...args, target ?? 0, row.state]);
    if (!write.rowCount || online(unit)?.loadKey !== key) return;
    const since = Date.now();
    const stackLevel = row.proof?.find(check => check.identity === unit.identity)?.stackLevel === 0 ? 0 : profileStack;
    const result = target === null
      ? await bridge.loadManagementCommand(unit, key, 'ClearChargingProfile', {id: profileId})
      : await bridge.loadManagementCommand(unit, key, 'SetChargingProfile', stationProfile(target, since, stackLevel));
    let error = result.response?.status || result.error || 'InvalidResponse';
    if (target === null && ['Accepted', 'Unknown'].includes(error) && online(unit)?.loadKey === key) {
      await pool.query(`UPDATE cv_load_units u SET touched=false,error=NULL
        FROM cv_load_plans p WHERE u.site_id=$1 AND u.identity=$2 AND p.site_id=u.site_id AND p.worker_token=$3`, args);
      return;
    }
    if (target !== null && error === 'Accepted') {
      const result = await bridge.loadManagementCommand(unit, key, 'GetCompositeSchedule', compositeRequest);
      if (verifiesStationProfile(result.response, target, since) && online(unit)?.loadKey === key) {
        await pool.query(`UPDATE cv_load_units u SET confirmed_a=$4,confirmed_at=$7,connection_key=$5,
            settled_at=CASE WHEN u.reserved_a>$4 THEN now()+$6::int*interval '1 millisecond' ELSE NULL END,error=NULL
          FROM cv_load_plans p WHERE u.site_id=$1 AND u.identity=$2 AND p.site_id=u.site_id AND p.worker_token=$3`,
          [...args, target, key, settlingMs, new Date(since)]);
        return;
      }
      error = 'ScheduleUnconfirmed';
    }
    if (error === 'Accepted' || error === 'Unknown') error = 'ConnectionChanged';
    await pool.query(`UPDATE cv_load_units u SET error=$4
      FROM cv_load_plans p WHERE u.site_id=$1 AND u.identity=$2 AND p.site_id=u.site_id AND p.worker_token=$3`, [...args, error]);
  }

  async function reconcile(row) {
    const units = await readUnits(row);
    const instant = Date.now();
    const readyToRetry = unit => !unit.error || instant - unit.attempted_at >= 12000;
    if (row.state === 'releasing') {
      if (units.every(unit => !unit.touched)) {
        await atomic(pool, async db => {
          const saved = await db.query(`UPDATE cv_load_plans SET state='draft',revision=revision+1
            WHERE site_id=$1 AND worker_token=$2 AND state='releasing'`, [row.site_id, row.worker_token]);
          if (saved.rowCount) await db.query('DELETE FROM cv_load_units WHERE site_id=$1', [row.site_id]);
        });
      } else {
        await Promise.all(units.filter(unit => unit.touched && readyToRetry(unit)).map(unit => command(row, unit, null)));
      }
      return;
    }

    const unverified = [];
    for (const unit of units) {
      const ctx = online(unit);
      unit.demand = ctx ? Math.min(unit.point_count, unit.current_demand) : 0;
      unit.controllable = confirmed(unit, ctx, instant);
      if (!unit.controllable && validFirmware(ctx, unit) && readyToRetry(unit)) unverified.push(unit);
    }
    await pool.query(`UPDATE cv_load_units u SET
        demand=metrics.demand,
        reserved_a=CASE WHEN u.error IS NULL AND u.settled_at<=now() AND u.connection_key=metrics.key
          THEN u.confirmed_a ELSE u.reserved_a END,
        settled_at=CASE WHEN u.settled_at<=now() AND u.connection_key=metrics.key THEN NULL ELSE u.settled_at END
      FROM cv_load_plans p, jsonb_to_recordset($3::jsonb) AS metrics(identity text,demand integer,key uuid)
      WHERE u.site_id=$1 AND p.site_id=u.site_id AND p.worker_token=$2 AND u.identity=metrics.identity`,
      [row.site_id, row.worker_token, JSON.stringify(units.map(unit => ({identity: unit.identity, demand: unit.demand,
        key: unit.controllable ? unit.connection_key : null})))]);
    if (row.state === 'arming') {
      if (units.length && units.every(unit => unit.controllable))
        await pool.query(`UPDATE cv_load_plans SET state='active',revision=revision+1
          WHERE site_id=$1 AND worker_token=$2 AND state='arming'`, [row.site_id, row.worker_token]);
      else await Promise.all(unverified.map(unit => command(row, unit, 0)));
      return;
    }
    const targets = allocateCurrent(row.plan, units, instant);
    const used = row.plan.groups.map(() => 0);
    let siteUsed = 0;
    for (const unit of units) {
      if (unit.controllable && unit.settled_at && unit.settled_at <= instant) unit.reserved_a = unit.confirmed_a;
      used[unit.group_index] += unit.reserved_a;
      siteUsed += unit.reserved_a;
    }
    const activeTenant = row.tenant_status === 'active' && !row.tenant_deleted;
    const actions = unverified.map(unit => command(row, unit, 0));
    for (const unit of units.filter(unit => unit.controllable)) {
      const target = activeTenant ? targets.get(unit.identity) : 0;
      const increase = Math.max(0, target - unit.reserved_a);
      const siteCap = row.plan.siteLimitA ? Math.min(...row.plan.siteLimitA) : Infinity;
      const groupCap = Math.min(...row.plan.groups[unit.group_index].limitA);
      if (siteUsed + increase > siteCap || used[unit.group_index] + increase > groupCap) continue;
      if (target === unit.confirmed_a && (target === 0 || instant - unit.confirmed_at < renewalMs)) continue;
      if (unit.settled_at && unit.settled_at > instant && target > unit.confirmed_a) continue;
      used[unit.group_index] += increase;
      siteUsed += increase;
      actions.push(command(row, unit, target));
    }
    await Promise.all(actions);
  }

  let running = false;
  async function tick() {
    if (running || !pool) return;
    running = true;
    try {
      const {rows} = await pool.query(`SELECT p.site_id FROM cv_load_plans p WHERE p.state<>'draft'
        AND (p.worker_until IS NULL OR p.worker_until<now())
        ORDER BY p.last_run_at NULLS FIRST LIMIT 8`);
      const completed = await Promise.allSettled(rows.map(async ({site_id: siteId}) => {
        const token = randomUUID();
        const row = await first(pool, `UPDATE cv_load_plans p SET worker_token=$2,
          worker_until=now()+interval '45 seconds',last_run_at=now()
          FROM cv_tenants t WHERE p.site_id=$1 AND p.tenant_id=t.id AND p.state<>'draft'
            AND (p.worker_until IS NULL OR p.worker_until<now())
          RETURNING p.*,t.status AS tenant_status,t.deleted_at AS tenant_deleted`, [siteId, token]);
        if (!row) return;
        try {
          await reconcile(row);
        } finally {
          await pool.query(`UPDATE cv_load_plans SET worker_token=NULL,worker_until=NULL
            WHERE site_id=$1 AND worker_token=$2`, [siteId, token]);
        }
      }));
      for (const result of completed)
        if (result.status === 'rejected')
          console.error('ChargeVisor load management site:', result.reason.code || result.reason.message);
    } catch (err) {
      console.error('ChargeVisor load management reconciliation:', err.code || err.message);
    } finally {
      running = false;
    }
  }

  return {handle, list, beforeTopologyChange,
    start() { if (pool) return setInterval(tick, sleepBetweenRuns).unref(); }};
}
