import { html, raw } from './util.js';

const doc = ({ title, description, body, css, js, cls, noindex }) => '<!doctype html>\n' + html`<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${description && html`<meta name="description" content="${description}">`}
${noindex && raw('<meta name="robots" content="noindex">')}
<meta name="theme-color" content="#0b0c0e">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preload" href="/fonts/archivo.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/${css}">
<script src="/${js}" defer></script>
</head>
<body class="${cls}">
${body}
</body>
</html>`;

export function page(req, { title, description, body, cls = '', noindex }) {
  const { settings: s, user, cartCount } = req.shop;
  return doc({
    title: title ? `${title} | ${s.brand}` : `${s.brand} Sportswear`, description, css: 'style.css', js: 'app.js', cls, noindex,
    body: html`<a class="skip" href="#inhalt">Zum Inhalt</a>
<header class="top">
  <a class="brand" href="/"><img src="/logo.svg" alt="${s.brand}, zur Startseite" width="84" height="51"></a>
  <nav aria-label="Hauptmenü">
    <a href="/#drop">Drop</a>
    <a href="${user ? '/konto' : '/anmelden'}">${user ? 'Konto' : 'Anmelden'}</a>
    <a href="/warenkorb">Warenkorb${cartCount > 0 && html` <b class="count">${cartCount}</b>`}</a>
  </nav>
</header>
<main id="inhalt">${body}</main>
<footer class="foot">
  <img src="/logo.svg" alt="" width="180" height="109" loading="lazy">
  <nav aria-label="Rechtliches">
    <a href="/versand">Versand und Zahlung</a>
    <a href="/widerruf">Widerrufsbelehrung</a>
    <a href="/widerrufen"><b>Vertrag widerrufen</b></a>
    <a href="/agb">AGB</a>
    <a href="/datenschutz">Datenschutz</a>
    <a href="/impressum">Impressum</a>
  </nav>
  <p>${s.small_business === '1' ? 'Alle Preise sind Endpreise, zzgl. Versand. Gemäß § 19 UStG wird keine Umsatzsteuer ausgewiesen.' : 'Alle Preise inkl. MwSt., zzgl. Versand.'}</p>
</footer>`,
  });
}

export function adminPage(req, { title, body, bare }) {
  const base = req.app.locals.ctx.cfg.adminPath;
  const link = (href, name) => html`<a href="${base}${href}"${req.path === (href || '/') || (href && req.path.startsWith(href)) ? raw(' aria-current="page"') : ''}>${name}</a>`;
  return doc({
    title: `${title} | Verwaltung`, css: 'admin.css', js: 'admin.js', noindex: true, cls: bare ? 'bare' : '',
    body: bare ? body : html`<header><img src="/logo.svg" alt="" width="66" height="40">
<nav>${link('', 'Übersicht')}${link('/bestellungen', 'Bestellungen')}${link('/produkte', 'Produkte')}${link('/widerrufe', 'Widerrufe')}${link('/einstellungen', 'Einstellungen')}${link('/protokoll', 'Protokoll')}</nav>
<form method="post" action="${base}/abmelden">${csrf(req)}<button class="plain">Abmelden</button></form></header>
<main><h1>${title}</h1>${req.query.ok && html`<p class="msg ok" role="status">Gespeichert.</p>`}${body}</main>`,
  });
}
export const csrf = (req) => html`<input type="hidden" name="csrf" value="${req.admin.session.csrf}">`;
export const notice = (text, kind = 'bad') => text && html`<p class="msg ${kind}" role="${kind === 'bad' ? 'alert' : 'status'}">${text}</p>`;
