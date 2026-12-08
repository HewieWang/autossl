const path = require('path');
const fs = require('fs');

// 运行时数据保存在项目 data/ 目录（已加入 .gitignore），保证重启后证书记录不丢失
const DATA_DIR = process.env.SSL_DATA_DIR || path.join(process.env.TMPDIR || '/tmp', 'ssl-auto-apply', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const STORE_FILE = path.join(DATA_DIR, 'store.json');

function emptyStore() {
  return { seq: 0, settings: {}, certs: [], account: { prod_key: null, staging_key: null } };
}

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    return {
      seq: Number(data.seq) || 0,
      settings: data.settings || {},
      certs: Array.isArray(data.certs) ? data.certs : [],
      account: data.account || { prod_key: null, staging_key: null },
    };
  } catch (e) {
    return emptyStore();
  }
}

const store = load();

// 原子写入，降低进程异常退出导致文件损坏的风险
function persist() {
  const tmp = `${STORE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, STORE_FILE);
}

const nowSec = () => Math.floor(Date.now() / 1000);

// ---------- settings ----------
const getSetting = (key, def = null) => {
  return Object.prototype.hasOwnProperty.call(store.settings, key) ? store.settings[key] : def;
};

const setSetting = (key, value) => {
  store.settings[key] = value;
  persist();
};

// ---------- account keys (ACME) ----------
const getAccountKeys = () => ({
  prod_key: store.account.prod_key || null,
  staging_key: store.account.staging_key || null,
});

const saveAccountKey = (which, pem) => {
  store.account[which === 'staging' ? 'staging_key' : 'prod_key'] = pem;
  persist();
};

// ---------- certs ----------
const listCerts = () =>
  [...store.certs].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

const getCertByDomain = (domain) =>
  store.certs.find((c) => c.domain === String(domain || '').toLowerCase());

const getCertById = (id) => {
  const n = Number(id);
  return store.certs.find((c) => c.id === n);
};

const upsertCert = (data) => {
  const d = (data.domain || '').toLowerCase();
  const existing = getCertByDomain(d);
  if (existing) {
    existing.email = data.email ?? existing.email;
    existing.san = data.san ?? existing.san;
    existing.status = data.status ?? existing.status;
    existing.cert_dir = data.cert_dir ?? existing.cert_dir;
    existing.issued_at = data.issued_at ?? existing.issued_at;
    existing.expiry = data.expiry ?? existing.expiry;
    existing.last_renewed = data.last_renewed ?? existing.last_renewed;
    existing.renew_count = data.renew_count ?? existing.renew_count;
    existing.error = data.error ?? existing.error;
    persist();
    return existing;
  }
  store.seq += 1;
  const row = {
    id: store.seq,
    domain: d,
    email: data.email || null,
    san: data.san || null,
    status: data.status || 'pending',
    cert_dir: data.cert_dir || null,
    issued_at: data.issued_at || null,
    expiry: data.expiry || null,
    last_renewed: data.last_renewed || null,
    renew_count: data.renew_count || 0,
    error: data.error || null,
    created_at: nowSec(),
  };
  store.certs.push(row);
  persist();
  return row;
};

const setCertStatus = (domain, status, error = null) => {
  const row = getCertByDomain(domain);
  if (!row) return;
  row.status = status;
  row.error = error;
  persist();
};

const deleteCert = (id) => {
  const n = Number(id);
  const idx = store.certs.findIndex((c) => c.id === n);
  if (idx === -1) return undefined;
  const row = store.certs[idx];
  if (row.cert_dir && fs.existsSync(row.cert_dir)) {
    fs.rmSync(row.cert_dir, { recursive: true, force: true });
  }
  store.certs.splice(idx, 1);
  persist();
  return row;
};

module.exports = {
  DATA_DIR,
  getSetting, setSetting,
  getAccountKeys, saveAccountKey,
  listCerts, getCertByDomain, getCertById, upsertCert, setCertStatus, deleteCert,
};
