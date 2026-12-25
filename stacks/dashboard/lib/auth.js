// Login: ADMIN_PASSWORD (session cookie) and/or an SSO proxy that proves itself with PROXY_SECRET.
// Without either, the dashboard is read-only.
const crypto = require('node:crypto');
const net = require('node:net');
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
  const viaProxy = req => proxyOn && !!req.headers['x-dash-secret'] && same(req.headers['x-dash-secret'], secret);

  // Only these peers may say who the real client is (X-Forwarded-For). Everybody else could write anything into it.
  const trusted = new net.BlockList();
  for (const c of (env.TRUSTED_PROXIES || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const [ip, bits] = c.split('/'), v = net.isIP(ip) === 6 ? 'ipv6' : 'ipv4';
    try { if (bits === undefined) trusted.addAddress(ip, v); else { if (!/^\d+$/.test(bits)) throw new Error('Netzgröße'); trusted.addSubnet(ip, +bits, v); } } catch { console.error(`TRUSTED_PROXIES: „${c}“ ist keine Adresse und kein Netz – ignoriert`); }
  }
  const plain = ip => String(ip || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
  const isTrusted = ip => trusted.check(ip, net.isIP(ip) === 6 ? 'ipv6' : 'ipv4');
  function clientIp(req) {
    let ip = plain(req.socket.remoteAddress);
    if (!viaProxy(req) && !(net.isIP(ip) && isTrusted(ip))) return ip;
    // from the right: the last entry was written by our own proxy, everything left of it may be invented
    for (const x of String(req.headers['x-forwarded-for'] || '').split(',').reverse().map(plain)) { if (!net.isIP(x)) break; ip = x; if (!isTrusted(x)) break; }
    return ip;
  }
  const bucket = ip => (net.isIP(ip) === 6 ? new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1).split('::')[0].split(':').slice(0, 4).join(':') : ip);   // one IPv6 client owns a whole /64

  // DNS rebinding: a foreign web page can point its own name at this server and then read "its own" answers.
  // Under an unknown name nothing is public; signed in everything works (the cookie belongs to one name).
  const extra = new Set((env.ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  function knownHost(req) {
    let h; try { h = new URL(`http://${req.headers.host}`).hostname; } catch { return false; }
    return net.isIP(h.replace(/^\[|\]$/g, '')) > 0 || !h.includes('.') || /\.(local|lan|home|internal|localhost|home\.arpa|fritz\.box)$/.test(h) || extra.has(h);
  }
  const cookie = req => /(?:^|;\s*)dash=([\w-]+)/.exec(req.headers.cookie || '')?.[1];

  function who(req) {
    if (viaProxy(req)) {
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
    who, clientIp, knownHost,
    mode: password ? 'password' : proxyOn ? 'proxy' : 'off',
    login(req, res, given) {
      if (!password) throw Object.assign(new Error('Kein ADMIN_PASSWORD gesetzt – Anmeldung ist aus'), { status: 403 });
      const ip = bucket(clientIp(req)), now = Date.now(), f = fails.get(ip);
      if (f && f.until > now) throw Object.assign(new Error(`Zu viele Versuche – in ${Math.ceil((f.until - now) / 1000)} s erneut`), { status: 429 });
      if (typeof given !== 'string' || !same(given, password)) {
        const n = (f && now - f.at < 6 * 3600e3 ? f.n : 0) + 1;
        fails.set(ip, { n, at: now, until: n >= 5 ? now + Math.min(900e3, 30e3 * 2 ** (n - 5)) : 0 });
        if (fails.size > 5000) fails.delete(fails.keys().next().value);
        throw Object.assign(new Error('Passwort falsch'), { status: 403, attempt: true });
      }
      fails.delete(ip);
      for (const [k, s] of sessions) if (s.exp < now) sessions.delete(k);
      const t = crypto.randomBytes(32).toString('base64url'); sessions.set(t, { exp: now + TTL });
      setCookie(req, res, t, TTL / 1000);
    },
    logout(req, res) { const t = cookie(req); if (t) sessions.delete(t); setCookie(req, res, '', 0); },
  };
};
