/* The Counter Desk: optional accounts.
   Email + password sign-in, a session cookie, and one saved copy of the desk per account.
   Storage is a Cloudflare D1 database bound as AUTH_DB. If the binding is missing the API
   answers 503 and the app simply hides the sign-in button, so the site never breaks.

   Tables are created on first use (CREATE TABLE IF NOT EXISTS), so there is no migration step. */

const PBKDF2_ITER   = 100000;                 // Workers caps PBKDF2 at 100,000 iterations
const SESSION_MS    = 30 * 24 * 3600 * 1000;  // a session lasts 30 days, renewed while in use
const MAX_DESK_CHARS = 1500000;               // D1 rows top out near 2 MB; stay well under
const COOKIE        = 'cd_session';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     email TEXT NOT NULL UNIQUE,
     hash TEXT NOT NULL,
     salt TEXT NOT NULL,
     iter INTEGER NOT NULL,
     created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS desks (
     user_id INTEGER PRIMARY KEY,
     data TEXT NOT NULL,
     updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS attempts (
     k TEXT NOT NULL,
     at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS attempts_k ON attempts(k, at)`,
];

let schemaReady = null;
function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = db.batch(SCHEMA.map(s => db.prepare(s))).catch(e => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

/* ---------- small helpers ---------- */
function json(data, status = 200, extra) {
  const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  if (extra) for (const [k, v] of extra) h.append(k, v);
  return new Response(JSON.stringify(data), { status, headers: h });
}
const fail = (status, error, message) => json({ error, message }, status);

const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const b64url = buf => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
}
function sameBytes(a, b) {            // constant-time compare
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
async function sha256hex(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }

function cleanEmail(v) {
  const e = String(v || '').trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) ? e : null;
}
function cookieOf(request, name) {
  const m = (request.headers.get('Cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
function sessionCookie(value, url, maxAgeSec) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` + (url.protocol === 'https:' ? '; Secure' : '');
}

/* ---------- rate limiting: failed attempts per email and per address ---------- */
async function tooMany(db, keys, limit, windowMs) {
  const since = Date.now() - windowMs;
  for (const k of keys) {
    const r = await db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE k = ? AND at > ?').bind(k, since).first();
    if (r && r.n >= limit) return true;
  }
  return false;
}
async function noteAttempt(db, keys) {
  const now = Date.now();
  await db.batch([
    ...keys.map(k => db.prepare('INSERT INTO attempts (k, at) VALUES (?, ?)').bind(k, now)),
    db.prepare('DELETE FROM attempts WHERE at < ?').bind(now - 24 * 3600 * 1000),
  ]);
}

/* ---------- sessions ---------- */
async function startSession(db, userId, url) {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const token = b64url(raw);
  const now = Date.now();
  await db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256hex(token), userId, now + SESSION_MS, now).run();
  return [['Set-Cookie', sessionCookie(token, url, SESSION_MS / 1000)]];
}
async function currentUser(db, request) {
  const token = cookieOf(request, COOKIE);
  if (!token) return null;
  const th = await sha256hex(token);
  const now = Date.now();
  const row = await db.prepare(
    'SELECT u.id AS id, u.email AS email, s.expires_at AS exp FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'
  ).bind(th).first();
  if (!row || row.exp < now) {
    if (row) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(th).run();
    return null;
  }
  if (row.exp - now < SESSION_MS / 2) {   // renew while it is in use
    await db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(now + SESSION_MS, th).run();
  }
  return { id: row.id, email: row.email, token: th };
}

/* ---------- the API ---------- */
export async function handleApi(request, env, url) {
  const db = env.AUTH_DB;
  if (!db) return fail(503, 'not_configured', 'Accounts are not switched on for this site yet.');

  // Cross-site writes are refused outright: the Origin must be this site, and bodies must be JSON.
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return fail(403, 'bad_origin', 'Request refused.');
    if (!(request.headers.get('Content-Type') || '').includes('application/json')) {
      return fail(415, 'bad_type', 'Request refused.');
    }
  }

  try { await ensureSchema(db); }
  catch (e) { return fail(503, 'db_error', 'The accounts database could not be reached.'); }

  const path = url.pathname.replace(/\/+$/, '');
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const m = request.method;

  async function body(limit = 8192) {
    const t = await request.text();
    if (t.length > limit) throw new Error('too_large');
    return t ? JSON.parse(t) : {};
  }

  try {
    /* who am I */
    if (path === '/api/me' && m === 'GET') {
      const u = await currentUser(db, request);
      return json({ user: u ? { email: u.email } : null });
    }

    /* create an account */
    if (path === '/api/signup' && m === 'POST') {
      const b = await body();
      const email = cleanEmail(b.email), pw = String(b.password || '');
      if (!email) return fail(400, 'bad_email', 'That does not look like an email address.');
      if (pw.length < 8) return fail(400, 'weak_password', 'Use at least 8 characters for the password.');
      if (pw.length > 200) return fail(400, 'weak_password', 'That password is too long (200 characters at most).');
      if (await tooMany(db, ['signup:' + ip], 10, 3600 * 1000)) {
        return fail(429, 'slow_down', 'Too many sign-ups from this connection. Try again later.');
      }
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const hash = b64(await pbkdf2(pw, salt, PBKDF2_ITER));
      let id;
      try {
        const r = await db.prepare('INSERT INTO users (email, hash, salt, iter, created_at) VALUES (?, ?, ?, ?, ?)')
          .bind(email, hash, b64(salt), PBKDF2_ITER, Date.now()).run();
        id = r.meta.last_row_id;
      } catch (e) {
        if (/UNIQUE/i.test(String(e && e.message))) return fail(409, 'exists', 'An account with that email already exists. Try signing in.');
        throw e;
      }
      await noteAttempt(db, ['signup:' + ip]);
      return json({ user: { email } }, 201, await startSession(db, id, url));
    }

    /* sign in */
    if (path === '/api/login' && m === 'POST') {
      const b = await body();
      const email = cleanEmail(b.email), pw = String(b.password || '');
      const keys = ['login:' + (email || '?'), 'loginip:' + ip];
      if (await tooMany(db, [keys[0]], 8, 15 * 60 * 1000) || await tooMany(db, [keys[1]], 30, 15 * 60 * 1000)) {
        return fail(429, 'slow_down', 'Too many failed attempts. Wait 15 minutes and try again.');
      }
      const row = email ? await db.prepare('SELECT id, hash, salt, iter FROM users WHERE email = ?').bind(email).first() : null;
      // Hash even when the account does not exist, so timing does not reveal which emails are registered.
      const salt = row ? unb64(row.salt) : new Uint8Array(16);
      const got = new Uint8Array(await pbkdf2(pw.slice(0, 200), salt, row ? row.iter : PBKDF2_ITER));
      if (!row || !sameBytes(got, unb64(row.hash))) {
        await noteAttempt(db, keys);
        return fail(401, 'bad_login', 'Email or password is not right.');
      }
      return json({ user: { email } }, 200, await startSession(db, row.id, url));
    }

    /* sign out */
    if (path === '/api/logout' && m === 'POST') {
      const token = cookieOf(request, COOKIE);
      if (token) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256hex(token)).run();
      return json({ ok: true }, 200, [['Set-Cookie', sessionCookie('', url, 0)]]);
    }

    /* everything below needs a signed-in user */
    const user = await currentUser(db, request);
    if (!user) return fail(401, 'signed_out', 'Please sign in again.');

    /* read the saved desk */
    if (path === '/api/desk' && m === 'GET') {
      const meta = url.searchParams.get('meta') === '1';
      const row = await db.prepare(`SELECT ${meta ? '' : 'data, '}updated_at FROM desks WHERE user_id = ?`).bind(user.id).first();
      if (!row) return json({ data: null, updatedAt: 0 });
      return meta ? json({ updatedAt: row.updated_at }) : json({ data: JSON.parse(row.data), updatedAt: row.updated_at });
    }

    /* save the desk. `base` is the version the browser last saw; if the account has moved on since,
       the answer is 409 and nothing is overwritten (unless the person chose to with force). */
    if (path === '/api/desk' && m === 'PUT') {
      let b;
      try { b = await body(MAX_DESK_CHARS + 2000); }
      catch (e) { return fail(413, 'too_large', 'This desk is too large to sync. Save it to a file instead.'); }
      if (!b.data || typeof b.data !== 'object' || Array.isArray(b.data) || typeof b.data.counters !== 'object') {
        return fail(400, 'bad_desk', 'That is not a desk file.');
      }
      const text = JSON.stringify(b.data);
      if (text.length > MAX_DESK_CHARS) return fail(413, 'too_large', 'This desk is too large to sync. Save it to a file instead.');
      const base = Number(b.base) || 0;
      const cur = await db.prepare('SELECT updated_at FROM desks WHERE user_id = ?').bind(user.id).first();
      const now = Math.max(Date.now(), (cur ? cur.updated_at : 0) + 1);
      if (!cur) {
        const r = await db.prepare('INSERT OR IGNORE INTO desks (user_id, data, updated_at) VALUES (?, ?, ?)').bind(user.id, text, now).run();
        if (r.meta.changes === 1) return json({ updatedAt: now });
      } else {
        const r = b.force
          ? await db.prepare('UPDATE desks SET data = ?, updated_at = ? WHERE user_id = ?').bind(text, now, user.id).run()
          : await db.prepare('UPDATE desks SET data = ?, updated_at = ? WHERE user_id = ? AND updated_at = ?').bind(text, now, user.id, base).run();
        if (r.meta.changes === 1) return json({ updatedAt: now });
      }
      const again = await db.prepare('SELECT updated_at FROM desks WHERE user_id = ?').bind(user.id).first();
      return json({ error: 'conflict', message: 'Your account has a newer copy.', updatedAt: again ? again.updated_at : 0 }, 409);
    }

    /* delete the account and everything saved under it */
    if (path === '/api/account/delete' && m === 'POST') {
      const b = await body();
      const row = await db.prepare('SELECT hash, salt, iter FROM users WHERE id = ?').bind(user.id).first();
      if (await tooMany(db, ['login:' + user.email], 8, 15 * 60 * 1000)) {
        return fail(429, 'slow_down', 'Too many failed attempts. Wait 15 minutes and try again.');
      }
      const got = new Uint8Array(await pbkdf2(String(b.password || '').slice(0, 200), unb64(row.salt), row.iter));
      if (!sameBytes(got, unb64(row.hash))) {
        await noteAttempt(db, ['login:' + user.email]);
        return fail(401, 'bad_login', 'That password is not right.');
      }
      await db.batch([
        db.prepare('DELETE FROM desks WHERE user_id = ?').bind(user.id),
        db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
        db.prepare('DELETE FROM users WHERE id = ?').bind(user.id),
      ]);
      return json({ ok: true }, 200, [['Set-Cookie', sessionCookie('', url, 0)]]);
    }

    return fail(404, 'not_found', 'Not found.');
  } catch (e) {
    if (e && e.message === 'too_large') return fail(413, 'too_large', 'That request is too large.');
    if (e instanceof SyntaxError) return fail(400, 'bad_json', 'That request could not be read.');
    return fail(500, 'server_error', 'Something went wrong on the server. Try again.');
  }
}
