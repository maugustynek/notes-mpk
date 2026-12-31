// Magazyn kont na Vercelu: Upstash Redis przez REST (bez dodatkowych bibliotek).
// Udaje interfejs Netlify Blobs, którego używa lib/accounts.mjs:
//   get(key, {type:"json"}), getWithMetadata(key, {type:"json"}) -> { data, etag },
//   setJSON(key, value, { onlyIfNew | onlyIfMatch }) -> { modified, etag }, delete(key), list({ prefix }) -> { blobs: [{ key }] }.
// Adres i klucz bazy dodaje Vercel po podłączeniu Upstash Redis (Storage → Upstash → Connect).

const PREFIX = "nm:"; // wszystkie klucze aplikacji w Redisie zaczynają się od „nm:”

function config() {
  const env = process.env;
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Brak połączenia z bazą Upstash Redis (zmienne KV_REST_API_URL i KV_REST_API_TOKEN). Podłącz bazę w Vercel → Storage.");
  return { url: url.replace(/\/+$/, ""), token };
}

export function redisClient(fetchImpl = fetch) {
  const { url, token } = config();
  const call = async (cmd) => {
    const res = await fetchImpl(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(cmd) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error) throw new Error("Redis: " + (j.error || res.status));
    return j.result;
  };
  return { call };
}

// zapis tylko wtedy, gdy wartość się nie zmieniła od odczytu (odpowiednik ETag)
const CAS = "local v = redis.call('GET', KEYS[1]) if v == ARGV[2] then redis.call('SET', KEYS[1], ARGV[1]) return 1 else return 0 end";
const globEscape = (s) => s.replace(/[*?[\]\\]/g, (c) => "\\" + c);

export function redisStore(client = redisClient()) {
  const { call } = client;
  const parse = (raw) => (raw === null || raw === undefined ? null : JSON.parse(raw));
  return {
    async get(key) { return parse(await call(["GET", PREFIX + key])); },
    async getWithMetadata(key) {
      const raw = await call(["GET", PREFIX + key]);
      return raw === null || raw === undefined ? null : { data: JSON.parse(raw), etag: raw };
    },
    async setJSON(key, value, opt = {}) {
      const raw = JSON.stringify(value);
      if (opt.onlyIfNew) {
        const r = await call(["SET", PREFIX + key, raw, "NX"]);
        return { modified: r === "OK", etag: raw };
      }
      if (opt.onlyIfMatch !== undefined) {
        const r = await call(["EVAL", CAS, "1", PREFIX + key, raw, opt.onlyIfMatch]);
        return { modified: Number(r) === 1, etag: raw };
      }
      await call(["SET", PREFIX + key, raw]);
      return { modified: true, etag: raw };
    },
    async delete(key) { await call(["DEL", PREFIX + key]); },
    async list({ prefix = "" } = {}) {
      const keys = new Set();
      let cursor = "0", guard = 0;
      do {
        const [next, batch] = await call(["SCAN", cursor, "MATCH", PREFIX + globEscape(prefix) + "*", "COUNT", "1000"]);
        for (const k of batch || []) keys.add(k.slice(PREFIX.length));
        cursor = String(next);
      } while (cursor !== "0" && ++guard < 200);
      return { blobs: [...keys].sort().map((key) => ({ key })) };
    },
    // do przenosin: zapis bez warunków
    async setRaw(key, raw) { await call(["SET", PREFIX + key, raw]); },
  };
}
