import { createHmac, randomUUID } from "node:crypto";
import { one, fail, uuid, audit } from "./common.mjs";

export function tagDigest(env, device, tag) {
  const key = Buffer.from(env.CV_RFID_HMAC_KEY || "", "base64");
  if (key.length !== 32) fail(503, "RFID_NOT_CONFIGURED");
  if (
    typeof tag !== "string" ||
    !/^[A-Za-z0-9._:-]{1,20}$/.test(tag) ||
    tag.startsWith("CVR-")
  )
    fail(400, "INVALID_RFID");
  return createHmac("sha256", key)
    .update("blitz/" + device + "/" + tag)
    .digest("hex");
}
export async function cardGrant(db, env, ctx, tag) {
  if (!ctx.blitz || !ctx.blitz.owned_at) return null;
  let hash;
  try {
    hash = tagDigest(env, ctx.blitz.id, tag);
  } catch {
    return null;
  }
  return one(
    db,
    `SELECT c.id AS card_id,c.label,c.person,d.point_id,NULL::uuid AS user_id
    FROM blitz_cards c JOIN blitz_devices d ON d.id=c.device_id
    WHERE d.id=$1 AND d.identity=$2 AND NOT d.blocked AND c.tag_hash=$3 AND c.enabled FOR SHARE OF d,c`,
    [ctx.blitz.id, ctx.identity, hash],
  );
}
export async function capture(db, env, ctx, tag) {
  let hash;
  try {
    hash = tagDigest(env, ctx.blitz.id, tag);
  } catch {
    return false;
  }
  const r = await db.query(
    `UPDATE blitz_learn SET tag_hash=COALESCE(tag_hash,$2)
    WHERE device_id=$1 AND expires_at>now() RETURNING id`,
    [ctx.blitz.id, hash],
  );
  return r.rowCount > 0;
}
export async function cards(db, env, d, actor, method, parts, b) {
  const [id, learnId, verb] = parts;
  const cols = "id,label,person,enabled";
  if (!id && method === "GET")
    return {
      items: (
        await db.query(
          "SELECT " +
            cols +
            " FROM blitz_cards WHERE device_id=$1 ORDER BY label,id",
          [d.id],
        )
      ).rows,
    };
  if (d.role !== "owner") fail(403, "PERMISSION_DENIED");
  if (id === "learn") {
    if (!learnId && method === "POST") {
      const l = await one(
        db,
        `INSERT INTO blitz_learn(id,device_id,expires_at) VALUES($1,$2,now()+interval '60 seconds')
        ON CONFLICT(device_id) DO UPDATE SET id=excluded.id,expires_at=excluded.expires_at,tag_hash=NULL RETURNING id,expires_at`,
        [randomUUID(), d.id],
      );
      return { id: l.id, expiresAt: l.expires_at };
    }
    if (!uuid(learnId)) fail(404, "LEARN_NOT_FOUND");
    if (verb === "cancel" && method === "POST") {
      await db.query("DELETE FROM blitz_learn WHERE id=$1 AND device_id=$2", [
        learnId,
        d.id,
      ]);
      return {};
    }
    if (!verb && method === "GET") {
      const l = await one(
        db,
        "SELECT expires_at,tag_hash IS NOT NULL AS captured FROM blitz_learn WHERE id=$1 AND device_id=$2",
        [learnId, d.id],
      );
      if (!l) fail(404, "LEARN_NOT_FOUND");
      return {
        id: learnId,
        status:
          l.expires_at < new Date()
            ? "expired"
            : l.captured
              ? "captured"
              : "waiting",
        expiresAt: l.expires_at,
      };
    }
  } else if (!id && method === "POST") {
    if (
      typeof b.label !== "string" ||
      !b.label.trim() ||
      b.label.length > 80 ||
      (b.person != null &&
        (typeof b.person !== "string" || b.person.length > 100))
    )
      fail(400, "INVALID_RFID");
    const hash =
      b.learnId && uuid(b.learnId)
        ? (
            await one(
              db,
              "DELETE FROM blitz_learn WHERE id=$1 AND device_id=$2 AND expires_at>now() RETURNING tag_hash",
              [b.learnId, d.id],
            )
          )?.tag_hash
        : tagDigest(env, d.id, b.tag);
    if (!hash) fail(409, "NO_CAPTURED_TAG");
    await audit(db, d.id, actor, "rfid_add");
    return one(
      db,
      "INSERT INTO blitz_cards(id,device_id,tag_hash,label,person) VALUES($1,$2,$3,$4,$5) RETURNING " +
        cols,
      [randomUUID(), d.id, hash, b.label, b.person ?? null],
    );
  } else if (uuid(id)) {
    if (method === "DELETE") {
      await db.query("DELETE FROM blitz_cards WHERE device_id=$1 AND id=$2", [
        d.id,
        id,
      ]);
      await audit(db, d.id, actor, "rfid_remove");
      return {};
    }
    if (method === "PATCH") {
      if (
        (b.label != null &&
          (typeof b.label !== "string" ||
            !b.label.trim() ||
            b.label.length > 80)) ||
        (b.enabled != null && typeof b.enabled !== "boolean") ||
        (b.person != null &&
          (typeof b.person !== "string" || b.person.length > 100))
      )
        fail(400, "INVALID_RFID");
      const r = await one(
        db,
        "UPDATE blitz_cards SET label=COALESCE($3,label),person=COALESCE($4,person),enabled=COALESCE($5,enabled) WHERE id=$1 AND device_id=$2 RETURNING " +
          cols,
        [id, d.id, b.label, b.person, b.enabled],
      );
      if (!r) fail(404, "RFID_NOT_FOUND");
      await audit(db, d.id, actor, "rfid_update");
      return r;
    }
  }
  fail(404, "ROUTE_NOT_FOUND");
}
