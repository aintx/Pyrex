const CLIENT_ID = process.env.DISCORD_CLIENT_ID || "1533774437277503518";
const DAPI = process.env.DISCORD_API || "https://discord.com/api";
const RURL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const RTOK = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const OWNERS = (process.env.OWNER_IDS || "1524068719297429586,1555522126788952066").split(",").map((s) => s.trim()).filter(Boolean);

const SRV = "pyrx:servers";
const CFG = "_cfg"; // marker field: once present, the site uses this list instead of the built-in card
const MAX_SERVERS = 40;
const MAX_ICON = 150000;
const ID_RE = /^[a-f0-9]{16}$/;
const IMG_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;
const iconKey = (id) => `pyrx:servers:i:${id}`;

async function redis(cmd) {
  const r = await fetch(RURL, {
    method: "POST",
    headers: { Authorization: "Bearer " + RTOK, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

const pairs = (flat) => {
  const o = {};
  for (let i = 0; i + 1 < (flat || []).length; i += 2) o[flat[i]] = flat[i + 1];
  return o;
};
const parse = (s) => { try { return JSON.parse(s); } catch (e) { return null; } };
const clean = (s, max) => (typeof s === "string" ? s : "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
const fail = (res, code, error) => res.status(code).json({ error });

async function discordUser(token) {
  const a = await fetch(DAPI + "/oauth2/@me", { headers: { Authorization: "Bearer " + token } });
  if (!a.ok) return null;
  const j = await a.json();
  if (!j || !j.user || !j.user.id || !j.application || j.application.id !== CLIENT_ID) return null;
  return j.user;
}

// Any https link is allowed (discord.gg/..., discord.com/invite/..., a website), but never one with credentials.
function parseLink(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch (e) { return null; }
  if (u.protocol !== "https:" || u.username || u.password || u.href.length > 300) return null;
  return u.href;
}

// Every stored server, in display order.
function merge(raw) {
  const out = [];
  for (const id of Object.keys(raw)) {
    if (!ID_RE.test(id)) continue;
    const r = parse(raw[id]);
    if (!r || !r.name || !r.link) continue;
    out.push({
      id, name: r.name, link: r.link, meta: r.meta || "", ic: r.ic || 0,
      hide: !!r.hide, ord: typeof r.ord === "number" ? r.ord : 1000, ts: r.ts || 0,
    });
  }
  out.sort((a, b) => a.ord - b.ord || a.ts - b.ts);
  return out;
}

const pub = (s) => ({ id: s.id, name: s.name, link: s.link, meta: s.meta, ic: s.ic });

module.exports = async (req, res) => {
  if (!RURL || !RTOK) return fail(res, 503, "storage_not_configured");
  try {
    // Public: the visible servers (and their icons) for the home page marquee.
    if (req.method === "GET") {
      const q = req.query || {};
      if (q.icon) {
        const id = String(q.icon);
        if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
        const v = await redis(["GET", iconKey(id)]);
        const m = typeof v === "string" && v.match(IMG_RE);
        if (!m) return fail(res, 404, "no_image");
        res.setHeader("Content-Type", m[1]);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        return res.status(200).end(Buffer.from(m[2], "base64"));
      }
      const raw = pairs(await redis(["HGETALL", SRV]));
      const servers = merge(raw).filter((s) => !s.hide).map(pub);
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=5, stale-while-revalidate=20");
      return res.status(200).json({ configured: CFG in raw, servers });
    }

    if (req.method !== "POST") return fail(res, 405, "method_not_allowed");
    let body = req.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = null; } }
    if (!body || typeof body.token !== "string" || !body.token) return fail(res, 400, "bad_request");

    const u = await discordUser(body.token);
    if (!u) return fail(res, 401, "invalid_or_expired_login");
    // Everything below is owner-only, checked here on the server.
    if (!OWNERS.includes(u.id)) return fail(res, 403, "owners_only");
    const now = Date.now();
    const action = body.action;

    if (action === "server_list") {
      const raw = pairs(await redis(["HGETALL", SRV]));
      return res.status(200).json({ configured: CFG in raw, servers: merge(raw) });
    }

    if (action === "server_create") {
      const raw = pairs(await redis(["HGETALL", SRV]));
      const all = merge(raw);
      if (all.length >= MAX_SERVERS) return fail(res, 507, "servers_full");
      const name = clean(body.name, 40);
      if (!name) return fail(res, 400, "bad_name");
      const link = parseLink(body.link);
      if (!link) return fail(res, 400, "bad_invite");
      const id = require("crypto").randomBytes(8).toString("hex");
      const rec = { name, link, meta: clean(body.meta, 40), ord: all.reduce((m, s) => Math.max(m, s.ord), 0) + 1, ts: now, ic: 0 };
      if (typeof body.icon === "string" && body.icon) {
        if (body.icon.length > MAX_ICON || !IMG_RE.test(body.icon)) return fail(res, 400, "bad_image");
        await redis(["SET", iconKey(id), body.icon]);
        rec.ic = now;
      }
      await redis(["HSET", SRV, id, JSON.stringify(rec), CFG, "1"]);
      return res.status(200).json({ ok: true, id });
    }

    if (action === "server_update") {
      const id = String(body.id || "");
      if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
      const rec = parse(await redis(["HGET", SRV, id]));
      if (!rec) return fail(res, 404, "not_found");
      if (typeof body.name === "string") {
        const name = clean(body.name, 40);
        if (!name) return fail(res, 400, "bad_name");
        rec.name = name;
      }
      if (typeof body.link === "string") {
        const link = parseLink(body.link);
        if (!link) return fail(res, 400, "bad_invite");
        rec.link = link;
      }
      if (typeof body.meta === "string") rec.meta = clean(body.meta, 40);
      if (typeof body.hide === "boolean") rec.hide = body.hide;
      if (body.clearIcon === true) {
        await redis(["DEL", iconKey(id)]);
        rec.ic = 0;
      } else if (typeof body.icon === "string" && body.icon) {
        if (body.icon.length > MAX_ICON || !IMG_RE.test(body.icon)) return fail(res, 400, "bad_image");
        await redis(["SET", iconKey(id), body.icon]);
        rec.ic = now;
      }
      rec.ts = now;
      await redis(["HSET", SRV, id, JSON.stringify(rec)]);
      return res.status(200).json({ ok: true });
    }

    if (action === "server_delete") {
      const id = String(body.id || "");
      if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
      await redis(["HDEL", SRV, id]);
      await redis(["DEL", iconKey(id)]);
      return res.status(200).json({ ok: true });
    }

    if (action === "server_reorder") {
      const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, MAX_SERVERS) : [];
      if (!ids.length || new Set(ids).size !== ids.length) return fail(res, 400, "bad_order");
      const raw = pairs(await redis(["HGETALL", SRV]));
      const args = [];
      ids.forEach((id, idx) => {
        if (!ID_RE.test(id)) return;
        const rec = parse(raw[id]);
        if (!rec) return;
        rec.ord = idx;
        args.push(id, JSON.stringify(rec));
      });
      if (!args.length) return fail(res, 400, "bad_order");
      await redis(["HSET", SRV, ...args]);
      return res.status(200).json({ ok: true });
    }

    return fail(res, 400, "bad_action");
  } catch (e) {
    console.error("servers api:", e && e.message);
    return fail(res, 500, "server_error");
  }
};