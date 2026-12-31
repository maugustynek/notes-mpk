// Vercel: /api/lines
// Odpowiedź wysyłamy strumieniem: Vercel ogranicza zwykłe odpowiedzi funkcji do 4,5 MB, a strumieniowane nie.
import { handleLines } from "../lib/handler.mjs";

export const maxDuration = 120;

export async function GET(req) {
  const res = await handleLines(req);
  const text = await res.text();
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0; i < text.length; i += 65536) c.enqueue(enc.encode(text.slice(i, i + 65536)));
      c.close();
    },
  });
  return new Response(stream, { status: res.status, headers: res.headers });
}
