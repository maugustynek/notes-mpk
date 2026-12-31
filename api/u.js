// Vercel: /api/u — konta użytkowników w Upstash Redis (logika w lib/accounts.mjs).
import { createApi } from "../lib/accounts.mjs";
import { redisStore } from "../lib/redis-store.mjs";

export const maxDuration = 30;

const handle = (req) => {
  let store;
  try { store = redisStore(); }
  catch (e) { return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 503, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } }); }
  return createApi(store)(req);
};

export function POST(req) { return handle(req); }
export function GET(req) { return handle(req); }
