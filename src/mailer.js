const fs = require('fs');
const path = require('path');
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

    const files = ['privkey.pem', 'fullchain.pem', 'cert.pem', 'chain.pem', 'info.txt'];
    for (const f of files) {
      const p = path.join(certDir, f);
      if (fs.existsSync(p)) archive.file(p, { name: f });
    }
    archive.finalize();
  });
}

function getTransport() {
  const smtp = getSetting('smtp');
  if (!smtp || !smtp.host || !smtp.user || !smtp.pass) {
    throw new Error('尚未配置 SMTP 发信信息，请先在设置中填写');
  }
  return nodemailer.createTransport({
    host: smtp.host,
    port: Number(smtp.port) || 465,
    secure: smtp.secure !== false && Number(smtp.port) !== 587, // 465 默认 true
    auth: { user: smtp.user, pass: smtp.pass },
  });
}

async function sendCertEmail(to, domain, certDir) {
  const smtp = getSetting('smtp');
  if (!smtp) throw new Error('SMTP 未配置');
  const zip = await buildZip(certDir);
  const filename = `${domain.replace(/\*/g, 'star')}-ssl.zip`;
  const transport = getTransport();
  const info = await transport.sendMail({
    from: smtp.from || smtp.user,
    to,
    subject: `[SSL证书] ${domain} 证书已就绪`,
    html: `
      <div style="font-family:sans-serif;line-height:1.7">
        <h2>SSL 证书申请成功</h2>
        <p>域名：<b>${domain}</b></p>
        <p>证书文件已打包为 zip 附件，请查收。包含：privkey.pem、fullchain.pem、cert.pem、chain.pem。</p>
        <p>系统将在证书到期前 3 天自动续期并再次发送到本邮箱，无需手动操作。</p>
        <p style="color:#888;font-size:12px">— SSL 自动申请助手</p>
      </div>`,
    attachments: [{ filename, content: zip }],
  });
  log.info(domain, `证书 zip 已发送至 ${to} (messageId=${info.messageId})`);
  return info;
}

async function sendTestEmail(to) {
  const smtp = getSetting('smtp');
  if (!smtp) throw new Error('SMTP 未配置');
  const transport = getTransport();
  const info = await transport.sendMail({
    from: smtp.from || smtp.user,
    to,
    subject: '[SSL证书助手] SMTP 测试邮件',
    text: '这是一封测试邮件，说明 SMTP 配置正确，证书申请成功后将自动发送到该邮箱。',
  });
  return info;
}

module.exports = { buildZip, sendCertEmail, sendTestEmail, getTransport };
