// Netlify: /api/u — użytkownicy, konta-notesy, obserwacje i edytorzy.
// Wszystko w Netlify Blobs. Wywołanie: POST /api/u { action, ... }, nagłówek Authorization: Bearer <token>.
import { getStore } from "@netlify/blobs";
import { randomBytes, scrypt as scryptCb, createHash, timingSafeEqual } from "node:crypto";

const MAX_ACCOUNTS = 5;
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const USER_RE = /^[a-zA-Z0-9_.\-ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]{3,20}$/;
const ACC_RE = /^[\p{L}\p{N} _.\-]{3,30}$/u;

// ---------- narzędzia ----------
class ApiError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const fail = (msg, status) => { throw new ApiError(msg, status); };
const scrypt = (pw, salt) => new Promise((ok, no) => scryptCb(pw, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k))));
async function hashSecret(secret) {
  const salt = randomBytes(16);
  return { salt: salt.toString("base64"), hash: (await scrypt(secret, salt)).toString("base64") };
}
async function checkSecret(secret, rec) {
  if (!rec) return false;
  const h = await scrypt(secret, Buffer.from(rec.salt, "base64"));
  const ref = Buffer.from(rec.hash, "base64");
  return ref.length === h.length && timingSafeEqual(ref, h);
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");
function newRecovery() {
  const b = randomBytes(16);
  const c = [...b].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join("");
  return c.match(/.{4}/g).join("-");
}
const normRecovery = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "").match(/.{1,4}/g)?.join("-") || "";
const uidOf = (name) => String(name || "").trim().toLowerCase();
const accKey = (nameLower) => "accname/" + encodeURIComponent(nameLower);
const cleanAccName = (s) => String(s || "").trim().replace(/\s+/g, " ");
const without = (a, x) => (a || []).filter((y) => y !== x);
const withItem = (a, x) => ((a || []).includes(x) ? a : [...(a || []), x]);

// Odczyt-zmiana-zapis z ochroną przed równoczesnymi zmianami (ETag).
async function update(store, key, fn) {
  for (let i = 0; i < 6; i++) {
    const cur = await store.getWithMetadata(key, { type: "json" });
    const before = cur ? cur.data : null;
    const after = await fn(before ? structuredClone(before) : null);
    if (after === undefined) return before;
    if (after === null) { await store.delete(key); return null; }
    const res = cur ? await store.setJSON(key, after, { onlyIfMatch: cur.etag }) : await store.setJSON(key, after, { onlyIfNew: true });
    if (res.modified !== false) return after;
  }
  fail("Serwer jest zajęty, spróbuj ponownie.", 503);
}

// Łączenie zapisów (wygrywa nowsza zmiana każdego przystanku) — tak samo jak w aplikacji.
const obj = (x) => (x && typeof x === "object" && !Array.isArray(x) ? x : {});
const arr = (x) => (Array.isArray(x) ? x : []);
export function mergeData(a, b) {
  a = obj(a); b = obj(b);
  const out = { visits: {}, mod: {}, reversed: {}, revMod: {}, veh: {}, vehMod: {}, archive: { lines: [], stops: [] } };
  // pojazdy: numer taborowy -> { at, line }; ostatnia zmiana wygrywa (vehMod)
  const avh = obj(a.veh), bvh = obj(b.veh), avm = obj(a.vehMod), bvm = obj(b.vehMod);
  for (const n of new Set([...Object.keys(avh), ...Object.keys(bvh), ...Object.keys(avm), ...Object.keys(bvm)])) {
    if (n.length > 20) continue;
    const ta = String(avm[n] || obj(avh[n]).at || ""), tb = String(bvm[n] || obj(bvh[n]).at || "");
    const win = ta >= tb ? avh : bvh;
    if (win[n]) { const v = obj(win[n]); out.veh[n] = { at: String(v.at || ""), ...(v.line ? { line: String(v.line).slice(0, 20) } : {}) }; }
    const t = ta > tb ? ta : tb;
    if (t) out.vehMod[n] = t;
  }
  const av = obj(a.visits), bv = obj(b.visits), am = obj(a.mod), bm = obj(b.mod);
  for (const l of new Set([...Object.keys(av), ...Object.keys(bv), ...Object.keys(am), ...Object.keys(bm)])) {
    const avl = obj(av[l]), bvl = obj(bv[l]), aml = obj(am[l]), bml = obj(bm[l]);
    for (const s of new Set([...Object.keys(avl), ...Object.keys(bvl), ...Object.keys(aml), ...Object.keys(bml)])) {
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
    if (ta >= tb ? ar[l] : br[l]) out.reversed[l] = true;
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
// Wersja dla obserwujących: bez dat i godzin.
function stripDates(d) {
  d = obj(d);
  const visits = {};
  for (const [l, m] of Object.entries(obj(d.visits))) { visits[l] = {}; for (const s of Object.keys(obj(m))) visits[l][s] = true; }
  const archive = {
    lines: arr(obj(d.archive).lines).map((x) => ({ ...x, archivedAt: null, visits: Object.fromEntries(Object.keys(obj(x.visits)).map((k) => [k, true])) })),
    stops: arr(obj(d.archive).stops).map((x) => ({ ...x, archivedAt: null, visitedAt: x.visitedAt ? true : null })),
  };
  const veh = {};
  for (const [n, v] of Object.entries(obj(d.veh))) veh[n] = { at: true, ...(obj(v).line ? { line: obj(v).line } : {}) };
  return { visits, reversed: obj(d.reversed), veh, archive };
}

// ---------- logika ----------
export function createApi(store) {
  const getUser = (uid) => store.get("user/" + uid, { type: "json" });
  const getAcc = (id) => store.get("acc/" + id, { type: "json" });
  const updUser = (uid, fn) => update(store, "user/" + uid, (u) => (u ? fn(u) : undefined));
  const updAcc = (id, fn) => update(store, "acc/" + id, (a) => (a ? fn(a) : undefined));

  async function session(req) {
    const m = (req.headers.get("authorization") || "").match(/^Bearer (.+)$/);
    if (!m) fail("Zaloguj się ponownie.", 401);
    const s = await store.get("session/" + sha(m[1]), { type: "json" });
    if (!s) fail("Sesja wygasła. Zaloguj się ponownie.", 401);
    const u = await getUser(s.uid);
    if (!u) fail("Nie ma takiego użytkownika.", 401);
    return { uid: s.uid, user: u, tokenHash: sha(m[1]) };
  }
  async function startSession(uid) {
    const token = newToken();
    await store.setJSON("session/" + sha(token), { uid, createdAt: new Date().toISOString() });
    return token;
  }
  async function checkLock(uid) {
    const f = await store.get("fail/" + uid, { type: "json" });
    if (f && f.until && Date.parse(f.until) > Date.now()) fail("Za dużo nieudanych prób. Spróbuj za kilka minut.", 429);
  }
  async function noteFail(uid) {
    await update(store, "fail/" + uid, (f) => {
      f = f || { count: 0 };
      f.count++;
      if (f.count >= 8) { f.until = new Date(Date.now() + 10 * 60 * 1000).toISOString(); f.count = 0; }
      return f;
    });
  }
  const role = (acc, uid) => (acc.owner === uid ? "owner" : (acc.editors || []).includes(uid) ? "editor" : (acc.followers || []).includes(uid) ? "follower" : null);
  const brief = (a) => ({ id: a.id, name: a.name, ownerName: a.ownerName });

  async function createAccountFor(uid, user, rawName, data) {
    const name = cleanAccName(rawName);
    if (!ACC_RE.test(name)) fail("Nazwa konta: 3–30 znaków, litery, cyfry, spacje, _ . -");
    if ((user.accounts || []).length >= MAX_ACCOUNTS) fail(`Możesz mieć najwyżej ${MAX_ACCOUNTS} kont.`);
    const id = randomBytes(9).toString("base64url");
    const claim = await store.setJSON(accKey(name.toLowerCase()), { id, name, ownerName: user.username }, { onlyIfNew: true });
    if (claim.modified === false) fail("Konto o tej nazwie już istnieje. Wybierz inną nazwę.", 409);
    const acc = { id, name, owner: uid, ownerName: user.username, names: { [uid]: user.username }, followers: [], editors: [], requests: [], invites: [], createdAt: new Date().toISOString() };
    await store.setJSON("acc/" + id, acc);
    await store.setJSON("data/" + id, { ...mergeData(null, data), updatedAt: new Date().toISOString() });
    const after = await updUser(uid, (u) => {
      if ((u.accounts || []).length >= MAX_ACCOUNTS) return undefined;
      u.accounts = withItem(u.accounts, id);
      return u;
    });
    if (!(after.accounts || []).includes(id)) {
      await store.delete(accKey(name.toLowerCase())); await store.delete("acc/" + id); await store.delete("data/" + id);
      fail(`Możesz mieć najwyżej ${MAX_ACCOUNTS} kont.`);
    }
    return acc;
  }

  async function me(uid) {
    const u = await getUser(uid);
    const load = async (ids) => (await Promise.all((ids || []).map(getAcc))).filter(Boolean);
    const [own, editing, following, invites, requested] = await Promise.all([load(u.accounts), load(u.editing), load(u.following), load(u.invites), load(u.requested)]);
    const people = (a, list) => (list || []).map((x) => ({ uid: x, name: (a.names || {})[x] || x }));
    return {
      user: { username: u.username },
      accounts: own.map((a) => ({ ...brief(a), role: "owner", followers: people(a, a.followers), editors: people(a, a.editors), requests: people(a, a.requests), invites: people(a, a.invites) })),
      editing: editing.filter((a) => (a.editors || []).includes(uid)).map((a) => ({ ...brief(a), role: "editor" })),
      following: following.filter((a) => (a.followers || []).includes(uid)).map((a) => ({ ...brief(a), role: (a.editors || []).includes(uid) ? "editor" : "follower" })),
      invites: invites.filter((a) => (a.invites || []).includes(uid)).map(brief),
      requested: requested.filter((a) => (a.requests || []).includes(uid)).map(brief),
    };
  }

  const actions = {
    // --- konto użytkownika ---
    async register(b) {
      const username = String(b.username || "").trim();
      if (!USER_RE.test(username)) fail("Nazwa użytkownika: 3–20 znaków, litery, cyfry, _ . -");
      if (String(b.password || "").length < 6) fail("Hasło musi mieć co najmniej 6 znaków.");
      const uid = uidOf(username);
      const recovery = newRecovery();
      const user = { username, uid, pass: await hashSecret(String(b.password)), recovery: await hashSecret(recovery), accounts: [], following: [], editing: [], invites: [], requested: [], createdAt: new Date().toISOString() };
      const res = await store.setJSON("user/" + uid, user, { onlyIfNew: true });
      if (res.modified === false) fail("Ta nazwa użytkownika jest zajęta.", 409);
      let account = null, accountError = null;
      try { account = await createAccountFor(uid, user, b.accountName || username, b.data); }
      catch (e) { accountError = e.message; }
      return { token: await startSession(uid), recoveryCode: recovery, accountId: account && account.id, accountError };
    },
    async login(b) {
      const uid = uidOf(b.username);
      await checkLock(uid);
      const u = await getUser(uid);
      if (!u || !(await checkSecret(String(b.password || ""), u.pass))) { if (u) await noteFail(uid); fail("Nieprawidłowa nazwa użytkownika lub hasło.", 401); }
      await store.delete("fail/" + uid);
      return { token: await startSession(uid) };
    },
    async reset(b) {
      const uid = uidOf(b.username);
      await checkLock(uid);
      const u = await getUser(uid);
      if (!u || !(await checkSecret(normRecovery(b.recoveryCode), u.recovery))) { if (u) await noteFail(uid); fail("Nieprawidłowa nazwa użytkownika lub kod reaktywacyjny.", 401); }
      if (String(b.newPassword || "").length < 6) fail("Hasło musi mieć co najmniej 6 znaków.");
      const recovery = newRecovery();
      const pass = await hashSecret(String(b.newPassword)), rec = await hashSecret(recovery);
      await updUser(uid, (x) => { x.pass = pass; x.recovery = rec; return x; });
      await store.delete("fail/" + uid);
      return { token: await startSession(uid), recoveryCode: recovery };
    },
    async logout(b, s) { await store.delete("session/" + s.tokenHash); return { ok: true }; },
    async changePassword(b, s) {
      if (!(await checkSecret(String(b.oldPassword || ""), s.user.pass))) fail("Obecne hasło jest nieprawidłowe.", 401);
      if (String(b.newPassword || "").length < 6) fail("Hasło musi mieć co najmniej 6 znaków.");
      const pass = await hashSecret(String(b.newPassword));
      await updUser(s.uid, (x) => { x.pass = pass; return x; });
      return { ok: true };
    },
    async newRecoveryCode(b, s) {
      if (!(await checkSecret(String(b.password || ""), s.user.pass))) fail("Hasło jest nieprawidłowe.", 401);
      const recovery = newRecovery(), rec = await hashSecret(recovery);
      await updUser(s.uid, (x) => { x.recovery = rec; return x; });
      return { recoveryCode: recovery };
    },
    async me(b, s) { return me(s.uid); },

    // --- konta-notesy ---
    async createAccount(b, s) { const a = await createAccountFor(s.uid, s.user, b.name, b.data); return { id: a.id, me: await me(s.uid) }; },
    async deleteAccount(b, s) {
      const a = await getAcc(b.id);
      if (!a || a.owner !== s.uid) fail("Tylko właściciel może usunąć konto.", 403);
      const ids = new Set([...(a.followers || []), ...(a.editors || []), ...(a.requests || []), ...(a.invites || [])]);
      await Promise.all([...ids].map((x) => updUser(x, (u) => { for (const k of ["following", "editing", "invites", "requested"]) u[k] = without(u[k], a.id); return u; })));
      await updUser(s.uid, (u) => { u.accounts = without(u.accounts, a.id); return u; });
      await Promise.all([store.delete("acc/" + a.id), store.delete("data/" + a.id), store.delete(accKey(a.name.toLowerCase()))]);
      return { me: await me(s.uid) };
    },
    async search(b, s) {
      const q = cleanAccName(b.q).toLowerCase();
      if (q.length < 1) return { results: [] };
      const { blobs } = await store.list({ prefix: accKey(q) });
      const found = await Promise.all(blobs.slice(0, 20).map((x) => store.get(x.key, { type: "json" })));
      const u = s.user;
      return {
        results: found.filter(Boolean).map((r) => ({
          ...r,
          status: (u.accounts || []).includes(r.id) ? "mine" : (u.following || []).includes(r.id) ? "following" : (u.requested || []).includes(r.id) ? "requested" : "none",
        })),
      };
    },

    // wyszukiwanie znajomych po nazwie użytkownika (początek nazwy); zwraca ich konta do obserwowania
    async searchUsers(b, s) {
      const q = uidOf(b.q);
      if (!q) return { results: [] };
      const { blobs } = await store.list({ prefix: "user/" + q });
      const keys = blobs.map((x) => x.key).sort((x, y) => (x === "user/" + q ? -1 : y === "user/" + q ? 1 : x.localeCompare(y))).slice(0, 10);
      const users = (await Promise.all(keys.map((k) => store.get(k, { type: "json" })))).filter(Boolean);
      const u = s.user;
      const results = await Promise.all(users.map(async (x) => {
        const accs = (await Promise.all((x.accounts || []).map(getAcc))).filter(Boolean);
        return {
          username: x.username,
          me: x.uid === s.uid,
          accounts: accs.map((a) => ({
            id: a.id, name: a.name, ownerName: a.ownerName,
            status: x.uid === s.uid ? "mine" : (u.following || []).includes(a.id) ? "following" : (u.requested || []).includes(a.id) ? "requested" : "none",
          })),
        };
      }));
      return { results };
    },

    // --- obserwowanie ---
    async requestFollow(b, s) {
      const a = await getAcc(b.id);
      if (!a) fail("Nie ma takiego konta.", 404);
      if (role(a, s.uid)) fail("Już masz dostęp do tego konta.");
      await updAcc(a.id, (x) => { x.requests = withItem(x.requests, s.uid); x.names = { ...(x.names || {}), [s.uid]: s.user.username }; return x; });
      await updUser(s.uid, (u) => { u.requested = withItem(u.requested, a.id); return u; });
      return { me: await me(s.uid) };
    },
    async cancelRequest(b, s) {
      await updAcc(b.id, (x) => { x.requests = without(x.requests, s.uid); return x; });
      await updUser(s.uid, (u) => { u.requested = without(u.requested, b.id); return u; });
      return { me: await me(s.uid) };
    },
    async unfollow(b, s) {
      await updAcc(b.id, (x) => { for (const k of ["followers", "editors", "invites"]) x[k] = without(x[k], s.uid); return x; });
      await updUser(s.uid, (u) => { for (const k of ["following", "editing", "invites"]) u[k] = without(u[k], b.id); return u; });
      return { me: await me(s.uid) };
    },
    async approve(b, s) {
      const who = uidOf(b.uid);
      let ok = false;
      await updAcc(b.id, (x) => {
        if (x.owner !== s.uid) fail("Tylko właściciel może akceptować prośby.", 403);
        if (!(x.requests || []).includes(who)) return undefined;
        ok = true;
        x.requests = without(x.requests, who); x.followers = withItem(x.followers, who); return x;
      });
      if (ok) await updUser(who, (u) => { u.requested = without(u.requested, b.id); u.following = withItem(u.following, b.id); return u; });
      return { me: await me(s.uid) };
    },
    async reject(b, s) {
      const who = uidOf(b.uid);
      await updAcc(b.id, (x) => { if (x.owner !== s.uid) fail("Brak uprawnień.", 403); x.requests = without(x.requests, who); return x; });
      await updUser(who, (u) => { u.requested = without(u.requested, b.id); return u; });
      return { me: await me(s.uid) };
    },
    async removeFollower(b, s) {
      const who = uidOf(b.uid);
      await updAcc(b.id, (x) => { if (x.owner !== s.uid) fail("Brak uprawnień.", 403); for (const k of ["followers", "editors", "invites"]) x[k] = without(x[k], who); return x; });
      await updUser(who, (u) => { for (const k of ["following", "editing", "invites"]) u[k] = without(u[k], b.id); return u; });
      return { me: await me(s.uid) };
    },

    // --- edytorzy ---
    async invite(b, s) {
      const who = uidOf(b.uid);
      await updAcc(b.id, (x) => {
        if (x.owner !== s.uid) fail("Tylko właściciel może zapraszać do edycji.", 403);
        if (!(x.followers || []).includes(who)) fail("Do edycji można zaprosić tylko osobę, która obserwuje to konto.");
        if ((x.editors || []).includes(who)) return undefined;
        x.invites = withItem(x.invites, who); return x;
      });
      await updUser(who, (u) => { u.invites = withItem(u.invites, b.id); return u; });
      return { me: await me(s.uid) };
    },
    async uninvite(b, s) {
      const who = uidOf(b.uid);
      await updAcc(b.id, (x) => { if (x.owner !== s.uid) fail("Brak uprawnień.", 403); x.invites = without(x.invites, who); return x; });
      await updUser(who, (u) => { u.invites = without(u.invites, b.id); return u; });
      return { me: await me(s.uid) };
    },
    async acceptInvite(b, s) {
      let ok = false;
      await updAcc(b.id, (x) => {
        if (!(x.invites || []).includes(s.uid) || !(x.followers || []).includes(s.uid)) return undefined;
        ok = true; x.invites = without(x.invites, s.uid); x.editors = withItem(x.editors, s.uid); return x;
      });
      await updUser(s.uid, (u) => { u.invites = without(u.invites, b.id); if (ok) u.editing = withItem(u.editing, b.id); return u; });
      return { me: await me(s.uid) };
    },
    async declineInvite(b, s) {
      await updAcc(b.id, (x) => { x.invites = without(x.invites, s.uid); return x; });
      await updUser(s.uid, (u) => { u.invites = without(u.invites, b.id); return u; });
      return { me: await me(s.uid) };
    },
    async removeEditor(b, s) {
      const who = uidOf(b.uid);
      await updAcc(b.id, (x) => {
        if (x.owner !== s.uid && who !== s.uid) fail("Brak uprawnień.", 403);
        x.editors = without(x.editors, who); return x;
      });
      await updUser(who, (u) => { u.editing = without(u.editing, b.id); return u; });
      return { me: await me(s.uid) };
    },

    // --- dane konta ---
    async getData(b, s) {
      const a = await getAcc(b.id);
      if (!a) fail("Nie ma takiego konta.", 404);
      const r = role(a, s.uid);
      if (!r) fail("Nie masz dostępu do tego konta.", 403);
      const d = await store.get("data/" + a.id, { type: "json" });
      return { role: r, account: brief(a), data: r === "follower" ? stripDates(d) : d };
    },
    async sync(b, s) {
      const a = await getAcc(b.id);
      if (!a) fail("Nie ma takiego konta.", 404);
      const r = role(a, s.uid);
      if (r !== "owner" && r !== "editor") fail("Możesz tylko oglądać to konto.", 403);
      const merged = await update(store, "data/" + a.id, (cur) => ({ ...mergeData(cur, b.data), updatedAt: new Date().toISOString() }));
      return { role: r, data: merged };
    },
  };
  const PUBLIC = new Set(["register", "login", "reset"]);

  return async function handle(req) {
    try {
      if (req.method !== "POST") fail("Nieobsługiwana metoda.", 405);
      const text = await req.text();
      if (text.length > 3 * 1024 * 1024) fail("Za dużo danych.", 413);
      const body = obj(JSON.parse(text || "{}"));
      const fn = actions[body.action];
      if (!fn) fail("Nieznana operacja.", 404);
      const s = PUBLIC.has(body.action) ? null : await session(req);
      const out = await fn(body, s);
      return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 500;
      const msg = e instanceof ApiError ? e.message : "Błąd serwera: " + String(e.message || e);
      return new Response(JSON.stringify({ error: msg }), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    }
  };
}

// Połączenie z magazynem tworzymy przy każdym wywołaniu: Netlify wydaje do niego przepustkę
// ważną tylko w ramach jednego wywołania funkcji (inaczej pojawia się błąd "Token expired").
export default async (req) => createApi(getStore({ name: "notes-mpk-users", consistency: "strong" }))(req);

export const config = { path: "/api/u" };
