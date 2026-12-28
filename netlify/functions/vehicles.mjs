// Netlify: /api/vehicles – pojazdy na żywo z ZTP Kraków (GTFS-Realtime VehiclePositions)
// oraz zbiorcza lista wszystkich numerów taborowych, jakie kiedykolwiek widziano w ruchu.
//   /api/vehicles          – pojazdy jadące teraz (numer, rodzaj, przewoźnik, linia/trasa, pozycja)
//   /api/vehicles?seen=1   – wszystkie widziane numery (zbierane też co 15 min przez fleet-collect)
//   /api/vehicles?debug=1  – surowe pola kilku pierwszych pojazdów z każdego pliku
import { getStore } from "@netlify/blobs";

const FEEDS = [
  { key: "T", type: "tram", op: "MPK", url: "https://gtfs.ztp.krakow.pl/VehiclePositions_T.pb" },
  { key: "A", type: "bus", op: "MPK", url: "https://gtfs.ztp.krakow.pl/VehiclePositions_A.pb" },
  { key: "M", type: "bus", op: "Mobilis", url: "https://gtfs.ztp.krakow.pl/VehiclePositions_M.pb" },
];

// ---------- minimalny dekoder protobuf (bez bibliotek) ----------
function fields(buf, start = 0, end = buf.length) {
  const out = [];
  let i = start;
  const varint = () => {
    let r = 0n, shift = 0n, b;
    do { b = buf[i++]; r |= BigInt(b & 0x7f) << shift; shift += 7n; } while (b & 0x80 && i < end);
    return r;
  };
  while (i < end) {
    const tag = Number(varint()), no = tag >>> 3, wt = tag & 7;
    if (wt === 0) out.push({ no, wt, v: varint() });
    else if (wt === 1) { out.push({ no, wt, s: i, e: i + 8 }); i += 8; }
    else if (wt === 2) { const len = Number(varint()); out.push({ no, wt, s: i, e: i + len }); i += len; }
    else if (wt === 5) { out.push({ no, wt, s: i, e: i + 4 }); i += 4; }
    else break; // nieobsługiwany typ – przerywamy ten fragment
  }
  return out;
}
const str = (buf, f) => buf.toString("utf8", f.s, f.e);
const f32 = (buf, f) => buf.readFloatLE(f.s);

// FeedMessage{2: entity} → FeedEntity{1: id, 4: vehicle} → VehiclePosition{1: trip, 2: position, 5: timestamp, 8: vehicle}
export function decodeVehicles(buf) {
  const list = [];
  for (const ent of fields(buf).filter((f) => f.no === 2 && f.wt === 2)) {
    const ef = fields(buf, ent.s, ent.e);
    const vp = ef.find((f) => f.no === 4 && f.wt === 2);
    if (!vp) continue;
    const o = { entity: str(buf, ef.find((f) => f.no === 1) || { s: 0, e: 0 }) };
    for (const f of fields(buf, vp.s, vp.e)) {
      if (f.no === 1 && f.wt === 2) for (const t of fields(buf, f.s, f.e)) {
        if (t.wt !== 2) { if (t.no === 6) o.dir = Number(t.v); continue; }
        if (t.no === 1) o.trip = str(buf, t); else if (t.no === 5) o.route = str(buf, t);
      } else if (f.no === 2 && f.wt === 2) for (const p of fields(buf, f.s, f.e)) {
        if (p.wt !== 5) continue;
        if (p.no === 1) o.lat = +f32(buf, p).toFixed(6); else if (p.no === 2) o.lon = +f32(buf, p).toFixed(6); else if (p.no === 3) o.bearing = Math.round(f32(buf, p));
      } else if (f.no === 5 && f.wt === 0) o.ts = Number(f.v);
      else if (f.no === 8 && f.wt === 2) for (const d of fields(buf, f.s, f.e)) {
        if (d.wt !== 2) continue;
        if (d.no === 1) o.vid = str(buf, d); else if (d.no === 2) o.label = str(buf, d); else if (d.no === 3) o.plate = str(buf, d);
      }
    }
    list.push(o);
  }
  return list;
}

async function download(url) {
  const res = await fetch(url, { headers: { "User-Agent": "notes-mpk/1.0" } });
  if (!res.ok) throw new Error(`Serwer ZTP zwrócił ${res.status} dla ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// numer taborowy: najpierw etykieta pojazdu, potem jego identyfikator
const fleetNo = (v) => String(v.label || v.vid || "").trim().toUpperCase();

export async function liveVehicles() {
  const res = await Promise.all(FEEDS.map(async (f) => {
    try { return { f, list: decodeVehicles(await download(f.url)) }; } catch (e) { return { f, list: [], error: String(e.message || e) }; }
  }));
  const vehicles = [], errors = [];
  for (const { f, list, error } of res) {
    if (error) errors.push(error);
    for (const v of list) {
      const num = fleetNo(v);
      if (!num) continue;
      vehicles.push({ num, type: f.type, op: f.op, feed: f.key, route: v.route || "", trip: v.trip || "", lat: v.lat, lon: v.lon, ts: v.ts || 0 });
    }
  }
  return { vehicles, errors, raw: res };
}

// dopisuje pojazdy do zbiorczej listy widzianych numerów
export async function rememberSeen(vehicles) {
  if (!vehicles.length) return null;
  const store = getStore({ name: "notes-mpk-fleet", consistency: "strong" });
  const now = new Date().toISOString();
  const seen = (await store.get("seen", { type: "json" })) || {};
  for (const v of vehicles) {
    const s = seen[v.num] || (seen[v.num] = { type: v.type, op: v.op, first: now, n: 0 });
    s.type = v.type; s.op = v.op; s.last = now; s.n = (s.n || 0) + 1;
    if (v.route) s.route = v.route;
  }
  await store.setJSON("seen", seen);
  return seen;
}

const json = (data, cache) => new Response(JSON.stringify(data), {
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache", "Netlify-CDN-Cache-Control": cache },
});

export default async (req) => {
  const q = new URL(req.url).searchParams;
  try {
    if (q.get("seen")) {
      const store = getStore({ name: "notes-mpk-fleet", consistency: "strong" });
      const seen = (await store.get("seen", { type: "json" })) || {};
      return json({ count: Object.keys(seen).length, seen }, "public, s-maxage=300");
    }
    const { vehicles, errors, raw } = await liveVehicles();
    if (q.get("debug")) return json({ errors, sample: raw.map(({ f, list }) => ({ feed: f.key, count: list.length, first: list.slice(0, 8) })) }, "no-store");
    try { await rememberSeen(vehicles); } catch (e) { errors.push("seen: " + (e.message || e)); }
    return json({ at: new Date().toISOString(), errors, vehicles }, "public, s-maxage=20");
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 502, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
  }
};

export const config = { path: "/api/vehicles" };
