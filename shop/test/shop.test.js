import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Stripe from 'stripe';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { openDb, seed } from '../src/db.js';
import { createApp } from '../src/app.js';
import { hashPassword, encrypt, totpCode, newTotpSecret, createLimiter } from '../src/security.js';
import { saveSettings } from '../src/settings.js';
import { sweep } from '../src/orders.js';
import { validIban } from '../src/routes-admin.js';

const WH = 'whsec_test';
async function boot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ezy-'));
  const cfg = loadConfig({ DATA_DIR: dir });
  cfg.stripeWebhookSecret = WH;
  const db = openDb(path.join(dir, 'shop.db'));
  seed(db);
  const mails = [];
  const sessions = new Map();
  const real = new Stripe('sk_test_x');
  const refunds = [];
  const stripe = {
    webhooks: real.webhooks,
    refunds: { create: async (a) => { refunds.push(a); return {}; } },
    checkout: { sessions: {
      create: async (a) => { const s = { id: `cs_${sessions.size}`, url: 'https://checkout.stripe.com/x', status: 'open', payment_status: 'unpaid', currency: 'eur', amount_total: a.line_items.reduce((n, l) => n + l.quantity * l.price_data.unit_amount, 0), args: a }; sessions.set(s.id, s); return s; },
      retrieve: async (id) => sessions.get(id),
      expire: async (id) => Object.assign(sessions.get(id), { status: 'expired' }),
    } },
  };
  const ctx = { cfg, db, stripe, limiter: createLimiter(), mail: (to, subject, text) => mails.push({ to, subject, text }) };
  const server = createApp(ctx).listen(0);
  await new Promise((r) => server.once('listening', r));
  cfg.baseUrl = `http://localhost:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const client = () => {
    const jar = {};
    return async (url, body, headers = {}) => {
      const form = body instanceof FormData ? body : body && new URLSearchParams(body);
      const res = await fetch(cfg.baseUrl + url, { method: body ? 'POST' : 'GET', body: form, redirect: 'manual', headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...(body && { origin: cfg.baseUrl }), ...headers } });
      for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split(/=(.*)/s); jar[k] = v; }
      return { status: res.status, to: res.headers.get('location'), text: await res.text(), headers: res.headers };
    };
  };
  const open = (extra = {}) => saveSettings(db, { shop_open: '1', company: 'EZY', owner: 'Test', street: 'Weg 1', city: '10115 Berlin', email: 'shop@example.com', bank_owner: 'Test', bank_iban: 'DE89 3704 0044 0532 0130 00', ...extra });
  const customer = async (email) => {
    const c = client();
    await c('/registrieren', { name: 'Kim Test', email, password: 'langes-passwort' });
    await c(mails.findLast((m) => m.to === email).text.match(/\/bestaetigen\?t=\S+/)[0]);
    assert.equal((await c('/anmelden', { email, password: 'langes-passwort' })).status, 303);
    return c;
  };
  const adminClient = async () => {
    const secret = newTotpSecret();
    db.run('INSERT INTO admins (email,pass,totp,created) VALUES (?,?,?,?)', 'a@example.com', await hashPassword('admin-passwort-lang'), encrypt(secret, cfg.secret), 1);
    const c = client();
    const code = () => totpCode(secret, Math.floor(Date.now() / 30000));
    return { c, code, secret, login: (o) => c('/admin/anmelden', { email: 'a@example.com', password: 'admin-passwort-lang', code: code(), ...o }) };
  };
  const hook = (type, object) => {
    const payload = JSON.stringify({ id: 'evt', object: 'event', type, data: { object } });
    return fetch(`${cfg.baseUrl}/stripe/webhook`, { method: 'POST', body: payload, headers: { 'content-type': 'application/json', 'stripe-signature': real.webhooks.generateTestHeaderString({ payload, secret: WH }) } });
  };
  const stock = (id) => db.get('SELECT stock FROM variants WHERE id=?', id).stock;
  return { ctx, db, mails, sessions, refunds, client, customer, open, adminClient, hook, stock };
}
const addr = { name: 'Kim Test', street: 'Weg 1', zip: '10115', city: 'Berlin' };
const buy = async (c, method, total = 3989, variant = 1) => { await c('/warenkorb', { variant: String(variant) }); return c('/kasse', { ...addr, method, total: String(total) }); };

test('Seiten laden, Sicherheitskopf ist da', async (t) => {
  const s = await boot(t); const c = s.client();
  for (const u of ['/', '/produkt/t-shirt', '/produkt/shorts', '/warenkorb', '/agb', '/datenschutz', '/widerruf', '/impressum', '/versand', '/widerrufen', '/anmelden', '/registrieren', '/passwort']) {
    const r = await c(u);
    assert.equal(r.status, 200, u);
    assert.ok(!/undefined|\[object|NaN/.test(r.text), u);
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  }
  assert.equal((await c('/gibtsnicht')).status, 404);
  assert.equal((await c('/kasse')).to, '/anmelden?weiter=kasse');
});

test('Geschlossener Shop und Drop in der Zukunft verkaufen nichts', async (t) => {
  const s = await boot(t); const c = await s.customer('a@x.de');
  assert.equal((await c('/warenkorb', { variant: '1' })).status, 409);
  s.open({ drop_at: '2099-01-01T18:00' });
  assert.equal((await c('/warenkorb', { variant: '1' })).status, 409);
  assert.equal((await c('/kasse', { ...addr, method: 'bank', total: '3989' }, { cookie: undefined }).catch(() => ({ status: 0 }))).status !== 200, true);
  assert.equal(s.stock(1), 10);
});

test('Überweisung: Bestellung, Limit, Frist, Storno gibt Bestand frei', async (t) => {
  const s = await boot(t); s.open(); const c = await s.customer('b@x.de');
  const r = await buy(c, 'bank');
  assert.match(r.to, /^\/bestellung\/EZY-/);
  assert.equal(s.stock(1), 9);
  const m = s.mails.find((x) => /Bestellbestätigung/.test(x.subject));
  assert.match(m.text, /DE89[\s\S]*39,89[\s\S]*Widerrufsrecht/);
  assert.match((await c(r.to)).text, /DE89/);
  await buy(c, 'bank');
  assert.equal((await buy(c, 'bank')).status, 409, 'Höchstmenge 2');
  s.db.run('UPDATE orders SET expires=1');
  await sweep(s.ctx);
  assert.equal(s.stock(1), 10);
  assert.equal((await (await s.customer('fremd@x.de'))(r.to)).status, 404, 'fremde Bestellung bleibt unsichtbar');
});

test('Das letzte Teil wird nur einmal verkauft', async (t) => {
  const s = await boot(t); s.open(); s.db.run('UPDATE variants SET stock=1 WHERE id=1');
  const cs = await Promise.all([1, 2, 3, 4].map((i) => s.customer(`r${i}@x.de`)));
  const rs = await Promise.all(cs.map((c) => buy(c, 'bank')));
  assert.equal(rs.filter((r) => r.status === 303).length, 1);
  assert.equal(s.stock(1), 0);
});

test('Manipulierter Preis wird abgelehnt', async (t) => {
  const s = await boot(t); s.open(); const c = await s.customer('p@x.de');
  assert.equal((await buy(c, 'bank', 1)).status, 409);
  assert.equal(s.stock(1), 10);
});

test('Stripe: bezahlt nur mit echter Unterschrift und richtigem Betrag', async (t) => {
  const s = await boot(t); s.open(); const c = await s.customer('s@x.de');
  assert.equal((await buy(c, 'klarna')).to, 'https://checkout.stripe.com/x');
  const cs = s.sessions.get('cs_0');
  assert.deepEqual(cs.args.payment_method_types, ['klarna']);
  assert.equal(cs.amount_total, 3989);
  const st = () => s.db.get('SELECT * FROM orders ORDER BY id DESC').status;
  const fake = await fetch(`${s.ctx.cfg.baseUrl}/stripe/webhook`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=x' } });
  assert.equal(fake.status, 400);
  await s.hook('checkout.session.completed', { ...cs, payment_status: 'paid', amount_total: 1 });
  assert.equal(st(), 'pending');
  const ok = { ...cs, payment_status: 'paid', payment_intent: 'pi_1' };
  await s.hook('checkout.session.completed', ok); await s.hook('checkout.session.completed', ok);
  assert.equal(st(), 'paid');
  assert.equal(s.mails.filter((m) => /Bestellbestätigung/.test(m.subject)).length, 1);
  assert.match(s.db.get('SELECT invoice_no n FROM orders').n, /^\d{4}-0001$/);
  assert.match((await c(`/bestellung/${s.db.get('SELECT number n FROM orders').n}/rechnung`)).text, /Rechnung \d{4}-0001/);
});

test('Stripe: Abbruch gibt Ware frei und füllt den Warenkorb wieder', async (t) => {
  const s = await boot(t); s.open(); const c = await s.customer('ab@x.de');
  await buy(c, 'paypal'); assert.equal(s.stock(1), 9);
  await c(`/kasse/abgebrochen/${s.db.get('SELECT number n FROM orders').n}`);
  assert.equal(s.stock(1), 10);
  assert.match((await c('/warenkorb')).text, /T-Shirt/);
});

test('Fremde Formulare werden abgelehnt', async (t) => {
  const s = await boot(t); const c = s.client();
  assert.equal((await c('/anmelden', { email: 'a', password: 'b' }, { origin: 'https://boese.example' })).status, 403);
});

test('Admin: nur mit Passwort und Code, Code gilt einmal, Bremse greift', async (t) => {
  const s = await boot(t); const a = await s.adminClient();
  assert.equal((await a.c('/admin')).to, '/admin/anmelden');
  assert.equal((await a.c('/admin/produkte/1', { name: 'x' })).to, '/admin/anmelden');
  assert.equal((await a.login({ code: '000000' })).status, 401);
  assert.equal((await a.login()).to, '/admin');
  assert.equal((await a.c('/admin')).status, 200);
  assert.equal((await a.login()).status, 401, 'gleicher Code zweimal');
  for (let i = 0; i < 5; i++) await a.login({ password: 'falsch' });
  assert.equal((await a.login()).status, 429);
  const kunde = await s.customer('k@x.de');
  assert.equal((await kunde('/admin')).to, '/admin/anmelden');
});

test('Admin: Produkt, Bild, Bestand, Einstellungen', async (t) => {
  const s = await boot(t); const a = await s.adminClient(); await a.login();
  const page = await a.c('/admin/produkte/1');
  const csrf = page.text.match(/name="csrf" value="([^"]+)"/)[1];
  assert.equal((await a.c('/admin/produkte/1', { name: 'x', price: '10' })).status, 403, 'ohne Token');
  // Während der Admin tippt, wird eins verkauft: 10 -> 9, Admin erhöht 10 auf 15 -> 14
  s.db.run('UPDATE variants SET stock=9 WHERE id=1');
  const b = new URLSearchParams({ csrf, name: 'Shirt <b>', price: '29,90', max: '3', kind: 'shirt', active: '1', position: '0' });
  for (const [id, size, was, stock] of [[1, 'S', 10, 15], [2, 'M', 10, 10], [3, '', 10, 10], [4, 'XL', 10, 10], ['', 'XXL', 0, 5]]) { b.append('vid', id); b.append('size', size); b.append('was', was); b.append('stock', stock); }
  assert.equal((await a.c('/admin/produkte/1', b)).status, 303);
  assert.equal(s.stock(1), 14);
  assert.deepEqual(s.db.all('SELECT size FROM variants WHERE product_id=1 ORDER BY position').map((v) => v.size), ['S', 'M', 'XL', 'XXL']);
  const shop = await a.c('/produkt/t-shirt');
  assert.match(shop.text, /Shirt &lt;b&gt;/); assert.match(shop.text, /29,90/);

  const up = async (buf, name) => { const f = new FormData(); f.append('csrf', csrf); f.append('images', new Blob([buf]), name); return a.c('/admin/produkte/1/bilder', f); };
  assert.equal((await up(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'), 'x.jpg')).status, 400);
  assert.equal((await up(await sharp({ create: { width: 900, height: 1100, channels: 3, background: '#123' } }).jpeg().toBuffer(), 'foto.jpg')).status, 303);
  const img = s.db.get('SELECT * FROM images');
  assert.equal((await a.c(`/bilder/${img.file}-800.webp`)).headers.get('content-type'), 'image/webp');
  assert.match((await a.c('/')).text, new RegExp(img.file));
  await a.c(`/admin/produkte/1/bilder/${img.id}`, { csrf, do: 'delete' });
  assert.equal((await a.c(`/bilder/${img.file}-800.webp`)).status, 404);

  const cur = { csrf, shipping: '4,90', free_from: '0', bank_days: '3', bank_iban: 'DE89370400440532013000', bank_owner: 'X' };
  assert.equal((await a.c('/admin/einstellungen', cur)).status, 403, 'IBAN braucht Code');
  s.db.run('UPDATE admins SET last_step=0');
  assert.equal((await a.c('/admin/einstellungen', { ...cur, code: a.code() })).status, 303);
  assert.equal((await a.c('/admin/einstellungen', { ...cur, shop_open: '1' })).status, 400, 'ohne Firmendaten kein Start');
  for (const u of ['', '/bestellungen', '/produkte', '/produkte/neu', '/widerrufe', '/einstellungen', '/protokoll']) { const r = await a.c('/admin' + u); assert.equal(r.status, 200, u); assert.ok(!/undefined|\[object|NaN/.test(r.text), u); }
});

test('Admin: bezahlt, verschickt, erstattet', async (t) => {
  const s = await boot(t); s.open(); const c = await s.customer('o@x.de'); const a = await s.adminClient(); await a.login();
  await buy(c, 'card');
  await s.hook('checkout.session.completed', { ...s.sessions.get('cs_0'), payment_status: 'paid', payment_intent: 'pi_9' });
  const csrf = (await a.c('/admin/bestellungen/1')).text.match(/name="csrf" value="([^"]+)"/)[1];
  assert.equal((await a.c('/admin/bestellungen/1/verschickt', { csrf, tracking: 'DHL1' })).status, 303);
  assert.equal((await a.c('/admin/bestellungen/1/erstatten', { csrf, restock: '1' })).status, 303);
  assert.equal((await a.c('/admin/bestellungen/1/erstatten', { csrf })).status, 409);
  assert.deepEqual(s.refunds, [{ payment_intent: 'pi_9' }]);
  assert.equal(s.stock(1), 10);
  assert.equal((await a.c('/admin/bestellungen/1/rechnung')).status, 200);
});

test('Widerruf wird bestätigt, Passwort-Reset beendet Sitzungen', async (t) => {
  const s = await boot(t); s.open(); const c = await s.customer('w@x.de');
  assert.equal((await c('/widerrufen', { name: 'Kim', number: 'EZY-1', email: 'w@x.de', message: '' })).status, 200);
  assert.ok(s.mails.some((m) => m.to === 'w@x.de' && /Widerruf/.test(m.subject)));
  await c('/passwort', { email: 'w@x.de' });
  const tok = s.mails.findLast((m) => /Passwort/.test(m.subject)).text.match(/neu\?t=(\S+)/)[1];
  assert.equal((await c('/passwort/neu', { t: tok, password: 'ein-neues-passwort' })).status, 303);
  assert.equal((await c('/konto')).to, '/anmelden');
  assert.equal((await c('/passwort/neu', { t: tok, password: 'ein-neues-passwort' })).status, 400);
});

test('IBAN-Prüfung', () => { assert.ok(validIban('DE89370400440532013000')); assert.ok(!validIban('DE89370400440532013001')); });
