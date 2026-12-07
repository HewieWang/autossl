// 内存环形日志：每个域名一份最近日志，供前端轮询展示
const logs = new Map();
const MAX = 300;

function key(domain) {
  return String(domain || 'global').toLowerCase();
}

function log(domain, level, msg) {
  const k = key(domain);
  if (!logs.has(k)) logs.set(k, []);
  const arr = logs.get(k);
  arr.push({ t: Date.now(), level, msg: String(msg) });
  if (arr.length > MAX) arr.shift();
  // 同时输出到控制台
  const line = `[${k}] ${level.toUpperCase()} ${msg}`;
  if (level === 'error') console.error(line);
  else console.log(line);
}

module.exports = {
  info: (d, m) => log(d, 'info', m),
  warn: (d, m) => log(d, 'warn', m),
  error: (d, m) => log(d, 'error', m),
  get: (domain) => logs.get(key(domain)) || [],
  clear: (domain) => logs.delete(key(domain)),
};
