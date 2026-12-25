// HTTP(S) client for management controllers: old TLS, self-signed certificates with pinning, Basic/Digest auth.
const http = require('node:http');
const tls = require('node:tls');
const net = require('node:net');
const crypto = require('node:crypto');

class DeviceError extends Error {
  // kind: 'auth' (wrong login – never retry quickly, controllers lock accounts) | 'cert' | 'unsupported' | undefined
  constructor(msg, kind, extra) { super(msg); this.kind = kind; Object.assign(this, extra); }
}

// iLO 3, iRMC S2, old iDRACs only speak TLS 1.0/1.1 with small keys. OpenSSL 3 needs SECLEVEL=0 for that.
const LEGACY = { minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0', secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT };

// Opens the TLS connection and checks the certificate BEFORE any login data is sent.
// Publicly valid certificates are accepted; self-signed ones are pinned on first use.
function tlsConnect({ host, port, timeout, legacy, pin }) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, ...(net.isIP(host) ? {} : { servername: host }), rejectUnauthorized: false, ...(legacy ? LEGACY : {}) });
    const timer = setTimeout(() => s.destroy(new DeviceError(`${host}:${port} antwortet nicht (Zeitüberschreitung)`)), Math.min(timeout, 15000));
    s.once('error', e => { clearTimeout(timer); reject(friendly(e, host, port)); });
    s.once('secureConnect', () => {
      clearTimeout(timer);
      const fp = s.getPeerCertificate()?.fingerprint256;
      if (!s.authorized) {
        const known = pin?.get();
        if (!fp) { s.destroy(); return reject(new DeviceError('Gegenstelle zeigt kein Zertifikat', 'cert')); }
        if (known && known !== fp) { s.destroy(); return reject(new DeviceError('TLS-Zertifikat hat sich geändert – unter „Geräte“ prüfen und bestätigen', 'cert', { certChanged: { old: known, new: fp } })); }
        if (!known) { try { pin?.set(fp); } catch (e) { s.destroy(); return reject(e); } }   // an exception in here would end the process
      }
      resolve(s);
    });
  });
}

function friendly(e, host, port) {
  if (e instanceof DeviceError) return e;
  const m = { ECONNREFUSED: 'Verbindung abgelehnt', EHOSTUNREACH: 'nicht erreichbar', ENETUNREACH: 'Netz nicht erreichbar', ENOTFOUND: 'Name nicht auflösbar', EAI_AGAIN: 'Name nicht auflösbar', ECONNRESET: 'Verbindung abgebrochen', ETIMEDOUT: 'Zeitüberschreitung' }[e.code];
  return new DeviceError(`${host}:${port} ${m || e.message}`);
}

async function request(url, { method = 'GET', headers = {}, body = null, timeout = 20000, legacy = false, pin = null, parts = null, maxBytes = 8 << 20 } = {}) {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new DeviceError('Nur http:// und https:// sind erlaubt');
  const host = u.hostname.replace(/^\[|\]$/g, ''), port = +u.port || (u.protocol === 'https:' ? 443 : 80);
  const socket = u.protocol === 'https:' ? await tlsConnect({ host, port, timeout, legacy, pin }) : null;
  const chunks = parts || (body == null ? [] : [body]);
  const length = chunks.reduce((n, c) => n + Buffer.byteLength(c), 0);
  return new Promise((resolve, reject) => {
    const fail = e => { clearTimeout(timer); reject(friendly(e, host, port)); };
    const req = http.request({
      host, port, method, path: u.pathname + u.search, insecureHTTPParser: legacy,
      // with "agent: false" Node ignores createConnection and would send the login over a second, UNENCRYPTED connection
      ...(socket ? { createConnection: () => socket } : { agent: false }),
      headers: { Host: u.host, Connection: 'close', ...(chunks.length ? { 'Content-Length': length } : {}), ...headers },
    }, res => {
      const out = []; let size = 0;
      res.on('data', c => { size += c.length; if (size > maxBytes) return req.destroy(new DeviceError('Antwort zu groß')); out.push(c); });
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(out) }); });
      res.on('error', fail);
    });
    const timer = setTimeout(() => req.destroy(new DeviceError(`${host}:${port} antwortet nicht (Zeitüberschreitung)`)), timeout);
    req.on('error', fail);
    (async () => {   // some iLO firmware needs the XML header in its own packet
      for (const [i, c] of chunks.entries()) { req.write(c); if (i < chunks.length - 1) await new Promise(r => setTimeout(r, 30)); }
      req.end();
    })().catch(fail);
  });
}

const basic = (user, pass) => 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');

// RFC 7616 digest (Shelly Gen2+: SHA-256, others: MD5)
function digest(challenge, { user, pass, method, uri }) {
  const p = {}; for (const m of challenge.replace(/^Digest\s+/i, '').matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) p[m[1].toLowerCase()] = m[2] ?? m[3];
  const algo = /sha-256/i.test(p.algorithm || '') ? 'sha256' : 'md5';
  const h = s => crypto.createHash(algo).update(s).digest('hex');
  const cnonce = crypto.randomBytes(8).toString('hex'), nc = '00000001';
  const ha1 = h(`${user}:${p.realm}:${pass}`), ha2 = h(`${method}:${uri}`);
  const response = p.qop ? h([ha1, p.nonce, nc, cnonce, 'auth', ha2].join(':')) : h([ha1, p.nonce, ha2].join(':'));
  return `Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", response="${response}"`
    + (p.algorithm ? `, algorithm=${p.algorithm}` : '') + (p.opaque ? `, opaque="${p.opaque}"` : '') + (p.qop ? `, qop=auth, nc=${nc}, cnonce="${cnonce}"` : '');
}

const tcpOpen = (host, port, timeout = 3000) => new Promise(resolve => {
  const s = net.connect({ host, port }); const done = v => { s.destroy(); resolve(v); };
  s.setTimeout(timeout, () => done(false)); s.once('connect', () => done(true)); s.once('error', e => done(e.code === 'ECONNREFUSED'));
});

module.exports = { DeviceError, request, basic, digest, tcpOpen };
