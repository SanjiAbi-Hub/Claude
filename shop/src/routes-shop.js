import express from 'express';
import { html, raw, euro, int, str, isEmail, fail, dateTime } from './util.js';
import { page, notice } from './layout.js';
import { parseCookies } from './security.js';
import { fillLegal, saleState, payMethods } from './settings.js';
import { shippingFor, footer } from './orders.js';

const CART = 'ezy_cart';
export function readCart(req) {
  const m = new Map();
  for (const part of (parseCookies(req)[CART] || '').split('.').slice(0, 20)) {
    const x = /^(\d{1,9})x(\d{1,2})$/.exec(part);
    if (x && Number(x[2]) > 0) m.set(Number(x[1]), Math.min(Number(x[2]), 20));
  }
  return [...m].map(([id, qty]) => ({ id, qty }));
}
export function writeCart(ctx, res, cart) {
  res.cookie(CART, cart.map((c) => `${c.id}x${c.qty}`).join('.'), { httpOnly: true, sameSite: 'lax', secure: ctx.cfg.secure, path: '/', maxAge: 14 * 86400_000 });
}
export function cartLines(db, cart) {
  return cart.map(({ id, qty }) => {
    const v = db.get(`SELECT v.id, v.size, v.stock, p.name, p.slug, p.kind, p.price, p.max_per_customer max,
      (SELECT file FROM images WHERE product_id=p.id ORDER BY position,id LIMIT 1) image
      FROM variants v JOIN products p ON p.id=v.product_id WHERE v.id=? AND p.active=1`, id);
    return v && { ...v, qty };
  }).filter(Boolean);
}
export const picture = (p, size = 800, lazy = true) => (p.image
  ? html`<img class="photo" src="/bilder/${p.image}-${size}.webp" alt="${p.alt || p.name}" width="${size}" height="${size * 1.25}"${lazy && raw(' loading="lazy"')}>`
  : html`<img class="drawn" src="/${p.kind === 'shorts' ? 'shorts' : 'shirt'}.svg" alt="${p.name}, Zeichnung" width="800" height="900">`);

const countdown = (at) => html`<p class="countdown" data-until="${new Date(at).toISOString()}">Start am ${dateTime(at)}</p>`;

export function shopRoutes(ctx) {
  const r = express.Router();
  const { db } = ctx;

  r.get('/', (req, res) => {
    const s = req.shop.settings;
    const sale = saleState(s);
    const products = db.all(`SELECT p.*, (SELECT COALESCE(SUM(stock),0) FROM variants WHERE product_id=p.id) stock,
      (SELECT file FROM images WHERE product_id=p.id ORDER BY position,id LIMIT 1) image
      FROM products p WHERE active=1 ORDER BY position,id`);
    res.send(page(req, {
      description: s.hero_text, cls: 'home',
      body: html`<section class="hero">
  <img class="mark" src="/logo.svg" alt="" width="704" height="426">
  <div class="intro"><h1>${s.hero_title}</h1><p>${s.hero_text}</p>
  ${sale.dropAt ? countdown(sale.dropAt) : ''}
  <a class="btn" href="#drop">${sale.open ? 'Jetzt holen' : 'Drop ansehen'}</a></div>
</section>
<section id="drop" class="rack" aria-label="Produkte">
${products.map((p) => html`<a class="piece" href="/produkt/${p.slug}">
  <span class="pic">${picture(p)}</span>
  <span class="tag"><strong>${p.name}</strong><span>${euro(p.price)}</span>
  <span class="left">${p.stock < 1 ? 'Ausverkauft' : sale.open ? `Noch ${p.stock} Stück` : `${p.stock} Stück im Drop`}</span></span>
</a>`)}
${!products.length && html`<p class="empty">Gerade ist nichts im Shop. Der nächste Drop kommt.</p>`}
</section>
<section class="how"><h2>So bekommst du dein Teil</h2>
<ol><li><h3>Konto anlegen</h3><p>Am besten schon vor dem Start. Dann bist du beim Drop sofort an der Kasse.</p></li>
<li><h3>Größe wählen</h3><p>Reserviert ist ein Teil erst, wenn du bestellt hast, nicht schon im Warenkorb.</p></li>
<li><h3>Bezahlen</h3><p>${payMethods(s, ctx).map((m) => m.name).join(', ') || 'Die Zahlungsarten stehen zum Start des Drops hier'}.</p></li></ol>
${!req.shop.user && html`<a class="btn dark" href="/registrieren">Konto anlegen</a>`}</section>`,
    }));
  });

  r.get('/produkt/:slug', (req, res) => {
    const p = db.get('SELECT * FROM products WHERE slug=? AND active=1', req.params.slug);
    if (!p) throw fail(404, 'Dieses Produkt gibt es nicht.');
    const s = req.shop.settings;
    const sale = saleState(s);
    const variants = db.all('SELECT * FROM variants WHERE product_id=? ORDER BY position,id', p.id);
    const images = db.all('SELECT * FROM images WHERE product_id=? ORDER BY position,id', p.id);
    const soldOut = variants.every((v) => v.stock < 1);
    const block = (title, text) => text && html`<h2>${title}</h2><p class="pre">${text}</p>`;
    res.send(page(req, {
      title: p.name, description: p.description.slice(0, 160), cls: 'detail',
      body: html`<div class="product">
<div class="gallery" tabindex="0" aria-label="Produktbilder">${images.length ? images.map((i, n) => picture({ ...p, image: i.file, alt: i.alt }, 1400, n > 0)) : picture(p)}</div>
<div class="buy"><h1>${p.name}</h1><p class="price">${euro(p.price)} <small>zzgl. <a href="/versand">Versand</a></small></p>
<p class="pre">${p.description}</p>
${sale.dropAt ? countdown(sale.dropAt) : ''}
<form method="post" action="/warenkorb"><fieldset><legend>Größe</legend><div class="sizes">
${variants.map((v) => html`<label><input type="radio" name="variant" value="${v.id}" required${v.stock < 1 && raw(' disabled')}><span>${v.size}</span><small>${v.stock < 1 ? 'weg' : v.stock <= 5 ? `noch ${v.stock}` : ''}</small></label>`)}
</div></fieldset>
<button class="btn"${(soldOut || !sale.open) && raw(' disabled')}>${soldOut ? 'Ausverkauft' : sale.open ? 'In den Warenkorb' : 'Noch nicht gestartet'}</button></form>
<p class="fine">Höchstens ${p.max_per_customer} Stück pro Person.</p>
${block('Größen', p.size_info)}${block('Material', p.material)}${block('Pflege', p.care)}
${s.company && block('Hersteller', [s.company, s.street, s.city, s.email].filter(Boolean).join('\n'))}
</div></div>`,
    }));
  });

  r.get('/warenkorb', (req, res) => {
    const s = req.shop.settings;
    const lines = cartLines(db, readCart(req));
    const subtotal = lines.reduce((a, l) => a + l.price * l.qty, 0);
    const shipping = shippingFor(s, subtotal);
    res.send(page(req, {
      title: 'Warenkorb', noindex: true,
      body: html`<div class="sheet"><h1>Warenkorb</h1>
${!lines.length ? html`<p>Hier ist noch nichts drin.</p><a class="btn" href="/#drop">Zum Drop</a>` : html`
<ul class="lines">${lines.map((l) => html`<li><a class="thumb" href="/produkt/${l.slug}">${picture(l, 400)}</a>
<div><strong>${l.name}</strong><span>Größe ${l.size}</span>${l.stock < l.qty && html`<span class="warn">${l.stock < 1 ? 'Inzwischen ausverkauft' : `Nur noch ${l.stock} da`}</span>`}
<form method="post" action="/warenkorb/menge"><input type="hidden" name="variant" value="${l.id}">
<label>Anzahl <select name="qty" data-submit>${Array.from({ length: Math.max(l.max, l.qty) }, (_, i) => html`<option${i + 1 === l.qty && raw(' selected')}>${i + 1}</option>`)}</select></label>
<button class="link nojs">Ändern</button><button class="link" name="remove" value="1">Entfernen</button></form></div>
<b>${euro(l.price * l.qty)}</b></li>`)}</ul>
<dl class="sum"><dt>Zwischensumme</dt><dd>${euro(subtotal)}</dd><dt>Versand (Deutschland)</dt><dd>${euro(shipping)}</dd><dt class="total">Gesamt</dt><dd class="total">${euro(subtotal + shipping)}</dd></dl>
<a class="btn" href="/kasse">Zur Kasse</a>`}</div>`,
    }));
  });

  r.post('/warenkorb', (req, res) => {
    const v = db.get('SELECT v.id, v.stock, p.max_per_customer max FROM variants v JOIN products p ON p.id=v.product_id WHERE v.id=? AND p.active=1', int(req.body.variant, 1, 1e9) ?? 0);
    if (!v) throw fail(400, 'Bitte wähle eine Größe.');
    if (!saleState(req.shop.settings).open) throw fail(409, 'Der Drop ist noch nicht gestartet.');
    const cart = readCart(req);
    const line = cart.find((c) => c.id === v.id);
    if (line) line.qty = Math.min(line.qty + 1, v.max);
    else cart.push({ id: v.id, qty: 1 });
    writeCart(ctx, res, cart);
    res.redirect(303, '/warenkorb');
  });
  r.post('/warenkorb/menge', (req, res) => {
    const id = int(req.body.variant, 1, 1e9);
    const qty = req.body.remove ? 0 : int(req.body.qty, 0, 20) ?? 1;
    writeCart(ctx, res, readCart(req).map((c) => (c.id === id ? { id, qty } : c)).filter((c) => c.qty > 0));
    res.redirect(303, '/warenkorb');
  });

  const text = (path, title, key) => r.get(path, (req, res) => res.send(page(req, {
    title, body: html`<article class="sheet"><h1>${title}</h1><div class="pre">${fillLegal(req.shop.settings[key], req.shop.settings, ctx.cfg)}</div>
${key === 'widerruf' && html`<a class="btn" href="/widerrufen">Vertrag widerrufen</a>`}</article>`,
  })));
  text('/agb', 'AGB', 'agb');
  text('/datenschutz', 'Datenschutz', 'datenschutz');
  text('/widerruf', 'Widerrufsbelehrung', 'widerruf');

  r.get('/impressum', (req, res) => {
    const s = req.shop.settings;
    res.send(page(req, {
      title: 'Impressum', body: html`<article class="sheet"><h1>Impressum</h1>
${!s.company ? html`<p>Die Angaben folgen vor dem Verkaufsstart.</p>` : html`<p class="pre">${[s.company, s.owner, s.street, s.city].filter(Boolean).join('\n')}</p>
<h2>Kontakt</h2><p>E-Mail: <a href="mailto:${s.email}">${s.email}</a>${s.phone && html`<br>Telefon: ${s.phone}`}</p>
${s.vat_id && html`<h2>Umsatzsteuer-ID</h2><p>${s.vat_id}</p>`}${s.register && html`<h2>Registereintrag</h2><p>${s.register}</p>`}`}</article>`,
    }));
  });
  r.get('/versand', (req, res) => {
    const s = req.shop.settings;
    const m = payMethods(s, ctx);
    res.send(page(req, {
      title: 'Versand und Zahlung', body: html`<article class="sheet"><h1>Versand und Zahlung</h1>
<h2>Versand</h2><p>Wir liefern innerhalb Deutschlands für ${euro(Number(s.shipping))}.${Number(s.free_from) > 0 && ` Ab ${euro(Number(s.free_from))} Bestellwert ist der Versand kostenlos.`}</p>
<h2>Zahlung</h2>${m.length ? html`<ul class="plainlist">${m.map((x) => html`<li><strong>${x.name}</strong><br>${x.hint}</li>`)}</ul>` : html`<p>Die Zahlungsarten stehen zum Start des Drops hier.</p>`}</article>`,
    }));
  });

  // Elektronische Widerrufsfunktion: ohne Anmeldung erreichbar, zwei Schritte.
  const withdrawForm = (req, v = {}, error = '') => page(req, {
    title: 'Vertrag widerrufen', noindex: true,
    body: html`<div class="sheet"><h1>Vertrag widerrufen</h1><p>Du musst keinen Grund angeben. Wir schicken dir sofort eine Bestätigung per E-Mail.</p>${notice(error)}
<form method="post" class="form"><label>Name<input name="name" value="${v.name}" autocomplete="name" required maxlength="100"></label>
<label>Bestellnummer<input name="number" value="${v.number || str(req.query.nr, 20)}" required maxlength="20" placeholder="EZY-…"></label>
<label>E-Mail für die Bestätigung<input type="email" name="email" value="${v.email}" autocomplete="email" required maxlength="200"></label>
<label>Nur bestimmte Artikel? (freiwillig)<textarea name="message" rows="3" maxlength="1000">${v.message}</textarea></label>
<button class="btn">Widerruf bestätigen</button></form></div>`,
  });
  r.get('/widerrufen', (req, res) => res.send(withdrawForm(req)));
  r.post('/widerrufen', (req, res) => {
    const v = { name: str(req.body.name, 100), number: str(req.body.number, 20).toUpperCase(), email: str(req.body.email).toLowerCase(), message: str(req.body.message, 1000) };
    if (!ctx.limiter.ok(`wd:${req.ip}`, 5, 60)) throw fail(429, 'Zu viele Versuche. Bitte schreib uns stattdessen eine E-Mail.');
    if (!v.name || !v.number || !isEmail(v.email)) return res.status(400).send(withdrawForm(req, v, 'Bitte fülle Name, Bestellnummer und E-Mail aus.'));
    const now = Date.now();
    db.run('INSERT INTO withdrawals (order_number,name,email,message,created) VALUES (?,?,?,?,?)', v.number, v.name, v.email, v.message, now);
    const copy = `Name: ${v.name}\nBestellnummer: ${v.number}\nE-Mail: ${v.email}\nHinweis: ${v.message || '-'}\nEingegangen: ${dateTime(now)}`;
    ctx.mail(v.email, `Dein Widerruf zu ${v.number} ist eingegangen`, `Wir haben deinen Widerruf erhalten.\n\n${copy}\n\nWie es weitergeht, steht in der Widerrufsbelehrung: ${ctx.cfg.baseUrl}/widerruf\n${footer(ctx)}`);
    if (req.shop.settings.email) ctx.mail(req.shop.settings.email, `Widerruf zu ${v.number}`, copy);
    res.send(page(req, { title: 'Widerruf eingegangen', noindex: true, body: html`<div class="sheet"><h1>Widerruf eingegangen</h1><p>Wir haben ihn am ${dateTime(now)} erhalten. Die Bestätigung geht an ${v.email}.</p><p>Schick die Ware innerhalb von 14 Tagen zurück.</p></div>` }));
  });
  return r;
}
