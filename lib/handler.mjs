// Wspólna obsługa /api/lines dla Netlify i Vercela.
import { buildLines, debugLine, PARSER_VERSION } from "./gtfs.mjs";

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
