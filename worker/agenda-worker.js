/* =====================================================================
   Worker « agenda » : sorties et événements autour de La Plaine-sur-Mer
   Source : DATAtourisme (https://api.datatourisme.fr/v1)
   La clé API est lue dans le secret Cloudflare DATATOURISME_KEY :
   elle n'apparaît jamais dans ce code ni sur GitHub.

   GET /            → { updated, events: [ {title, start, end, city, place, url, desc, image} ] }
   GET /?debug=1    → 2 objets bruts de DATAtourisme (pour régler les champs)
   La réponse est gardée en cache 6 h : DATAtourisme est appelé ~4 fois par jour.
   ===================================================================== */

const LAT = 47.1375, LON = -2.1876;   // La Plaine-sur-Mer
const RADIUS = "15km";
const DAYS_AHEAD = 14;
const CACHE_SECONDS = 6 * 3600;
const CACHE_VERSION = 4;          // à augmenter quand le format change : ignore l'ancien cache
const API = "https://api.datatourisme.fr/v1/entertainmentAndEvent";
/* Champs demandés : sans « fields », l'API ne renvoie pas les dates (takesPlaceAt). */
const FIELDS = "uuid,label,type,takesPlaceAt,isLocatedAt,hasDescription,hasContact,hasMainRepresentation";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Content-Type": "application/json; charset=utf-8",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    if (!env.DATATOURISME_KEY) return json({ error: "Secret DATATOURISME_KEY manquant" }, 500);

    if (url.searchParams.get("debug") === "1") {
      const r = await callApi(env, 1, 2);
      return json(r.ok ? r.data : { error: r.error, status: r.status }, r.ok ? 200 : 502);
    }

    // cache Cloudflare : une seule vraie requête toutes les 6 h
    const cache = caches.default;
    const key = new Request(url.origin + "/cache/events-v" + CACHE_VERSION, { method: "GET" });
    const hit = await cache.match(key);
    if (hit) return hit;

    const events = [];
    let lastError = null;
    for (let page = 1; page <= 3; page++) {       // 3 pages de 100 max
      const r = await callApi(env, page, 100);
      if (!r.ok) { lastError = r; break; }
      for (const o of r.data.objects || []) {
        const e = normalize(o);
        if (e) events.push(e);
      }
      if (!r.data.meta || !r.data.meta.next) break;
    }
    if (!events.length && lastError) return json({ error: lastError.error, status: lastError.status }, 502);

    const now = new Date();
    const today = ymd(now);
    const limit = ymd(new Date(now.getTime() + DAYS_AHEAD * 86400000));
    const seen = new Set();
    const upcoming = events
      .filter(e => e.start && e.start <= limit && (e.end || e.start) >= today)
      .filter(e => { const k = e.title + e.start + e.city; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));

    const res = json({ updated: now.toISOString(), radius: RADIUS, events: upcoming });
    /* une liste vide n'est gardée que 15 min, pour ne pas rester bloqué sur un raté */
    res.headers.set("Cache-Control", "public, max-age=" + (upcoming.length ? CACHE_SECONDS : 900));
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  },
};

async function callApi(env, page, size) {
  const q = new URLSearchParams({
    geo_distance: `${LAT},${LON},${RADIUS}`,
    page: String(page),
    page_size: String(size),
    lang: "fr",
    fields: FIELDS,
  });
  try {
    const r = await fetch(`${API}?${q}`, { headers: { "X-API-Key": env.DATATOURISME_KEY, Accept: "application/json" } });
    if (!r.ok) return { ok: false, status: r.status, error: (await r.text()).slice(0, 300) };
    return { ok: true, data: await r.json() };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

/* ---------- mise en forme d'un événement ---------- */
function normalize(o) {
  const title = text(o.label);
  if (!title) return null;
  const d = dates(o);
  const loc = first(o.isLocatedAt) || {};
  const addr = first(loc.address) || {};
  const city = text(first(addr.hasAddressCity) && first(addr.hasAddressCity).label) || text(addr.addressLocality) || "";
  const contact = first(o.hasContact) || {};
  const desc = text(first(o.hasDescription) && (first(o.hasDescription).shortDescription || first(o.hasDescription).description));
  const rep = first(o.hasMainRepresentation) || {};
  const res = first(rep.hasRelatedResource) || {};
  const loc2 = first(res.locator);
  return {
    title,
    start: d.start, end: d.end, time: d.time, endTime: d.endTime,
    city,
    place: text(loc.label) || text(addr.streetAddress) || "",
    url: first(contact.homepage) || "",
    desc: desc ? desc.slice(0, 220) : "",
    image: typeof loc2 === "string" ? loc2 : "",
  };
}

/* Dates : DATAtourisme les range normalement dans takesPlaceAt[].startDate / endDate.
   On cherche aussi quelques variantes, au cas où (à confirmer avec ?debug=1). */
function dates(o) {
  const periods = [].concat(o.takesPlaceAt || o.hasPeriod || []);
  const today = ymd(new Date());
  let best = null;
  for (const p of periods) {
    const s = (p.startDate || p.startDateTime || "").slice(0, 10);
    const e = (p.endDate || p.endDateTime || s).slice(0, 10);
    if (!s) continue;
    // on garde la prochaine période encore en cours ou à venir
    if (e >= today && (!best || s < best.start)) best = { start: s, end: e, time: (p.startTime || "").slice(0, 5), endTime: (p.endTime || "").slice(0, 5) };
  }
  return best || { start: null, end: null, time: "", endTime: "" };
}

function text(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return text(v[0]);
  if (typeof v === "object") return text(v.fr || v["@fr"] || v.value || Object.values(v)[0]);
  return String(v);
}
function first(v) { return Array.isArray(v) ? v[0] : v; }
function ymd(d) { return d.toISOString().slice(0, 10); }
function json(obj, status = 200) { return new Response(JSON.stringify(obj), { status, headers: CORS }); }
