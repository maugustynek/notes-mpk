// Netlify: /api/lines (wersja samodzielna: cały kod w jednym pliku)
// Pobiera dane GTFS ZTP Kraków: tramwaje, autobusy MPK i Mobilis, ze stanowiskami, przystankami na żądanie i przebiegiem tras.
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
  const files = readZip(zipBuffer, ["routes.txt", "trips.txt", "stop_times.txt", "stops.txt", "shapes.txt"]);
  for (const f of ["routes.txt", "trips.txt", "stop_times.txt", "stops.txt"]) {
    if (!files[f]) throw new Error(`Brak pliku ${f} w danych (${type})`);
  }

  const stopName = new Map();
  const stopPos = new Map();
  const stopLabel = new Map(); // numer stanowiska (01, 02…) przystanku o tej samej nazwie
  csvTable(files["stops.txt"], ["stop_id", "stop_name", "stop_lat", "stop_lon", "stop_code", "platform_code"], ([id, name, lat, lon, code, plat]) => {
    stopName.set(id, (name || "").trim());
    const la = parseFloat(lat), lo = parseFloat(lon);
    if (isFinite(la) && isFinite(lo) && la && lo) stopPos.set(id, [la, lo]);
    let lab = (plat || "").trim();
    if (!lab && /^\d{3,}$/.test((code || "").trim())) lab = code.trim().slice(-2);
    if (lab) stopLabel.set(id, lab);
  });
  // gdy dane nie podają numerów stanowisk, numerujemy je sami (01, 02…) w obrębie nazwy
  {
    const byName = new Map();
    for (const [id, nm] of stopName) { if (!byName.has(nm)) byName.set(nm, []); byName.get(nm).push(id); }
    for (const ids of byName.values()) {
      if (ids.length < 2 || ids.every((id) => stopLabel.has(id))) continue;
      ids.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).forEach((id, i) => stopLabel.set(id, String(i + 1).padStart(2, "0")));
    }
  }
  const usedStops = new Map(); // numer linii -> zbiór stop_id (stanowisk) używanych przez tę linię

  const routeNum = new Map();
  csvTable(files["routes.txt"], ["route_id", "route_short_name", "route_long_name"], ([id, short, long]) => {
    routeNum.set(id, (short || long || id).trim());
  });

  const tripInfo = new Map(); // trip_id -> [number, direction, shape_id]
  csvTable(files["trips.txt"], ["trip_id", "route_id", "direction_id", "shape_id"], ([trip, route, dir, shape]) => {
    const num = routeNum.get(route);
    if (num) tripInfo.set(trip, [num, dir === undefined || dir === "" ? null : dir, shape || null]);
  });

  const local = new Map();
  const addTrip = (trip, arr) => {
    const [num, dir, shape] = tripInfo.get(trip);
    arr.sort((x, y) => x[0] - y[0]);
    const names = [], ids = [], req = [];
    for (const [, id, pu, dof] of arr) {
      const nm = stopName.get(id) || id;
      // przystanek na żądanie: w GTFS pickup_type/drop_off_type 2 lub 3 (trzeba dać znak), albo "nż" w nazwie
      const onReq = pu === "2" || pu === "3" || dof === "2" || dof === "3" || /\(n[żz]\)|\bn[żz]\b/i.test(nm);
      if (names[names.length - 1] !== nm) { names.push(nm); ids.push(id); req.push(onReq ? 1 : 0); }
      else if (onReq) req[req.length - 1] = 1;
    }
    if (names.length < 2) return;
    let used = usedStops.get(num);
    if (!used) usedStops.set(num, (used = new Set()));
    for (const [, id] of arr) used.add(id);
    // bez direction_id kierunek rozpoznajemy po pętlach; w linii okrężnej (start = koniec) także po drugim przystanku
    const isLoop = names[0] === names[names.length - 1];
    // bez direction_id: kierunek = (pętla początkowa → pętla końcowa) w tej kolejności,
    // żeby kurs „tam” i „z powrotem” nie trafiały do jednej grupy (np. 108 wraca na Bronowice Małe inną trasą)
    // Kierunku nie bierzemy z direction_id, bo ZTP potrafi dać ten sam kierunek kursom „tam” i „z powrotem”
    // (tak jest np. w 108 Mobilisu). Grupa = pętla początkowa → pętla końcowa; w linii okrężnej także drugi przystanek.
    void dir;
    const group = isLoop ? "o" + names[0] + "|" + names[1] : "t" + names[0] + "|" + names[names.length - 1];
    const key = names.join("\u0001");
    if (!local.has(num)) local.set(num, new Map());
    const g = local.get(num);
    if (!g.has(group)) g.set(group, { total: 0, pats: new Map(), reps: new Map(), reqs: new Map() });
    const gg = g.get(group);
    gg.total++;
    gg.pats.set(key, (gg.pats.get(key) || 0) + 1);
    // ile kursów tego wariantu ma dany przystanek na żądanie
    const rc = gg.reqs.get(key);
    if (!rc) gg.reqs.set(key, req.slice());
    else for (let i = 0; i < req.length; i++) rc[i] += req[i];
    // przykładowy kurs dla wzorca: stanowiska i przebieg trasy (wolimy kurs z przebiegiem)
    const r = gg.reps.get(key);
    if (!r || (!r.shape && shape)) gg.reps.set(key, { ids, shape });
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
  csvTable(files["stop_times.txt"], ["trip_id", "stop_sequence", "stop_id", "pickup_type", "drop_off_type"], ([trip, seq, stop, pu, dof]) => {
    if (scattered || !tripInfo.has(trip)) return;
    if (trip !== curTrip) { flush(); curTrip = trip; }
    cur.push([+seq, stop, pu, dof]);
  });
  flush();
  if (scattered) {
    local.clear();
    const all = new Map();
    csvTable(files["stop_times.txt"], ["trip_id", "stop_sequence", "stop_id", "pickup_type", "drop_off_type"], ([trip, seq, stop, pu, dof]) => {
      if (!tripInfo.has(trip)) return;
      let arr = all.get(trip);
      if (!arr) all.set(trip, (arr = []));
      arr.push([+seq, stop, pu, dof]);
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

  // dla najczęstszego wariantu każdego kierunku: dokładne stanowiska (pp) i przebieg trasy (shapes.txt)
  const geo = new Map(); // klucz wzorca -> { pp: [[szer, dł, nr stanowiska]], p: zakodowana trasa, c: indeksy punktów przy przystankach }
  const tops = [];
  for (const groups of local.values()) for (const gg of groups.values()) {
    let top = null, topCnt = -1;
    for (const [k, c] of gg.pats) if (c > topCnt || (c === topCnt && k < top)) { top = k; topCnt = c; }
    const r = gg.reps.get(top);
    if (!r) continue;
    tops.push([top, r]);
    // na żądanie, gdy tak jest w co najmniej połowie kursów tego wariantu
    const rc = gg.reqs.get(top), total = gg.pats.get(top) || 1;
    const rq = rc ? rc.map((c) => (c * 2 >= total ? 1 : 0)) : null;
    geo.set(top, { rq: rq && rq.some(Boolean) ? rq : null, pp: r.ids.map((sid) => { const ps = stopPos.get(sid); return ps ? [+ps[0].toFixed(5), +ps[1].toFixed(5), stopLabel.get(sid) || ""] : null; }) });
  }
  if (files["shapes.txt"]) {
    const want = new Map(); // shape_id -> [klucze wzorców]
    for (const [top, r] of tops) if (r.shape) { if (!want.has(r.shape)) want.set(r.shape, []); want.get(r.shape).push([top, r]); }
    const pts = new Map();
    csvTable(files["shapes.txt"], ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"], ([id, la, lo, seq]) => {
      if (!want.has(id)) return;
      let a = pts.get(id);
      if (!a) pts.set(id, (a = []));
      a.push([+seq, +la, +lo]);
    });
    for (const [id, list] of want) {
      const a = pts.get(id);
      if (!a || a.length < 2) continue;
      a.sort((x, y) => x[0] - y[0]);
      const line = a.map(([, la, lo]) => [la, lo]);
      for (const [key, r] of list) {
        const g2 = shapeForStops(line, r.ids.map((sid) => stopPos.get(sid) || null));
        if (g2) Object.assign(geo.get(key), g2);
      }
    }
  }

  // Kierunki z różnych plików łączymy po pętlach najczęstszego wariantu,
  // bo numeracja kierunków (direction_id) u różnych przewoźników może być odwrotna.
  for (const [num, groups] of local) {
    if (!patterns.has(num)) patterns.set(num, new Map());
    const g = patterns.get(num);
    for (const gg of groups.values()) {
      let top = null, topCnt = -1;
      for (const [k, c] of gg.pats) if (c > topCnt || (c === topCnt && k < top)) { top = k; topCnt = c; }
      const names = top.split("\u0001");
      // linia okrężna: oba kierunki zaczynają się i kończą na tym samym przystanku,
      // więc rozróżniamy je po drugim przystanku (inaczej jeden kierunek by przepadał)
      const last = names[names.length - 1];
      const group = names[0] === last ? names[0] + "\u0002" + names[1] + "\u0002loop" : names[0] + "\u0002" + last;
      if (!g.has(group)) g.set(group, { total: 0, pats: new Map(), geo: new Map() });
      const t = g.get(group);
      t.total += gg.total;
      for (const [k, c] of gg.pats) t.pats.set(k, (t.pats.get(k) || 0) + c);
      if (geo.has(top) && !t.geo.has(top)) t.geo.set(top, geo.get(top));
    }
  }
}

function finishLines(patterns, type, coords) {

  const lines = [];
  for (const [num, groups] of patterns) {
    // dwa najczęstsze kierunki; przy remisie stała kolejność (wynik nie zależy od kolejności wierszy w pliku)
    // ważniejszy jest kierunek, który ma też kursy powrotne (główna trasa „tam i z powrotem”),
    // niż np. częste zjazdy do zajezdni jadące tylko w jedną stronę
    const totalOf = new Map([...groups.entries()].map(([k, g]) => [k, g.total]));
    const score = (k) => { const [a0, a1, lp] = k.split("\u0002"); return totalOf.get(k) + (lp ? 0 : totalOf.get(a1 + "\u0002" + a0) || 0); };
    const sorted = [...groups.entries()].sort((x, y) => score(y[0]) - score(x[0]) || y[1].total - x[1].total || (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
    // drugi kierunek: najlepiej powrót (zaczyna się na końcu pierwszego albo kończy na jego początku),
    // a nie skrócony wariant tego samego kierunku (np. zjazd do zajezdni)
    const [mainKey] = sorted.length ? sorted[0] : [];
    const ends = (k) => k.split("\u0002");
    let ranked = sorted.slice(0, 1);
    if (sorted.length > 1) {
      const [m0, m1] = ends(mainKey);
      const back = sorted.slice(1).find(([k]) => { const [a0, a1] = ends(k); return a0 === m1 || a1 === m0; });
      ranked.push(back || sorted[1]);
    }
    ranked = ranked.map((e) => e[1]);
    const bestKeys = ranked.map((g) => {
      let topKey = null, topCnt = -1;
      for (const [k, c] of g.pats) {
        if (c > topCnt || (c === topCnt && (k.length > topKey.length || (k.length === topKey.length && k < topKey)))) { topKey = k; topCnt = c; }
      }
      return topKey;
    });
    const best = bestKeys.map((k) => k.split("\u0001"));
    const main = best[0];
    const stops = mergeDirections(main, best[1]);
    // kierunki: kolejność przystanków (indeksy w "stops"), dokładne stanowiska i przebieg trasy po ulicach/torach
    const dirs = best.map((names, di) => {
      const d = { s: names.map((n) => stops.indexOf(n)) };
      const gm = ranked[di].geo && ranked[di].geo.get(bestKeys[di]);
      if (gm) { if (gm.pp) d.pp = gm.pp; if (gm.rq) d.r = gm.rq; if (gm.p) { d.p = gm.p; d.c = gm.c; } }
      return d;
    });
    // położenie przystanku na linii: stanowisko z pierwszego kierunku, w którym występuje
    // (dawniej średnia wszystkich stanowisk, przez co punkt lądował np. na środku jezdni)
    const cm = coords.get(num) || new Map();
    const pos = stops.map((st, si) => {
      for (const d of dirs) { const k = d.s.indexOf(si); if (k >= 0 && d.pp && d.pp[k]) return [d.pp[k][0], d.pp[k][1]]; }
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
      dirs,
    });
  }
  lines.sort((a, b) => naturalCmp(a.number, b.number));
  return lines;
}

// ---------- Geometria tras ----------
const RAD = Math.PI / 180;
function dist2(a, b) { // kwadrat odległości w metrach (przybliżenie lokalne)
  const x = (b[1] - a[1]) * Math.cos(((a[0] + b[0]) / 2) * RAD) * 111320;
  const y = (b[0] - a[0]) * 110540;
  return x * x + y * y;
}
function segDist2(p, a, b) {
  const kx = Math.cos(p[0] * RAD) * 111320, ky = 110540;
  const ax = (a[1] - p[1]) * kx, ay = (a[0] - p[0]) * ky, bx = (b[1] - p[1]) * kx, by = (b[0] - p[0]) * ky;
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  let t = l ? -(ax * dx + ay * dy) / l : 0;
  t = Math.max(0, Math.min(1, t));
  const x = ax + t * dx, y = ay + t * dy;
  return x * x + y * y;
}
// Upraszcza linię (Douglas-Peucker) z tolerancją w metrach.
function simplify(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]], t2 = tol * tol;
  while (stack.length) {
    const [i, j] = stack.pop();
    let mx = -1, mi = -1;
    for (let k = i + 1; k < j; k++) { const d = segDist2(pts[k], pts[i], pts[j]); if (d > mx) { mx = d; mi = k; } }
    if (mx > t2) { keep[mi] = 1; stack.push([i, mi], [mi, j]); }
  }
  return pts.filter((_, k) => keep[k]);
}
// Zakodowana polilinia (format Google, dokładność 5 miejsc).
function encode(pts) {
  let out = "", pla = 0, plo = 0;
  const enc = (v) => { v = v < 0 ? ~(v << 1) : v << 1; while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } out += String.fromCharCode(v + 63); };
  for (const [la, lo] of pts) {
    const a = Math.round(la * 1e5), b = Math.round(lo * 1e5);
    enc(a - pla); enc(b - plo); pla = a; plo = b;
  }
  return out;
}
// Dopasowuje przystanki do punktów trasy (po kolei, bez cofania się) i upraszcza odcinki między nimi.
export function shapeForStops(line, stopPts) {
  const cut = [];
  let from = 0;
  for (let k = 0; k < stopPts.length; k++) {
    const sp = stopPts[k];
    if (!sp) { cut.push(-1); continue; }
    // pierwsze lokalne minimum bliżej niż 150 m; w razie braku najbliższy punkt dalej na trasie
    let best = -1, bestD = Infinity, firstGood = -1;
    for (let i = from; i < line.length; i++) {
      const d = dist2(sp, line[i]);
      if (d < bestD) { bestD = d; best = i; }
      if (firstGood < 0 && d < 150 * 150) firstGood = i;
      if (firstGood >= 0 && d > bestD + 300 * 300) break; // oddalamy się od najbliższego punktu
    }
    if (best < 0) return null;
    cut.push(best);
    from = best;
  }
  // uzupełnij przystanki bez położenia
  for (let k = 0; k < cut.length; k++) if (cut[k] < 0) cut[k] = k ? cut[k - 1] : 0;
  const outPts = [], outCut = [];
  outPts.push(line[cut[0]]);
  outCut.push(0);
  for (let k = 1; k < cut.length; k++) {
    const seg = simplify(line.slice(cut[k - 1], cut[k] + 1), 5);
    for (let i = 1; i < seg.length; i++) outPts.push(seg[i]);
    outCut.push(outPts.length - 1);
  }
  if (outPts.length < 2) return null;
  return { p: encode(outPts), c: outCut };
}


// Diagnostyka: surowe warianty kursów jednej linii (do sprawdzania, jak ZTP opisuje trasę).
export const PARSER_VERSION = 4;
export function debugLine(zipBuffers, num) {
  return zipBuffers.map((buf, fi) => {
    const files = readZip(buf, ["routes.txt", "trips.txt", "stop_times.txt", "stops.txt"]);
    const routes = new Set(), names = new Map(), trips = new Map();
    csvTable(files["routes.txt"], ["route_id", "route_short_name", "route_long_name"], ([id, sh, lg]) => { if ((sh || lg || id).trim() === num) routes.add(id); });
    if (!routes.size) return { feed: fi, found: false };
    csvTable(files["stops.txt"], ["stop_id", "stop_name"], ([id, n]) => names.set(id, (n || "").trim()));
    csvTable(files["trips.txt"], ["trip_id", "route_id", "direction_id", "shape_id", "trip_headsign", "service_id"], ([t, r, d, sh, hs, sv]) => { if (routes.has(r)) trips.set(t, { r, d, sh, hs, sv, st: [] }); });
    csvTable(files["stop_times.txt"], ["trip_id", "stop_sequence", "stop_id", "pickup_type", "drop_off_type"], ([t, q, sid, pu, dof]) => { const x = trips.get(t); if (x) x.st.push([+q, names.get(sid) || sid, pu, dof]); });
    const pats = new Map();
    for (const x of trips.values()) {
      x.st.sort((a, b) => a[0] - b[0]);
      const k = `route=${x.r} dir=${x.d} headsign=${x.hs} | ` + x.st.map((s) => s[1]).join(" > ");
      pats.set(k, (pats.get(k) || 0) + 1);
    }
    return { feed: fi, found: true, routes: [...routes], trips: trips.size, patterns: [...pats.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, c]) => `${c}× ${k}`) };
  });
}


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

export async function handleLines(req) {
  try {
    const dbg = req && req.url ? new URL(req.url).searchParams.get("debug") : null;
    if (dbg) {
      const all = await Promise.all(FEEDS.flatMap((f) => f.urls.map(async (u) => ({ url: u, buf: await download(u) }))));
      const out = all.map(({ url, buf }) => ({ url, ...debugLine([buf], dbg)[0] }));
      return new Response(JSON.stringify({ parser: PARSER_VERSION, line: dbg, feeds: out }, null, 2), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Netlify-CDN-Cache-Control": "no-store" } });
    }
    const buffers = await Promise.all(FEEDS.map((f) => Promise.all(f.urls.map(download))));
    const lines = [];
    FEEDS.forEach((f, i) => lines.push(...buildLines(buffers[i], f.type)));
    return new Response(JSON.stringify({ parser: PARSER_VERSION, generatedAt: new Date().toISOString(), lines }), {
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

export default async (req) => handleLines(req);

export const config = { path: "/api/lines" };
