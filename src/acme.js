const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const acme = require('acme-client');
const { getAccountKeys, saveAccountKey } = require('./db');
const log = require('./logger');

const CERTS_DIR = process.env.SSL_CERTS_DIR || path.join(process.env.TMPDIR || '/tmp', 'ssl-auto-apply', 'certs');
if (!fs.existsSync(CERTS_DIR)) fs.mkdirSync(CERTS_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- HTTP-01 挑战：内置最小 HTTP 服务 ----------
const tokens = new Map(); // token -> keyAuthorization
let httpServer = null;
let httpServerPort = null;

function startHttpChallengeServer(port) {
  if (httpServer) return Promise.resolve(httpServerPort);
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const m = (req.url || '').match(/^\/\.well-known\/acme-challenge\/([^/?#]+)/);
      const token = m ? decodeURIComponent(m[1]) : null;
      if (token && tokens.has(token)) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(tokens.get(token));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    const onError = (err) => reject(err);
    srv.once('error', onError);
    srv.listen(port, () => {
      srv.removeListener('error', onError);
      httpServer = srv;
      httpServerPort = port;
      log.info('global', `HTTP-01 验证服务已启动，监听 ${port} 端口`);
      resolve(port);
    });
  });
}

function isHttpServerRunning() {
  return !!httpServer;
}

function getToken(token) {
  return tokens.get(token) || null;
}

// ---------- 手动 DNS 模式：待处理记录 ----------
const pending = new Map(); // 主域名 -> [{ name, value }]
function getPendingChallenges(domain) {
  return pending.get(String(domain || '').toLowerCase()) || [];
}

// Google DoH 轮询 TXT 是否生效
async function waitTxt(name, value, timeoutMs = 600000) {
  const start = Date.now();
  const url = `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=TXT`;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      const j = await res.json();
      const answers = (j.Answer || []).map((a) =>
        String(a.data || '').replace(/"/g, '').replace(/\s+/g, '')
      );
      if (answers.includes(value)) return true;
    } catch (e) { /* 网络抖动忽略 */ }
    await sleep(5000);
  }
  return false;
}

// ---------- ACME 客户端 ----------
async function getClient(staging, contactEmail) {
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
  try {
    await client.createAccount({
      termsOfServiceAgreed: true,
      ...(contactEmail ? { contact: [`mailto:${contactEmail}`] } : {}),
    });
  } catch (e) {
    // 账号已存在时 createAccount 会抛错，忽略
  }
  return client;
}

function splitChain(fullchainPem) {
  const blocks = acme.forge.splitPemChain(fullchainPem).map((s) => s.trim()).filter(Boolean);
  return { leaf: blocks[0] || '', chain: blocks.slice(1).join('\n') };
}

function certExpiry(pem) {
  const c = new crypto.X509Certificate(pem);
  return Math.round(new Date(c.validTo).getTime() / 1000);
}

/**
 * 申请 / 续期证书（支持多域名，一个证书多 SAN）
 * @param {string} primary 主域名（证书文件名/记录名）
 * @param {string[]} names 全部域名（含主域名）
 * @param {object} opts { staging, mode: 'http'|'dns', httpPort, email, onState }
 */
async function issueCert(primary, names, opts = {}) {
  const {
    staging = false,
    mode = 'http',
    httpPort = 80,
    email = null,
    onState = () => {},
  } = opts;

  const allNames = [...new Set(names.map((n) => String(n).toLowerCase()))];
  const d = String(primary).toLowerCase();
  const unique = allNames.filter((n) => n !== d);

  if (!allNames.length) throw new Error('没有可用的域名');
  log.info(d, `开始申请：${allNames.join(', ')}（${staging ? '测试环境' : '生产环境'}，${mode === 'http' ? 'HTTP-01 自动验证' : 'DNS 手动验证'}）`);

  // HTTP-01 需要先确保挑战服务在跑
  if (mode === 'http') {
    try {
      await startHttpChallengeServer(Number(httpPort) || 80);
    } catch (e) {
      if (e.code === 'EADDRINUSE') {
        throw new Error(`端口 ${httpPort} 已被占用，无法启动 HTTP-01 验证。请释放该端口，或在“验证方式”中选择 DNS 手动验证。`);
      }
      if (e.code === 'EACCES') {
        throw new Error(`没有权限监听端口 ${httpPort}，请用 root 运行或选择 DNS 手动验证。`);
      }
      throw new Error(`启动 HTTP-01 验证服务失败：${e.message}`);
    }
  }

  const client = await getClient(staging, email);
  const [key, csr] = await acme.forge.createCsr({ commonName: d, altNames: unique });
  const privkeyPem = key.toString();

  const dnsRecords = [];

  const challengeCreateFn = async (authz, challenge, keyAuthorization) => {
    const name = authz.identifier.value;
    if (mode === 'http') {
      if (challenge.type !== 'http-01') throw new Error(`无法为 ${name} 提供 http-01 挑战`);
      tokens.set(challenge.token, keyAuthorization);
      log.info(d, `[${name}] 已就绪 HTTP-01 校验文件，等待 CA 验证...`);
      return;
    }
    // DNS 手动模式
    if (challenge.type !== 'dns-01') throw new Error(`无法为 ${name} 提供 dns-01 挑战`);
    const record = { name: `_acme-challenge.${name}`, value: keyAuthorization };
    dnsRecords.push(record);
    pending.set(d, dnsRecords);
    log.warn(d, `[${name}] 请添加 TXT 记录：${record.name} = ${record.value}`);
    onState('awaiting_dns', dnsRecords);
    const ok = await waitTxt(record.name, record.value);
    if (!ok) {
      throw new Error(`等待 TXT 记录生效超时（10分钟）：${record.name}。请确认记录已添加后重试。`);
    }
    log.info(d, `[${name}] TXT 记录已生效`);
  };

  const challengeRemoveFn = async (authz, challenge) => {
    if (mode === 'http') {
      tokens.delete(challenge.token);
    } else {
      const left = dnsRecords.filter((r) => r.name !== `_acme-challenge.${authz.identifier.value}`);
      dnsRecords.length = 0;
      dnsRecords.push(...left);
      pending.set(d, left);
    }
  };

  try {
    onState('verifying', null);
    const fullchain = await client.auto({
      csr,
      ...(email ? { email } : {}),
      termsOfServiceAgreed: true,
      challengePriority: [mode === 'http' ? 'http-01' : 'dns-01'],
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
      `domain: ${d}\nSAN: ${allNames.join(', ')}\nissued: ${new Date().toISOString()}\nexpiry: ${new Date(expiry * 1000).toISOString()}\n验证方式: ${mode}\n`
    );

    log.info(d, `证书申请成功，到期时间 ${new Date(expiry * 1000).toLocaleString()}`);
    return { certDir, expiry, fullchain, privkey: privkeyPem, names: allNames };
  } finally {
    pending.delete(d);
    for (const t of [...tokens.keys()]) tokens.delete(t);
  }
}

module.exports = {
  issueCert,
  certExpiry,
  CERTS_DIR,
  getPendingChallenges,
  getToken,
  isHttpServerRunning,
};
