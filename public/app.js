const $ = (id) => document.getElementById(id);
let lastAutoEmail = '';
let emailTouched = false;
let pollTimer = null;

// ---------- 工具 ----------
const fmtDate = (ts) => (ts ? new Date(ts * 1000).toLocaleString('zh-CN') : '—');
const fmtExpiry = (ts) => {
  if (!ts) return '—';
  const days = Math.ceil((ts * 1000 - Date.now()) / 86400000);
  const d = new Date(ts * 1000).toLocaleDateString('zh-CN');
  return days <= 0 ? `${d}（已过期）` : `${d}（${days} 天后）`;
};
const api = async (url, opts) => {
  const r = await fetch(url, opts);
  const t = await r.text();
  let j; try { j = t ? JSON.parse(t) : {}; } catch { j = { error: t }; }
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
};

// ---------- 自动填充邮箱 ----------
function suggestEmail() {
  if (emailTouched) return;
  const domain = $('domain').value.trim().toLowerCase();
  const valid = /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain);
  const def = window.__defaultEmail || '';
  const sug = def || (valid ? `admin@${domain.replace('*.', '')}` : '');
  if (sug && sug !== $('email').value) {
    $('email').value = sug;
    lastAutoEmail = sug;
  }
}
$('domain').addEventListener('input', suggestEmail);
$('email').addEventListener('input', () => {
  if ($('email').value !== lastAutoEmail) emailTouched = true;
});

// ---------- 设置 ----------
async function loadSettings() {
  try {
    const s = await api('/api/settings');
    window.__defaultEmail = s.defaultEmail || '';
    $('defaultEmail').value = s.defaultEmail || '';
    $('staging').checked = !!s.staging;
    if (s.cfTokenSet) $('cfToken').placeholder = '••••••••（已保存，留空不修改）';
    if (s.smtp) {
      $('smtpHost').value = s.smtp.host || '';
      $('smtpPort').value = s.smtp.port || 465;
      $('smtpSecure').value = s.smtp.secure ? 'true' : 'false';
      $('smtpUser').value = s.smtp.user || '';
      $('smtpFrom').value = s.smtp.from || '';
      if (s.smtp.passSet) $('smtpPass').placeholder = '••••••••（已保存，留空不修改）';
    }
    suggestEmail();
  } catch (e) { /* 忽略 */ }
}

async function saveSettings() {
  const payload = {
    cfToken: $('cfToken').value,
    defaultEmail: $('defaultEmail').value,
    staging: $('staging').checked,
    smtp: {
      host: $('smtpHost').value,
      port: Number($('smtpPort').value) || 465,
      secure: $('smtpSecure').value === 'true',
      user: $('smtpUser').value,
      pass: $('smtpPass').value,
      from: $('smtpFrom').value,
    },
  };
  await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  window.__defaultEmail = payload.defaultEmail;
}

// ---------- 申请 ----------
$('apply').addEventListener('click', async () => {
  const domain = $('domain').value.trim();
  const email = $('email').value.trim();
  if (!domain) return alert('请输入域名');
  try {
    await saveSettings();
    $('apply').disabled = true;
    $('log').textContent = '正在申请，请稍候（通常 30~90 秒）...\n';
    const res = await api('/api/certs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ domain, email, includeWww: true }) });
    if (res.san && res.san.length) appendLog(`将同时签发：${res.san.join(', ')}`);
    startPolling(domain);
  } catch (e) {
    appendLog('错误：' + e.message, 'error');
    $('apply').disabled = false;
  }
});

$('saveSettings').addEventListener('click', async () => {
  try { await saveSettings(); appendLog('设置已保存'); }
  catch (e) { appendLog('保存失败：' + e.message, 'error'); }
});

$('testEmail').addEventListener('click', async () => {
  const to = $('email').value.trim() || $('defaultEmail').value.trim();
  if (!to) return alert('请先填写收件邮箱');
  try {
    await saveSettings();
    appendLog('正在发送测试邮件到 ' + to + ' ...');
    await api('/api/settings/test-email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to }) });
    appendLog('测试邮件已发送，请查收（含垃圾箱）');
  } catch (e) { appendLog('测试失败：' + e.message, 'error'); }
});

// ---------- 日志轮询 ----------
function appendLog(line, level) {
  const el = $('log');
  el.textContent += (level === 'error' ? '✗ ' : '• ') + line + '\n';
  el.scrollTop = el.scrollHeight;
}
async function pollLogs(domain) {
  try {
    const logs = await api('/api/logs/' + encodeURIComponent(domain));
    $('log').textContent = logs.map((l) => `${new Date(l.t).toLocaleTimeString()} ${l.level.toUpperCase()} ${l.msg}`).join('\n') + '\n';
    $('log').scrollTop = $('log').scrollHeight;
  } catch (e) { /* 忽略 */ }
}

// ---------- 证书列表 ----------
function statusTag(s) {
  const map = { valid: '有效', expiring: '即将到期', expired: '已过期', pending: '申请中', error: '失败' };
  return `<span class="tag ${s}">${map[s] || s}</span>`;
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
        <td>${c.domain}</td>
        <td>${statusTag(c.status)}</td>
        <td>${fmtExpiry(c.expiry)}</td>
        <td>${c.email || '—'}</td>
        <td class="actions">
          ${c.status === 'valid' || c.status === 'expiring' || c.status === 'expired' ? `<a class="btn sm" href="/api/certs/${c.id}/download">下载ZIP</a>` : ''}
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
    if (c) startPolling(c.domain);
  } catch (e) { appendLog('续期失败：' + e.message, 'error'); }
}
async function delCert(id) {
  if (!confirm('确认删除该证书记录？（不影响已签发的证书，但本地文件会被清除）')) return;
  await api(`/api/certs/${id}`, { method: 'DELETE' });
  loadCerts();
}

function startPolling(domain) {
  if (pollTimer) clearInterval(pollTimer);
  let ticks = 0;
  pollTimer = setInterval(async () => {
    await pollLogs(domain);
    const certs = await loadCerts();
    const c = certs.find((x) => x.domain === domain);
    ticks++;
    if (c && (c.status === 'valid' || c.status === 'error' || c.status === 'expired')) {
      clearInterval(pollTimer); pollTimer = null;
      $('apply').disabled = false;
      if (c.status === 'valid') appendLog('✓ 完成：证书已签发并发送至邮箱');
    }
    if (ticks > 120) { clearInterval(pollTimer); pollTimer = null; $('apply').disabled = false; }
  }, 2000);
}

// ---------- 启动 ----------
loadSettings();
loadCerts();
setInterval(loadCerts, 15000);
