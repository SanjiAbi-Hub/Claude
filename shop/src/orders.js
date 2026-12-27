import crypto from 'node:crypto';
import { fail, euro, date, dateTime } from './util.js';
import { getSettings, payMethods, saleState, fillLegal, METHOD_NAMES } from './settings.js';

export const STATUS = { pending: 'Zahlung offen', paid: 'Bezahlt', shipped: 'Verschickt', cancelled: 'Storniert', refunded: 'Erstattet' };
export const itemsOf = (db, id) => db.all('SELECT * FROM order_items WHERE order_id=? ORDER BY id', id);
export const orderById = (db, id) => db.get('SELECT * FROM orders WHERE id=?', id);

const newNumber = () => 'EZY-' + Array.from(crypto.randomBytes(8), (b) => '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'[b & 31]).join('');

export function shippingFor(s, subtotal) {
  return Number(s.free_from) > 0 && subtotal >= Number(s.free_from) ? 0 : Number(s.shipping);
}

export function createOrder(ctx, { user, address, method, cart, expectedTotal }) {
  const { db } = ctx;
  return db.tx(() => {
    const s = getSettings(db);
    if (!saleState(s).open) throw fail(409, 'Der Verkauf ist gerade nicht offen.');
    if (!payMethods(s, ctx).some((m) => m.id === method)) throw fail(400, 'Bitte wähle eine Zahlungsart.');
    if (!cart.length) throw fail(409, 'Dein Warenkorb ist leer.');
    const perProduct = new Map();
    const lines = cart.map(({ id, qty }) => {
      const v = db.get('SELECT v.id, v.size, p.id pid, p.name, p.price, p.max_per_customer max FROM variants v JOIN products p ON p.id=v.product_id WHERE v.id=? AND p.active=1', id);
      if (!v) throw fail(409, 'Ein Artikel in deinem Warenkorb ist nicht mehr verfügbar.');
      perProduct.set(v.pid, { v, n: (perProduct.get(v.pid)?.n || 0) + qty });
      return { ...v, qty };
    });
    for (const [pid, { v, n }] of perProduct) {
      const had = db.get("SELECT COALESCE(SUM(i.qty),0) n FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.user_id=? AND i.product_id=? AND o.status NOT IN ('cancelled','refunded')", user.id, pid).n;
      if (had + n > v.max) throw fail(409, `${v.name}: Pro Person gibt es höchstens ${v.max} Stück${had ? `, du hast schon ${had} bestellt` : ''}.`);
    }
    // Bestand wird nur abgezogen, wenn wirklich noch genug da ist.
    for (const l of lines) {
      if (!db.run('UPDATE variants SET stock=stock-? WHERE id=? AND stock>=?', l.qty, l.id, l.qty).changes) throw fail(409, `${l.name} in ${l.size} ist leider nicht mehr in dieser Menge da.`);
    }
    const subtotal = lines.reduce((a, l) => a + l.price * l.qty, 0);
    const shipping = shippingFor(s, subtotal);
    if (expectedTotal !== subtotal + shipping) throw fail(409, 'Der Preis hat sich geändert. Bitte prüfe deine Bestellung noch einmal.');
    const now = Date.now();
    const expires = method === 'bank' ? now + Number(s.bank_days) * 86400_000 : now + 31 * 60_000;
    const { lastInsertRowid: id } = db.run(
      'INSERT INTO orders (number,user_id,email,status,method,name,street,zip,city,subtotal,shipping,total,vat_rate,created,expires) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      newNumber(), user.id, user.email, 'pending', method, address.name, address.street, address.zip, address.city,
      subtotal, shipping, subtotal + shipping, s.small_business === '1' ? 0 : 19, now, expires);
    for (const l of lines) db.run('INSERT INTO order_items (order_id,product_id,variant_id,name,size,price,qty) VALUES (?,?,?,?,?,?,?)', id, l.pid, l.id, l.name, l.size, l.price, l.qty);
    return orderById(db, id);
  });
}

const restock = (db, id) => { for (const i of itemsOf(db, id)) db.run('UPDATE variants SET stock=stock+? WHERE id=?', i.qty, i.variant_id); };

export function cancelOrder(ctx, id) {
  return ctx.db.tx(() => {
    const ok = ctx.db.run("UPDATE orders SET status='cancelled', expires=NULL WHERE id=? AND status='pending'", id).changes === 1;
    if (ok) restock(ctx.db, id);
    return ok;
  });
}

export function markPaid(ctx, id, intent = null) {
  const { db } = ctx;
  const done = db.tx(() => {
    const o = orderById(db, id);
    if (!o || !['pending', 'cancelled'].includes(o.status)) return false;
    let note = o.note;
    if (o.status === 'cancelled') {
      // Geld kam nach der Stornierung: Ware neu reservieren, sonst für den Admin markieren.
      let short = false;
      for (const i of itemsOf(db, id)) if (!db.run('UPDATE variants SET stock=stock-? WHERE id=? AND stock>=?', i.qty, i.variant_id, i.qty).changes) short = true;
      note = short ? 'ACHTUNG: Zahlung kam nach der Stornierung und der Bestand reicht nicht. Bitte Bestand prüfen oder erstatten.' : 'Zahlung kam nach der Stornierung, Ware wurde neu reserviert.';
    }
    const s = getSettings(db);
    const year = new Date().getFullYear();
    const last = db.get("SELECT MAX(CAST(substr(invoice_no,6) AS INTEGER)) n FROM orders WHERE invoice_no LIKE ?", `${year}-%`).n || 0;
    const seller = JSON.stringify({ company: s.company, owner: s.owner, street: s.street, city: s.city, email: s.email, vat_id: s.vat_id });
    db.run("UPDATE orders SET status='paid', paid=?, expires=NULL, note=?, stripe_intent=COALESCE(?,stripe_intent), invoice_no=?, invoice_seller=? WHERE id=?",
      Date.now(), note, intent, `${year}-${String(last + 1).padStart(4, '0')}`, seller, id);
    return true;
  });
  if (done) sendPaid(ctx, orderById(db, id));
  return done;
}

export function markShipped(ctx, id, tracking) {
  const ok = ctx.db.run("UPDATE orders SET status='shipped', shipped=?, tracking=? WHERE id=? AND status='paid'", Date.now(), tracking, id).changes === 1;
  if (ok) {
    const o = orderById(ctx.db, id);
    ctx.mail(o.email, `Deine Bestellung ${o.number} ist unterwegs`, `Hi ${o.name},\n\ndeine Bestellung ${o.number} ist verschickt.${tracking ? `\nSendungsnummer: ${tracking}` : ''}\n\n${ctx.cfg.baseUrl}/bestellung/${o.number}\n${footer(ctx)}`);
  }
  return ok;
}

export async function refundOrder(ctx, id, putBack) {
  const o = orderById(ctx.db, id);
  if (!o || !['paid', 'shipped'].includes(o.status)) return false;
  // Der feste Schlüssel verhindert doppelte Erstattungen.
  if (o.method !== 'bank') await ctx.stripe.refunds.create({ payment_intent: o.stripe_intent }, { idempotencyKey: `refund-${o.number}` });
  const ok = ctx.db.tx(() => {
    const changed = ctx.db.run("UPDATE orders SET status='refunded' WHERE id=? AND status IN ('paid','shipped')", id).changes === 1;
    if (changed && putBack) restock(ctx.db, id);
    return changed;
  });
  if (ok) ctx.mail(o.email, `Erstattung zu ${o.number}`, `Hi ${o.name},\n\nwir erstatten dir ${euro(o.total)} für die Bestellung ${o.number}. Bis das Geld da ist, kann es ein paar Tage dauern.\n${footer(ctx)}`);
  return ok;
}

// --- Stripe ---
export async function startStripe(ctx, order) {
  const items = itemsOf(ctx.db, order.id).map((i) => ({ quantity: i.qty, price_data: { currency: 'eur', unit_amount: i.price, product_data: { name: `${i.name}, Größe ${i.size}` } } }));
  if (order.shipping) items.push({ quantity: 1, price_data: { currency: 'eur', unit_amount: order.shipping, product_data: { name: 'Versand' } } });
  try {
    const session = await ctx.stripe.checkout.sessions.create({
      mode: 'payment', locale: 'de', payment_method_types: [order.method], line_items: items,
      customer_email: order.email, client_reference_id: order.number, metadata: { order: String(order.id) },
      payment_intent_data: { description: order.number, metadata: { order: String(order.id) } },
      expires_at: Math.ceil(order.expires / 1000),
      success_url: `${ctx.cfg.baseUrl}/bestellung/${order.number}?danke=1`,
      cancel_url: `${ctx.cfg.baseUrl}/kasse/abgebrochen/${order.number}`,
    }, { idempotencyKey: `checkout-${order.number}` });
    ctx.db.run('UPDATE orders SET stripe_session=? WHERE id=?', session.id, order.id);
    return session.url;
  } catch (e) {
    console.error('[stripe]', e.message);
    cancelOrder(ctx, order.id);
    throw fail(502, 'Die Zahlung konnte gerade nicht gestartet werden. Bitte versuch es noch einmal oder nimm eine andere Zahlungsart.');
  }
}

export function settleSession(ctx, session) {
  const o = ctx.db.get('SELECT * FROM orders WHERE stripe_session=?', session.id);
  if (!o || session.payment_status !== 'paid') return false;
  if (session.amount_total !== o.total || session.currency !== 'eur') {
    console.error(`[stripe] Betrag passt nicht zu ${o.number}`);
    return false;
  }
  return markPaid(ctx, o.id, typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id);
}

// Gibt eine offene Stripe-Bestellung frei. Fragt vorher bei Stripe nach, ob doch bezahlt wurde.
export async function releaseStripe(ctx, order) {
  if (!order.stripe_session) return cancelOrder(ctx, order.id);
  let session = await ctx.stripe.checkout.sessions.retrieve(order.stripe_session);
  if (session.status === 'open') session = await ctx.stripe.checkout.sessions.expire(order.stripe_session);
  if (session.status === 'complete') { settleSession(ctx, session); return false; }
  return cancelOrder(ctx, order.id);
}

export function handleStripeEvent(ctx, event) {
  const session = event.data.object;
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') settleSession(ctx, session);
  if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
    const o = ctx.db.get('SELECT id FROM orders WHERE stripe_session=?', session.id);
    if (o) cancelOrder(ctx, o.id);
  }
}

// Läuft jede Minute: abgelaufene Reservierungen wieder freigeben.
export async function sweep(ctx) {
  for (const o of ctx.db.all("SELECT * FROM orders WHERE status='pending' AND expires<?", Date.now() - 2 * 60_000)) {
    try {
      if (o.method === 'bank') {
        if (cancelOrder(ctx, o.id)) ctx.mail(o.email, `Bestellung ${o.number} storniert`, `Hi ${o.name},\n\nzu deiner Bestellung ${o.number} ist kein Geld eingegangen, deshalb haben wir sie storniert. Falls du schon überwiesen hast, melde dich bitte bei uns.\n${footer(ctx)}`);
      } else if (ctx.stripe) await releaseStripe(ctx, o);
    } catch (e) { console.error(`[sweep] ${o.number}:`, e.message); }
  }
}

// --- Mails ---
export function footer(ctx) {
  const s = getSettings(ctx.db);
  return `\n--\n${[s.company || s.brand, s.owner, s.street, s.city, s.email].filter(Boolean).join('\n')}`;
}
export function bankText(s, o) {
  return `Bitte überweise ${euro(o.total)} bis zum ${date(o.expires)}:\n\nEmpfänger: ${s.bank_owner}\nIBAN: ${s.bank_iban}${s.bank_bic ? `\nBIC: ${s.bank_bic}` : ''}\nVerwendungszweck: ${o.number}`;
}
function orderText(ctx, o) {
  return `${itemsOf(ctx.db, o.id).map((i) => `${i.qty} x ${i.name}, Größe ${i.size}: ${euro(i.price * i.qty)}`).join('\n')}\nVersand: ${euro(o.shipping)}\nGesamt: ${euro(o.total)} (${o.vat_rate ? `inkl. ${o.vat_rate} % MwSt.` : 'gemäß § 19 UStG ohne Umsatzsteuer'})\nZahlungsart: ${METHOD_NAMES[o.method]}\n\nLieferung an:\n${o.name}\n${o.street}\n${o.zip} ${o.city}`;
}
function legalText(ctx) {
  const s = getSettings(ctx.db);
  return `\n\n=== Widerrufsbelehrung ===\n\n${fillLegal(s.widerruf, s, ctx.cfg)}\n\n=== AGB ===\n\n${fillLegal(s.agb, s, ctx.cfg)}\n${footer(ctx)}`;
}
export function sendBankConfirmation(ctx, o) {
  ctx.mail(o.email, `Bestellbestätigung ${o.number}`, `Hi ${o.name},\n\ndanke für deine Bestellung ${o.number} vom ${dateTime(o.created)}. Die Teile sind für dich reserviert.\n\n${bankText(getSettings(ctx.db), o)}\n\n${orderText(ctx, o)}${legalText(ctx)}`);
}
function sendPaid(ctx, o) {
  const link = `\n\nBestellung und Rechnung: ${ctx.cfg.baseUrl}/bestellung/${o.number}`;
  if (o.method === 'bank') ctx.mail(o.email, `Zahlung zu ${o.number} ist da`, `Hi ${o.name},\n\ndein Geld ist angekommen. Wir machen dein Paket fertig.${link}\n${footer(ctx)}`);
  else ctx.mail(o.email, `Bestellbestätigung ${o.number}`, `Hi ${o.name},\n\ndanke für deine Bestellung ${o.number} vom ${dateTime(o.created)}. Die Zahlung ist da, wir machen dein Paket fertig.\n\n${orderText(ctx, o)}${link}${legalText(ctx)}`);
  const s = getSettings(ctx.db);
  if (s.email) ctx.mail(s.email, `Neue bezahlte Bestellung ${o.number}`, `${orderText(ctx, o)}${o.note ? `\n\n${o.note}` : ''}`);
}
