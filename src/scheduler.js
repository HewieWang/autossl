const cron = require('node-cron');
const { listCerts, upsertCert, setCertStatus, getSetting } = require('./db');
const { issueCert } = require('./acme');
const { sendCertEmail } = require('./mailer');
const log = require('./logger');

const THREE_DAYS = 3 * 24 * 60 * 60; // 秒（数据库时间戳均为 Unix 秒）
const inProgress = new Set();

// 根据到期时间刷新状态
function refreshStatuses() {
  const now = Math.floor(Date.now() / 1000);
  for (const c of listCerts()) {
    if (!c.expiry) continue;
    let status = c.status;
    if (c.status === 'error' || c.status === 'pending') continue;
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
    const san = cert.san ? cert.san.split(',').filter((s) => s !== cert.domain) : [];
    log.info(cert.domain, `[自动续期] 到期时间 ${new Date(cert.expiry * 1000).toLocaleString()}，开始续期`);
    const result = await issueCert(cert.domain, san, staging);
    const now = Math.floor(Date.now() / 1000);
    upsertCert({
      domain: cert.domain,
      status: 'valid',
      cert_dir: result.certDir,
      issued_at: now,
      expiry: result.expiry,
      last_renewed: now,
      renew_count: (cert.renew_count || 0) + 1,
      error: null,
    });
    // 续期成功后重新发送 zip 到邮箱
    try {
      await sendCertEmail(cert.email, cert.domain, result.certDir);
    } catch (e) {
      log.error(cert.domain, `[自动续期] 邮件发送失败: ${e.message}`);
    }
    log.info(cert.domain, '[自动续期] 完成');
  } catch (e) {
    log.error(cert.domain, `[自动续期] 失败: ${e.message}`);
    setCertStatus(cert.domain, 'error', e.message);
  } finally {
    inProgress.delete(key);
  }
}

async function checkAndRenew() {
  refreshStatuses();
  const now = Date.now();
  const due = listCerts().filter(
    (c) => c.expiry && c.status !== 'pending' && c.expiry - now <= THREE_DAYS
  );
  for (const c of due) {
    await renewCert(c);
  }
}

function start() {
  // 启动后 30 秒先跑一次
  setTimeout(() => {
    checkAndRenew().catch((e) => log.error('global', `启动检查失败: ${e.message}`));
  }, 30000);
  // 每 6 小时检查一次
  cron.schedule('0 */6 * * *', () => {
    checkAndRenew().catch((e) => log.error('global', `定时检查失败: ${e.message}`));
  });
  log.info('global', '自动续期调度已启动（每6小时检查，到期前3天自动续期）');
}

module.exports = { start, refreshStatuses, checkAndRenew, renewCert, THREE_DAYS };
