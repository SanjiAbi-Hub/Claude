import express from 'express';
import { html, raw, str, isEmail, fail, euro, date, dateTime } from './util.js';
import { page, notice } from './layout.js';
import { sha, token, hashPassword, checkPassword, startSession, endSession } from './security.js';
import { readCart, writeCart, cartLines, picture } from './routes-shop.js';
import { payMethods, saleState, METHOD_NAMES } from './settings.js';
import { STATUS, itemsOf, createOrder, startStripe, releaseStripe, sendBankConfirmation, shippingFor, bankText, footer } from './orders.js';

const MIN = 10;
export function accountRoutes(ctx) {
  const r = express.Router();
  const { db, limiter } = ctx;
  const need = (req, res, next) => (req.shop.user ? next() : res.redirect(303, `/anmelden${req.path === '/kasse' ? '?weiter=kasse' : ''}`));
  const sheet = (req, title, body) => page(req, { title, noindex: true, body: html`<div class="sheet narrow"><h1>${title}</h1>${body}</div>` });
  const makeToken = (kind, userId, hours) => {
    const t = token();
    db.run('DELETE FROM tokens WHERE kind=? AND user_id=?', kind, userId);
    db.run('INSERT INTO tokens VALUES (?,?,?,?)', sha(t), kind, userId, Date.now() + hours * 3600_000);
    return t;
  };
  const findToken = (kind, t) => db.get('SELECT * FROM tokens WHERE hash=? AND kind=? AND expires>?', sha(str(t)), kind, Date.now());
  const sendVerify = (u) => ctx.mail(u.email, 'Bitte bestätige deine E-Mail', `Hi ${u.name},\n\nmit diesem Link bestätigst du dein Konto. Er gilt 48 Stunden:\n${ctx.cfg.baseUrl}/bestaetigen?t=${makeToken('verify', u.id, 48)}\n\nDu hast dich nicht angemeldet? Dann ignoriere diese Mail.\n${footer(ctx)}`);

  // --- Registrieren ---
  const regForm = (req, v = {}, error = '') => sheet(req, 'Konto anlegen', html`${notice(error)}
<form method="post" action="/registrieren" class="form"><label>Name<input name="name" value="${v.name}" autocomplete="name" required maxlength="100"></label>
<label>E-Mail<input type="email" name="email" value="${v.email}" autocomplete="email" required maxlength="200"></label>
<label>Passwort<input type="password" name="password" autocomplete="new-password" required minlength="${MIN}" maxlength="200"><small>Mindestens ${MIN} Zeichen</small></label>
<button class="btn">Konto anlegen</button></form><p>Wie wir mit deinen Daten umgehen, steht unter <a href="/datenschutz">Datenschutz</a>.</p><p>Schon ein Konto? <a href="/anmelden">Anmelden</a></p>`);
  r.get('/registrieren', (req, res) => res.send(regForm(req)));
  r.post('/registrieren', async (req, res) => {
    const v = { name: str(req.body.name, 100).replace(/\s+/g, ' '), email: str(req.body.email).toLowerCase() };
    const pw = typeof req.body.password === 'string' ? req.body.password : '';
    if (!limiter.ok(`reg:${req.ip}`, 10, 60)) throw fail(429, 'Zu viele Versuche. Bitte probier es in einer Stunde noch einmal.');
    if (!v.name || !isEmail(v.email)) return res.status(400).send(regForm(req, v, 'Bitte gib Namen und eine gültige E-Mail an.'));
    if (pw.length < MIN || pw.length > 200) return res.status(400).send(regForm(req, v, `Das Passwort braucht mindestens ${MIN} Zeichen.`));
    const hash = await hashPassword(pw);
    const old = db.get('SELECT * FROM users WHERE email=?', v.email);
    // Nach außen sieht beides gleich aus, damit niemand fremde Adressen abfragen kann.
    if (old) ctx.mail(old.email, 'Du hast schon ein Konto', `Hi ${old.name},\n\ngerade wollte sich jemand mit deiner E-Mail registrieren. Du hast aber schon ein Konto.\nAnmelden: ${ctx.cfg.baseUrl}/anmelden\nPasswort vergessen: ${ctx.cfg.baseUrl}/passwort\n${footer(ctx)}`);
    else {
      const { lastInsertRowid: id } = db.run('INSERT INTO users (email,name,pass,created) VALUES (?,?,?,?)', v.email, v.name, hash, Date.now());
      sendVerify({ id, ...v });
    }
    res.send(sheet(req, 'Schau in dein Postfach', html`<p>Wir haben eine Mail an ${v.email} geschickt. Klick auf den Link darin, dann kannst du dich anmelden.</p><p>Nichts da? Schau auch im Spam-Ordner nach.</p>`));
  });
  r.get('/bestaetigen', (req, res) => {
    const t = findToken('verify', req.query.t);
    if (!t) throw fail(400, 'Der Link ist abgelaufen oder wurde schon benutzt. Melde dich an, dann bekommst du einen neuen.');
    db.run('UPDATE users SET verified=1 WHERE id=?', t.user_id);
    db.run('DELETE FROM tokens WHERE hash=?', t.hash);
    res.redirect(303, '/anmelden?neu=1');
  });

  // --- Anmelden ---
  const loginForm = (req, email = '', error = '') => sheet(req, 'Anmelden', html`${notice(error)}${req.query.neu && notice('Deine E-Mail ist bestätigt. Du kannst dich jetzt anmelden.', 'ok')}${req.query.weiter && !error && html`<p>Zum Bestellen brauchst du ein Konto.</p>`}
<form method="post" action="/anmelden${req.query.weiter && '?weiter=kasse'}" class="form">
<label>E-Mail<input type="email" name="email" value="${email}" autocomplete="email" required></label>
<label>Passwort<input type="password" name="password" autocomplete="current-password" required></label>
<button class="btn">Anmelden</button></form><p><a href="/passwort">Passwort vergessen?</a></p><p>Noch kein Konto? <a href="/registrieren">Konto anlegen</a></p>`);
  r.get('/anmelden', (req, res) => (req.shop.user ? res.redirect('/konto') : res.send(loginForm(req))));
  r.post('/anmelden', async (req, res) => {
    const email = str(req.body.email).toLowerCase();
    const pw = typeof req.body.password === 'string' ? req.body.password.slice(0, 200) : '';
    if (!limiter.ok(`login:${req.ip}`, 30, 15) || !limiter.ok(`login:${req.ip}:${email}`, 6, 15) || !limiter.ok(`login:${email}`, 40, 60)) {
      return res.status(429).send(loginForm(req, email, 'Zu viele Versuche. Bitte warte 15 Minuten oder setz dein Passwort zurück.'));
    }
    const u = db.get('SELECT * FROM users WHERE email=?', email);
    if (!(await checkPassword(pw, u?.pass))) return res.status(401).send(loginForm(req, email, 'E-Mail oder Passwort stimmt nicht.'));
    if (!u.verified) {
      if (limiter.ok(`verify:${email}`, 3, 60)) sendVerify(u);
      return res.status(403).send(loginForm(req, email, 'Bitte bestätige zuerst deine E-Mail. Wir haben dir einen neuen Link geschickt.'));
    }
    limiter.reset(`login:${req.ip}:${email}`);
    startSession(ctx, res, 'user', u.id);
    res.redirect(303, req.query.weiter === 'kasse' ? '/kasse' : '/konto');
  });
  r.post('/abmelden', (req, res) => { endSession(ctx, req, res, 'user'); res.redirect(303, '/'); });

  // --- Passwort vergessen ---
  r.get('/passwort', (req, res) => res.send(sheet(req, 'Passwort vergessen', html`<p>Wir schicken dir einen Link, mit dem du ein neues Passwort setzt.</p><form method="post" class="form"><label>E-Mail<input type="email" name="email" autocomplete="email" required></label><button class="btn">Link schicken</button></form>`)));
  r.post('/passwort', (req, res) => {
    const email = str(req.body.email).toLowerCase();
    if (!limiter.ok(`reset:${req.ip}`, 10, 60)) throw fail(429, 'Zu viele Versuche. Bitte probier es später noch einmal.');
    const u = db.get('SELECT * FROM users WHERE email=?', email);
    if (u && limiter.ok(`reset:${email}`, 3, 60)) ctx.mail(email, 'Neues Passwort setzen', `Hi ${u.name},\n\nhier setzt du ein neues Passwort. Der Link gilt eine Stunde:\n${ctx.cfg.baseUrl}/passwort/neu?t=${makeToken('reset', u.id, 1)}\n\nWarst du das nicht? Dann ignoriere diese Mail.\n${footer(ctx)}`);
    res.send(sheet(req, 'Schau in dein Postfach', html`<p>Falls es zu dieser E-Mail ein Konto gibt, ist der Link unterwegs.</p>`));
  });
  const newPw = (req, t, error = '') => sheet(req, 'Neues Passwort', html`${notice(error)}<form method="post" action="/passwort/neu" class="form"><input type="hidden" name="t" value="${t}"><label>Neues Passwort<input type="password" name="password" autocomplete="new-password" required minlength="${MIN}" maxlength="200"><small>Mindestens ${MIN} Zeichen</small></label><button class="btn">Passwort speichern</button></form>`);
  r.get('/passwort/neu', (req, res) => res.send(newPw(req, str(req.query.t))));
  r.post('/passwort/neu', async (req, res) => {
    const pw = typeof req.body.password === 'string' ? req.body.password : '';
    if (!limiter.ok(`newpw:${req.ip}`, 20, 60)) throw fail(429, 'Zu viele Versuche.');
    if (pw.length < MIN || pw.length > 200) return res.status(400).send(newPw(req, str(req.body.t), `Das Passwort braucht mindestens ${MIN} Zeichen.`));
    const hash = await hashPassword(pw);
    const t = findToken('reset', req.body.t);
    if (!t) throw fail(400, 'Der Link ist abgelaufen. Bitte fordere einen neuen an.');
    db.tx(() => {
      db.run('UPDATE users SET pass=?, verified=1 WHERE id=?', hash, t.user_id);
      db.run('DELETE FROM tokens WHERE user_id=?', t.user_id);
      db.run("DELETE FROM sessions WHERE kind='user' AND owner=?", t.user_id);
    });
    res.redirect(303, '/anmelden');
  });

  // --- Konto ---
  r.get('/konto', need, (req, res) => {
    const u = req.shop.user;
    const orders = db.all('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC', u.id);
    res.send(page(req, {
      title: 'Dein Konto', noindex: true, body: html`<div class="sheet"><h1>Hi ${u.name}</h1>
<h2>Bestellungen</h2>${orders.length ? html`<ul class="orders">${orders.map((o) => html`<li><a href="/bestellung/${o.number}"><strong>${o.number}</strong><span>${date(o.created)}</span><span>${STATUS[o.status]}</span><b>${euro(o.total)}</b></a></li>`)}</ul>` : html`<p>Du hast noch nichts bestellt.</p>`}
<h2>Angemeldet als</h2><p>${u.email}</p><form method="post" action="/abmelden"><button class="btn line">Abmelden</button></form>
<h2>Passwort ändern</h2><p><a href="/passwort">Link zum Ändern anfordern</a></p>
<details><summary>Konto löschen</summary><p>Dein Konto wird sofort gelöscht. Bestellungen und Rechnungen müssen wir aus steuerlichen Gründen weiter aufbewahren.</p>
<form method="post" action="/konto/loeschen" class="form"><label>Passwort zur Bestätigung<input type="password" name="password" autocomplete="current-password" required></label><button class="btn line">Konto endgültig löschen</button></form></details></div>`,
    }));
  });
  r.post('/konto/loeschen', need, async (req, res) => {
    const u = req.shop.user;
    if (!limiter.ok(`del:${u.id}`, 5, 15)) throw fail(429, 'Zu viele Versuche. Bitte warte 15 Minuten.');
    if (!(await checkPassword(str(req.body.password), u.pass))) throw fail(401, 'Das Passwort stimmt nicht.');
    if (db.get("SELECT 1 FROM orders WHERE user_id=? AND status IN ('pending','paid')", u.id)) throw fail(409, 'Du hast noch eine laufende Bestellung. Danach kannst du dein Konto löschen.');
    db.run("DELETE FROM sessions WHERE kind='user' AND owner=?", u.id);
    db.run('DELETE FROM users WHERE id=?', u.id);
    endSession(ctx, req, res, 'user');
    res.redirect(303, '/');
  });

  // --- Kasse ---
  const checkout = (req, v, error = '') => {
    const s = req.shop.settings;
    const lines = cartLines(db, readCart(req));
    const subtotal = lines.reduce((a, l) => a + l.price * l.qty, 0);
    const shipping = shippingFor(s, subtotal);
    const f = (label, name, ac, extra = '') => html`<label>${label}<input name="${name}" value="${v[name]}" autocomplete="${ac}" required maxlength="100"${raw(extra)}></label>`;
    return page(req, {
      title: 'Kasse', noindex: true, cls: 'checkout', body: html`<div class="sheet"><h1>Kasse</h1>${notice(error)}
<form method="post" action="/kasse" class="split form"><div><h2>Lieferadresse</h2>
${f('Vor- und Nachname', 'name', 'name')}${f('Straße und Hausnummer', 'street', 'street-address')}
<div class="two">${f('PLZ', 'zip', 'postal-code', ' inputmode="numeric" pattern="[0-9]{5}"')}${f('Ort', 'city', 'address-level2')}</div><p class="fine">Wir liefern nur innerhalb Deutschlands.</p>
<h2>Zahlungsart</h2><div class="methods">${payMethods(s, ctx).map((m) => html`<label><input type="radio" name="method" value="${m.id}" required${v.method === m.id && raw(' checked')}><span><strong>${m.name}</strong>${m.hint}</span></label>`)}</div></div>
<div class="summary"><h2>Deine Bestellung</h2><ul class="lines small">${lines.map((l) => html`<li><span class="thumb">${picture(l, 400)}</span><div><strong>${l.name}</strong><span>Größe ${l.size}, ${l.qty} Stück</span></div><b>${euro(l.price * l.qty)}</b></li>`)}</ul>
<dl class="sum"><dt>Zwischensumme</dt><dd>${euro(subtotal)}</dd><dt>Versand</dt><dd>${euro(shipping)}</dd><dt class="total">Gesamt</dt><dd class="total">${euro(subtotal + shipping)}</dd></dl>
<p class="fine">${s.small_business === '1' ? 'Gemäß § 19 UStG ohne Umsatzsteuer.' : 'Inkl. 19 % MwSt.'} Es gelten unsere <a href="/agb" target="_blank">AGB</a>. Hier findest du die <a href="/widerruf" target="_blank">Widerrufsbelehrung</a>.</p>
<input type="hidden" name="total" value="${subtotal + shipping}"><button class="btn">Zahlungspflichtig bestellen</button></div></form></div>`,
    });
  };
  r.get('/kasse', need, (req, res) => {
    if (!cartLines(db, readCart(req)).length) return res.redirect('/warenkorb');
    if (!saleState(req.shop.settings).open) throw fail(409, 'Der Verkauf ist gerade nicht offen.');
    const last = db.get('SELECT name,street,zip,city FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 1', req.shop.user.id);
    res.send(checkout(req, last || { name: req.shop.user.name }));
  });
  r.post('/kasse', need, async (req, res) => {
    const v = { name: str(req.body.name, 100), street: str(req.body.street, 100), zip: str(req.body.zip, 5), city: str(req.body.city, 100), method: str(req.body.method, 10) };
    const user = req.shop.user;
    if (!limiter.ok(`order:${user.id}`, 15, 60)) throw fail(429, 'Zu viele Bestellversuche. Bitte warte kurz.');
    if (!v.name || !/\d/.test(v.street) || !/^\d{5}$/.test(v.zip) || !v.city) return res.status(400).send(checkout(req, v, 'Bitte prüfe deine Adresse. Die Hausnummer und eine PLZ mit fünf Ziffern müssen dabei sein.'));
    try {
      // Eine angefangene, nicht bezahlte Online-Zahlung wird vorher freigegeben.
      for (const o of db.all("SELECT * FROM orders WHERE user_id=? AND status='pending' AND method!='bank' AND stripe_session IS NOT NULL", user.id)) if (ctx.stripe) await releaseStripe(ctx, o);
      const order = createOrder(ctx, { user, address: v, method: v.method, cart: readCart(req), expectedTotal: int9(req.body.total) });
      const url = v.method === 'bank' ? `/bestellung/${order.number}?danke=1` : await startStripe(ctx, order);
      if (v.method === 'bank') sendBankConfirmation(ctx, order);
      writeCart(ctx, res, []);
      res.redirect(303, url);
    } catch (e) {
      if (!e.expose) throw e;
      res.status(e.status).send(checkout(req, v, e.message));
    }
  });
  const own = (req) => {
    const o = db.get('SELECT * FROM orders WHERE number=? AND user_id=?', str(req.params.nr, 20), req.shop.user.id);
    if (!o) throw fail(404, 'Diese Bestellung gibt es nicht.');
    return o;
  };
  r.get('/kasse/abgebrochen/:nr', need, async (req, res) => {
    const o = own(req);
    if (o.status === 'pending' && o.method !== 'bank' && ctx.stripe) {
      if (await releaseStripe(ctx, o)) writeCart(ctx, res, itemsOf(db, o.id).map((i) => ({ id: i.variant_id, qty: i.qty })));
      else return res.redirect(303, `/bestellung/${o.number}`);
    }
    res.redirect(303, '/warenkorb');
  });

  r.get('/bestellung/:nr', need, (req, res) => {
    const o = own(req);
    const s = req.shop.settings;
    const waiting = o.status === 'pending' && o.method !== 'bank';
    res.send(page(req, {
      title: `Bestellung ${o.number}`, noindex: true, body: html`<div class="sheet"><h1>${req.query.danke && o.status !== 'cancelled' ? 'Danke für deine Bestellung' : `Bestellung ${o.number}`}</h1>
<p><strong>${STATUS[o.status]}</strong>, bestellt am ${dateTime(o.created)}${req.query.danke && `, Nummer ${o.number}`}</p>
${waiting && notice('Wir warten noch auf die Bestätigung der Zahlung. Das dauert meist nur ein paar Sekunden. Lade die Seite dann neu.', 'ok')}
${o.status === 'pending' && o.method === 'bank' && html`<div class="bank pre">${bankText(s, o)}</div>`}
${o.tracking && html`<p>Sendungsnummer: <strong>${o.tracking}</strong></p>`}
<ul class="lines small">${itemsOf(db, o.id).map((i) => html`<li><div><strong>${i.name}</strong><span>Größe ${i.size}, ${i.qty} Stück</span></div><b>${euro(i.price * i.qty)}</b></li>`)}</ul>
<dl class="sum"><dt>Versand</dt><dd>${euro(o.shipping)}</dd><dt class="total">Gesamt</dt><dd class="total">${euro(o.total)}</dd></dl>
<h2>Lieferung an</h2><p class="pre">${o.name}\n${o.street}\n${o.zip} ${o.city}</p><h2>Zahlungsart</h2><p>${METHOD_NAMES[o.method]}</p>
<p class="row">${o.invoice_no && html`<a class="btn line" href="/bestellung/${o.number}/rechnung">Rechnung</a>`}<a class="btn line" href="/widerrufen?nr=${o.number}">Vertrag widerrufen</a></p></div>`,
    }));
  });
  r.get('/bestellung/:nr/rechnung', need, (req, res) => {
    const o = own(req);
    if (!o.invoice_no) throw fail(404, 'Die Rechnung gibt es, sobald bezahlt ist.');
    res.send(page(req, { title: `Rechnung ${o.invoice_no}`, noindex: true, cls: 'print', body: invoice(db, o) }));
  });
  return r;
}
const int9 = (v) => (/^\d{1,9}$/.test(str(v)) ? Number(v) : -1);

export function invoice(db, o) {
  const s = JSON.parse(o.invoice_seller);
  const vat = o.total - Math.round((o.total * 100) / (100 + o.vat_rate));
  return html`<article class="sheet invoice"><p class="pre">${[s.company, s.owner, s.street, s.city, s.email, s.vat_id && `USt-IdNr.: ${s.vat_id}`].filter(Boolean).join('\n')}</p>
<h1>Rechnung ${o.invoice_no}</h1><p class="pre">${o.name}\n${o.street}\n${o.zip} ${o.city}</p>
<p>Rechnungsdatum: ${date(o.paid)}<br>Bestellung: ${o.number} vom ${date(o.created)}<br>Lieferdatum: ${o.shipped ? date(o.shipped) : 'folgt nach Versand'}</p>
<table><thead><tr><th>Artikel</th><th>Menge</th><th>Einzelpreis</th><th>Summe</th></tr></thead><tbody>
${itemsOf(db, o.id).map((i) => html`<tr><td>${i.name}, ${i.size}</td><td>${i.qty}</td><td>${euro(i.price)}</td><td>${euro(i.price * i.qty)}</td></tr>`)}
<tr><td>Versand</td><td>1</td><td>${euro(o.shipping)}</td><td>${euro(o.shipping)}</td></tr></tbody></table>
<dl class="sum">${o.vat_rate > 0 && html`<dt>Netto</dt><dd>${euro(o.total - vat)}</dd><dt>${o.vat_rate} % MwSt.</dt><dd>${euro(vat)}</dd>`}<dt class="total">Gesamt</dt><dd class="total">${euro(o.total)}</dd></dl>
<p>${!o.vat_rate && 'Gemäß § 19 UStG wird keine Umsatzsteuer berechnet. '}Betrag bereits bezahlt per ${METHOD_NAMES[o.method]}.${o.status === 'refunded' && ' Diese Bestellung wurde erstattet.'}</p>
<button class="btn line noprint" data-print>Drucken oder als PDF sichern</button></article>`;
}
