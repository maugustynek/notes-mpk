// Netlify: /api/sync — synchronizacja zapisów między urządzeniami za pomocą kodu.
// Dane trzymane są w Netlify Blobs pod kluczem równym kodowi synchronizacji.
import { getStore } from "@netlify/blobs";

const CODE_RE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const MAX_BODY = 3 * 1024 * 1024;

const obj = (x) => (x && typeof x === "object" && !Array.isArray(x) ? x : {});
const arr = (x) => (Array.isArray(x) ? x : []);

// Łączy dwa stany: dla każdego przystanku i każdej linii wygrywa nowsza zmiana.
export function mergeSync(a, b) {
  a = obj(a); b = obj(b);
  const out = { visits: {}, mod: {}, reversed: {}, revMod: {}, archive: { lines: [], stops: [] } };
  const av = obj(a.visits), bv = obj(b.visits), am = obj(a.mod), bm = obj(b.mod);
  const lines = new Set([...Object.keys(av), ...Object.keys(bv), ...Object.keys(am), ...Object.keys(bm)]);
  for (const l of lines) {
    const avl = obj(av[l]), bvl = obj(bv[l]), aml = obj(am[l]), bml = obj(bm[l]);
    const stops = new Set([...Object.keys(avl), ...Object.keys(bvl), ...Object.keys(aml), ...Object.keys(bml)]);
    for (const s of stops) {
      const ta = String(aml[s] || avl[s] || ""), tb = String(bml[s] || bvl[s] || "");
      const win = ta >= tb ? avl : bvl;
      if (win[s]) (out.visits[l] ||= {})[s] = String(win[s]);
      const t = ta > tb ? ta : tb;
      if (t) (out.mod[l] ||= {})[s] = t;
    }
  }
  const ar = obj(a.reversed), br = obj(b.reversed), arm = obj(a.revMod), brm = obj(b.revMod);
  for (const l of new Set([...Object.keys(ar), ...Object.keys(br), ...Object.keys(arm), ...Object.keys(brm)])) {
    const ta = String(arm[l] || ""), tb = String(brm[l] || "");
    const v = ta >= tb ? ar[l] : br[l];
    if (v) out.reversed[l] = true;
    const t = ta > tb ? ta : tb;
    if (t) out.revMod[l] = t;
  }
  const seen = new Set();
  for (const src of [obj(a.archive), obj(b.archive)]) {
    for (const x of arr(src.lines)) {
      const k = [x.id, x.reason, arr(x.stops).join("|")].join("#");
      if (!seen.has(k)) { seen.add(k); out.archive.lines.push(x); }
    }
    for (const x of arr(src.stops)) {
      const k = ["s", x.lineId, x.stop, x.visitedAt || ""].join("#");
      if (!seen.has(k)) { seen.add(k); out.archive.stops.push(x); }
    }
  }
  return out;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

export default async (req) => {
  try {
    const store = getStore({ name: "notes-mpk-sync", consistency: "strong" });
    if (req.method === "GET") {
      const code = new URL(req.url).searchParams.get("code") || "";
      if (!CODE_RE.test(code)) return json({ error: "Nieprawidłowy kod synchronizacji." }, 400);
      const rec = await store.get(code, { type: "json" });
      return json({ data: rec ? rec.data : null, updatedAt: rec ? rec.updatedAt : null });
    }
    if (req.method !== "POST") return json({ error: "Nieobsługiwana metoda." }, 405);
    const text = await req.text();
    if (text.length > MAX_BODY) return json({ error: "Za dużo danych do synchronizacji." }, 413);
    const body = JSON.parse(text);
    const code = String(body.code || "");
    if (!CODE_RE.test(code)) return json({ error: "Nieprawidłowy kod synchronizacji." }, 400);
    const rec = await store.get(code, { type: "json" });
    const merged = mergeSync(rec ? rec.data : null, body.data);
    const updatedAt = new Date().toISOString();
    await store.setJSON(code, { data: merged, updatedAt });
    return json({ data: merged, updatedAt });
  } catch (e) {
    return json({ error: "Błąd synchronizacji: " + String(e.message || e) }, 500);
  }
};

export const config = { path: "/api/sync" };
