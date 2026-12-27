import nodemailer from 'nodemailer';
import fs from 'node:fs';
import path from 'node:path';

export function createMailer(cfg) {
  const smtp = cfg.smtp && nodemailer.createTransport(cfg.smtp);
  // Ein Mailfehler darf nie eine Bestellung abbrechen, deshalb wird er nur protokolliert.
  return async (to, subject, text) => {
    try {
      if (smtp) return await smtp.sendMail({ from: cfg.mailFrom, to, subject, text });
      const dir = path.join(cfg.dataDir, 'outbox');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`);
      fs.writeFileSync(file, `An: ${to}\nBetreff: ${subject}\n\n${text}\n`);
      console.log(`[mail] Kein SMTP eingestellt, Mail gespeichert: ${file}`);
    } catch (e) {
      console.error(`[mail] "${subject}" konnte nicht gesendet werden:`, e.message);
    }
  };
}
