import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  atomic,
  one,
  session,
  digest,
  bearer,
  uuid,
  secret,
  fail,
  audit,
  descriptor,
  features,
  featureNames,
} from "./common.mjs";
import { enroll, register, start, provisionAction } from "./provision.mjs";
import { device, refresh, invite, accept, recover } from "./access.mjs";
import { approveAppReconnect, reconnectApp } from "./reconnect.mjs";
import { command, readCommand } from "./commands.mjs";
import { eraseHistory, history } from "./history.mjs";
import { live } from "./telemetry.mjs";
import { cards } from "./rfid.mjs";
import { schedule, tick } from "./schedules.mjs";
import { buildExport } from "./export.mjs";

const prefix = "/api/blitz/v1/";
const knownCapabilities = featureNames;
const deviceInfo = `SELECT d.*,a.role,l.firmware,l.vendor,l.last_seen,c.status FROM blitz_access a JOIN blitz_devices d ON d.id=a.device_id
  LEFT JOIN cv_ocpp_live l ON l.identity=d.identity LEFT JOIN cv_ocpp_connector_live c ON c.identity=d.identity AND c.connector_id=1
  WHERE a.installation_id=$1 AND NOT d.blocked`;
export async function initializeBlitz(pool) {
  for (const migration of ["001-consumer.sql", "002-app-reconnect.sql", "003-app-reconnect-reference.sql"]) {
    await pool.query(await readFile(new URL("./migrations/" + migration, import.meta.url), "utf8"));
  }
  // Commands are never replayed after an interrupted process.
  await pool.query(
    "UPDATE blitz_commands SET status='timeout',error='OUTCOME_UNKNOWN' WHERE status='pending' AND created_at<now()-interval '30 seconds'",
  );
}
async function body(req) {
  let total = 0;
  const chunks = [];
  for await (const c of req) {
    total += c.length;
    if (total > 16384) fail(413, "BODY_TOO_LARGE");
    chunks.push(c);
  }
  if (!total) return {};
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    fail(415, "JSON_REQUIRED");
  try {
    const b = JSON.parse(Buffer.concat(chunks).toString());
    if (!b || typeof b !== "object" || Array.isArray(b)) throw Error();
    return b;
  } catch {
    fail(400, "INVALID_JSON");
  }
}
export function createBlitzApi({ pool, bridge, getActor, env }) {
  const limits = new Map();
  function limit(req) {
    const ip = req.socket.remoteAddress,
      now = Date.now(),
      key = ip;
    let item = limits.get(key);
    if (!item || item.until <= now) {
      if (limits.size > 2048) {
        for (const [k, v] of limits) if (v.until <= now) limits.delete(k);
        if (limits.size > 2048) fail(429, "RATE_LIMITED");
      }
      item = { until: now + 60000, count: 0 };
      limits.set(key, item);
    }
    if (++item.count > 60) fail(429, "RATE_LIMITED");
  }
  async function admin(db, req, parts, b) {
    const actor = await getActor(req);
    if (
      actor?.role !== "superadmin" ||
      req.headers["x-cv-preview-user"] ||
      req.headers["x-cv-preview-tenant"]
    )
      fail(403, "SUPERADMIN_REQUIRED");
    if (
      req.method !== "GET" &&
      (!env.CV_PUBLIC_URL ||
        req.headers.origin !== new URL(env.CV_PUBLIC_URL).origin)
    )
      fail(403, "ORIGIN_REQUIRED");
    if (parts[1] !== "devices") fail(404, "ROUTE_NOT_FOUND");
    if (parts.length === 2) {
      if (req.method === "POST") return register(db, b, actor.id);
      if (req.method === "GET") {
        const rows = (
          await db.query(`SELECT d.id,d.serial,d.model,d.owned_at,d.blocked,d.capabilities,l.firmware,l.last_seen,d.identity,
          p.state AS provisioning_status,c.error_code,(SELECT count(*)::int FROM blitz_access a WHERE a.device_id=d.id) AS installations
          FROM blitz_devices d LEFT JOIN cv_ocpp_live l ON l.identity=d.identity LEFT JOIN blitz_provisioning p ON p.device_id=d.id
          LEFT JOIN cv_ocpp_connector_live c ON c.identity=d.identity AND c.connector_id=1 ORDER BY d.serial`)
        ).rows;
        return {
          items: rows.map((r) => ({
            ...r,
            online: bridge.active.get(r.identity)?.ws.readyState === 1,
          })),
        };
      }
    }
    if (!uuid(parts[2])) fail(404, "CHARGER_NOT_FOUND");
    const d = await one(
      db,
      "SELECT * FROM blitz_devices WHERE id=$1 FOR UPDATE",
      [parts[2]],
    );
    if (!d) fail(404, "CHARGER_NOT_FOUND");
    if (parts[3] === "retire" && parts.length === 4 && req.method === "POST") {
      await db.query(
        "UPDATE blitz_devices SET blocked=true,retired=true,recovery_hash=NULL,activation_hash=NULL WHERE id=$1",
        [d.id],
      );
      await db.query("DELETE FROM blitz_access WHERE device_id=$1", [d.id]);
      await db.query("DELETE FROM blitz_invites WHERE device_id=$1", [d.id]);
      await db.query(
        "UPDATE cv_ocpp_credentials SET password_hash='disabled' WHERE identity=$1",
        [d.identity],
      );
      bridge.active.get(d.identity)?.ws.close(1008, "Device retired");
      await audit(db, d.id, actor.id, "retire");
      return {};
    }
    if (d.retired) fail(409, "DEVICE_RETIRED");
    if (parts[3] === "app-reconnect" && parts.length === 4 && req.method === "POST")
      return approveAppReconnect(db, d, actor.id, b.requestReference);
    if (parts.length === 3 && req.method === "PATCH") {
      if (b.capabilities !== undefined) {
        if (
          !b.capabilities ||
          typeof b.capabilities !== "object" ||
          Array.isArray(b.capabilities) ||
          Object.entries(b.capabilities).some(
            ([k, v]) =>
              !knownCapabilities.includes(k) ||
              !(v === null || typeof v === "boolean"),
          )
        )
          fail(400, "INVALID_CAPABILITIES");
        const boot = await one(
          db,
          "SELECT firmware FROM cv_ocpp_live WHERE identity=$1",
          [d.identity],
        );
        if (!boot?.firmware) fail(409, "BOOT_REQUIRED");
        await db.query(
          "UPDATE blitz_devices SET capabilities=capabilities||$2::jsonb,verified_firmware=$3 WHERE id=$1",
          [d.id, JSON.stringify(b.capabilities), boot.firmware],
        );
      }
      if (b.blocked !== undefined) {
        if (typeof b.blocked !== "boolean") fail(400, "INVALID_CONFIGURATION");
        await db.query("UPDATE blitz_devices SET blocked=$2 WHERE id=$1", [
          d.id,
          b.blocked,
        ]);
        if (b.blocked)
          bridge.active.get(d.identity)?.ws.close(1008, "Device disabled");
      }
      await audit(db, d.id, actor.id, "admin_update");
      return { id: d.id };
    }
    if (
      parts.length === 4 &&
      parts[3] === "activation-code" &&
      req.method === "POST" &&
      !d.owned_at
    ) {
      const code = secret();
      await db.query(
        "UPDATE blitz_devices SET activation_hash=$2 WHERE id=$1",
        [d.id, digest(code)],
      );
      await db.query("DELETE FROM blitz_provisioning WHERE device_id=$1", [
        d.id,
      ]);
      await db.query(
        "UPDATE cv_ocpp_credentials SET password_hash='disabled' WHERE identity=$1",
        [d.identity],
      );
      bridge.active.get(d.identity)?.ws.close();
      await audit(db, d.id, actor.id, "activation_code_rotate");
      return { activationCode: code };
    }
    if (
      parts[3] === "installer" &&
      parts.length === 4 &&
      req.method === "POST" &&
      uuid(b.installationId)
    ) {
      await db.query(
        "INSERT INTO blitz_access(id,device_id,installation_id,role) VALUES($1,$2,$3,'installer') ON CONFLICT(device_id,installation_id) DO NOTHING",
        [randomUUID(), d.id, b.installationId],
      );
      await audit(db, d.id, actor.id, "installer_grant");
      return {};
    }
    fail(404, "ROUTE_NOT_FOUND");
  }
  async function handle(req, res, url) {
    const requestId = randomUUID();
    res.setHeader("X-Request-ID", requestId);
    try {
      const path = url.pathname.slice(prefix.length).replace(/\/$/, "");
      const parts = path.split("/"),
        [area, id, sub, extra] = parts,
        method = req.method;
      const b = ["POST", "PATCH", "PUT"].includes(method)
        ? await body(req)
        : {};
      if (
        [
          "enroll",
          "provisioning",
          "auth",
          "devices",
          "shares",
          "ownership-transfers",
        ].includes(area)
      )
        limit(req);
      if (
        area === "chargers" &&
        ((sub === "commands" && parts.length === 4 && method === "POST") ||
          (sub === "current-limit" && parts.length === 3 && method === "PUT"))
      ) {
        return send(
          res,
          200,
          await command(
            pool,
            bridge,
            req,
            id,
            sub === "commands" ? extra : sub,
            b,
          ),
        );
      }
      const result = await atomic(pool, async (db) => {
        if (area === "admin") return admin(db, req, parts, b);
        if (path === "enroll" && method === "POST") return enroll(db, req, b, env);
        if (path === "provisioning/start" && method === "POST")
          return start(db, req, b, env);
        if (
          area === "provisioning" &&
          parts.length === 3 &&
          ((sub === "status" && method === "GET") ||
            (["complete", "cancel"].includes(sub) && method === "POST"))
        )
          return provisionAction(db, id, sub, bearer(req), bridge);
        if (path === "auth/refresh" && method === "POST") return refresh(db, b);
        if (path === "auth/app-reconnect" && method === "POST") return reconnectApp(db, req, b);
        if (path === "devices/recover" && method === "POST")
          return recover(db, req, b, env);
        if (
          ["shares", "ownership-transfers"].includes(area) &&
          sub === "accept" &&
          parts.length === 3 &&
          method === "POST"
        )
          return accept(
            db,
            req,
            id,
            b.code,
            area === "ownership-transfers",
            env,
          );
        const i = await session(db, req, method !== "GET");
        if (path === "auth/logout" && method === "POST") {
          await db.query(
            "UPDATE blitz_installations SET revoked=true WHERE id=$1",
            [i],
          );
          return {};
        }
        if (
          area === "commands" &&
          parts.length === 2 &&
          uuid(id) &&
          method === "GET"
        )
          return readCommand(db, i, id);
        if (area === "sessions" && parts.length <= 2 && method === "GET")
          return history(db, i, id, url.searchParams);
        if (area !== "chargers") fail(404, "ROUTE_NOT_FOUND");
        if (!id && method === "GET")
          return {
            items: (
              await db.query(deviceInfo + " ORDER BY d.name,d.id", [i])
            ).rows.map((d) =>
              descriptor(d, bridge.active.get(d.identity)?.ws.readyState === 1),
            ),
          };
        const d = await device(db, id, i);
        if (parts.length === 2) {
          if (method === "GET")
            return descriptor(
              await one(db, deviceInfo + " AND d.id=$2", [i, id]),
              bridge.active.get(d.identity)?.ws.readyState === 1,
            );
          if (method === "DELETE") {
            if (d.role === "owner") fail(409, "TRANSFER_OWNERSHIP_FIRST");
            await db.query(
              "DELETE FROM blitz_access WHERE installation_id=$1 AND device_id=$2",
              [i, id],
            );
            await audit(db, id, i, "leave");
            return {};
          }
          if (
            method === "PATCH" &&
            d.role === "owner" &&
            typeof b.name === "string" &&
            b.name.trim() &&
            b.name.length <= 100
          ) {
            await db.query("UPDATE blitz_devices SET name=$2 WHERE id=$1", [
              id,
              b.name.trim(),
            ]);
            return { id, name: b.name.trim() };
          }
        }
        if (
          d.role === "installer" &&
          ["rfid", "schedules", "tariff"].includes(sub)
        )
          fail(403, "PERMISSION_DENIED");
        if (sub === "rfid")
          return cards(db, env, d, i, method, parts.slice(3), b);
        if (sub === "schedules" && parts.length <= 4)
          return schedule(db, d, i, method, extra, b);
        if (parts.length === 3 && method === "GET") {
          if (sub === "live") return live(db, bridge, d);
          if (sub === "capabilities")
            return {
              ocppVersion: "1.6J",
              minCurrentA: 6,
              maxCurrentA: d.max_a,
              features: features(d),
            };
          if (sub === "firmware")
            return {
              version:
                (
                  await one(
                    db,
                    "SELECT firmware FROM cv_ocpp_live WHERE identity=$1",
                    [d.identity],
                  )
                )?.firmware ?? null,
              updateAvailable: null,
            };
          if (sub === "configuration")
            return {
              installationLimitA: d.installation_a,
              maxCurrentA: d.max_a,
            };
          if (sub === "network")
            return {
              online: bridge.active.get(d.identity)?.ws.readyState === 1,
              ssid: null,
              ipAddress: null,
            };
          if (sub === "diagnostics") {
            if (!["installer", "owner"].includes(d.role))
              fail(403, "PERMISSION_DENIED");
            const v = await live(db, bridge, d);
            return {
              errorCode: v.errorCode,
              status: v.status,
              lastCommunication: v.lastCommunication,
            };
          }
        }
        if (
          (sub === "configuration" &&
            parts.length === 3 &&
            method === "PATCH") ||
          (sub === "firmware" && extra === "update" && method === "POST")
        ) {
          if (d.role !== "installer") fail(403, "INSTALLER_REQUIRED");
          fail(409, "FEATURE_UNVERIFIED");
        }
        if (
          sub === "tariff" &&
          (parts.length === 3 || (parts.length === 4 && extra === "history"))
        ) {
          if (method === "GET") {
            const rows = (
              await db.query(
                'SELECT price AS "pricePerKwh",currency,valid_from AS "validFrom" FROM blitz_tariffs WHERE device_id=$1 ORDER BY valid_from DESC,id DESC LIMIT ' +
                  (extra ? "500" : "1"),
                [id],
              )
            ).rows;
            return extra ? { items: rows } : { tariff: rows[0] ?? null };
          }
          if (method === "PUT" && !extra) {
            if (d.role !== "owner") fail(403, "PERMISSION_DENIED");
            if (
              typeof b.pricePerKwh !== "string" ||
              !/^\d{1,3}(\.\d{1,4})?$/.test(b.pricePerKwh) ||
              !/^([A-Z]{3})$/.test(b.currency || "")
            )
              fail(400, "INVALID_TARIFF");
            await audit(db, id, i, "tariff_update");
            return one(
              db,
              'INSERT INTO blitz_tariffs(device_id,price,currency) VALUES($1,$2,$3) RETURNING price AS "pricePerKwh",currency,valid_from AS "validFrom"',
              [id, b.pricePerKwh, b.currency],
            );
          }
        }
        if (d.role !== "owner") fail(403, "PERMISSION_DENIED");
        if (
          parts.length === 3 &&
          sub === "share" &&
          method === "POST" &&
          ["member", "viewer"].includes(b.role)
        )
          return invite(db, d, i, b.role);
        if (
          parts.length === 3 &&
          sub === "ownership-transfer" &&
          method === "POST"
        )
          return invite(db, d, i, "owner");
        if (parts.length === 3 && sub === "history" && method === "DELETE")
          return eraseHistory(db, d, i, req.headers);
        if (sub === "access") {
          if (!extra && method === "GET")
            return {
              items: (
                await db.query(
                  'SELECT id,role,installation_id AS "installationId" FROM blitz_access WHERE device_id=$1 ORDER BY id',
                  [id],
                )
              ).rows,
            };
          if (uuid(extra) && method === "DELETE") {
            const removed = await db.query(
              "DELETE FROM blitz_access WHERE id=$1 AND device_id=$2 AND role<>'owner'",
              [extra, id],
            );
            if (!removed.rowCount) fail(404, "ACCESS_NOT_FOUND");
            await audit(db, id, i, "access_revoke");
            return {};
          }
        }
        fail(404, "ROUTE_NOT_FOUND");
      });
      if (
        result.ocpp &&
        (path === "devices/recover" || area === "ownership-transfers")
      ) {
        bridge.active
          .get(result.ocpp.username)
          ?.ws.close(1008, "Device credentials rotated");
      }
      if (path === "sessions/export") {
        const report = await buildExport(
          url.searchParams.get("format"),
          result.items,
          [
            url.searchParams.get("from") ||
              url.searchParams.get("period") ||
              "Alle",
            url.searchParams.get("to") || "",
          ].join(" "),
        );
        res.writeHead(200, {
          "Content-Type": report.mime,
          "Content-Disposition":
            'attachment; filename="BLiTZ.' + report.format + '"',
        });
        return res.end(report.bytes);
      }
      send(res, 200, result);
    } catch (error) {
      const conflict = error.code === "23505" || error.code === "40P01";
      const status = error.status || (conflict ? 409 : 500),
        code = error.status
          ? error.code
          : conflict
            ? "CONFLICT"
            : "INTERNAL_ERROR";
      if (status === 500)
        console.error(
          "BLiTZ request failed",
          requestId,
          error.code || error.name,
        );
      send(res, status, {
        error: {
          code,
          message: code.toLowerCase().replaceAll("_", " "),
          requestId,
        },
      });
    }
  }
  return handle;
}
function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}
export function startScheduler(pool, bridge) {
  let busy = false,
    maintenance = 0;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await tick(pool, bridge);
      if (Date.now() >= maintenance) {
        maintenance = Date.now() + 3600000;
        await pool.query(`DELETE FROM cv_ocpp_events WHERE id IN (SELECT e.id FROM cv_ocpp_events e JOIN blitz_devices d ON d.identity=e.identity
          WHERE e.created_at<now()-interval '90 days' ORDER BY e.id LIMIT 5000)`);
        await pool.query("DELETE FROM blitz_invites WHERE expires_at<now()");
        await pool.query(
          "DELETE FROM blitz_audit WHERE happened_at<now()-interval '365 days'",
        );
      }
    } catch (e) {
      console.error("BLiTZ schedule tick failed", e.code || e.name);
    } finally {
      busy = false;
    }
  }, 15000).unref();
}
