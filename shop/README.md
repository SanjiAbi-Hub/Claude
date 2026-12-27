# EZY Shop

Eigener Shop mit Kundenkonto, Warenkorb, Kasse, limitiertem Bestand und Verwaltung.

## Lokal ausprobieren
Node.js ab Version 22.13 installieren, dann in diesem Ordner:

    npm install
    npm run admin     # Admin anlegen, braucht eine Authenticator-App
    npm start         # http://localhost:3000, Verwaltung unter /admin

Ohne Mailserver landen alle Mails als Textdatei in `data/outbox`. Dort steht auch der Link zum Bestätigen eines Kontos.

## Online stellen
1. Kleinen Linux-Server mieten (2 GB RAM reichen), Docker installieren.
2. Domain kaufen und den A-Eintrag auf die IP des Servers zeigen lassen.
3. Diesen Ordner auf den Server kopieren, `.env.example` nach `.env` kopieren und ausfüllen.
4. `docker compose up -d --build` starten. HTTPS richtet sich selbst ein.
5. Admin anlegen: `docker compose exec shop node scripts/admin.js`
6. In der Verwaltung Firmendaten, Bankdaten, Rechtstexte und den Drop-Start eintragen, dann „Shop ist offen“ anhaken.

Update: neuen Stand auf den Server holen, dann noch einmal `docker compose up -d --build`.

## Stripe (Karte, Apple Pay, Klarna, PayPal)
1. Konto bei Stripe anlegen, unter Zahlungsmethoden Klarna und PayPal aktivieren.
2. Webhook anlegen: `https://deine-domain.de/stripe/webhook` mit den Ereignissen
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed`, `checkout.session.expired`.
3. Geheimen Schlüssel und Webhook-Schlüssel in `.env` eintragen, neu starten.
4. Zuerst mit den Test-Schlüsseln jede Zahlungsart einmal durchspielen.

## Schutz der Verwaltung
- Anmeldung mit Passwort und Einmalcode, jeder Code gilt nur einmal.
- Nach 5 Versuchen 15 Minuten Pause, Mail bei jeder Anmeldung.
- Sitzung endet nach 30 Minuten ohne Aktivität, spätestens nach 8 Stunden.
- Bankdaten und Firmen-E-Mail lassen sich nur mit frischem Einmalcode ändern.
- Admins kann man nur direkt auf dem Server anlegen.
- Protokoll über alle Änderungen. Mit `ADMIN_IPS` lässt sich der Zugang auf feste IPs begrenzen.

Handy verloren oder Passwort vergessen: Schritt 5 mit derselben E-Mail wiederholen.

## Sicherung
Täglich entsteht eine Kopie der Datenbank unter `/data/backups` (14 Tage). Sie liegt auf demselben Server, also regelmäßig samt `/data/uploads` woanders hin kopieren. `APP_SECRET` getrennt sicher aufbewahren.

## Tests

    npm test
