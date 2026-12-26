// Netlify: /api/lines (wersja samodzielna: cały kod w jednym pliku)
// Pobiera dane GTFS ZTP Kraków: tramwaje, autobusy MPK i autobusy Mobilis, z położeniem przystanków.
// Przetwarzanie danych GTFS bez zewnętrznych bibliotek.
import { inflateRawSync } from "node:zlib";

// ---------- ZIP ----------
export function readZip(buf, wanted) {
  const out = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Nieprawidłowy plik ZIP");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Uszkodzony katalog ZIP");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen).split("/").pop();
    p += 46 + nlen + elen + clen;
    if (!wanted.includes(name)) continue;
    const lnlen = buf.readUInt16LE(lho + 26);
    const lelen = buf.readUInt16LE(lho + 28);
    const start = lho + 30 + lnlen + lelen;
    const data = buf.subarray(start, start + csize);
    out[name] = method === 0 ? data : method === 8 ? inflateRawSync(data) : null;
  }
  return out;
}

// ---------- CSV ----------
// Wywołuje onRow(tablica pól) dla każdego wiersza danych; zwraca mapę nagłówków.
// Bufor jest dekodowany kawałkami (po pełnych wierszach), żeby nie trzymać w pamięci całego tekstu.
export function parseCsv(buffer, onRow) {
  const CHUNK = 4 * 1024 * 1024;
  const st = { header: null };
  let pos = 0;
  while (pos < buffer.length) {
    let end = Math.min(buffer.length, pos + CHUNK);
    if (end < buffer.length) {
      const nl = buffer.lastIndexOf(10, end - 1);
      end = nl >= pos ? nl + 1 : buffer.length;
    }
    let s = buffer.toString("utf8", pos, end);
    if (pos === 0 && s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    parseText(s, st, onRow);
    pos = end;
  }
  return st.header;
}

function parseText(s, st, onRow) {
  const len = s.length;
  let i = 0, row = [], field = "";
  const endRow = () => {
    row.push(field); field = "";
    if (!st.header) st.header = row.map((h) => h.trim());
    else if (row.length > 1 || row[0] !== "") onRow(row, st.header);
    row = [];
  };
  while (i < len) {
    const c = s.charCodeAt(i);
    if (c === 34 /* " */ && field === "") {
      i++;
      let start = i, buf = "";
      while (i < len) {
        if (s.charCodeAt(i) === 34) {
          if (s.charCodeAt(i + 1) === 34) { buf += s.slice(start, i + 1); i += 2; start = i; continue; }
          break;
        }
        i++;
      }
      field = buf + s.slice(start, i);
      i++; // zamykający cudzysłów
      continue;
    }
    if (c === 44 /* , */) { row.push(field); field = ""; i++; continue; }
    if (c === 10 || c === 13) {
      endRow();
      if (c === 13 && s.charCodeAt(i + 1) === 10) i++;
      i++;
      continue;
    }
    // szybkie wczytanie zwykłego fragmentu pola
    let j = i;
    while (j < len) {
      const d = s.charCodeAt(j);
      if (d === 44 || d === 10 || d === 13) break;
      j++;
    }
    field += s.slice(i, j);
    i = j;
  }
  if (field !== "" || row.length) endRow();
}

function csvTable(buffer, cols, onRow) {
  let idx = null;
  parseCsv(buffer, (r, header) => {
    if (!idx) idx = cols.map((c) => header.indexOf(c));
    onRow(idx.map((k) => (k >= 0 ? r[k] : undefined)));
  });
}

// ---------- Budowanie linii ----------
const naturalCmp = (a, b) => {
  const na = parseInt(a, 10), nb = parseInt(b, 10);
  if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb;
  return String(a).localeCompare(String(b), "pl", { numeric: true });
};

// Scala dwa kierunki w jedną listę unikalnych przystanków (po nazwie).
export function mergeDirections(a, b) {
  const list = [];
  for (const s of a) if (!list.includes(s)) list.push(s);
  if (!b) return list;
  const rev = [...b].reverse();
  let anchor = -1;
  for (const s of rev) {
    const at = list.indexOf(s);
    if (at >= 0) { anchor = at; continue; }
    list.splice(anchor + 1, 0, s);
    anchor++;
  }
  return list;
}

// Przyjmuje jeden lub kilka plików ZIP tego samego rodzaju (np. autobusy MPK i Mobilis).
// Linia o tym samym numerze w kilku plikach jest łączona w jedną.
export function buildLines(zipBuffers, type) {
  if (!Array.isArray(zipBuffers)) zipBuffers = [zipBuffers];
  // numer linii -> grupa kierunku -> wzorzec -> liczba kursów
  const patterns = new Map();
  const coords = new Map(); // numer linii -> nazwa przystanku -> [suma szer., suma dł., liczba]
  zipBuffers.forEach((buf) => addFeed(buf, type, patterns, coords));
  return finishLines(patterns, type, coords);
}

function addFeed(zipBuffer, type, patterns, coords) {
  const files = readZip(zipBuffer, ["routes.txt", "trips.txt", "stop_times.txt", "stops.txt"]);
  for (const f of ["routes.txt", "trips.txt", "stop_times.txt", "stops.txt"]) {
    if (!files[f]) throw new Error(`Brak pliku ${f} w danych (${type})`);
  }

  const stopName = new Map();
  const stopPos = new Map();
  csvTable(files["stops.txt"], ["stop_id", "stop_name", "stop_lat", "stop_lon"], ([id, name, lat, lon]) => {
    stopName.set(id, (name || "").trim());
    const la = parseFloat(lat), lo = parseFloat(lon);
    if (isFinite(la) && isFinite(lo) && la && lo) stopPos.set(id, [la, lo]);
  });
  const usedStops = new Map(); // numer linii -> zbiór stop_id (stanowisk) używanych przez tę linię

  const routeNum = new Map();
  csvTable(files["routes.txt"], ["route_id", "route_short_name", "route_long_name"], ([id, short, long]) => {
    routeNum.set(id, (short || long || id).trim());
  });

  const tripInfo = new Map(); // trip_id -> [number, direction]
  csvTable(files["trips.txt"], ["trip_id", "route_id", "direction_id"], ([trip, route, dir]) => {
    const num = routeNum.get(route);
    if (num) tripInfo.set(trip, [num, dir === undefined || dir === "" ? null : dir]);
  });

  const local = new Map();
  const addTrip = (trip, arr) => {
    const [num, dir] = tripInfo.get(trip);
    arr.sort((x, y) => x[0] - y[0]);
    const names = [];
    for (const [, id] of arr) {
      const nm = stopName.get(id) || id;
      if (names[names.length - 1] !== nm) names.push(nm);
    }
    if (names.length < 2) return;
    let used = usedStops.get(num);
    if (!used) usedStops.set(num, (used = new Set()));
    for (const [, id] of arr) used.add(id);
    const group = dir !== null ? "d" + dir : "t" + [names[0], names[names.length - 1]].sort().join("|");
    const key = names.join("\u0001");
    if (!local.has(num)) local.set(num, new Map());
    const g = local.get(num);
    if (!g.has(group)) g.set(group, { total: 0, pats: new Map() });
    const gg = g.get(group);
    gg.total++;
    gg.pats.set(key, (gg.pats.get(key) || 0) + 1);
  };

  // stop_times.txt jest zwykle pogrupowany według kursu: kurs przetwarzamy, gdy się skończy,
  // i od razu zwalniamy pamięć. Gdyby kursy były rozrzucone po pliku, liczymy wszystko od nowa.
  const done = new Set();
  let scattered = false, curTrip = null, cur = [];
  const flush = () => {
    if (curTrip === null) return;
    if (done.has(curTrip)) scattered = true;
    else { done.add(curTrip); addTrip(curTrip, cur); }
    cur = [];
  };
  csvTable(files["stop_times.txt"], ["trip_id", "stop_sequence", "stop_id"], ([trip, seq, stop]) => {
    if (scattered || !tripInfo.has(trip)) return;
    if (trip !== curTrip) { flush(); curTrip = trip; }
    cur.push([+seq, stop]);
  });
  flush();
  if (scattered) {
    local.clear();
    const all = new Map();
    csvTable(files["stop_times.txt"], ["trip_id", "stop_sequence", "stop_id"], ([trip, seq, stop]) => {
      if (!tripInfo.has(trip)) return;
      let arr = all.get(trip);
      if (!arr) all.set(trip, (arr = []));
      arr.push([+seq, stop]);
    });
    for (const [trip, arr] of all) addTrip(trip, arr);
  }
  // dołącz wyniki tego pliku do wspólnych wzorców
  // położenie przystanku na linii = średnia stanowisk o tej nazwie, z których linia korzysta
  for (const [num, ids] of usedStops) {
    if (!coords.has(num)) coords.set(num, new Map());
    const m = coords.get(num);
    for (const id of ids) {
      const pos = stopPos.get(id);
      if (!pos) continue;
      const nm = stopName.get(id) || id;
      const acc = m.get(nm) || [0, 0, 0];
      acc[0] += pos[0]; acc[1] += pos[1]; acc[2]++;
      m.set(nm, acc);
    }
  }

  // Kierunki z różnych plików łączymy po pętlach najczęstszego wariantu,
  // bo numeracja kierunków (direction_id) u różnych przewoźników może być odwrotna.
  for (const [num, groups] of local) {
    if (!patterns.has(num)) patterns.set(num, new Map());
    const g = patterns.get(num);
    for (const gg of groups.values()) {
      let top = null, topCnt = -1;
      for (const [k, c] of gg.pats) if (c > topCnt) { top = k; topCnt = c; }
      const names = top.split("\u0001");
      const group = names[0] + "\u0002" + names[names.length - 1];
      if (!g.has(group)) g.set(group, { total: 0, pats: new Map() });
      const t = g.get(group);
      t.total += gg.total;
      for (const [k, c] of gg.pats) t.pats.set(k, (t.pats.get(k) || 0) + c);
    }
  }
}

function finishLines(patterns, type, coords) {

  const lines = [];
  for (const [num, groups] of patterns) {
    const ranked = [...groups.values()].sort((x, y) => y.total - x.total).slice(0, 2);
    const best = ranked.map((g) => {
      let topKey = null, topCnt = -1;
      for (const [k, c] of g.pats) {
        if (c > topCnt || (c === topCnt && k.length > topKey.length)) { topKey = k; topCnt = c; }
      }
      return topKey.split("\u0001");
    });
    const main = best[0];
    const stops = mergeDirections(main, best[1]);
    const cm = coords.get(num) || new Map();
    const pos = stops.map((st) => {
      const a = cm.get(st);
      return a && a[2] ? [+(a[0] / a[2]).toFixed(5), +(a[1] / a[2]).toFixed(5)] : null;
    });
    lines.push({
      id: (type === "tram" ? "T-" : "A-") + num,
      type,
      number: num,
      from: main[0],
      to: main[main.length - 1],
      stops,
      coords: pos,
    });
  }
  lines.sort((a, b) => naturalCmp(a.number, b.number));
  return lines;
}

// Wspólna obsługa /api/lines dla Netlify i Vercela.

// Tramwaje, autobusy MPK oraz autobusy Mobilis (osobny plik ZTP).
const FEEDS = [
  { type: "tram", urls: ["https://gtfs.ztp.krakow.pl/GTFS_KRK_T.zip"] },
  { type: "bus", urls: ["https://gtfs.ztp.krakow.pl/GTFS_KRK_A.zip", "https://gtfs.ztp.krakow.pl/GTFS_KRK_M.zip"] },
];

async function download(url) {
  const res = await fetch(url, { headers: { "User-Agent": "notes-mpk/1.0" } });
  if (!res.ok) throw new Error(`Serwer danych zwrócił ${res.status} dla ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function handleLines() {
  try {
    const buffers = await Promise.all(FEEDS.map((f) => Promise.all(f.urls.map(download))));
    const lines = [];
    FEEDS.forEach((f, i) => lines.push(...buildLines(buffers[i], f.type)));
    return new Response(JSON.stringify({ generatedAt: new Date().toISOString(), lines }), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-cache",
        // CDN trzyma wynik przez godzinę, żeby kolejne odświeżenia były błyskawiczne
        "Netlify-CDN-Cache-Control": "public, s-maxage=3600, stale-while-revalidate=600",
        "Vercel-CDN-Cache-Control": "max-age=3600, stale-while-revalidate=600",
      },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e.message || e) }), {
      status: 502,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
}

export default async () => handleLines();

export const config = { path: "/api/lines" };
