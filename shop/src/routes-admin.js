import express from 'express';
import multer from 'multer';
import sharp from 'sharp';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { html, raw, str, int, euro, euroInput, parseEuro, isEmail, fail, dateTime } from './util.js';
import { adminPage, csrf, notice } from './layout.js';
import { checkPassword, useTotp, startSession, readSession, endSession, safeEqual } from './security.js';
import { getSettings, saveSettings, openProblems, saleState, DEFAULTS, METHOD_NAMES } from './settings.js';
import { STATUS, itemsOf, orderById, markPaid, markShipped, cancelOrder, releaseStripe, refundOrder } from './orders.js';
import { invoice } from './routes-account.js';

export function adminRoutes(ctx) {
  const r = express.Router();
  const { db, cfg, limiter } = ctx;
  const base = cfg.adminPath;
  const log = (req, action, who) => db.run('INSERT INTO audit (at,who,ip,action) VALUES (?,?,?,?)', Date.now(), who || req.admin?.email || '-', req.ip, action.slice(0, 400));
  const go = (res, to) => res.redirect(303, `${base}${to}${to.includes('?') ? '&' : '?'}ok=1`);

  r.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    // Optional: Verwaltung nur von festen IP-Adressen aus, für alle anderen existiert sie nicht.
    if (cfg.adminIps.length && !cfg.adminIps.includes(req.ip.replace(/^::ffff:/, ''))) return next(fail(404, 'Diese Seite gibt es nicht.'));
    next();
  });

  const login = (req, error = '') => adminPage(req, {
    title: 'Anmelden', bare: true, body: html`<main class="login"><img src="/logo.svg" alt="" width="130" height="79"><h1>Verwaltung</h1>${notice(error)}
<form method="post" action="${base}/anmelden"><label>E-Mail<input type="email" name="email" autocomplete="username" required></label><label>Passwort<input type="password" name="password" autocomplete="current-password" required></label>
<label>Code aus der Authenticator-App<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" required></label><button>Anmelden</button></form></main>`,
  });
  r.get('/anmelden', (req, res) => res.send(login(req)));
  r.post('/anmelden', async (req, res) => {
    const email = str(req.body.email).toLowerCase();
    const pw = typeof req.body.password === 'string' ? req.body.password.slice(0, 200) : '';
    if (!limiter.ok(`admin:${req.ip}`, 5, 15) || !limiter.ok('admin:all', 60, 60)) {
      log(req, 'Anmeldung gebremst (zu viele Versuche)', email);
      return res.status(429).send(login(req, 'Zu viele Versuche. Bitte warte 15 Minuten.'));
    }
    const a = db.get('SELECT * FROM admins WHERE email=?', email);
    const pwOk = await checkPassword(pw, a?.pass);
    if (!pwOk || !useTotp(db, a, str(req.body.code, 10), cfg.secret)) {
      log(req, 'Anmeldung fehlgeschlagen', email);
      return res.status(401).send(login(req, 'Die Angaben stimmen nicht.'));
    }
    limiter.reset(`admin:${req.ip}`);
    // Immer nur eine aktive Sitzung pro Admin.
    db.run("DELETE FROM sessions WHERE kind='admin' AND owner=?", a.id);
    startSession(ctx, res, 'admin', a.id);
    log(req, 'Angemeldet', a.email);
    ctx.mail(a.email, 'Anmeldung in der Shop-Verwaltung', `Gerade hat sich jemand in der Verwaltung angemeldet.\n\nZeit: ${dateTime(Date.now())}\nIP-Adresse: ${req.ip}\n\nWarst du das nicht? Dann setz sofort auf dem Server den Zugang neu: npm run admin`);
    res.redirect(303, base);
  });

  // Ab hier nur mit gültiger Admin-Sitzung.
  r.use((req, res, next) => {
    const session = readSession(ctx, req, 'admin');
    const a = session && db.get('SELECT id,email,totp FROM admins WHERE id=?', session.owner);
    if (!a) return res.redirect(303, `${base}/anmelden`);
    req.admin = { ...a, session };
    next();
  });
  const guard = (req, res, next) => (safeEqual(str(req.body?.csrf), req.admin.session.csrf) ? next() : next(fail(403, 'Die Seite war zu lange offen. Bitte lade sie neu.')));
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024, files: 8, fields: 5 } }).array('images', 8);
  r.post('/produkte/:id/bilder', upload, guard, async (req, res) => {
    const p = product(req);
    const files = [];
    for (const f of req.files || []) {
      const name = crypto.randomBytes(12).toString('hex');
      try {
        const img = sharp(f.buffer, { limitInputPixels: 50_000_000, failOn: 'error' });
        const { format } = await img.metadata();
        if (!['jpeg', 'png', 'webp'].includes(format)) throw new Error('Format');
        // Jedes Bild wird neu erzeugt. Versteckter Inhalt und GPS-Daten fallen dabei weg.
        for (const w of [400, 800, 1400]) await img.clone().rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: 82 }).toFile(path.join(cfg.dataDir, 'uploads', `${name}-${w}.webp`));
      } catch {
        throw fail(400, `"${str(f.originalname, 60)}" konnte nicht gelesen werden. Erlaubt sind JPG, PNG und WebP bis 12 MB.`);
      }
      files.push(name);
    }
    let pos = db.get('SELECT COALESCE(MAX(position),-1) n FROM images WHERE product_id=?', p.id).n;
    for (const f of files) db.run('INSERT INTO images (product_id,file,alt,position) VALUES (?,?,?,?)', p.id, f, p.name, ++pos);
    log(req, `${files.length} Bild(er) zu "${p.name}" hochgeladen`);
    go(res, `/produkte/${p.id}`);
  });
  r.use((req, res, next) => (req.method === 'POST' ? guard(req, res, next) : next()));

  r.post('/abmelden', (req, res) => { log(req, 'Abgemeldet'); endSession(ctx, req, res, 'admin'); res.redirect(303, `${base}/anmelden`); });

  // --- Übersicht ---
  const orderTable = (rows) => (rows.length ? html`<div class="scroll"><table><thead><tr><th>Nummer</th><th>Datum</th><th>Kunde</th><th>Zahlung</th><th>Status</th><th class="r">Summe</th></tr></thead><tbody>
${rows.map((o) => html`<tr><td><a href="${base}/bestellungen/${o.id}">${o.number}</a></td><td>${dateTime(o.created)}</td><td>${o.name}</td><td>${METHOD_NAMES[o.method]}</td><td><span class="st ${o.status}">${STATUS[o.status]}</span>${o.note && ' (!)'}</td><td class="r">${euro(o.total)}</td></tr>`)}</tbody></table></div>` : html`<p>Keine Bestellungen.</p>`);
  r.get('/', (req, res) => {
    const s = getSettings(db);
    const one = (sql, ...p) => db.get(sql, ...p).n;
    const sale = saleState(s);
    const stock = db.all('SELECT p.id, p.name, v.size, v.stock FROM variants v JOIN products p ON p.id=v.product_id ORDER BY p.position,p.id,v.position,v.id');
    const problems = openProblems(s, ctx);
    res.send(adminPage(req, {
      title: 'Übersicht', body: html`
<p class="msg ${sale.open ? 'ok' : 'bad'}">${sale.open ? 'Der Shop ist offen, es kann bestellt werden.' : s.shop_open === '1' ? `Der Drop startet am ${dateTime(sale.dropAt)}.` : 'Der Shop ist geschlossen. Alle können ihn ansehen, aber niemand kann bestellen.'}</p>
${s.shop_open !== '1' && problems.length > 0 && html`<h2>Vor dem Öffnen fehlt noch</h2><ul>${problems.map((p) => html`<li>${p}</li>`)}</ul>`}
${!ctx.stripe && html`<p>Karte, Apple Pay, Klarna und PayPal sind aus, weil auf dem Server noch kein Stripe-Schlüssel eingetragen ist.</p>`}
<dl class="stats"><div><dt>Zu verschicken</dt><dd>${one("SELECT COUNT(*) n FROM orders WHERE status='paid'")}</dd></div>
<div><dt>Zahlung offen</dt><dd>${one("SELECT COUNT(*) n FROM orders WHERE status='pending'")}</dd></div>
<div><dt>Umsatz, bezahlt</dt><dd>${euro(one("SELECT COALESCE(SUM(total),0) n FROM orders WHERE status IN ('paid','shipped')"))}</dd></div>
<div><dt>Offene Widerrufe</dt><dd>${one('SELECT COUNT(*) n FROM withdrawals WHERE done=0')}</dd></div></dl>
<h2>Bestand</h2><div class="scroll"><table><thead><tr><th>Produkt</th><th>Größe</th><th class="r">Stück</th></tr></thead><tbody>${stock.map((v) => html`<tr><td><a href="${base}/produkte/${v.id}">${v.name}</a></td><td>${v.size}</td><td class="r">${v.stock}</td></tr>`)}</tbody></table></div>
<h2>Letzte Bestellungen</h2>${orderTable(db.all('SELECT * FROM orders ORDER BY id DESC LIMIT 8'))}`,
    }));
  });

  // --- Bestellungen ---
  r.get('/bestellungen', (req, res) => {
    const st = STATUS[req.query.status] ? req.query.status : '';
    const q = str(req.query.q, 60);
    const rows = db.all("SELECT * FROM orders WHERE (?='' OR status=?) AND (?='' OR instr(lower(number||' '||name||' '||email),lower(?))) ORDER BY id DESC LIMIT 300", st, st, q, q);
    res.send(adminPage(req, {
      title: 'Bestellungen', body: html`<form class="bar"><label>Suche<input name="q" value="${q}" placeholder="Nummer, Name, E-Mail"></label><label>Status<select name="status"><option value="">Alle</option>${Object.entries(STATUS).map(([k, n]) => html`<option value="${k}"${k === st && raw(' selected')}>${n}</option>`)}</select></label><button>Anzeigen</button></form>${orderTable(rows)}`,
    }));
  });
  const order = (req) => { const o = orderById(db, int(req.params.id, 1, 1e9) ?? 0); if (!o) throw fail(404, 'Bestellung nicht gefunden.'); return o; };
  r.get('/bestellungen/:id', (req, res) => {
    const o = order(req);
    const act = (name, label, extra = '', cls = '') => html`<form method="post" action="${base}/bestellungen/${o.id}/${name}" class="act">${csrf(req)}${extra}<button class="${cls}"${cls === 'danger' && raw(' data-confirm="Wirklich? Das lässt sich nicht rückgängig machen."')}>${label}</button></form>`;
    res.send(adminPage(req, {
      title: o.number, body: html`${notice(o.note)}<p><span class="st ${o.status}">${STATUS[o.status]}</span> ${METHOD_NAMES[o.method]}, bestellt am ${dateTime(o.created)}</p>
<div class="cols"><section><h2>Artikel</h2><table><tbody>${itemsOf(db, o.id).map((i) => html`<tr><td>${i.qty} x ${i.name}</td><td>${i.size}</td><td class="r">${euro(i.price * i.qty)}</td></tr>`)}<tr><td colspan="2">Versand</td><td class="r">${euro(o.shipping)}</td></tr><tr><th colspan="2">Gesamt</th><th class="r">${euro(o.total)}</th></tr></tbody></table>
${o.invoice_no && html`<p><a href="${base}/bestellungen/${o.id}/rechnung">Rechnung ${o.invoice_no}</a></p>`}</section>
<section><h2>Lieferadresse</h2><p class="pre">${o.name}\n${o.street}\n${o.zip} ${o.city}</p><p><a href="mailto:${o.email}">${o.email}</a></p>${o.tracking && html`<p>Sendungsnummer: ${o.tracking}</p>`}</section></div>
<h2>Aktionen</h2><div class="acts">
${o.status === 'pending' && o.method === 'bank' && act('bezahlt', 'Geld ist eingegangen')}
${o.status === 'paid' && act('verschickt', 'Als verschickt markieren', html`<label>Sendungsnummer (freiwillig)<input name="tracking" maxlength="60"></label>`)}
${o.status === 'pending' && act('stornieren', 'Stornieren', '', 'danger')}
${['paid', 'shipped'].includes(o.status) && act('erstatten', `${euro(o.total)} erstatten`, html`<label class="check"><input type="checkbox" name="restock" value="1"> Ware zurück in den Bestand</label>${o.method === 'bank' && html`<p>Das Geld musst du selbst zurücküberweisen.</p>`}`, 'danger')}
${o.status === 'cancelled' && o.method === 'bank' && act('bezahlt', 'Geld kam doch noch an')}</div>`,
    }));
  });
  r.get('/bestellungen/:id/rechnung', (req, res) => {
    const o = order(req);
    if (!o.invoice_no) throw fail(404, 'Noch keine Rechnung.');
    res.send(adminPage(req, { title: `Rechnung ${o.invoice_no}`, bare: true, body: invoice(db, o) }));
  });
  r.post('/bestellungen/:id/:action', async (req, res) => {
    const o = order(req);
    const run = {
      bezahlt: () => o.method === 'bank' && markPaid(ctx, o.id),
      verschickt: () => markShipped(ctx, o.id, str(req.body.tracking, 60)),
      stornieren: () => (o.method === 'bank' ? cancelOrder(ctx, o.id) : releaseStripe(ctx, o)),
      erstatten: () => refundOrder(ctx, o.id, req.body.restock === '1'),
    };
    if (!Object.hasOwn(run, req.params.action)) throw fail(404, 'Unbekannte Aktion.');
    let ok;
    try { ok = await run[req.params.action](); } catch (e) {
      console.error('[admin]', e.message);
      throw fail(502, 'Stripe hat die Aktion abgelehnt. Bitte schau im Stripe-Dashboard nach.');
    }
    if (!ok) throw fail(409, 'Das geht bei diesem Status nicht mehr. Bitte lade die Bestellung neu.');
    log(req, `Bestellung ${o.number}: ${req.params.action}`);
    go(res, `/bestellungen/${o.id}`);
  });

  // --- Produkte ---
  function product(req) { const p = db.get('SELECT * FROM products WHERE id=?', int(req.params.id, 1, 1e9) ?? 0); if (!p) throw fail(404, 'Produkt nicht gefunden.'); return p; }
  r.get('/produkte', (req, res) => {
    const rows = db.all('SELECT p.*, (SELECT COALESCE(SUM(stock),0) FROM variants WHERE product_id=p.id) stock FROM products p ORDER BY position,id');
    res.send(adminPage(req, {
      title: 'Produkte', body: html`<p><a class="button" href="${base}/produkte/neu">Neues Produkt</a></p><div class="scroll"><table><thead><tr><th>Name</th><th>Sichtbar</th><th class="r">Preis</th><th class="r">Bestand</th></tr></thead><tbody>${rows.map((p) => html`<tr><td><a href="${base}/produkte/${p.id}">${p.name}</a></td><td>${p.active ? 'Ja' : 'Nein'}</td><td class="r">${euro(p.price)}</td><td class="r">${p.stock}</td></tr>`)}</tbody></table></div>`,
    }));
  });
  const productForm = (req, p) => {
    const variants = p.id ? db.all('SELECT * FROM variants WHERE product_id=? ORDER BY position,id', p.id) : ['S', 'M', 'L', 'XL'].map((size) => ({ size, stock: 0 }));
    const images = p.id ? db.all('SELECT * FROM images WHERE product_id=? ORDER BY position,id', p.id) : [];
    const row = (v) => html`<div class="variant"><input type="hidden" name="vid" value="${v.id}"><input type="hidden" name="was" value="${v.stock}"><label>Größe<input name="size" value="${v.size}" maxlength="20"></label><label>Stück<input name="stock" type="number" min="0" max="99999" value="${v.stock}"></label></div>`;
    const area = (n, label, hint) => html`<label>${label}<textarea name="${n}" rows="3" maxlength="4000" placeholder="${hint}">${p[n]}</textarea></label>`;
    return adminPage(req, {
      title: p.id ? p.name : 'Neues Produkt', body: html`<div class="cols"><form method="post" action="${base}/produkte/${p.id || 'neu'}">${csrf(req)}
<label>Name<input name="name" value="${p.name}" required maxlength="80"></label>
<div class="two"><label>Preis in Euro<input name="price" value="${p.price === undefined ? '' : euroInput(p.price)}" inputmode="decimal" placeholder="34,99" required></label><label>Höchstens pro Person<input name="max" type="number" min="1" max="20" value="${p.max_per_customer ?? 2}" required></label></div>
<div class="two"><label>Art<select name="kind"><option value="shirt">Oberteil</option><option value="shorts"${p.kind === 'shorts' && raw(' selected')}>Hose</option></select><small>Bestimmt die Zeichnung, solange kein Foto da ist.</small></label><label>Reihenfolge<input name="position" type="number" min="0" max="999" value="${p.position ?? 0}"></label></div>
${area('description', 'Beschreibung', '')}${area('size_info', 'Größeninfo', 'z. B. Model ist 1,80 m und trägt M')}${area('material', 'Material (Pflichtangabe)', 'z. B. 100 % Polyester')}${area('care', 'Pflege', 'z. B. 30 Grad, nicht in den Trockner')}
<h2>Größen und Stückzahl</h2>${variants.map(row)}${row({ size: '', stock: 0 })}<small>Leere Zeile ausfüllen fügt eine Größe hinzu. Größe leeren entfernt sie.</small>
<label class="check"><input type="checkbox" name="active" value="1"${p.active && raw(' checked')}> Im Shop sichtbar</label><button>Speichern</button></form>
${p.id ? html`<section><h2>Bilder</h2><p>Das erste Bild ist das Titelbild. Am besten Hochformat 4:5.</p><div class="imgs">${images.map((i, n) => html`<figure><img src="/bilder/${i.file}-400.webp" alt="${i.alt}"><form method="post" action="${base}/produkte/${p.id}/bilder/${i.id}">${csrf(req)}${n > 0 && html`<button name="do" value="first" class="plain">Als Titelbild</button>`}<button name="do" value="delete" class="plain" data-confirm="Bild löschen?">Löschen</button></form></figure>`)}</div>
<form method="post" enctype="multipart/form-data" action="${base}/produkte/${p.id}/bilder">${csrf(req)}<label>Bilder hochladen<input type="file" name="images" accept="image/jpeg,image/png,image/webp" multiple required></label><button>Hochladen</button></form></section>` : html`<section><h2>Bilder</h2><p>Speichere das Produkt zuerst, danach kannst du Bilder hochladen.</p></section>`}</div>`,
    });
  };
  r.get('/produkte/neu', (req, res) => res.send(productForm(req, {})));
  r.get('/produkte/:id', (req, res) => res.send(productForm(req, product(req))));
  const arr = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
  r.post('/produkte/:id', (req, res) => {
    const old = req.params.id === 'neu' ? null : product(req);
    const b = req.body;
    const name = str(b.name, 80);
    const price = parseEuro(b.price);
    if (!name || price === null || price < 100) throw fail(400, 'Bitte gib einen Namen und einen Preis ab 1 Euro an, zum Beispiel 34,99.');
    const v = [name, b.kind === 'shorts' ? 'shorts' : 'shirt', price, str(b.description, 4000), str(b.material, 4000), str(b.care, 4000), str(b.size_info, 4000), int(b.max, 1, 20) ?? 2, b.active === '1' ? 1 : 0, int(b.position, 0, 999) ?? 0];
    const sizes = arr(b.size).map((size, i) => ({ size: str(size, 20), id: int(arr(b.vid)[i], 1, 1e9), stock: int(arr(b.stock)[i], 0, 99999), was: int(arr(b.was)[i], 0, 99999) ?? 0 }));
    if (sizes.some((x) => x.size && x.stock === null)) throw fail(400, 'Die Stückzahl muss eine ganze Zahl ab 0 sein.');
    const names = sizes.filter((x) => x.size).map((x) => x.size.toLowerCase());
    if (new Set(names).size !== names.length) throw fail(400, 'Eine Größe ist doppelt.');
    const id = db.tx(() => {
      let pid = old?.id;
      if (old) db.run('UPDATE products SET name=?,kind=?,price=?,description=?,material=?,care=?,size_info=?,max_per_customer=?,active=?,position=? WHERE id=?', ...v, pid);
      else {
        const slug = name.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'produkt';
        const free = db.get('SELECT 1 FROM products WHERE slug=?', slug) ? `${slug}-${crypto.randomBytes(3).toString('hex')}` : slug;
        pid = db.run('INSERT INTO products (name,kind,price,description,material,care,size_info,max_per_customer,active,position,slug,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', ...v, free, Date.now()).lastInsertRowid;
      }
      // Zuerst entfernen und neutral umbenennen, damit Größen getauscht werden können.
      for (const x of sizes) if (x.id) db.run(x.size ? "UPDATE variants SET size='~'||id WHERE id=? AND product_id=?" : 'DELETE FROM variants WHERE id=? AND product_id=?', x.id, pid);
      sizes.forEach((x, i) => {
        if (!x.size) return;
        // Nur die Änderung verbuchen: Verkäufe während des Bearbeitens gehen nicht verloren.
        if (x.id) db.run('UPDATE variants SET size=?, stock=MAX(0, stock+?), position=? WHERE id=? AND product_id=?', x.size, x.stock - x.was, i, x.id, pid);
        else db.run('INSERT INTO variants (product_id,size,stock,position) VALUES (?,?,?,?)', pid, x.size, x.stock, i);
      });
      return pid;
    });
    const changes = sizes.filter((x) => x.size && (!x.id || x.stock !== x.was)).map((x) => `${x.size}: ${x.was} auf ${x.stock}`).join(', ');
    log(req, `Produkt "${name}" ${old ? 'geändert' : 'angelegt'}${old && old.price !== price ? `, Preis ${euro(old.price)} auf ${euro(price)}` : ''}${changes ? `, Bestand ${changes}` : ''}`);
    go(res, `/produkte/${id}`);
  });
  r.post('/produkte/:id/bilder/:img', async (req, res) => {
    const p = product(req);
    const img = db.get('SELECT * FROM images WHERE id=? AND product_id=?', int(req.params.img, 1, 1e9) ?? 0, p.id);
    if (!img) throw fail(404, 'Bild nicht gefunden.');
    if (req.body.do === 'first') db.run('UPDATE images SET position=(SELECT MIN(position)-1 FROM images WHERE product_id=?) WHERE id=?', p.id, img.id);
    if (req.body.do === 'delete') {
      db.run('DELETE FROM images WHERE id=?', img.id);
      for (const w of [400, 800, 1400]) await fs.rm(path.join(cfg.dataDir, 'uploads', `${img.file}-${w}.webp`), { force: true });
    }
    log(req, `Bild von "${p.name}": ${req.body.do === 'delete' ? 'gelöscht' : 'als Titelbild gesetzt'}`);
    go(res, `/produkte/${p.id}`);
  });

  // --- Widerrufe ---
  r.get('/widerrufe', (req, res) => {
    const rows = db.all('SELECT w.*, o.id oid FROM withdrawals w LEFT JOIN orders o ON o.number=w.order_number ORDER BY w.done, w.id DESC LIMIT 300');
    res.send(adminPage(req, {
      title: 'Widerrufe', body: rows.length ? html`<p>Erstatte innerhalb von 14 Tagen. Prüfe vorher, ob Name und Bestellung zusammenpassen.</p>${rows.map((w) => html`<section class="card"><h2>${w.oid ? html`<a href="${base}/bestellungen/${w.oid}">${w.order_number}</a>` : html`${w.order_number} (Nummer nicht gefunden)`}</h2><p>${w.name}, ${w.email}, ${dateTime(w.created)}</p>${w.message && html`<p class="pre">${w.message}</p>`}${w.done ? html`<p>Erledigt</p>` : html`<form method="post" action="${base}/widerrufe/${w.id}">${csrf(req)}<button>Als erledigt markieren</button></form>`}</section>`)}` : html`<p>Keine Widerrufe.</p>`,
    }));
  });
  r.post('/widerrufe/:id', (req, res) => {
    db.run('UPDATE withdrawals SET done=1 WHERE id=?', int(req.params.id, 1, 1e9) ?? 0);
    log(req, `Widerruf ${req.params.id} erledigt`);
    go(res, '/widerrufe');
  });

  // --- Einstellungen ---
  const SENSITIVE = ['bank_owner', 'bank_iban', 'bank_bic', 'email'];
  r.get('/einstellungen', (req, res) => {
    const s = getSettings(db);
    const f = (k, label, extra = '') => html`<label>${label}<input name="${k}" value="${s[k]}" maxlength="200"${raw(extra)}></label>`;
    const c = (k, label) => html`<label class="check"><input type="checkbox" name="${k}" value="1"${s[k] === '1' && raw(' checked')}> ${label}</label>`;
    const t = (k, label) => html`<label>${label}<textarea name="${k}" rows="12" maxlength="40000">${s[k]}</textarea></label>`;
    res.send(adminPage(req, {
      title: 'Einstellungen', body: html`<form method="post" action="${base}/einstellungen" class="settings">${csrf(req)}
<h2>Verkauf</h2>${c('shop_open', 'Shop ist offen')}<label>Drop startet am<input type="datetime-local" name="drop_at" value="${s.drop_at}"><small>Deutsche Zeit. Leer lassen, wenn sofort verkauft wird. „Shop ist offen“ muss trotzdem angehakt sein.</small></label>
<h2>Startseite</h2>${f('brand', 'Markenname')}${f('hero_title', 'Überschrift')}${f('hero_text', 'Text darunter')}
<h2>Preise und Versand</h2><div class="two"><label>Versandkosten in Euro<input name="shipping" value="${euroInput(Number(s.shipping))}"></label><label>Versandfrei ab (0 = nie)<input name="free_from" value="${euroInput(Number(s.free_from))}"></label></div>${c('small_business', 'Kleinunternehmer nach § 19 UStG (keine Umsatzsteuer)')}
<h2>Zahlungsarten</h2>${c('pay_card', 'Karte und Apple Pay')}${c('pay_klarna', 'Klarna')}${c('pay_paypal', 'PayPal')}${c('pay_bank', 'Banküberweisung')}<small>Klarna und PayPal müssen auch in deinem Stripe-Konto aktiviert sein.</small>
${f('bank_owner', 'Kontoinhaber')}<div class="two">${f('bank_iban', 'IBAN')}${f('bank_bic', 'BIC (freiwillig)')}</div><label>Tage bis zur automatischen Stornierung<input type="number" name="bank_days" min="1" max="14" value="${s.bank_days}"></label>
<h2>Firmendaten für Impressum und Rechnung</h2>${f('company', 'Firma')}${f('owner', 'Inhaber, Vor- und Nachname')}<div class="two">${f('street', 'Straße und Hausnummer')}${f('city', 'PLZ und Ort')}</div><div class="two">${f('email', 'E-Mail', ' type="email"')}${f('phone', 'Telefon')}</div><div class="two">${f('vat_id', 'USt-IdNr. (falls vorhanden)')}${f('register', 'Handelsregister (falls vorhanden)')}</div>
<h2>Rechtstexte</h2><p>Das sind Entwürfe. Lass sie prüfen, bevor du verkaufst.</p>${t('agb', 'AGB')}${t('datenschutz', 'Datenschutz')}${t('widerruf', 'Widerrufsbelehrung')}${c('legal_checked', 'Ich habe die Rechtstexte prüfen lassen')}
<h2>Speichern</h2><label>Authenticator-Code<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7"><small>Nur nötig, wenn du Bankdaten oder die Firmen-E-Mail änderst.</small></label><button>Einstellungen speichern</button></form>`,
    }));
  });
  r.post('/einstellungen', (req, res) => {
    const old = getSettings(db);
    const b = req.body;
    const v = {};
    for (const k of Object.keys(DEFAULTS)) v[k] = str(b[k], ['agb', 'datenschutz', 'widerruf'].includes(k) ? 40000 : 200);
    for (const k of ['shop_open', 'legal_checked', 'small_business', 'pay_card', 'pay_klarna', 'pay_paypal', 'pay_bank']) v[k] = b[k] === '1' ? '1' : '0';
    for (const k of ['shipping', 'free_from']) { const c = parseEuro(b[k]); if (c === null) throw fail(400, 'Versandkosten bitte so angeben: 4,90'); v[k] = String(c); }
    v.bank_days = String(int(b.bank_days, 1, 14) ?? 3);
    if (v.drop_at && Number.isNaN(new Date(v.drop_at).getTime())) throw fail(400, 'Das Startdatum ist ungültig.');
    if (v.email && !isEmail(v.email)) throw fail(400, 'Die E-Mail-Adresse ist ungültig.');
    v.bank_iban = v.bank_iban.replace(/\s/g, '').toUpperCase();
    if (v.bank_iban && !validIban(v.bank_iban)) throw fail(400, 'Die IBAN stimmt nicht. Bitte prüfe auf Tippfehler.');
    v.bank_iban = v.bank_iban.replace(/(.{4})(?=.)/g, '$1 ');
    const changed = Object.keys(v).filter((k) => v[k] !== old[k]);
    if (v.shop_open === '1') { const p = openProblems(v, ctx); if (p.length) throw fail(400, `Der Shop kann noch nicht öffnen. ${p.join(' ')}`); }
    if (changed.some((k) => SENSITIVE.includes(k))) {
      if (!limiter.ok(`totp:${req.admin.id}`, 5, 15)) throw fail(429, 'Zu viele falsche Codes. Bitte warte 15 Minuten.');
      if (!useTotp(db, req.admin, str(b.code, 10), cfg.secret)) throw fail(403, 'Für Bankdaten und Firmen-E-Mail brauchst du einen frischen Code aus der Authenticator-App. Ein Code gilt nur einmal, warte notfalls auf den nächsten.');
      limiter.reset(`totp:${req.admin.id}`);
      ctx.mail(req.admin.email, 'Bankdaten oder Firmen-E-Mail geändert', `In der Shop-Verwaltung wurden gerade Bankdaten oder die Firmen-E-Mail geändert (${dateTime(Date.now())}, IP ${req.ip}). Warst du das nicht, handle sofort.`);
    }
    db.tx(() => saveSettings(db, v));
    if (changed.length) log(req, `Einstellungen geändert: ${changed.join(', ')}`);
    go(res, '/einstellungen');
  });

  r.get('/protokoll', (req, res) => {
    const rows = db.all('SELECT * FROM audit ORDER BY id DESC LIMIT 300');
    res.send(adminPage(req, { title: 'Protokoll', body: html`<p>Jede Anmeldung und jede Änderung in der Verwaltung.</p><div class="scroll"><table><thead><tr><th>Zeit</th><th>Wer</th><th>IP</th><th>Was</th></tr></thead><tbody>${rows.map((a) => html`<tr><td>${dateTime(a.at)}</td><td>${a.who}</td><td>${a.ip}</td><td>${a.action}</td></tr>`)}</tbody></table></div>` }));
  });
  return r;
}

export function validIban(s) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s) || (s.startsWith('DE') && s.length !== 22)) return false;
  let rest = 0;
  for (const ch of s.slice(4) + s.slice(0, 4)) for (const d of String(parseInt(ch, 36))) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}
