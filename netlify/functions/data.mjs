import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

/*
  Monthly Target Tracker API  (all routes under /api/)
  ------------------------------------------------------------------
  Public
    GET  /api/data                 current month dashboard data
    GET  /api/photo?id=            staff photo
    GET  /api/nps                  NPS per month {goal, months:{ym:{store, staff:{empCode:{…}}}}}
    GET  /api/ly?ym=               last year's daily 6-Category store sales for that month
  Any signed-in role (admin / manager / staff)
    GET  /api/whoami               -> {role, name, staffId}
    GET  /api/profile?id=          monthly history + behaviour log (staff: own id only)
    POST /api/pin/change           staff changes own PIN        {newPin}
    POST /api/log/ack              staff acknowledges an entry   {eid, text}
  Manager or admin
    GET  /api/profiles             all staff monthly history + all logs (warnings / overview)
    POST /api/log                  add behaviour entry           {id, type, severity, date, text, visible}
    POST /api/log/show             make a private entry visible  {id, eid}
    GET  /api/months               month index (?ym= for one month incl. rows)
  Manager or admin (BM tab)
    GET  /api/bm                   {dx:{d,m}, tr, rep}
    POST /api/bm/traffic           {days:{date:{h:[12]}|{t}|null}}
    POST /api/bm/rep               report inputs (NPS, actions …)
    POST /api/nps                  {ym, from, to, store, staff} | {goal} | {del:ym}
    POST /api/inc/list             incentive list from the promotion site {key,title,items:[[code,inc,start,end,name,cat]]} | {del}
    GET  /api/inc/calc?ym=&id=     incentive per seller (staff: own only)
  Admin only
    POST /api/inc/sku              per-SKU sales lines from uploads {months:{ym:{day:[[officer,code,qty]]}}}
    POST /api/bm/dx                {d:{date:{…}}, m:{ym:{…}}}  daily store archive from uploads
    POST /api/data, /api/photo, DELETE /api/photo
    POST /api/months               {months:[{ym, rows, tg, staff, summary, source}]}
    DELETE /api/months?ym=
  Manager or admin (roster)
    GET  /api/roster/sheet?id=     proxy: Google Sheet export (xlsx) — sheet must be "anyone with the link can view"
    POST /api/roster               {months:{ym:{id:{day:[status,code]}}}, meta}  (replaces given months)
    GET/POST /api/pin              status / set or clear a staff PIN {id, pin|null}
    GET/POST/DELETE /api/managers  manager keys {name, key} / ?mid=
  Zone care (any signed-in unless noted)
    GET  /api/zone?ym=             {cfg, days:{date:{zone:{m,e,notes,chk}}}} (+ last day of the previous month)
    POST /api/zone/mark            {date, zone, sh:"m"|"e"|"x", undo?}   m = morning ready (noon check) · e = afternoon ready (20:00 check) · x = zone shut after closing
    POST /api/zone/hand            {date, zone, ok, text?, pid?}   next morning's owner confirms the hand-over from last night's closer
    POST /api/zone/hand/cf         manager {date, zone, cf}   confirm (true) or dismiss (false) a hand-over problem
    POST /api/zone/note            {date, zone, reason:oos|broken|inuse|other, text, pid?}
    POST /api/zone/note/del        {date, zone, nid}   (own note, or manager)
    POST /api/zone/photo           raw image body -> {pid};  GET /api/zone/photo?pid= (public)
    POST /api/zone/note/ack        manager {date, zone, nid, ack}
    POST /api/zone/check           manager {date, zone, round:1|2, f:{…}, score, own:[ids], miss, memo} | {round, del}  -> stored as c1 / c2
    POST /api/zone/cfg             manager {ex, team, ov:{date:{zone:{m,e}|null}|null}, times}
    POST /api/zone/pg?zone=&i=     manager: raw image, replaces planogram picture i of a zone;  GET /api/zone/pg?k= (public)
    POST /api/zone/pgdel           manager {zone, key} | {zone, all:true}  (all = back to the built-in pictures)
    POST /api/log/void             void an entry                 {id, eid, reason}
*/

const HDR = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = (b, s = 200) => new Response(typeof b === "string" ? b : JSON.stringify(b), { status: s, headers: HDR });
const hashSecret = (v, salt) => crypto.pbkdf2Sync(String(v), salt, 60000, 32, "sha256").toString("hex");
const newSalt = () => crypto.randomBytes(16).toString("hex");
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const cleanId = (v) => String(v ?? "").replace(/[^0-9A-Za-z_-]/g, "");
const YM = /^\d{4}-\d{2}$/;
const MAX_PHOTO = 1_500_000;
const LOG_TYPES = ["praise", "attendance", "verbal", "written", "complaint", "meeting", "other"];
const SHIFT_ST = ["off", "leave", "absent", "work"];  // "work" = manual override of a roster off/leave day
const median = (arr) => { const s = arr.filter((v) => Number.isFinite(v)).sort((a, b) => a - b); if (!s.length) return 0; const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
/* Recompute the "consistency" stat from the shift calendar.
   Work days = days 1..last, minus days marked off/leave (sales on those days still count in totals, not in consistency).
   Absent days count as work days that missed the target. No marks for a person-month = fall back to days with sales. */
/* effective marks for one person-month: roster (Google Sheet) first, manual marks override */
function effMarks(manual, roster) {
  const out = {};
  for (const [d, v] of Object.entries(roster || {})) { const st = Array.isArray(v) ? v[0] : v; if (st === "off" || st === "leave") out[d] = st; }
  for (const [d, st] of Object.entries(manual || {})) { if (st === "work") delete out[d]; else if (SHIFT_ST.includes(st)) out[d] = st; }
  return out;
}
function applyShifts(sum, shifts, roster) {
  const sm = (shifts || {})[sum.ym] || {};
  const rm = ((roster && roster.months) || {})[sum.ym] || {};
  const L = [];
  for (const o of Object.values(sum.staff || {})) {
    const marks = effMarks(sm[String(o.id)], rm[String(o.id)]);
    const cnt = { off: 0, leave: 0, absent: 0 };
    for (const [d, st] of Object.entries(marks)) if (+d <= sum.last && cnt[st] != null) cnt[st]++;
    o.marks = cnt;
    if (o.daily && Object.keys(marks).length) {
      let work = 0, hit = 0;
      for (let d = 1; d <= sum.last; d++) {
        const st = marks[String(d)], s = o.daily[String(d)] || 0;
        if (st === "off" || st === "leave") continue;
        work++; if (o.dT > 0 && s >= o.dT) hit++;
      }
      o.daysHit = hit; o.daysSales = work; o.cons = work ? hit / work : 0; o.consMode = "cal";
    } else o.consMode = "sales";
    if (o.tgSales > 0) L.push(o);
  }
  if (sum.team && sum.team.med) sum.team.med.cons = median(L.map((o) => o.cons));
  return sum;
}

export default async (req) => {
  const store = getStore({ name: "w7-dashboard", consistency: "strong" });
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, "").replace(/\/+$/, "");
  const method = req.method;

  const ADMIN = process.env.ADMIN_KEY || "";
  const adminGiven = req.headers.get("x-admin-key") || "";
  const isAdmin = ADMIN.length > 0 && adminGiven.length > 0 && safeEq(adminGiven, ADMIN);

  const getJ = async (key, def) => { const v = await store.get(key, { type: "json" }); return v ?? def; };
  let auth = null;
  const loadAuth = async () => (auth ??= await getJ("auth", { managers: [], pins: {}, locks: {} }));
  const saveAuth = () => store.setJSON("auth", auth);
  const body = async () => { try { return await req.json(); } catch { return null; } };

  // ---------- identify caller ----------
  async function who() {
    if (isAdmin) return { role: "admin", name: "ผู้ดูแล" };
    const mk = req.headers.get("x-manager-key");
    if (mk) {
      await loadAuth();
      for (const m of auth.managers) if (safeEq(hashSecret(mk, m.salt), m.hash)) return { role: "manager", name: m.name, mid: m.mid };
      return { bad: true };
    }
    const sid = cleanId(req.headers.get("x-staff-id")), pin = req.headers.get("x-staff-pin");
    if (sid && pin) {
      await loadAuth();
      const lk = auth.locks[sid] || { fails: 0, until: 0 };
      if (lk.until > Date.now()) return { locked: true, until: lk.until };
      const rec = auth.pins[sid];
      if (rec && safeEq(hashSecret(pin, rec.salt), rec.hash)) {
        if (auth.locks[sid]) { delete auth.locks[sid]; await saveAuth(); }
        return { role: "staff", staffId: sid, name: rec.name || "" };
      }
      lk.fails = (lk.fails || 0) + 1;
      if (lk.fails >= 5) { lk.until = Date.now() + 15 * 60 * 1000; lk.fails = 0; }
      auth.locks[sid] = lk; await saveAuth();
      return { bad: true, noPin: !rec, left: lk.until ? 0 : 5 - lk.fails, until: lk.until || 0 };
    }
    return null;
  }
  const deny = (w) => w && w.locked ? json({ error: "locked", until: w.until }, 423)
    : json({ error: "unauthorized", noPin: w && w.noPin, left: w && w.left, until: w && w.until }, 401);

  /* ---------------- photos ---------------- */
  if (route === "photo") {
    const id = cleanId(url.searchParams.get("id"));
    if (!id) return json({ error: "missing id" }, 400);
    const key = `photo-${id}`;
    if (method === "GET") {
      const res = await store.getWithMetadata(key, { type: "arrayBuffer" });
      if (!res || !res.data) return new Response("not found", { status: 404 });
      return new Response(res.data, { headers: { "content-type": (res.metadata && res.metadata.type) || "image/jpeg", "cache-control": "public, max-age=31536000, immutable" } });
    }
    if (!isAdmin) return json({ error: "unauthorized" }, 401);
    if (method === "POST") {
      const type = req.headers.get("content-type") || "image/jpeg";
      if (!type.startsWith("image/")) return json({ error: "not an image" }, 400);
      const buf = await req.arrayBuffer();
      if (!buf.byteLength) return json({ error: "empty" }, 400);
      if (buf.byteLength > MAX_PHOTO) return json({ error: "too large" }, 413);
      await store.set(key, buf, { metadata: { type } });
      return json({ ok: true });
    }
    if (method === "DELETE") { await store.delete(key); return json({ ok: true }); }
    return json({ error: "method not allowed" }, 405);
  }

  /* ---------------- zone care: photo attached to a staff note (public read by random id, like staff photos) ---------------- */
  if (route === "zone/photo" && method === "GET") {
    const pid = String(url.searchParams.get("pid") || "").replace(/[^0-9a-f]/g, "");
    if (!pid) return json({ error: "missing pid" }, 400);
    const res = await store.getWithMetadata("zphoto-" + pid, { type: "arrayBuffer" });
    if (!res || !res.data) return new Response("not found", { status: 404 });
    return new Response(res.data, { headers: { "content-type": (res.metadata && res.metadata.type) || "image/jpeg", "cache-control": "public, max-age=31536000, immutable" } });
  }

  if (route === "zone/pg" && method === "GET") {
    const key = String(url.searchParams.get("k") || "").replace(/[^a-z0-9-]/gi, "");
    if (!key) return json({ error: "missing k" }, 400);
    const res = await store.getWithMetadata("zpg-" + key, { type: "arrayBuffer" });
    if (!res || !res.data) return new Response("not found", { status: 404 });
    return new Response(res.data, { headers: { "content-type": (res.metadata && res.metadata.type) || "image/jpeg", "cache-control": "public, max-age=31536000, immutable" } });
  }

  /* ---------------- current dashboard data ---------------- */
  if (route === "data") {
    if (method === "GET") {
      if (url.searchParams.has("auth")) return new Response(null, { status: isAdmin ? 204 : 401 });
      // light poll: only the save stamp, so open pages re-download the full data only when it changed
      if (url.searchParams.has("stamp")) return json({ s: (await store.get("stamp", { type: "text" })) || null });
      return json((await store.get("state", { type: "text" })) || "null");
    }
    if (method === "POST") {
      if (!isAdmin) return json({ error: "unauthorized" }, 401);
      const text = await req.text();
      if (text.length > 4_000_000) return json({ error: "too large" }, 413);
      let p; try { p = JSON.parse(text); } catch { return json({ error: "bad json" }, 400); }
      if (!p || !Array.isArray(p.rows)) return json({ error: "missing rows" }, 400);
      await store.set("state", text);
      await store.set("stamp", String(p.savedAt || Date.now()));
      return json({ ok: true });
    }
    return json({ error: "method not allowed" }, 405);
  }

  /* ---------------- past months for the dashboard (public, like the current month) ---------------- */
  if (route === "history" && method === "GET") {
    const ym = url.searchParams.get("ym");
    if (!ym) return json((await getJ("months-index", [])).map((e) => ({ ym: e.ym, last: e.last, dim: e.dim })));
    if (!YM.test(ym)) return json({ error: "bad ym" }, 400);
    const m = await getJ(`mrows-${ym}`, null);
    if (!m) return json({ error: "not found" }, 404);
    return json({ ym: m.ym, rows: m.rows, tg: m.tg || {}, staff: m.staff || [], x: m.x || null });
  }

  /* shift codes for one month (public: same info as the shared roster sheet) — drives the per-shift daily target.
     manual web marks win: off→H, leave→L, absent→X, work on a roster day off→W */
  if (route === "shifts/public" && method === "GET") {
    const ym = url.searchParams.get("ym");
    if (!ym || !YM.test(ym)) return json({ error: "bad ym" }, 400);
    const roster = await getJ("roster", { months: {} }), shifts = await getJ("shifts", {});
    const R = (roster.months || {})[ym] || {}, S = shifts[ym] || {}, out = {};
    for (const id of new Set([...Object.keys(R), ...Object.keys(S)])) {
      const o = {};
      for (const [d, v] of Object.entries(R[id] || {})) o[d] = Array.isArray(v) ? String(v[1] || v[0] || "") : String(v);
      for (const [d, st] of Object.entries(S[id] || {})) o[d] = st === "off" ? "H" : st === "leave" ? "L" : st === "absent" ? "X" : st === "work" ? (/^(H|L|EV|MT\/H|MT\/L)$/i.test(o[d] || "") || !o[d] ? "W" : o[d]) : o[d];
      out[id] = o;
    }
    return new Response(JSON.stringify({ ym, codes: out }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=120" } });
  }

  /* ---------------- NPS (public: store + per-staff answer rate and score, like sales) ---------------- */
  if (route === "nps" && method === "GET") {
    const n = await getJ("nps", { goal: 0.25, months: {} });
    return new Response(JSON.stringify(n), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60" } });
  }
  /* last year's daily 6-Category store sales for one month (public: store total only, no bills or staff) */
  if (route === "ly" && method === "GET") {
    const ym = url.searchParams.get("ym");
    if (!ym || !YM.test(ym)) return json({ error: "bad ym" }, 400);
    const ly = (+ym.slice(0, 4) - 1) + ym.slice(4);
    const dx = await getJ("bm_dx", { d: {} }), out = {};
    for (const [d, v] of Object.entries(dx.d || {})) {
      if (!d.startsWith(ly) || !v || !v.c) continue;
      let s = 0; for (const k of ["mac", "ipad", "iphone", "aw", "aba", "rd"]) s += +((v.c[k] || [])[0]) || 0;
      out[+d.slice(8)] = Math.round(s);
    }
    return new Response(JSON.stringify({ ym: ly, d: out }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=600" } });
  }

  /* ---------------- everything below needs a signed-in caller ---------------- */
  const w = await who();
  if (!w || !w.role) return deny(w);
  const isMgr = w.role === "manager" || w.role === "admin";

  if (route === "whoami") return json({ role: w.role, name: w.name, staffId: w.staffId || null });

  // ----- BM tab: daily store archive (bills, hourly, attach), foot traffic, report inputs -----
  if (route === "bm" && method === "GET") {
    if (!isMgr) return json({ error: "forbidden" }, 403);
    const [dx, tr, rep] = await Promise.all([getJ("bm_dx", { d: {}, m: {} }), getJ("bm_tr", {}), getJ("bm_rep", {})]);
    return json({ dx, tr, rep });
  }
  if (route === "bm/dx" && method === "POST") {
    if (w.role !== "admin") return json({ error: "forbidden" }, 403);
    const b = await req.json().catch(() => null); if (!b) return json({ error: "bad json" }, 400);
    const cur = await getJ("bm_dx", { d: {}, m: {} });
    for (const [d, v] of Object.entries(b.d || {})) if (/^\d{4}-\d{2}-\d{2}$/.test(d) && v && typeof v === "object") cur.d[d] = { ...(cur.d[d] || {}), ...v };   // merge: bill data and daily Category totals arrive separately
    for (const [ym, v] of Object.entries(b.m || {})) if (YM.test(ym) && v && typeof v === "object") cur.m[ym] = v;
    await store.setJSON("bm_dx", cur);
    return json({ ok: true, days: Object.keys(cur.d).length });
  }
  if (route === "bm/traffic" && method === "POST") {
    if (!isMgr) return json({ error: "forbidden" }, 403);
    const b = await req.json().catch(() => null); if (!b || typeof b.days !== "object") return json({ error: "bad json" }, 400);
    const cur = await getJ("bm_tr", {});
    for (const [d, v] of Object.entries(b.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      if (v === null) { delete cur[d]; continue; }
      const h = Array.isArray(v.h) ? v.h.slice(0, 14).map((x) => Math.max(0, Math.round(+x || 0))) : null;
      const t = h ? h.reduce((a, x) => a + x, 0) : Math.max(0, Math.round(+v.t || 0));
      cur[d] = { t, h, src: String(v.src || "hand").slice(0, 8), by: w.name, at: Date.now() };
    }
    await store.setJSON("bm_tr", cur);
    return json({ ok: true, days: Object.keys(cur).length });
  }
  if (route === "bm/rep" && method === "POST") {
    if (!isMgr) return json({ error: "forbidden" }, 403);
    const b = await req.json().catch(() => null); if (!b) return json({ error: "bad json" }, 400);
    const txt = JSON.stringify(b); if (txt.length > 50000) return json({ error: "too large" }, 413);
    await store.setJSON("bm_rep", b);
    return json({ ok: true });
  }

  // ----- Zone care: daily zone upkeep (staff press "done", write notes with a photo; managers inspect and score) -----
  if (route.startsWith("zone")) {
    const DAY = /^\d{4}-\d{2}-\d{2}$/;
    const ZID = (v) => String(v || "").replace(/[^a-z0-9_-]/gi, "").slice(0, 24);
    const txt = (v, n) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").slice(0, n);
    const loadDay = async (date) => { const k = "zone_" + date.slice(0, 7); const doc = await getJ(k, { days: {} }); doc.days = doc.days || {}; return { k, doc }; };
    const zoneOf = (doc, date, z) => { const d = doc.days[date] || (doc.days[date] = {}); return d[z] || (d[z] = {}); };
    if (route === "zone" && method === "GET") {
      const ym = url.searchParams.get("ym") || "";
      if (!YM.test(ym)) return json({ error: "bad ym" }, 400);
      const [y, m] = ym.split("-").map(Number); const pv = new Date(Date.UTC(y, m - 1, 0)); const pym = pv.toISOString().slice(0, 7), pday = pv.toISOString().slice(0, 10);
      const [cfg, cur, prev] = await Promise.all([getJ("zone_cfg", {}), getJ("zone_" + ym, { days: {} }), getJ("zone_" + pym, { days: {} })]);
      const days = { ...(cur.days || {}) }; if ((prev.days || {})[pday]) days[pday] = prev.days[pday];
      return json({ ym, cfg, days });
    }
    if (route === "zone/photo" && method === "POST") {
      const type = req.headers.get("content-type") || "";
      if (!/^image\/(jpeg|png|webp)$/.test(type)) return json({ error: "not an image" }, 400);
      const buf = await req.arrayBuffer();
      if (!buf.byteLength) return json({ error: "empty" }, 400);
      if (buf.byteLength > 900_000) return json({ error: "too large" }, 413);
      const pid = crypto.randomBytes(8).toString("hex");
      await store.set("zphoto-" + pid, buf, { metadata: { type, by: String(w.staffId || w.name || ""), at: Date.now() } });
      return json({ ok: true, pid });
    }
    /* manager replaces the planogram pictures of one zone: raw image body, ?zone=&n= (n = how many pictures the zone keeps after this one) */
    if (route === "zone/pg" && method === "POST") {
      if (!isMgr) return json({ error: "forbidden" }, 403);
      const z = ZID(url.searchParams.get("zone")), idx = Math.max(0, Math.min(11, +url.searchParams.get("i") || 0));
      if (!z) return json({ error: "missing zone" }, 400);
      const type = req.headers.get("content-type") || "";
      if (!/^image\/(jpeg|png|webp)$/.test(type)) return json({ error: "not an image" }, 400);
      const buf = await req.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > 1_500_000) return json({ error: "too large" }, 413);
      const key = `${z}-${idx}-${crypto.randomBytes(4).toString("hex")}`;
      await store.set("zpg-" + key, buf, { metadata: { type } });
      const cfg = await getJ("zone_cfg", {}); cfg.pg = cfg.pg || {};
      const L = (cfg.pg[z] || []).slice(); L[idx] = key; cfg.pg[z] = L.filter(Boolean);
      cfg.pgAt = cfg.pgAt || {}; cfg.pgAt[z] = { at: Date.now(), by: txt(w.name, 60) };
      await store.setJSON("zone_cfg", cfg);
      return json({ ok: true, cfg });
    }
    if (method !== "POST") return json({ error: "method not allowed" }, 405);
    const b = (await body()) || {};
    if (route === "zone/pgdel") {
      if (!isMgr) return json({ error: "forbidden" }, 403);
      const z = ZID(b.zone), cfg = await getJ("zone_cfg", {}); cfg.pg = cfg.pg || {};
      const L = cfg.pg[z] || [];
      if (b.all) { for (const k2 of L) await store.delete("zpg-" + k2); delete cfg.pg[z]; if (cfg.pgAt) delete cfg.pgAt[z]; }
      else { const k2 = String(b.key || ""); if (L.includes(k2)) { await store.delete("zpg-" + k2); cfg.pg[z] = L.filter((x) => x !== k2); if (!cfg.pg[z].length) delete cfg.pg[z]; } }
      await store.setJSON("zone_cfg", cfg);
      return json({ ok: true, cfg });
    }
    if (route === "zone/cfg") {
      if (!isMgr) return json({ error: "forbidden" }, 403);
      const cfg = await getJ("zone_cfg", {});
      if (Array.isArray(b.ex)) cfg.ex = b.ex.map(cleanId).filter(Boolean).slice(0, 200);
      if (b.team && typeof b.team === "object") { cfg.team = {}; for (const [id, t] of Object.entries(b.team)) if (["pia", "bo"].includes(t)) cfg.team[cleanId(id)] = t; }
      if (b.ov && typeof b.ov === "object") {
        cfg.ov = cfg.ov || {};
        for (const [d, zs] of Object.entries(b.ov)) {
          if (!DAY.test(d)) continue;
          if (zs === null) { delete cfg.ov[d]; continue; }
          const o = cfg.ov[d] || {};
          for (const [z, v] of Object.entries(zs || {})) {
            if (v === null) { delete o[ZID(z)]; continue; }
            o[ZID(z)] = { m: (v.m || []).map(cleanId).filter(Boolean).slice(0, 6), e: (v.e || []).map(cleanId).filter(Boolean).slice(0, 6) };
          }
          if (Object.keys(o).length) cfg.ov[d] = o; else delete cfg.ov[d];
        }
        const keep = new Date(Date.now() - 100 * 864e5).toISOString().slice(0, 10);
        for (const d of Object.keys(cfg.ov)) if (d < keep) delete cfg.ov[d];
      }
      if (b.act && YM.test(b.act.ym || "") && ["verbal", "written", "praise"].includes(b.act.type)) {
        cfg.act = cfg.act || {}; const M = cfg.act[b.act.ym] || (cfg.act[b.act.ym] = {}); const id = cleanId(b.act.id);
        if (id) { M[id] = [...new Set([...(M[id] || []), b.act.type])]; }
        for (const k of Object.keys(cfg.act)) if (k < new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 7)) delete cfg.act[k];
      }
      if (b.extra && typeof b.extra === "object") {   // people in the roster who are not in the sales or back-office lists, added from the zone page
        cfg.extra = {};
        for (const [id, v] of Object.entries(b.extra).slice(0, 60)) { const k = cleanId(id); if (!k || !v) continue;
          cfg.extra[k] = { name: txt(v.name, 60).trim() || k, pos: txt(v.pos, 30), t: v.t === "bo" ? "bo" : "pia" }; }
      }
      if (b.times && typeof b.times === "object") cfg.times = { m: txt(b.times.m, 5), e: txt(b.times.e, 5), chk: txt(b.times.chk, 12) };
      await store.setJSON("zone_cfg", cfg);
      return json({ ok: true, cfg });
    }
    const date = String(b.date || ""), z = ZID(b.zone);
    if (!DAY.test(date) || !z) return json({ error: "bad date/zone" }, 400);
    const { k, doc } = await loadDay(date); const Z = zoneOf(doc, date, z);
    const me = { id: String(w.staffId || ""), name: txt(w.name, 60), at: Date.now() };
    if (route === "zone/mark") {
      const sh = ["m", "e", "x"].includes(b.sh) ? b.sh : "m";
      if (isMgr && b.id) { me.id = cleanId(b.id); me.name = txt(b.name, 60); me.by = txt(w.name, 60); }
      if (b.undo) delete Z[sh]; else Z[sh] = me;
    } else if (route === "zone/hand") {
      Z.h = b.undo ? undefined : { ...me, ok: !!b.ok, text: txt(b.text, 300), pid: String(b.pid || "").replace(/[^0-9a-f]/g, "").slice(0, 16) || null, cf: null };
      if (b.undo) delete Z.h;
    } else if (route === "zone/hand/cf") {
      if (!isMgr) return json({ error: "forbidden" }, 403);
      if (!Z.h) return json({ error: "not found" }, 404);
      Z.h.cf = b.cf == null ? null : !!b.cf; Z.h.cfBy = txt(w.name, 60); Z.h.cfAt = Date.now();
    } else if (route === "zone/note") {
      const R = ["oos", "broken", "inuse", "other"];
      if (!R.includes(b.reason)) return json({ error: "bad reason" }, 400);
      Z.notes = Z.notes || []; if (Z.notes.length >= 20) return json({ error: "too many notes" }, 429);
      Z.notes.push({ nid: crypto.randomBytes(4).toString("hex"), ...me, reason: b.reason, text: txt(b.text, 300), pid: String(b.pid || "").replace(/[^0-9a-f]/g, "").slice(0, 16) || null });
    } else if (route === "zone/note/del") {
      const i = (Z.notes || []).findIndex((n) => n.nid === b.nid);
      if (i < 0) return json({ error: "not found" }, 404);
      if (!isMgr && Z.notes[i].id !== me.id) return json({ error: "forbidden" }, 403);
      Z.notes.splice(i, 1);
    } else if (route === "zone/note/ack") {
      if (!isMgr) return json({ error: "forbidden" }, 403);
      const n = (Z.notes || []).find((x) => x.nid === b.nid); if (!n) return json({ error: "not found" }, 404);
      n.ack = b.ack ? { by: txt(w.name, 60), at: Date.now() } : null;
    } else if (route === "zone/check") {
      if (!isMgr) return json({ error: "forbidden" }, 403);
      const ck = +b.round === 1 ? "c1" : "c2";
      if (b.del) delete Z[ck];
      else {
        const f = {}; for (const key of ["c", "h", "p", "x", "t", "db", "dn", "ds", "dw", "df", "ha"]) f[key] = Math.max(0, Math.min(20, Math.round(+((b.f || {})[key]) || 0)));
        const score = Math.max(0, Math.min(100, Math.round(+b.score || 0)));
        const who = (v) => (Array.isArray(v) ? v.map(cleanId).filter(Boolean).slice(0, 6) : []);
        Z[ck] = { f, score, own: who(b.own), miss: who(b.miss), memo: txt(b.memo, 300), by: txt(w.name, 60), at: Date.now() };
      }
    } else return json({ error: "not found" }, 404);
    await store.setJSON(k, doc);
    return json({ ok: true, zone: Z });
  }

  // ----- Incentive: lists sent from the Com7 promotion site + per-SKU sales lines from each upload -----
  if (route === "inc/list" && method === "POST") {
    if (!isMgr) return json({ error: "forbidden" }, 403);
    const txt = await req.text(); if (txt.length > 900000) return json({ error: "too large" }, 413);
    let b; try { b = JSON.parse(txt); } catch { return json({ error: "bad json" }, 400); }
    const L = await getJ("inc_lists", { lists: {} }); L.lists = L.lists || {};
    if (b && b.del) delete L.lists[String(b.del)];
    else {
      const key = String((b && b.key) || "").replace(/[^\w-]/g, "").slice(0, 40);
      if (!key || !Array.isArray(b.items)) return json({ error: "bad data" }, 400);
      const items = {};
      for (const r of b.items) {
        if (!Array.isArray(r)) continue;
        const code = String(r[0] || "").trim(), inc = +r[1], st = String(r[2] || ""), en = String(r[3] || "");
        if (!code || !(inc > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(st) || !/^\d{4}-\d{2}-\d{2}$/.test(en)) continue;
        (items[code] = items[code] || []).push([inc, st, en, String(r[4] || "").slice(0, 90), String(r[5] || "").slice(0, 40)]);
      }
      L.lists[key] = { key, title: String(b.title || key).slice(0, 80), at: Date.now(), by: w.name, n: Object.keys(items).length, items };
      const keys = Object.values(L.lists).sort((a, c) => c.at - a.at).map((x) => x.key);
      for (const k of keys.slice(6)) delete L.lists[k];
    }
    await store.setJSON("inc_lists", L);
    return json({ ok: true, lists: Object.values(L.lists).map(({ items, ...m }) => m) });
  }
  if (route === "inc/sku" && method === "POST") {
    if (!isAdmin) return json({ error: "forbidden" }, 403);
    const b = await body();
    if (!b || typeof b.months !== "object") return json({ error: "bad data" }, 400);
    for (const [ym, days] of Object.entries(b.months)) {
      if (!YM.test(ym) || typeof days !== "object") continue;
      const cur = await getJ("inc_sku_" + ym, { d: {} });
      if (b.replace) cur.d = {};
      for (const [d, lines] of Object.entries(days)) if (/^\d{1,2}$/.test(d) && Array.isArray(lines)) cur.d[d] = lines.slice(0, 5000);
      cur.at = Date.now();
      await store.setJSON("inc_sku_" + ym, cur);
    }
    return json({ ok: true });
  }
  if (route === "inc/calc" && method === "GET") {
    const ym = url.searchParams.get("ym") || "";
    if (!YM.test(ym)) return json({ error: "bad ym" }, 400);
    let only = url.searchParams.get("id");
    if (!isMgr) { if (w.role !== "staff") return json({ error: "forbidden" }, 403); only = String(w.staffId); }
    const [L, S] = await Promise.all([getJ("inc_lists", { lists: {} }), getJ("inc_sku_" + ym, { d: {} })]);
    const lists = Object.values(L.lists || {});
    const rate = (code, date) => { let best = null;
      for (const l of lists) for (const e of (l.items[code] || [])) if (date >= e[1] && date <= e[2] && (!best || e[0] > best[0])) best = e;
      return best; };
    const people = {};
    for (const [d, lines] of Object.entries(S.d || {})) {
      const date = ym + "-" + String(d).padStart(2, "0");
      for (const [o, code, q] of lines) {
        if (only && String(o) !== String(only)) continue;
        const e = rate(String(code), date); if (!e) continue;
        const P = people[o] || (people[o] = { tot: 0, q: 0, items: {} });
        const it = P.items[code] || (P.items[code] = { n: e[3], c: e[4], q: 0, amt: 0, r: e[0], cn: 0 });
        it.q += q; it.amt += q * e[0]; if (q < 0) it.cn += -q; P.tot += q * e[0]; P.q += q;
      }
    }
    for (const P of Object.values(people)) P.items = Object.entries(P.items).map(([code, v]) => ({ code, ...v })).filter((v) => v.q !== 0 || v.cn).sort((a, c) => c.amt - a.amt);
    return json({ ym, at: S.at || null, lists: lists.map(({ items, ...m }) => m), people });
  }

  // ----- NPS from the CSAT back office (sent by the manager's bookmarklet; overwritten per month) -----
  if (route === "nps" && method === "POST") {
    if (!isMgr) return json({ error: "forbidden" }, 403);
    const txt = await req.text(); if (txt.length > 300000) return json({ error: "too large" }, 413);
    let b; try { b = JSON.parse(txt); } catch { return json({ error: "bad json" }, 400); }
    const n = await getJ("nps", { goal: 0.25, months: {} }); n.months = n.months || {};
    if (b && b.goal != null) { const g = +b.goal; if (g > 0 && g < 1) n.goal = g; }
    if (b && b.ym) {
      if (!YM.test(b.ym) || !b.store || typeof b.staff !== "object") return json({ error: "bad data" }, 400);
      n.months[b.ym] = { ym: b.ym, from: String(b.from || ""), to: String(b.to || ""), at: Date.now(), by: w.name, store: b.store, staff: b.staff };
    }
    if (b && b.del && YM.test(b.del)) delete n.months[b.del];
    await store.setJSON("nps", n);
    return json({ ok: true, months: Object.keys(n.months).length, goal: n.goal });
  }

  // ----- months -----
  if (route === "months") {
    if (method === "GET") {
      if (!isMgr) return json({ error: "forbidden" }, 403);
      const ym = url.searchParams.get("ym");
      if (ym) { if (!YM.test(ym)) return json({ error: "bad ym" }, 400); return json((await getJ(`mrows-${ym}`, null)) || null); }
      return json(await getJ("months-index", []));
    }
    if (!isAdmin) return json({ error: "forbidden" }, 403);
    if (method === "POST") {
      const b = await body();
      if (!b || !Array.isArray(b.months)) return json({ error: "bad body" }, 400);
      const idx = await getJ("months-index", []);
      for (const m of b.months) {
        if (!m || !YM.test(m.ym) || !Array.isArray(m.rows) || !m.summary) return json({ error: "bad month" }, 400);
        let x = m.x;
        if (x === undefined) { const old = await getJ(`mrows-${m.ym}`, null); x = (old && old.x) || null; }
        if (x && typeof x === "object") { const cx = {}; let n = 0;
          for (const [d, o] of Object.entries(x)) { if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !o || typeof o !== "object") continue; const co = {};
            for (const [k, v] of Object.entries(o)) { if (++n > 20000) break; const nv = Number(v); if (isFinite(nv)) co[String(k).slice(0, 80)] = Math.round(nv * 100) / 100; }
            cx[d] = co; }
          x = cx; } else x = null;
        await store.setJSON(`mrows-${m.ym}`, { ym: m.ym, rows: m.rows, tg: m.tg || {}, staff: m.staff || [], source: m.source || "", x, updatedAt: Date.now() });
        await store.setJSON(`msum-${m.ym}`, m.summary);
        const e = { ym: m.ym, last: m.summary.last, dim: m.summary.dim, source: m.source || "", updatedAt: Date.now(), n: Object.keys(m.summary.staff || {}).length, sv: m.summary.sv || 1 };
        const i = idx.findIndex((x) => x.ym === m.ym); if (i >= 0) idx[i] = e; else idx.push(e);
      }
      idx.sort((a, b2) => (a.ym < b2.ym ? -1 : 1));
      await store.setJSON("months-index", idx);
      return json({ ok: true, index: idx });
    }
    if (method === "DELETE") {
      const ym = url.searchParams.get("ym"); if (!YM.test(ym || "")) return json({ error: "bad ym" }, 400);
      await store.delete(`mrows-${ym}`); await store.delete(`msum-${ym}`);
      const idx = (await getJ("months-index", [])).filter((x) => x.ym !== ym);
      await store.setJSON("months-index", idx);
      return json({ ok: true, index: idx });
    }
    return json({ error: "method not allowed" }, 405);
  }

  // ----- profile(s) -----
  const loadSummaries = async () => {
    const idx = await getJ("months-index", []);
    const out = [];
    for (const e of idx) { const s = await getJ(`msum-${e.ym}`, null); if (s) out.push(s); }
    return out;
  };
  const visibleLogs = (list, role) => (list || []).filter((e) => role !== "staff" || (e.visible && !e.voided))
    .map((e) => role === "staff" ? { eid: e.eid, date: e.date, type: e.type, severity: e.severity, text: e.text, by: e.by, at: e.at, ack: e.ack || null } : e);

  if (route === "profile" && method === "GET") {
    const id = cleanId(url.searchParams.get("id") || w.staffId);
    if (!id) return json({ error: "missing id" }, 400);
    if (w.role === "staff" && id !== w.staffId) return json({ error: "forbidden" }, 403);
    const shifts = await getJ("shifts", {});
    const roster = await getJ("roster", { months: {} });
    const sums = (await loadSummaries()).map((s) => applyShifts(s, shifts, roster));
    const myShifts = {}; for (const [ym, m] of Object.entries(shifts)) if (m[id]) myShifts[ym] = m[id];
    const myRoster = {}; for (const [ym, m] of Object.entries(roster.months || {})) if (m[id]) myRoster[ym] = m[id];
    const months = sums.filter((s) => s.staff && s.staff[id]).map((s) => ({ ym: s.ym, dim: s.dim, last: s.last, me: s.staff[id], team: s.team }));
    const logs = await getJ("logs", {});
    return json({ id, months, logs: visibleLogs(logs[id], w.role), shifts: myShifts, roster: myRoster });
  }
  if (route === "profiles" && method === "GET") {
    if (!isMgr) return json({ error: "forbidden" }, 403);
    const shifts = await getJ("shifts", {});
    const roster = await getJ("roster", { months: {} });
    return json({ months: (await loadSummaries()).map((s) => applyShifts(s, shifts, roster)), logs: await getJ("logs", {}), shifts, roster: roster.months || {}, rosterMeta: roster.meta || null });
  }

  // ----- behaviour log -----
  if (route.startsWith("log") && method === "POST") {
    const b = (await body()) || {};
    const logs = await getJ("logs", {});
    const id = cleanId(b.id || w.staffId);
    const list = logs[id] || [];
    const find = () => list.find((e) => e.eid === b.eid);
    if (route === "log") {
      if (!isMgr) return json({ error: "forbidden" }, 403);
      const text = String(b.text || "").trim().slice(0, 2000);
      if (!id || !text) return json({ error: "missing id/text" }, 400);
      const e = {
        eid: crypto.randomBytes(6).toString("hex"), id,
        date: /^\d{4}-\d{2}-\d{2}$/.test(b.date || "") ? b.date : new Date().toISOString().slice(0, 10),
        type: LOG_TYPES.includes(b.type) ? b.type : "other",
        severity: ["low", "mid", "high"].includes(b.severity) ? b.severity : "low",
        text, visible: b.visible !== false, by: w.name, byRole: w.role, at: Date.now(),
      };
      list.push(e); logs[id] = list; await store.setJSON("logs", logs);
      return json({ ok: true, entry: e });
    }
    if (route === "log/show") {
      if (!isMgr) return json({ error: "forbidden" }, 403);
      const e = find(); if (!e) return json({ error: "not found" }, 404);
      e.visible = true; e.shownBy = w.name; e.shownAt = Date.now();
      await store.setJSON("logs", logs); return json({ ok: true });
    }
    if (route === "log/void") {
      if (w.role !== "admin") return json({ error: "forbidden" }, 403);
      const e = find(); if (!e) return json({ error: "not found" }, 404);
      e.voided = { by: w.name, at: Date.now(), reason: String(b.reason || "").slice(0, 500) };
      await store.setJSON("logs", logs); return json({ ok: true });
    }
    if (route === "log/ack") {
      if (w.role !== "staff" || id !== w.staffId) return json({ error: "forbidden" }, 403);
      const e = find(); if (!e || !e.visible || e.voided) return json({ error: "not found" }, 404);
      if (e.ack) return json({ error: "already acknowledged" }, 409);
      e.ack = { at: Date.now(), text: String(b.text || "").trim().slice(0, 1000) };
      await store.setJSON("logs", logs); return json({ ok: true, ack: e.ack });
    }
    return json({ error: "not found" }, 404);
  }

  // ----- shift calendar -----
  if (route === "shifts" && method === "POST") {
    if (!isMgr) return json({ error: "forbidden" }, 403);
    const b = (await body()) || {};
    const id = cleanId(b.id), ym = String(b.ym || ""), day = Number(b.day);
    const changes = Array.isArray(b.changes) ? b.changes : [{ id, ym, day, status: b.status }];
    const shifts = await getJ("shifts", {});
    for (const c of changes) {
      const cid = cleanId(c.id), cym = String(c.ym || ""), cd = Number(c.day);
      if (!cid || !YM.test(cym) || !(cd >= 1 && cd <= 31)) return json({ error: "bad change" }, 400);
      const m = (shifts[cym] ||= {}); const p = (m[cid] ||= {});
      if (SHIFT_ST.includes(c.status)) p[String(cd)] = c.status; else delete p[String(cd)];
      if (!Object.keys(p).length) delete m[cid];
      if (!Object.keys(m).length) delete shifts[cym];
    }
    await store.setJSON("shifts", shifts);
    return json({ ok: true });
  }

  // ----- roster (work schedule from Google Sheet) -----
  if (route === "roster/sheet" && method === "GET") {
    if (!isMgr) return json({ error: "forbidden" }, 403);
    const sid = String(url.searchParams.get("id") || "");
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(sid)) return json({ error: "ลิงก์ Google Sheet ไม่ถูกต้อง" }, 400);
    let r;
    try { r = await fetch(`https://docs.google.com/spreadsheets/d/${sid}/export?format=xlsx`, { redirect: "follow" }); }
    catch (e) { return json({ error: "ติดต่อ Google Sheets ไม่ได้" }, 502); }
    const ct = r.headers.get("content-type") || "";
    if (!r.ok || ct.includes("text/html")) return json({ error: "เปิดชีตไม่ได้ — ตั้งแชร์เป็น \"ทุกคนที่มีลิงก์ดูได้\" ก่อน", status: r.status }, 403);
    const buf = await r.arrayBuffer();
    if (buf.byteLength > 5_500_000) return json({ error: "ไฟล์ตารางงานใหญ่เกินไป" }, 413);
    return new Response(buf, { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "cache-control": "no-store" } });
  }
  if (route === "roster" && method === "POST") {
    if (!isMgr) return json({ error: "forbidden" }, 403);
    const b = (await body()) || {};
    if (!b.months || typeof b.months !== "object") return json({ error: "bad body" }, 400);
    const roster = await getJ("roster", { months: {} });
    roster.months ||= {};
    for (const [ym, m] of Object.entries(b.months)) {
      if (!YM.test(ym) || !m || typeof m !== "object") return json({ error: "bad month" }, 400);
      const clean = {};
      for (const [id, days] of Object.entries(m)) {
        const cid = cleanId(id); if (!cid || !days || typeof days !== "object") continue;
        const o = {};
        for (const [d, v] of Object.entries(days)) {
          const dd = Number(d); if (!(dd >= 1 && dd <= 31) || !Array.isArray(v)) continue;
          const st = ["off", "leave", ""].includes(v[0]) ? v[0] : "";
          o[String(dd)] = [st, String(v[1] ?? "").slice(0, 12)];
        }
        clean[cid] = o;
      }
      roster.months[ym] = clean;
    }
    const meta = b.meta && typeof b.meta === "object" ? b.meta : {};
    roster.meta = { at: Date.now(), by: w.name, source: String(meta.source || "").slice(0, 200), tabs: Array.isArray(meta.tabs) ? meta.tabs.slice(0, 24).map((t) => String(t).slice(0, 40)) : [], warn: Array.isArray(meta.warn) ? meta.warn.slice(0, 40).map((t) => String(t).slice(0, 200)) : [],
      order: { ...((roster.meta && roster.meta.order) || {}), ...Object.fromEntries(Object.entries(meta.order && typeof meta.order === "object" ? meta.order : {}).filter(([ym, a]) => YM.test(ym) && Array.isArray(a)).slice(0, 24).map(([ym, a]) => [ym, a.slice(0, 300).map((x) => String(x).replace(/\D/g, "").slice(0, 12))])) } };
    await store.setJSON("roster", roster);
    return json({ ok: true, meta: roster.meta });
  }

  // ----- PIN -----
  if (route === "pin/change" && method === "POST") {
    if (w.role !== "staff") return json({ error: "forbidden" }, 403);
    const b = (await body()) || {}; const np = String(b.newPin || "");
    if (!/^\d{4,8}$/.test(np)) return json({ error: "PIN ต้องเป็นตัวเลข 4–8 หลัก" }, 400);
    await loadAuth(); const salt = newSalt();
    auth.pins[w.staffId] = { ...auth.pins[w.staffId], salt, hash: hashSecret(np, salt), changedAt: Date.now(), bySelf: true };
    await saveAuth(); return json({ ok: true });
  }
  if (route === "pin") {
    if (w.role !== "admin") return json({ error: "forbidden" }, 403);
    await loadAuth();
    if (method === "GET") {
      const st = {}; for (const [id, r] of Object.entries(auth.pins)) st[id] = { set: true, bySelf: !!r.bySelf, at: r.changedAt || 0 };
      const locks = {}; for (const [id, l] of Object.entries(auth.locks)) if (l.until > Date.now()) locks[id] = l.until;
      return json({ pins: st, locks });
    }
    if (method === "POST") {
      const b = (await body()) || {}; const id = cleanId(b.id);
      if (!id) return json({ error: "missing id" }, 400);
      if (b.pin == null || b.pin === "") { delete auth.pins[id]; delete auth.locks[id]; await saveAuth(); return json({ ok: true, cleared: true }); }
      if (!/^\d{4,8}$/.test(String(b.pin))) return json({ error: "PIN ต้องเป็นตัวเลข 4–8 หลัก" }, 400);
      const salt = newSalt();
      auth.pins[id] = { salt, hash: hashSecret(b.pin, salt), changedAt: Date.now(), bySelf: false, name: String(b.name || "") };
      delete auth.locks[id]; await saveAuth(); return json({ ok: true });
    }
    return json({ error: "method not allowed" }, 405);
  }

  // ----- managers -----
  if (route === "managers") {
    if (w.role !== "admin") return json({ error: "forbidden" }, 403);
    await loadAuth();
    if (method === "GET") return json(auth.managers.map((m) => ({ mid: m.mid, name: m.name, at: m.at })));
    if (method === "POST") {
      const b = (await body()) || {}; const name = String(b.name || "").trim().slice(0, 60), key = String(b.key || "");
      if (!name || key.length < 6) return json({ error: "ต้องมีชื่อ และรหัสอย่างน้อย 6 ตัวอักษร" }, 400);
      for (const m of auth.managers) if (safeEq(hashSecret(key, m.salt), m.hash)) return json({ error: "รหัสนี้ถูกใช้แล้ว" }, 409);
      const salt = newSalt();
      auth.managers.push({ mid: crypto.randomBytes(5).toString("hex"), name, salt, hash: hashSecret(key, salt), at: Date.now() });
      await saveAuth(); return json({ ok: true });
    }
    if (method === "DELETE") {
      const mid = url.searchParams.get("mid");
      auth.managers = auth.managers.filter((m) => m.mid !== mid); await saveAuth(); return json({ ok: true });
    }
    return json({ error: "method not allowed" }, 405);
  }

  return json({ error: "not found" }, 404);
};

export const config = { path: "/api/*" };
