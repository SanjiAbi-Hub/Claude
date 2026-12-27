import express from 'express';
import path from 'node:path';
import { ROOT } from './config.js';
import { headers, sameOrigin, readSession, createLimiter } from './security.js';
import { getSettings } from './settings.js';
import { shopRoutes, readCart, cartLines } from './routes-shop.js';
import { accountRoutes } from './routes-account.js';
import { adminRoutes } from './routes-admin.js';
import { handleStripeEvent } from './orders.js';
import { page } from './layout.js';
import { html } from './util.js';

export function createApp(ctx) {
  ctx.limiter ??= createLimiter();
  const { cfg, db } = ctx;
  const app = express();
  app.locals.ctx = ctx;
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.trustProxy);
  app.use(headers(ctx));
  app.get('/gesund', (req, res) => { db.get('SELECT 1'); res.send('ok'); });

  // Stripe braucht den unveränderten Text, um die Unterschrift zu prüfen.
  app.post('/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), (req, res) => {
    if (!ctx.stripe) return res.sendStatus(404);
    let event;
    try { event = ctx.stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], cfg.stripeWebhookSecret); } catch { return res.status(400).send('Unterschrift ungültig'); }
    handleStripeEvent(ctx, event);
    res.json({ received: true });
  });

  const files = { index: false, dotfiles: 'deny', maxAge: cfg.production ? '1h' : 0 };
  app.use(express.static(path.join(ROOT, 'public'), files));
  app.use('/bilder', express.static(path.join(cfg.dataDir, 'uploads'), { ...files, maxAge: '365d', immutable: true }));

  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const session = readSession(ctx, req, 'user');
    req.shop = {
      settings: getSettings(db),
      user: session ? db.get('SELECT * FROM users WHERE id=?', session.owner) : null,
      cartCount: cartLines(db, readCart(req)).reduce((a, l) => a + l.qty, 0),
    };
    next();
  });
  app.use(sameOrigin(ctx));
  app.use(express.urlencoded({ extended: false, limit: '200kb', parameterLimit: 300 }));
  app.use((req, res, next) => { req.body ??= {}; next(); });

  app.use(cfg.adminPath, adminRoutes(ctx));
  app.use(shopRoutes(ctx));
  app.use(accountRoutes(ctx));
  app.use((req, res, next) => next(Object.assign(new Error('Diese Seite gibt es nicht.'), { status: 404, expose: true })));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const upload = err.name === 'MulterError';
    const status = upload ? 400 : err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) console.error(err);
    if (res.headersSent) return res.end();
    const text = upload ? 'Das Hochladen hat nicht geklappt. Erlaubt sind höchstens 8 Bilder mit je 12 MB.' : err.expose && status !== 500 ? err.message : status === 403 ? 'Das ist nicht erlaubt. Bitte lade die Seite neu.' : 'Da ist etwas schiefgelaufen. Bitte versuch es noch einmal.';
    if (!req.shop) return res.status(status).type('text').send(text);
    const back = req.admin ? 'Geh im Browser zurück, deine Eingaben sind dann noch da.' : html`<a href="/">Zur Startseite</a>`;
    res.status(status).send(page(req, { title: 'Hoppla', noindex: true, body: html`<div class="sheet narrow"><h1>${status === 404 ? 'Nicht gefunden' : 'Das hat nicht geklappt'}</h1><p>${text}</p><p>${back}</p></div>` }));
  });
  return app;
}
