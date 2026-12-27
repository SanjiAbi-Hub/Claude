import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Alle Zeitangaben im Shop sind deutsche Zeit.
process.env.TZ = 'Europe/Berlin';

export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const dataDir = path.resolve(env.DATA_DIR || path.join(ROOT, 'data'));
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });

  let secret = env.APP_SECRET || '';
  if (!secret && !production) {
    // Lokal wird einmalig ein Schlüssel erzeugt und wiederverwendet.
    const file = path.join(dataDir, 'dev-secret');
    if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
    secret = fs.readFileSync(file, 'utf8');
  }
  const baseUrl = new URL(env.BASE_URL || 'http://localhost:3000').origin;
  const problems = [];
  if (secret.length < 32) problems.push('APP_SECRET fehlt oder ist kürzer als 32 Zeichen.');
  if (production && !baseUrl.startsWith('https://')) problems.push('BASE_URL muss mit https:// beginnen.');
  if (production && !env.SMTP_HOST) problems.push('SMTP_HOST fehlt. Ohne E-Mail kann sich niemand registrieren.');
  if (production && !env.MAIL_FROM) problems.push('MAIL_FROM fehlt.');
  if (env.STRIPE_SECRET_KEY && !env.STRIPE_WEBHOOK_SECRET) problems.push('STRIPE_WEBHOOK_SECRET fehlt.');
  const adminPath = env.ADMIN_PATH || '/admin';
  if (!/^\/[a-z0-9-]{3,60}$/.test(adminPath)) problems.push('ADMIN_PATH muss so aussehen: /mein-admin');
  if (problems.length) throw new Error('Konfiguration unvollständig:\n- ' + problems.join('\n- '));

  return {
    production, dataDir, secret, baseUrl, adminPath,
    secure: baseUrl.startsWith('https://'),
    port: Number(env.PORT || 3000),
    trustProxy: Number(env.TRUST_PROXY || 0),
    adminIps: (env.ADMIN_IPS || '').split(',').map((s) => s.trim()).filter(Boolean),
    stripeKey: env.STRIPE_SECRET_KEY || '',
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
    smtp: env.SMTP_HOST ? {
      host: env.SMTP_HOST, port: Number(env.SMTP_PORT || 587), secure: env.SMTP_PORT === '465',
      requireTLS: env.SMTP_PORT !== '465',
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    } : null,
    mailFrom: env.MAIL_FROM || 'EZY <shop@localhost>',
  };
}
