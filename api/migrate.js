// Vercel: /api/migrate — jednorazowe przeniesienie kont z Netlify Blobs do Upstash Redis.
// Potrzebne zmienne środowiskowe w Vercelu (po przenosinach usuń je):
//   MIGRATE_KEY     – dowolne hasło do uruchomienia przenosin (podajesz je w adresie ?key=...)
//   NETLIFY_SITE_ID – „Project ID” z Netlify (Project configuration → General)
//   NETLIFY_TOKEN   – osobisty token z Netlify (User settings → Applications → Personal access tokens)
// Uruchomienie: /api/migrate?key=TWOJE_HASLO          – podgląd (nic nie zapisuje)
//               /api/migrate?key=TWOJE_HASLO&run=1    – przeniesienie
// Kopiowane są: użytkownicy, konta, dane kont i nazwy kont. Pomijane: sesje i liczniki błędnych logowań.
import { getStore } from "@netlify/blobs";
import { redisStore } from "../lib/redis-store.mjs";

export const maxDuration = 300;

const json = (data, status = 200) => new Response(JSON.stringify(data, null, 2), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const KEEP = ["user/", "acc/", "accname/", "data/"];

export async function GET(req) {
  const q = new URL(req.url).searchParams;
  const { MIGRATE_KEY, NETLIFY_SITE_ID, NETLIFY_TOKEN } = process.env;
  if (!MIGRATE_KEY || q.get("key") !== MIGRATE_KEY) return json({ error: "Zły albo brak klucza (?key=...)." }, 403);
  if (!NETLIFY_SITE_ID || !NETLIFY_TOKEN) return json({ error: "Brak NETLIFY_SITE_ID albo NETLIFY_TOKEN w zmiennych Vercela." }, 400);
  const src = getStore({ name: "notes-mpk-users", siteID: NETLIFY_SITE_ID, token: NETLIFY_TOKEN });
  const dst = redisStore();
  const { blobs } = await src.list();
  const keys = blobs.map((b) => b.key).filter((k) => KEEP.some((p) => k.startsWith(p)));
  const count = (p) => keys.filter((k) => k.startsWith(p)).length;
  const summary = { users: count("user/"), accounts: count("acc/"), accountNames: count("accname/"), data: count("data/"), skipped: blobs.length - keys.length };
  if (!q.get("run")) return json({ preview: true, ...summary, hint: "Dopisz &run=1 do adresu, żeby przenieść dane." });
  let copied = 0;
  const errors = [];
  for (let i = 0; i < keys.length; i += 10) {
    await Promise.all(keys.slice(i, i + 10).map(async (k) => {
      try {
        const v = await src.get(k, { type: "json" });
        if (v !== null) { await dst.setRaw(k, JSON.stringify(v)); copied++; }
      } catch (e) { errors.push(`${k}: ${e.message || e}`); }
    }));
  }
  return json({ done: true, copied, ...summary, errors: errors.slice(0, 20) });
}
