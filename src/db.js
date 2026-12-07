const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'app.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS certs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT UNIQUE NOT NULL,
  email TEXT,
  san TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  cert_dir TEXT,
  issued_at INTEGER,
  expiry INTEGER,
  last_renewed INTEGER,
  renew_count INTEGER DEFAULT 0,
  error TEXT,
  created_at INTEGER DEFAULT (strftime('%s','now'))
);
CREATE TABLE IF NOT EXISTS account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  prod_key TEXT,
  staging_key TEXT
);
`);

// ---------- settings ----------
const getSetting = (key, def = null) => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return def;
  try { return JSON.parse(row.value); } catch { return def; }
};
const setSetting = (key, value) => {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(value));
};

// ---------- account keys (ACME) ----------
const getAccountKeys = () => {
  const row = db.prepare('SELECT prod_key, staging_key FROM account WHERE id = 1').get();
  return row || { prod_key: null, staging_key: null };
};
const saveAccountKey = (which, pem) => {
  const col = which === 'staging' ? 'staging_key' : 'prod_key';
  const exists = db.prepare('SELECT 1 FROM account WHERE id = 1').get();
  if (exists) {
    db.prepare(`UPDATE account SET ${col} = ? WHERE id = 1`).run(pem);
  } else {
    db.prepare(`INSERT INTO account (id, ${col}) VALUES (1, ?)`).run(pem);
  }
};

// ---------- certs ----------
const listCerts = () =>
  db.prepare('SELECT * FROM certs ORDER BY created_at DESC').all();

const getCertByDomain = (domain) =>
  db.prepare('SELECT * FROM certs WHERE domain = ?').get(domain.toLowerCase());

const getCertById = (id) =>
  db.prepare('SELECT * FROM certs WHERE id = ?').get(id);

const upsertCert = (data) => {
  const d = (data.domain || '').toLowerCase();
  const existing = getCertByDomain(d);
  if (existing) {
    db.prepare(`
      UPDATE certs SET email=?, san=?, status=?, cert_dir=?, issued_at=?,
        expiry=?, last_renewed=?, renew_count=?, error=?
      WHERE id=?
    `).run(
      data.email ?? existing.email,
      data.san ?? existing.san,
      data.status ?? existing.status,
      data.cert_dir ?? existing.cert_dir,
      data.issued_at ?? existing.issued_at,
      data.expiry ?? existing.expiry,
      data.last_renewed ?? existing.last_renewed,
      data.renew_count ?? existing.renew_count,
      data.error ?? existing.error,
      existing.id
    );
    return getCertByDomain(d);
  }
  const info = db.prepare(`
    INSERT INTO certs (domain, email, san, status, cert_dir, issued_at, expiry, last_renewed, error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    d, data.email || null, data.san || null, data.status || 'pending',
    data.cert_dir || null, data.issued_at || null, data.expiry || null,
    data.last_renewed || null, data.error || null
  );
  return getCertById(info.lastInsertRowid);
};

const setCertStatus = (domain, status, error = null) => {
  db.prepare('UPDATE certs SET status=?, error=? WHERE domain=?')
    .run(status, error, domain.toLowerCase());
};

const deleteCert = (id) => {
  const row = getCertById(id);
  if (row && row.cert_dir && fs.existsSync(row.cert_dir)) {
    fs.rmSync(row.cert_dir, { recursive: true, force: true });
  }
  db.prepare('DELETE FROM certs WHERE id=?').run(id);
  return row;
};

module.exports = {
  db,
  DATA_DIR,
  getSetting, setSetting,
  getAccountKeys, saveAccountKey,
  listCerts, getCertByDomain, getCertById, upsertCert, setCertStatus, deleteCert,
};
