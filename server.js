const path = require('path');
const express = require('express');
const {
  getSetting, setSetting,
  listCerts, getCertByDomain, getCertById, upsertCert, setCertStatus, deleteCert,
} = require('./src/db');
const { issueCert } = require('./src/acme');
const { buildZip, sendCertEmail, sendTestEmail } = require('./src/mailer');
const scheduler = require('./src/scheduler');
const log = require('./src/logger');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 8000;

// ---------- helpers ----------
function parseDomain(input) {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/\.$/, '');
}

function computeSan(domain, includeWww) {
  const san = [];
  if (domain.startsWith('*.')) {
    san.push(domain.replace('*.', '')); // 泛域名同时签发根域名
  } else if (includeWww && domain.split('.').length === 2) {
    san.push(`www.${domain}`); // 主域名自动签发 www 子域名
  }
  return san;
}

// 掩码展示，不回传敏感值
function maskSettings() {
  const smtp = getSetting('smtp');
  return {
    cfTokenSet: !!getSetting('cfToken'),
    defaultEmail: getSetting('defaultEmail') || '',
    staging: !!getSetting('staging'),
    renewThresholdDays: 3,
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

// ---------- settings ----------
app.get('/api/settings', (req, res) => res.json(maskSettings()));

app.post('/api/settings', (req, res) => {
  const b = req.body || {};
  if (typeof b.cfToken === 'string') {
    // 空字符串表示不修改（保留原值），除非传了值
    if (b.cfToken) setSetting('cfToken', b.cfToken);
  }
  if (typeof b.defaultEmail === 'string') setSetting('defaultEmail', b.defaultEmail);
  if (typeof b.staging === 'boolean') setSetting('staging', b.staging);
  if (b.smtp && typeof b.smtp === 'object') {
    const existing = getSetting('smtp') || {};
    const merged = { ...existing, ...b.smtp };
    // 密码为空且未变更时保留原密码
    if (!b.smtp.pass && existing.pass) merged.pass = existing.pass;
    setSetting('smtp', merged);
  }
  res.json({ ok: true });
});

app.post('/api/settings/test-email', async (req, res) => {
  try {
    const to = req.body?.to || getSetting('defaultEmail');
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

// 申请证书（异步触发，立即返回，前端轮询状态）
const issuing = new Set();
app.post('/api/certs', async (req, res) => {
  const domain = parseDomain(req.body?.domain);
  if (!domain || !/^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain)) {
    return res.status(400).json({ ok: false, error: '域名格式不正确' });
  }
  const email = req.body?.email || getSetting('defaultEmail');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: '邮箱格式不正确' });
  }
  if (issuing.has(domain)) {
    return res.status(409).json({ ok: false, error: '该域名正在申请中，请稍候' });
  }
  issuing.add(domain);
  log.clear(domain);
  log.info(domain, `收到申请请求，收件邮箱 ${email}`);

  const includeWww = req.body?.includeWww !== false;
  const san = computeSan(domain, includeWww);

  // 初始化/重置记录
  upsertCert({
    domain,
    email,
    san: san.length ? san.join(',') : null,
    status: 'pending',
    error: null,
  });
  res.json({ ok: true, domain, san });

  // 后台执行
  (async () => {
    try {
      const staging = !!getSetting('staging');
      const result = await issueCert(domain, san, staging);
      const now = Math.floor(Date.now() / 1000);
      upsertCert({
        domain,
        email,
        san: result.san,
        status: 'valid',
        cert_dir: result.certDir,
        issued_at: now,
        expiry: result.expiry,
        last_renewed: now,
        error: null,
      });
      try {
        await sendCertEmail(email, domain, result.certDir);
      } catch (e) {
        log.error(domain, `证书邮件发送失败: ${e.message}（仍可在页面下载 zip）`);
      }
    } catch (e) {
      log.error(domain, `申请失败: ${e.message}`);
      setCertStatus(domain, 'error', e.message);
    } finally {
      issuing.delete(domain);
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

app.get('/api/status', (req, res) => {
  res.json({ renewThresholdDays: 3, version: '1.0.0' });
});

// ---------- start ----------
scheduler.start();
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  SSL 自动申请助手已启动: http://localhost:${PORT}\n`);
});
