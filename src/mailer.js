const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const archiver = require('archiver');
const nodemailer = require('nodemailer');
const { getSetting } = require('./db');
const log = require('./logger');

// 把证书目录打包成 zip（返回 Buffer）
function buildZip(certDir) {
  return new Promise((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 9 } });
    const chunks = [];
    archive.on('data', (c) => chunks.push(c));
    archive.on('error', reject);
    archive.on('end', () => resolve(Buffer.concat(chunks)));

    for (const f of ['privkey.pem', 'fullchain.pem', 'cert.pem', 'chain.pem', 'info.txt']) {
      const p = path.join(certDir, f);
      if (fs.existsSync(p)) archive.file(p, { name: f });
    }
    archive.finalize();
  });
}

// ---------- 飞书自定义机器人 ----------
function feishuSign(secret, timestamp) {
  const stringToSign = `${timestamp}\n${secret}`;
  return crypto.createHmac('sha256', stringToSign).update('').digest('base64');
}

async function postFeishu(payload) {
  const wh = getSetting('webhook');
  if (!wh || !wh.url) throw new Error('尚未配置飞书 Webhook 地址');
  const body = { ...payload };
  if (wh.secret) {
    const ts = Math.floor(Date.now() / 1000);
    body.timestamp = String(ts);
    body.sign = feishuSign(wh.secret, ts);
  }
  const res = await fetch(wh.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  const bad =
    !res.ok ||
    (j.code !== undefined && j.code !== 0) ||
    (j.StatusCode !== undefined && j.StatusCode !== 0);
  if (bad) throw new Error(`飞书发送失败：${j.msg || j.StatusMessage || JSON.stringify(j)}`);
  return j;
}

async function sendFeishuText(text) {
  return postFeishu({ msg_type: 'text', content: { text } });
}

/**
 * 发送证书就绪卡片
 * @param {object} cert { id, domain, email }
 * @param {object} info { names, expiry, renewed, baseUrl, certDir }
 */
async function sendCertCard(cert, info) {
  const { names = [cert.domain], expiry, renewed = false, baseUrl, certDir } = info;
  const days = expiry ? Math.max(0, Math.ceil((expiry * 1000 - Date.now()) / 86400000)) : null;

  const nameLines = names.map((n) => `• \`${n}\``).join('\n');
  const elements = [
    { tag: 'div', text: { tag: 'lark_md', content: `**证书域名**\n${nameLines}` } },
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**到期时间**：${expiry ? new Date(expiry * 1000).toLocaleString('zh-CN') : '—'}` +
          (days !== null ? `\n**剩余天数**：${days} 天` : ''),
      },
    },
  ];

  // 有公网地址时给出 ZIP 下载按钮
  let zipBuffer = null;
  if (certDir) { try { zipBuffer = await buildZip(certDir); } catch { /* 忽略 */ } }

  if (baseUrl && cert.id) {
    elements.push({
      tag: 'action',
      actions: [{
        tag: 'button',
        text: { tag: 'plain_text', content: '下载证书 ZIP' },
        type: 'primary',
        url: `${baseUrl.replace(/\/$/, '')}/api/certs/${cert.id}/download`,
      }],
    });
  } else {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: '📦 证书已打包为 ZIP，可在申请页面直接下载（飞书机器人不支持文件附件）。' },
    });
  }
  if (zipBuffer) {
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: `ZIP 大小：${(zipBuffer.length / 1024).toFixed(1)} KB` }] });
  }
  elements.push({
    tag: 'note',
    elements: [{ tag: 'plain_text', content: '系统将在到期前 3 天自动续期并再次通知。' }],
  });

  return postFeishu({
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: renewed ? 'orange' : 'green',
        title: { tag: 'plain_text', content: renewed ? 'SSL 证书已自动续期' : 'SSL 证书申请成功' },
      },
      elements,
    },
  });
}

// ---------- 可选：SMTP 邮件（未配置则跳过） ----------
function getTransport(smtp) {
  return nodemailer.createTransport({
    host: smtp.host,
    port: Number(smtp.port) || 465,
    secure: smtp.secure !== false && Number(smtp.port) !== 587,
    auth: { user: smtp.user, pass: smtp.pass },
  });
}

async function sendCertEmail(to, domain, certDir) {
  const smtp = getSetting('smtp');
  if (!smtp || !smtp.host || !smtp.user || !smtp.pass) return null; // 未配置则静默跳过
  const zip = await buildZip(certDir);
  const transport = getTransport(smtp);
  return transport.sendMail({
    from: smtp.from || smtp.user,
    to,
    subject: `[SSL证书] ${domain} 证书已就绪`,
    html: `<div style="font-family:sans-serif;line-height:1.7">
      <h2>SSL 证书申请成功</h2>
      <p>域名：<b>${domain}</b></p>
      <p>证书文件见附件（privkey.pem、fullchain.pem、cert.pem、chain.pem）。</p>
      <p style="color:#888;font-size:12px">到期前 3 天将自动续期并再次发送。</p>
    </div>`,
    attachments: [{ filename: `${domain.replace(/\*/g, 'star')}-ssl.zip`, content: zip }],
  });
}

async function sendTestEmail(to) {
  const smtp = getSetting('smtp');
  if (!smtp || !smtp.host || !smtp.user) throw new Error('SMTP 未配置');
  return getTransport(smtp).sendMail({
    from: smtp.from || smtp.user,
    to,
    subject: '[SSL证书助手] SMTP 测试邮件',
    text: 'SMTP 配置可用。',
  });
}

/**
 * 统一通知：飞书优先，SMTP 已配置时附带邮件
 * 返回 { feishu, email } 结果字符串，失败不抛出
 */
async function notifyCert(cert, info) {
  const result = { feishu: null, email: null };
  try {
    await sendCertCard(cert, info);
    result.feishu = 'ok';
    log.info(cert.domain, '飞书通知已发送');
  } catch (e) {
    result.feishu = e.message;
    log.warn(cert.domain, `飞书通知失败：${e.message}`);
  }
  if (cert.email) {
    try {
      const r = await sendCertEmail(cert.email, cert.domain, info.certDir);
      if (r) { result.email = 'ok'; log.info(cert.domain, `邮件已发送至 ${cert.email}`); }
      else result.email = 'skip';
    } catch (e) {
      result.email = e.message;
      log.warn(cert.domain, `邮件发送失败：${e.message}`);
    }
  }
  return result;
}

module.exports = {
  buildZip,
  sendFeishuText,
  sendCertCard,
  sendCertEmail,
  sendTestEmail,
  notifyCert,
};
