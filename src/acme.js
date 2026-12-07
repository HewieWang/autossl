const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const acme = require('acme-client');
const { getSetting, getAccountKeys, saveAccountKey } = require('./db');
const log = require('./logger');

const CERTS_DIR = path.join(process.env.TMPDIR || '/tmp', 'ssl-auto-apply', 'certs');
if (!fs.existsSync(CERTS_DIR)) fs.mkdirSync(CERTS_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

// ---------- Cloudflare DNS helpers ----------
async function cfApi(token, method, url, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    const msg = (data.errors && data.errors[0] && data.errors[0].message) || JSON.stringify(data);
    throw new Error(`Cloudflare API ${method} ${url} 失败: ${msg}`);
  }
  return data;
}

// 找到域名对应的 Cloudflare zone（最长后缀匹配）
async function findZone(token, name) {
  const data = await cfApi(token, 'GET', '/zones?per_page=50&status=active');
  const zones = data.result || [];
  let best = null;
  for (const z of zones) {
    const zn = z.name.toLowerCase();
    if (name === zn || name.endsWith('.' + zn)) {
      if (!best || zn.length > best.name.length) best = z;
    }
  }
  if (!best) throw new Error(`在 Cloudflare 账号中未找到 ${name} 所属的 zone，请确认域名已接入 Cloudflare`);
  return best;
}

async function createTxt(token, zoneId, name, content) {
  const data = await cfApi(token, 'POST', `/zones/${zoneId}/dns_records`, {
    type: 'TXT',
    name,
    content,
    ttl: 60,
  });
  return data.result.id;
}

async function deleteTxt(token, zoneId, recordId) {
  try {
    await cfApi(token, 'DELETE', `/zones/${zoneId}/dns_records/${recordId}`);
  } catch (e) {
    // 清理失败不阻断主流程
  }
}

// 通过 Google DoH 验证 TXT 记录是否已生效
async function waitDnsPropagation(name, value, timeoutMs = 120000) {
  const start = Date.now();
  const url = `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=TXT`;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      const j = await res.json();
      const answers = (j.Answer || []).map((a) =>
        String(a.data || '').replace(/^"|"$/g, '').replace(/\s+/g, '')
      );
      if (answers.includes(value)) return true;
    } catch (e) { /* 忽略 */ }
    await sleep(4000);
  }
  // 超时也继续，让 ACME 服务器自行校验（多数情况仍能通过）
  return false;
}

// ---------- ACME 客户端 ----------
async function getClient(staging) {
  const keys = getAccountKeys();
  const which = staging ? 'staging' : 'prod';
  let accountKey = staging ? keys.staging_key : keys.prod_key;
  if (!accountKey) {
    accountKey = (await acme.forge.createPrivateKey()).toString();
    saveAccountKey(which, accountKey);
  }
  const client = new acme.Client({
    directoryUrl: staging
      ? acme.directory.letsencrypt.staging
      : acme.directory.letsencrypt.production,
    accountKey: Buffer.from(accountKey),
  });
  // 注册/获取账号
  const email = getSetting('defaultEmail') || 'noreply@example.com';
  try {
    await client.createAccount({
      email,
      termsOfServiceAgreed: true,
    });
  } catch (e) {
    // 账号已存在或无需重复注册
  }
  return client;
}

// 把 fullchain 拆成 leaf + chain
function splitChain(fullchainPem) {
  const blocks = acme.forge.splitPemChain(fullchainPem).map((s) => s.trim()).filter(Boolean);
  const leaf = blocks[0] || '';
  const chain = blocks.slice(1).join('\n');
  return { leaf, chain };
}

// 解析证书到期时间（返回 Unix 秒，与数据库/前端保持一致）
function certExpiry(pem) {
  const { X509Certificate } = crypto;
  const c = new X509Certificate(pem);
  return Math.round(new Date(c.validTo).getTime() / 1000);
}

/**
 * 申请 / 续期证书
 * @param {string} domain 主域名
 * @param {string[]} san 额外 SAN（含 www 等）
 * @param {boolean} staging 是否使用 Let's Encrypt 测试环境
 * @returns {Promise<{certDir, expiry, fullchain, privkey, san}>}
 */
async function issueCert(domain, san = [], staging = false) {
  const cfToken = getSetting('cfToken');
  if (!cfToken) throw new Error('尚未配置 Cloudflare API Token，请先在下方填写');

  const allNames = [domain, ...san.filter((s) => s && s !== domain)];
  const d = domain.toLowerCase();

  log.info(d, `开始申请证书：${allNames.join(', ')} (${staging ? '测试环境' : '生产环境'})`);

  const client = await getClient(staging);

  const [key, csr] = await acme.forge.createCsr({
    commonName: d,
    altNames: allNames.slice(1),
  });
  const privkeyPem = key.toString();

  // 记录待清理的 DNS 记录：key = `${name}:${value}`
  const records = new Map();

  const challengeCreateFn = async (authz, challenge, keyAuthorization) => {
    if (challenge.type !== 'dns-01') return;
    const name = `_acme-challenge.${authz.identifier.value}`;
    const hash = crypto.createHash('sha256').update(keyAuthorization).digest();
    const value = b64url(hash);
    const zone = await findZone(cfToken, authz.identifier.value);
    log.info(d, `创建 TXT 记录 ${name} (zone=${zone.name})`);
    const recordId = await createTxt(cfToken, zone.id, name, value);
    records.set(`${name}:${value}`, { zoneId: zone.id, recordId });
    await waitDnsPropagation(name, value);
  };

  const challengeRemoveFn = async (authz, challenge, keyAuthorization) => {
    if (challenge.type !== 'dns-01') return;
    const name = `_acme-challenge.${authz.identifier.value}`;
    const hash = crypto.createHash('sha256').update(keyAuthorization).digest();
    const value = b64url(hash);
    const rec = records.get(`${name}:${value}`);
    if (rec) {
      await deleteTxt(cfToken, rec.zoneId, rec.recordId);
      records.delete(`${name}:${value}`);
      log.info(d, `已清理 TXT 记录 ${name}`);
    }
  };

  try {
    const fullchain = await client.auto({
      csr,
      email: getSetting('defaultEmail') || undefined,
      termsOfServiceAgreed: true,
      challengePriority: ['dns-01'],
      challengeCreateFn,
      challengeRemoveFn,
    });
    const { leaf, chain } = splitChain(fullchain);
    const expiry = certExpiry(leaf);

    const certDir = path.join(CERTS_DIR, d);
    fs.mkdirSync(certDir, { recursive: true });
    fs.writeFileSync(path.join(certDir, 'privkey.pem'), privkeyPem);
    fs.writeFileSync(path.join(certDir, 'fullchain.pem'), fullchain);
    fs.writeFileSync(path.join(certDir, 'cert.pem'), leaf);
    fs.writeFileSync(path.join(certDir, 'chain.pem'), chain);
    fs.writeFileSync(
      path.join(certDir, 'info.txt'),
      `domain: ${d}\nSAN: ${allNames.join(', ')}\nissued: ${new Date().toISOString()}\nexpiry: ${new Date(expiry * 1000).toISOString()}\n`
    );

    log.info(d, `证书申请成功，到期时间 ${new Date(expiry * 1000).toLocaleString()}`);
    return { certDir, expiry, fullchain, privkey: privkeyPem, san: allNames.join(',') };
  } finally {
    // 兜底清理
    for (const rec of records.values()) {
      await deleteTxt(cfToken, rec.zoneId, rec.recordId);
    }
  }
}

module.exports = { issueCert, certExpiry, CERTS_DIR };
