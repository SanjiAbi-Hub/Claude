import path from 'node:path';
import fs from 'node:fs';
import Stripe from 'stripe';
import { ROOT, loadConfig } from './config.js';
import { openDb, seed } from './db.js';
import { createMailer } from './mail.js';
import { createApp } from './app.js';
import { sweep } from './orders.js';
import { cleanSessions } from './security.js';

try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* .env ist freiwillig */ }
let cfg;
try { cfg = loadConfig(); } catch (e) { console.error(e.message); process.exit(1); }

const db = openDb(path.join(cfg.dataDir, 'shop.db'));
seed(db);
const ctx = { cfg, db, mail: createMailer(cfg), stripe: cfg.stripeKey ? new Stripe(cfg.stripeKey) : null };
const server = createApp(ctx).listen(cfg.port, () => {
  console.log(`Shop läuft: ${cfg.baseUrl}\nVerwaltung: ${cfg.baseUrl}${cfg.adminPath}`);
  if (!db.get('SELECT 1 FROM admins')) console.log('Noch kein Admin angelegt. Bitte ausführen: npm run admin');
});

// Tägliche Sicherung, die letzten 14 bleiben liegen.
function backup() {
  const dir = path.join(cfg.dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `shop-${new Date().toLocaleDateString('sv-SE')}.db`);
  if (fs.existsSync(file)) return;
  db.raw.prepare('VACUUM INTO ?').run(file);
  fs.chmodSync(file, 0o600);
  for (const f of fs.readdirSync(dir).filter((f) => /^shop-.*\.db$/.test(f)).sort().slice(0, -14)) fs.rmSync(path.join(dir, f));
}
let busy = false;
async function minute() {
  if (busy) return;
  busy = true;
  try { await sweep(ctx); cleanSessions(db); backup(); } catch (e) { console.error('[jobs]', e); } finally { busy = false; }
}
minute();
setInterval(minute, 60_000);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
