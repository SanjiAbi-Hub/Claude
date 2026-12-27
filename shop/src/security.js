import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

export const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const token = () => crypto.randomBytes(32).toString('base64url');
export const safeEqual = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(String(a))), Buffer.from(sha(String(b))));

export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return salt.toString('base64') + '.' + (await scrypt(pw.normalize('NFKC'), salt, 32, SCRYPT)).toString('base64');
}
const DUMMY = await hashPassword(token());
// Rechnet auch bei unbekannter E-Mail, damit die Antwortzeit nichts verrät.
export async function checkPassword(pw, stored) {
  const [salt, hash] = (stored || DUMMY).split('.').map((s) => Buffer.from(s, 'base64'));
  const ok = crypto.timingSafeEqual(await scrypt(pw.normalize('NFKC'), salt, 32, SCRYPT), hash);
  return ok && Boolean(stored);
}

const derive = (secret) => Buffer.from(crypto.hkdfSync('sha256', secret, '', 'totp', 32));
export function encrypt(text, secret) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', derive(secret), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}
export function decrypt(blob, secret) {
  const b = Buffer.from(blob, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', derive(secret), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

// --- Einmalcodes (TOTP, RFC 6238) ---
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function newTotpSecret() {
  return Array.from(crypto.randomBytes(32), (b) => B32[b & 31]).join('');
}
export function totpCode(secret, step) {
  let bits = '';
  for (const ch of secret) bits += B32.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((x) => parseInt(x, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}
// Jeder Code gilt nur einmal: last_step wird mitgeschrieben.
export function useTotp(db, admin, code, secret) {
  const now = Math.floor(Date.now() / 30000);
  const plain = decrypt(admin.totp, secret);
  for (const step of [now - 1, now, now + 1]) {
    if (safeEqual(totpCode(plain, step), String(code).replace(/\s/g, ''))) {
      return db.run('UPDATE admins SET last_step=? WHERE id=? AND last_step<?', step, admin.id, step).changes === 1;
    }
  }
  return false;
}

// --- Sitzungen: in der Datenbank liegt nur der Hash des Cookies ---
const H = 3600_000;
const LIFE = { user: { idle: 14 * 24 * H, max: 60 * 24 * H }, admin: { idle: H / 2, max: 8 * H } };
export const cookieName = (cfg, kind) => (cfg.secure ? '__Host-' : '') + (kind === 'admin' ? 'ezy_admin' : 'ezy');

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
export function startSession(ctx, res, kind, owner) {
  const t = token();
  const now = Date.now();
  ctx.db.run('INSERT INTO sessions VALUES (?,?,?,?,?,?)', sha(t), kind, owner, token(), now, now);
  res.cookie(cookieName(ctx.cfg, kind), t, {
    httpOnly: true, secure: ctx.cfg.secure, path: '/', sameSite: kind === 'admin' ? 'strict' : 'lax',
    maxAge: kind === 'user' ? LIFE.user.idle : undefined,
  });
}
export function readSession(ctx, req, kind) {
  const t = parseCookies(req)[cookieName(ctx.cfg, kind)];
  if (!t) return null;
  const s = ctx.db.get('SELECT * FROM sessions WHERE hash=? AND kind=?', sha(t), kind);
  if (!s) return null;
  const now = Date.now();
  if (now - s.seen > LIFE[kind].idle || now - s.created > LIFE[kind].max) {
    ctx.db.run('DELETE FROM sessions WHERE hash=?', s.hash);
    return null;
  }
  if (now - s.seen > 60_000) ctx.db.run('UPDATE sessions SET seen=? WHERE hash=?', now, s.hash);
  return s;
}
export function endSession(ctx, req, res, kind) {
  const name = cookieName(ctx.cfg, kind);
  ctx.db.run('DELETE FROM sessions WHERE hash=?', sha(parseCookies(req)[name] || ''));
  res.clearCookie(name, { httpOnly: true, secure: ctx.cfg.secure, path: '/' });
}
export function cleanSessions(db) {
  const now = Date.now();
  for (const k of ['user', 'admin']) db.run('DELETE FROM sessions WHERE kind=? AND (seen<? OR created<?)', k, now - LIFE[k].idle, now - LIFE[k].max);
  db.run('DELETE FROM tokens WHERE expires<?', now);
}

// --- Bremse gegen Durchprobieren ---
export function createLimiter() {
  const hits = new Map();
  setInterval(() => { for (const [k, v] of hits) if (v.until < Date.now()) hits.delete(k); }, 60_000).unref();
  return {
    ok(key, max, minutes) {
      const now = Date.now();
      let h = hits.get(key);
      if (!h || h.until < now) hits.set(key, (h = { n: 0, until: now + minutes * 60_000 }));
      return ++h.n <= max;
    },
    reset: (key) => hits.delete(key),
  };
}

export function headers(ctx) {
  const csp = [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "font-src 'self'",
    "connect-src 'self'", "form-action 'self' https://checkout.stripe.com", "base-uri 'none'", "frame-ancestors 'none'",
  ].join('; ');
  return (req, res, next) => {
    res.set({
      'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    });
    if (ctx.cfg.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  };
}

// Formulare werden nur angenommen, wenn sie von der eigenen Seite kommen.
export function sameOrigin(ctx) {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.headers.origin;
    const ok = origin ? origin === ctx.cfg.baseUrl : req.headers['sec-fetch-site'] === 'same-origin';
    if (ok) return next();
    const e = new Error('Die Anfrage kam nicht von dieser Seite.');
    e.status = 403;
    next(e);
  };
}
