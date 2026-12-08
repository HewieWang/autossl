const cron = require('node-cron');
const { listCerts, upsertCert, setCertStatus, getSetting } = require('./db');
const { issueCert } = require('./acme');
const { notifyCert } = require('./mailer');
const log = require('./logger');

const THREE_DAYS = 3 * 24 * 60 * 60; // 秒（数据库时间戳均为 Unix 秒）
const inProgress = new Set();

// 根据到期时间刷新状态
function refreshStatuses() {
  const now = Math.floor(Date.now() / 1000);
  for (const c of listCerts()) {
    if (!c.expiry) continue;
    if (['error', 'pending', 'awaiting_dns'].includes(c.status)) continue;
    let status;
    if (now >= c.expiry) status = 'expired';
    else if (c.expiry - now <= THREE_DAYS) status = 'expiring';
    else status = 'valid';
    if (status !== c.status) setCertStatus(c.domain, status);
  }
}

async function renewCert(cert) {
  const key = cert.domain;
  if (inProgress.has(key)) return;
  inProgress.add(key);
  try {
    const staging = !!getSetting('staging');
    const mode = getSetting('mode') || 'http';
    const names = [cert.domain, ...(cert.san ? cert.san.split(',') : []).filter(Boolean)];
    log.info(cert.domain, `[自动续期] 到期时间 ${new Date(cert.expiry * 1000).toLocaleString()}，开始续期（${names.length} 个域名）`);
    const result = await issueCert(cert.domain, names, {
      staging,
      mode,
      httpPort: getSetting('httpPort') || 80,
      email: cert.email || undefined,
    });
    const now = Math.floor(Date.now() / 1000);
    const updated = upsertCert({
      domain: cert.domain,
      status: 'valid',
      cert_dir: result.certDir,
      issued_at: now,
      expiry: result.expiry,
      last_renewed: now,
      renew_count: (cert.renew_count || 0) + 1,
      error: null,
    });
    await notifyCert(updated, {
      names: result.names,
      expiry: result.expiry,
      certDir: result.certDir,
      baseUrl: getSetting('baseUrl'),
      renewed: true,
    });
    log.info(cert.domain, '[自动续期] 完成');
  } catch (e) {
    log.error(cert.domain, `[自动续期] 失败：${e.message}`);
    setCertStatus(cert.domain, 'error', e.message);
  } finally {
    inProgress.delete(key);
  }
}

async function checkAndRenew() {
  refreshStatuses();
  const now = Math.floor(Date.now() / 1000);
  const due = listCerts().filter(
    (c) => c.expiry && !['pending', 'awaiting_dns'].includes(c.status) && c.expiry - now <= THREE_DAYS
  );
  for (const c of due) {
    await renewCert(c);
  }
}

function start() {
  setTimeout(() => {
    checkAndRenew().catch((e) => log.error('global', `启动检查失败：${e.message}`));
  }, 30000);
  cron.schedule('0 */6 * * *', () => {
    checkAndRenew().catch((e) => log.error('global', `定时检查失败：${e.message}`));
  });
  log.info('global', '自动续期调度已启动（每6小时检查，到期前3天自动续期）');
}

module.exports = { start, refreshStatuses, checkAndRenew, renewCert, THREE_DAYS };
