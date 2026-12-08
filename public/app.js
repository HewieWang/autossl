const $ = (id) => document.getElementById(id);
let pollTimer = null;
let lastLogDomain = null;

// ---------- cookie 记忆 ----------
function setCookie(k, v, days = 365) {
  document.cookie = `${k}=${encodeURIComponent(v)}; max-age=${days * 86400}; path=/; SameSite=Lax`;
}
function getCookie(k) {
  const m = document.cookie.match(new RegExp('(?:^|; )' + k + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : '';
}

// ---------- 工具 ----------
const fmtExpiry = (ts) => {
  if (!ts) return '—';
  const days = Math.ceil((ts * 1000 - Date.now()) / 86400000);
  const d = new Date(ts * 1000).toLocaleDateString('zh-CN');
  return days <= 0 ? `${d}（已过期）` : `${d}（${days} 天）`;
};
const api = async (url, opts) => {
  const r = await fetch(url, opts);
  const t = await r.text();
  let j; try { j = t ? JSON.parse(t) : {}; } catch { j = { error: t }; }
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
};

// ---------- 设置 ----------
let settingsCache = {};
async function loadSettings() {
  try {
    const s = await api('/api/settings');
    settingsCache = s;
    $('mode').value = s.mode || 'http';
    $('httpPort').value = s.httpPort ?? 80;
    $('baseUrl').value = s.baseUrl || '';
    $('staging').checked = !!s.staging;
    $('webhookUrl').value = s.webhookUrl || '';
    if (s.webhookSecretSet) $('webhookSecret').placeholder = '••••••••（已保存，留空不修改）';
    if (s.smtp) {
      $('smtpHost').value = s.smtp.host || '';
      $('smtpPort').value = s.smtp.port || 465;
      $('smtpSecure').value = s.smtp.secure ? 'true' : 'false';
      $('smtpUser').value = s.smtp.user || '';
      $('smtpFrom').value = s.smtp.from || '';
      if (s.smtp.passSet) $('smtpPass').placeholder = '••••••••（已保存，留空不修改）';
    }
    // 邮箱：cookie 优先，其次服务端记忆
    const savedEmail = getCookie('ssl_email') || s.email || '';
    if (savedEmail && !$('email').value) $('email').value = savedEmail;
  } catch (e) { /* 忽略 */ }
}

async function saveSettings() {
  const payload = {
    email: $('email').value.trim(),
    mode: $('mode').value,
    httpPort: Number($('httpPort').value) || 80,
    baseUrl: $('baseUrl').value.trim(),
    staging: $('staging').checked,
    webhookUrl: $('webhookUrl').value.trim(),
    webhookSecret: $('webhookSecret').value,
    smtp: {
      host: $('smtpHost').value,
      port: Number($('smtpPort').value) || 465,
      secure: $('smtpSecure').value === 'true',
      user: $('smtpUser').value,
      pass: $('smtpPass').value,
      from: $('smtpFrom').value,
    },
  };
  await api('/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  if (payload.email) setCookie('ssl_email', payload.email);
}

// ---------- 申请 ----------
$('apply').addEventListener('click', async () => {
  const domains = $('domains').value.trim();
  const email = $('email').value.trim();
  if (!domains) return alert('请输入域名');
  try {
    await saveSettings();
    $('apply').disabled = true;
    $('dnsPanel').style.display = 'none';
    $('log').textContent = '正在申请，请稍候...\n';
    const res = await api('/api/certs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domains, email }),
    });
    lastLogDomain = res.primary;
    startPolling(res.primary);
  } catch (e) {
    appendLog('错误：' + e.message);
    $('apply').disabled = false;
  }
});

$('saveSettings').addEventListener('click', async () => {
  try { await saveSettings(); appendLog('设置已保存'); }
  catch (e) { appendLog('保存失败：' + e.message); }
});

$('testWebhook').addEventListener('click', async () => {
  try {
    await saveSettings();
    appendLog('正在发送飞书测试消息...');
    await api('/api/settings/test-webhook', { method: 'POST' });
    appendLog('✓ 飞书测试消息已发送，请查看群聊');
  } catch (e) { appendLog('✗ 测试失败：' + e.message); }
});

$('testEmail').addEventListener('click', async () => {
  const to = $('email').value.trim();
  if (!to) return alert('请先填写联系邮箱');
  try {
    await saveSettings();
    await api('/api/settings/test-email', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to }),
    });
    appendLog('✓ 测试邮件已发送');
  } catch (e) { appendLog('✗ 测试邮件失败：' + e.message); }
});

// ---------- 日志 & DNS 记录 ----------
function appendLog(line) {
  const el = $('log');
  el.textContent += '• ' + line + '\n';
  el.scrollTop = el.scrollHeight;
}

async function refreshLogs(domain) {
  try {
    const logs = await api('/api/logs/' + encodeURIComponent(domain));
    $('log').textContent = logs
      .map((l) => `${new Date(l.t).toLocaleTimeString()} ${l.level.toUpperCase()} ${l.msg}`)
      .join('\n') + '\n';
    $('log').scrollTop = $('log').scrollHeight;
  } catch (e) { /* 忽略 */ }
}

async function refreshChallenges(domain, status) {
  const panel = $('dnsPanel');
  if (status !== 'awaiting_dns') { panel.style.display = 'none'; return; }
  try {
    const list = await api('/api/challenges/' + encodeURIComponent(domain));
    if (!list.length) { panel.style.display = 'none'; return; }
    panel.style.display = 'block';
    const body = $('dnsBody');
    body.innerHTML = '';
    for (const r of list) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td><code>${r.name}</code></td><td>TXT</td><td><code>${r.value}</code></td>`;
      body.appendChild(tr);
    }
  } catch (e) { /* 忽略 */ }
}

// ---------- 证书列表 ----------
const STATUS = {
  valid: ['有效', 'valid'],
  expiring: ['即将到期', 'expiring'],
  expired: ['已过期', 'expired'],
  pending: ['申请中', 'pending'],
  awaiting_dns: ['等待DNS', 'pending'],
  error: ['失败', 'error'],
};
function statusTag(s) {
  const [text, cls] = STATUS[s] || [s, 'pending'];
  return `<span class="tag ${cls}">${text}</span>`;
}
function domainCell(c) {
  const extra = c.san ? c.san.split(',').filter(Boolean) : [];
  return extra.length
    ? `${c.domain} <span class="muted">+${extra.length}</span><br><span class="hint">${extra.join(', ')}</span>`
    : c.domain;
}

async function loadCerts() {
  try {
    const certs = await api('/api/certs');
    const body = $('certBody');
    body.innerHTML = '';
    $('empty').style.display = certs.length ? 'none' : 'block';
    for (const c of certs) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${domainCell(c)}</td>
        <td>${statusTag(c.status)}</td>
        <td>${fmtExpiry(c.expiry)}</td>
        <td class="muted">${c.email || '飞书'}</td>
        <td class="actions">
          ${['valid', 'expiring', 'expired'].includes(c.status) ? `<a class="btn sm" href="/api/certs/${c.id}/download">下载ZIP</a>` : ''}
          <button class="btn sm" data-renew="${c.id}">续期</button>
          <button class="btn sm" data-del="${c.id}">删除</button>
        </td>`;
      body.appendChild(tr);
    }
    body.querySelectorAll('[data-renew]').forEach((b) => b.onclick = () => renewCert(b.dataset.renew));
    body.querySelectorAll('[data-del]').forEach((b) => b.onclick = () => delCert(b.dataset.del));
    return certs;
  } catch (e) { return []; }
}

async function renewCert(id) {
  try {
    await api(`/api/certs/${id}/renew`, { method: 'POST' });
    const certs = await api('/api/certs');
    const c = certs.find((x) => x.id == id);
    if (c) {
      $('apply').disabled = true;
      $('dnsPanel').style.display = 'none';
      startPolling(c.domain);
    }
  } catch (e) { appendLog('续期失败：' + e.message); }
}

async function delCert(id) {
  if (!confirm('确认删除该证书记录？（本地证书文件也会删除）')) return;
  await api(`/api/certs/${id}`, { method: 'DELETE' });
  loadCerts();
}

function startPolling(domain) {
  if (pollTimer) clearInterval(pollTimer);
  lastLogDomain = domain;
  let ticks = 0;
  pollTimer = setInterval(async () => {
    if (lastLogDomain) await refreshLogs(lastLogDomain);
    const certs = await loadCerts();
    const c = certs.find((x) => x.domain === domain);
    if (c) await refreshChallenges(domain, c.status);
    ticks++;
    const done = c && ['valid', 'error', 'expired'].includes(c.status);
    if (done || ticks > 600) {
      clearInterval(pollTimer);
      pollTimer = null;
      $('apply').disabled = false;
      if (done && c.status === 'valid') appendLog('✓ 完成，结果已推送到飞书');
    }
  }, 3000);
}

// ---------- 启动 ----------
loadSettings();
loadCerts().then((certs) => {
  const busy = certs.find((c) => ['pending', 'awaiting_dns'].includes(c.status));
  if (busy) startPolling(busy.domain);
});
setInterval(loadCerts, 15000);
