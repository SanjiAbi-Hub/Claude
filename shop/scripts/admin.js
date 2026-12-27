// Legt einen Admin an oder setzt seinen Zugang neu. Geht nur direkt auf dem Server.
import path from 'node:path';
import readline from 'node:readline';
import qrcode from 'qrcode-terminal';
import { ROOT, loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { hashPassword, newTotpSecret, encrypt, useTotp } from '../src/security.js';
import { isEmail } from '../src/util.js';

try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* freiwillig */ }
const cfg = loadConfig();
const db = openDb(path.join(cfg.dataDir, 'shop.db'));

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let hidden = false;
const write = rl._writeToOutput?.bind(rl);
if (write) rl._writeToOutput = (s) => { if (!hidden) write(s); };
const lines = rl[Symbol.asyncIterator]();
async function ask(q, hide = false) {
  process.stdout.write(q);
  hidden = hide;
  const { value, done } = await lines.next();
  hidden = false;
  if (hide) process.stdout.write('\n');
  if (done) { console.log('\nAbgebrochen, nichts gespeichert.'); process.exit(1); }
  return value;
}

const email = (await ask('E-Mail des Admins: ')).trim().toLowerCase();
if (!isEmail(email)) { console.log('Das ist keine gültige E-Mail.'); process.exit(1); }
const pw = await ask('Passwort (mindestens 14 Zeichen, unsichtbar beim Tippen): ', true);
if (pw.length < 14) { console.log('Zu kurz.'); process.exit(1); }
if (pw !== await ask('Passwort wiederholen: ', true)) { console.log('Die Passwörter sind nicht gleich.'); process.exit(1); }

const secret = newTotpSecret();
const totp = encrypt(secret, cfg.secret);
console.log('\nScanne den Code mit einer Authenticator-App (z. B. Google Authenticator, 2FAS, Apple Passwörter):\n');
qrcode.generate(`otpauth://totp/${encodeURIComponent(`EZY Shop:${email}`)}?secret=${secret}&issuer=${encodeURIComponent('EZY Shop')}`, { small: true });
console.log(`\nOder von Hand eingeben: ${secret}\n`);

const hash = await hashPassword(pw);
const code = await ask('Aktueller Code aus der App: ');
// Erst speichern, wenn die App nachweislich funktioniert.
db.raw.exec('BEGIN IMMEDIATE');
db.run('INSERT INTO admins (email,pass,totp,last_step,created) VALUES (?,?,?,0,?) ON CONFLICT(email) DO UPDATE SET pass=excluded.pass, totp=excluded.totp, last_step=0', email, hash, totp, Date.now());
const a = db.get('SELECT * FROM admins WHERE email=?', email);
if (!useTotp(db, a, code, cfg.secret)) {
  db.raw.exec('ROLLBACK');
  console.log('Der Code stimmt nicht. Nichts gespeichert, bitte noch einmal starten.');
  process.exit(1);
}
db.run("DELETE FROM sessions WHERE kind='admin' AND owner=?", a.id);
db.raw.exec('COMMIT');
console.log(`Fertig. Anmelden unter ${cfg.baseUrl}${cfg.adminPath} (warte auf den nächsten Code, jeder gilt nur einmal).`);
process.exit(0);
