import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, pass TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, pass TEXT NOT NULL, totp TEXT NOT NULL,
  last_step INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY, kind TEXT NOT NULL, owner INTEGER NOT NULL, csrf TEXT NOT NULL,
  created INTEGER NOT NULL, seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY, kind TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'shirt',
  price INTEGER NOT NULL, description TEXT NOT NULL DEFAULT '', material TEXT NOT NULL DEFAULT '',
  care TEXT NOT NULL DEFAULT '', size_info TEXT NOT NULL DEFAULT '', max_per_customer INTEGER NOT NULL DEFAULT 2,
  active INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS variants (
  id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  size TEXT NOT NULL, stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0), position INTEGER NOT NULL DEFAULT 0,
  UNIQUE (product_id, size));
CREATE TABLE IF NOT EXISTS images (
  id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  file TEXT NOT NULL, alt TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  email TEXT NOT NULL, status TEXT NOT NULL, method TEXT NOT NULL,
  name TEXT NOT NULL, street TEXT NOT NULL, zip TEXT NOT NULL, city TEXT NOT NULL,
  subtotal INTEGER NOT NULL, shipping INTEGER NOT NULL, total INTEGER NOT NULL, vat_rate INTEGER NOT NULL,
  stripe_session TEXT, stripe_intent TEXT, tracking TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
  invoice_no TEXT UNIQUE, invoice_seller TEXT, created INTEGER NOT NULL, expires INTEGER,
  paid INTEGER, shipped INTEGER);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER, variant_id INTEGER, name TEXT NOT NULL, size TEXT NOT NULL,
  price INTEGER NOT NULL, qty INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY, order_number TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL,
  message TEXT NOT NULL, created INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, ip TEXT NOT NULL, action TEXT NOT NULL);
`;

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
  db.exec(SCHEMA);
  const cache = new Map();
  const st = (sql) => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };
  return {
    raw: db,
    get: (sql, ...p) => st(sql).get(...p),
    all: (sql, ...p) => st(sql).all(...p),
    run: (sql, ...p) => st(sql).run(...p),
    // fn muss synchron sein: dann kann keine andere Anfrage dazwischenkommen.
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

// Beispielprodukte, nur beim allerersten Start.
export function seed(db) {
  if (db.get("SELECT 1 FROM settings WHERE key='seeded'")) return;
  db.tx(() => {
    const add = (slug, name, kind, price, description, pos) => {
      const { lastInsertRowid: id } = db.run(
        'INSERT INTO products (slug,name,kind,price,description,position,active,created) VALUES (?,?,?,?,?,?,1,?)',
        slug, name, kind, price, description, pos, Date.now());
      ['S', 'M', 'L', 'XL'].forEach((s, i) => db.run('INSERT INTO variants (product_id,size,stock,position) VALUES (?,?,?,?)', id, s, 10, i));
    };
    add('t-shirt', 'T-Shirt', 'shirt', 3499, 'Schwarzes Shirt mit großem Logo auf der Brust.', 0);
    add('shorts', 'Shorts', 'shorts', 3999, 'Kurze schwarze Sporthose mit Logo am Bein.', 1);
    db.run("INSERT INTO settings VALUES ('seeded','1')");
  });
}
