// Login: ADMIN_PASSWORD (session cookie) and/or an SSO proxy that proves itself with PROXY_SECRET.
// Without either, the dashboard is read-only.
const crypto = require('node:crypto');
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const TTL = 12 * 3600e3;

module.exports = env => {
  const password = env.ADMIN_PASSWORD || '', secret = env.PROXY_SECRET || '';
  const header = (env.AUTH_HEADER || 'x-forwarded-preferred-username').toLowerCase();
  const users = (env.ADMIN_USERS || '').split(',').map(s => s.trim()).filter(Boolean);
  const proxyOn = !!(secret && users.length);
  if (secret && !users.length) console.warn('PROXY_SECRET gesetzt, aber ADMIN_USERS leer – SSO-Anmeldung bleibt aus');
  const sessions = new Map(), fails = new Map();
  const cookie = req => /(?:^|;\s*)dash=([\w-]+)/.exec(req.headers.cookie || '')?.[1];

  function who(req) {
    if (proxyOn && req.headers['x-dash-secret'] && same(req.headers['x-dash-secret'], secret)) {
      const u = req.headers[header]; if (u && users.includes(u)) return { user: u, mode: 'proxy' };
    }
    const t = cookie(req), s = t && sessions.get(t);
    if (s && s.exp > Date.now()) return { user: 'admin', mode: 'password' };
    if (s) sessions.delete(t);
    return null;
  }
  function setCookie(req, res, value, maxAge) {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `dash=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`);
  }
  return {
    who,
    mode: password ? 'password' : proxyOn ? 'proxy' : 'off',
    login(req, res, given) {
      if (!password) throw Object.assign(new Error('Kein ADMIN_PASSWORD gesetzt – Anmeldung ist aus'), { status: 403 });
      const ip = req.socket.remoteAddress, now = Date.now(), f = fails.get(ip);
      if (f && f.until > now) throw Object.assign(new Error(`Zu viele Versuche – in ${Math.ceil((f.until - now) / 1000)} s erneut`), { status: 429 });
      if (typeof given !== 'string' || !same(given, password)) {
        const n = (f && now - f.at < 3600e3 ? f.n : 0) + 1;
        fails.set(ip, { n, at: now, until: n >= 5 ? now + Math.min(3600e3, 30e3 * 2 ** (n - 5)) : 0 });
        if (fails.size > 5000) fails.delete(fails.keys().next().value);
        throw Object.assign(new Error('Passwort falsch'), { status: 403 });
      }
      fails.delete(ip);
      for (const [k, s] of sessions) if (s.exp < now) sessions.delete(k);
      const t = crypto.randomBytes(32).toString('base64url'); sessions.set(t, { exp: now + TTL });
      setCookie(req, res, t, TTL / 1000);
    },
    logout(req, res) { const t = cookie(req); if (t) sessions.delete(t); setCookie(req, res, '', 0); },
  };
};
