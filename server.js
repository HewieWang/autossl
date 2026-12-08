const path = require('path');
const express = require('express');
const {
  getSetting, setSetting,
  listCerts, getCertById, upsertCert, setCertStatus, deleteCert,
} = require('./src/db');
const { issueCert, getPendingChallenges, getToken } = require('./src/acme');
const { buildZip, sendFeishuText, sendTestEmail, notifyCert } = require('./src/mailer');
const scheduler = require('./src/scheduler');
const log = require('./src/logger');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

// ---------- 首次运行写入默认值 ----------
const DEFAULT_WEBHOOK_URL = 'https://open.feishu.cn/open-apis/bot/v2/hook/f76a5d16-baa8-4991-9953-7697f4c0131d';
const DEFAULT_WEBHOOK_SECRET = 'Objzv8tJ3RkSW2zKhfOuth';
if (!getSetting('webhook')) {
  setSetting('webhook', { url: DEFAULT_WEBHOOK_URL, secret: DEFAULT_WEBHOOK_SECRET });
}
if (!getSetting('mode')) setSetting('mode', 'http');
if (getSetting('httpPort') == null) setSetting('httpPort', 80);
if (getSetting('email') == null) setSetting('email', '');

// ---------- helpers ----------
function normalizeDomain(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/\.$/, '');
}

function parseDomains(input) {
  const raw = Array.isArray(input) ? input.join(',') : String(input || '');
  const list = raw
    .split(/[,，;；\s]+/)
    .map(normalizeDomain)
    .filter(Boolean);
  return [...new Set(list)];
}

const isDomain = (d) => /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/.test(d);

function maskSettings() {
  const wh = getSetting('webhook') || {};
  const smtp = getSetting('smtp');
  return {
    email: getSetting('email') || '',
    staging: !!getSetting('staging'),
    mode: getSetting('mode') || 'http',
    httpPort: getSetting('httpPort') ?? 80,
    baseUrl: getSetting('baseUrl') || '',
    webhookUrl: wh.url || '',
    webhookSecretSet: !!wh.secret,
    smtp: smtp
      ? {
          host: smtp.host || '',
          port: smtp.port || 465,
          secure: smtp.secure !== false,
          user: smtp.user || '',
          from: smtp.from || '',
          passSet: !!smtp.pass,
        }
      : null,
  };
}

const issuing = new Set();

// ---------- settings ----------
app.get('/api/settings', (req, res) => res.json(maskSettings()));

app.post('/api/settings', (req, res) => {
  const b = req.body || {};
  if (typeof b.email === 'string') setSetting('email', b.email.trim());
  if (typeof b.mode === 'string' && ['http', 'dns'].includes(b.mode)) setSetting('mode', b.mode);
  if (b.httpPort != null) setSetting('httpPort', Number(b.httpPort) || 80);
  if (typeof b.baseUrl === 'string') setSetting('baseUrl', b.baseUrl.trim().replace(/\/$/, ''));
  if (typeof b.staging === 'boolean') setSetting('staging', b.staging);

  const wh = getSetting('webhook') || {};
  let whChanged = false;
  if (typeof b.webhookUrl === 'string' && b.webhookUrl.trim()) {
    wh.url = b.webhookUrl.trim();
    whChanged = true;
  }
  if (typeof b.webhookSecret === 'string' && b.webhookSecret.trim()) {
    wh.secret = b.webhookSecret.trim();
    whChanged = true;
  }
  if (whChanged) setSetting('webhook', wh);

  if (b.smtp && typeof b.smtp === 'object') {
    const existing = getSetting('smtp') || {};
    const merged = { ...existing, ...b.smtp };
    if (!b.smtp.pass && existing.pass) merged.pass = existing.pass;
    setSetting('smtp', merged);
  }
  res.json({ ok: true });
});

app.post('/api/settings/test-webhook', async (req, res) => {
  try {
    await sendFeishuText('✅ SSL 证书助手连接成功，之后申请的证书结果会推送到这里。');
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/settings/test-email', async (req, res) => {
  try {
    const to = req.body?.to || getSetting('email');
    if (!to) throw new Error('请提供收件邮箱');
    const info = await sendTestEmail(to);
    res.json({ ok: true, messageId: info.messageId });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// ---------- certs ----------
app.get('/api/certs', (req, res) => {
  scheduler.refreshStatuses();
  res.json(listCerts());
});

app.get('/api/challenges/:domain', (req, res) => {
  res.json(getPendingChallenges(req.params.domain));
});

app.post('/api/certs', async (req, res) => {
  const names = parseDomains(req.body?.domains || req.body?.domain);
  if (!names.length) return res.status(400).json({ ok: false, error: '请输入至少一个域名' });
  const bad = names.find((d) => !isDomain(d));
  if (bad) return res.status(400).json({ ok: false, error: `域名格式不正确：${bad}` });

  const mode = getSetting('mode') || 'http';
  if (mode === 'http' && names.some((d) => d.startsWith('*.'))) {
    return res.status(400).json({ ok: false, error: '泛域名（*.）必须使用 DNS 手动验证，请切换验证方式' });
  }

  const email = (req.body?.email || getSetting('email') || '').trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: '邮箱格式不正确' });
  }

  const primary = names[0];
  if (issuing.has(primary)) {
    return res.status(409).json({ ok: false, error: '该域名正在申请中，请稍候' });
  }
  issuing.add(primary);
  log.clear(primary);
  log.info(primary, `收到申请：${names.join(', ')}`);

  const san = names.slice(1);
  if (email) setSetting('email', email);
  upsertCert({
    domain: primary,
    email: email || null,
    san: san.length ? san.join(',') : null,
    status: 'pending',
    error: null,
  });
  res.json({ ok: true, primary, names, mode });

  (async () => {
    const onState = (state, records) => {
      if (state === 'awaiting_dns') setCertStatus(primary, 'awaiting_dns');
      if (state === 'verifying') setCertStatus(primary, 'pending');
      if (records) log.warn(primary, `共 ${records.length} 条 TXT 记录待添加`);
    };
    try {
      const result = await issueCert(primary, names, {
        staging: !!getSetting('staging'),
        mode,
        httpPort: getSetting('httpPort') || 80,
        email: email || undefined,
        onState,
      });
      const now = Math.floor(Date.now() / 1000);
      const cert = upsertCert({
        domain: primary,
        email: email || null,
        san: result.names.filter((n) => n !== primary).join(',') || null,
        status: 'valid',
        cert_dir: result.certDir,
        issued_at: now,
        expiry: result.expiry,
        last_renewed: now,
        error: null,
      });
      await notifyCert(cert, {
        names: result.names,
        expiry: result.expiry,
        certDir: result.certDir,
        baseUrl: getSetting('baseUrl'),
        renewed: false,
      });
    } catch (e) {
      log.error(primary, `申请失败：${e.message}`);
      setCertStatus(primary, 'error', e.message);
    } finally {
      issuing.delete(primary);
    }
  })();
});

app.post('/api/certs/:id/renew', async (req, res) => {
  const cert = getCertById(req.params.id);
  if (!cert) return res.status(404).json({ ok: false, error: '记录不存在' });
  if (issuing.has(cert.domain)) return res.status(409).json({ ok: false, error: '正在处理中' });
  issuing.add(cert.domain);
  log.clear(cert.domain);
  res.json({ ok: true });
  try {
    await scheduler.renewCert(cert);
  } finally {
    issuing.delete(cert.domain);
  }
});

app.delete('/api/certs/:id', (req, res) => {
  const row = deleteCert(req.params.id);
  if (!row) return res.status(404).json({ ok: false, error: '记录不存在' });
  res.json({ ok: true });
});

app.get('/api/certs/:id/download', async (req, res) => {
  const cert = getCertById(req.params.id);
  if (!cert || !cert.cert_dir) return res.status(404).send('证书不存在');
  try {
    const zip = await buildZip(cert.cert_dir);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${cert.domain.replace(/\*/g, 'star')}-ssl.zip"`);
    res.send(zip);
  } catch (e) {
    res.status(500).send('打包失败');
  }
});

app.get('/api/logs/:domain', (req, res) => {
  res.json(log.get(req.params.domain));
});

// 若用户在前面用 nginx 反代 80 端口，可把 /.well-known 转发到本服务
app.get('/.well-known/acme-challenge/:token', (req, res) => {
  const v = getToken(req.params.token);
  if (v) return res.type('text/plain').send(v);
  res.status(404).send('not found');
});

app.get('/api/status', (req, res) => {
  res.json({ renewThresholdDays: 3, version: '2.0.0' });
});

// ---------- start ----------
scheduler.start();
app.listen(PORT, () => {
  console.log(`\n  SSL 自动申请助手已启动: http://localhost:${PORT}\n`);
});
