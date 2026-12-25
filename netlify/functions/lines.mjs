// Pobiera aktualne dane GTFS ZTP Kraków i zwraca uproszczoną listę linii z przystankami.
import { buildLines } from "../../lib/gtfs.mjs";

const FEEDS = [
  { type: "tram", url: "https://gtfs.ztp.krakow.pl/GTFS_KRK_T.zip" },
  { type: "bus", url: "https://gtfs.ztp.krakow.pl/GTFS_KRK_A.zip" },
];

async function download(url) {
  const res = await fetch(url, { headers: { "User-Agent": "notes-mpk/1.0" } });
  if (!res.ok) throw new Error(`Serwer danych zwrócił ${res.status} dla ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

export default async () => {
  try {
    const buffers = await Promise.all(FEEDS.map((f) => download(f.url)));
    const lines = [];
    FEEDS.forEach((f, i) => lines.push(...buildLines(buffers[i], f.type)));
    return new Response(JSON.stringify({ generatedAt: new Date().toISOString(), lines }), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-cache",
        // CDN Netlify trzyma wynik przez godzinę, żeby kolejne odświeżenia były błyskawiczne
        "Netlify-CDN-Cache-Control": "public, s-maxage=3600, stale-while-revalidate=600",
      },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e.message || e) }), {
      status: 502,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
};

export const config = { path: "/api/lines" };
