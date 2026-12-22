// Selfhost dashboard + management backend. This file only wires the modules together and serves HTTP:
//   lib/proxmox, lib/docker, lib/kuma   collectors          lib/devices + drivers/*   hardware (iLO, IPMI, Redfish, plugs, SNMP, NAS ...)
//   lib/services                        service list        lib/power, lib/schedule   power meter, schedules
//   lib/auth                            login               telegram.js               bot
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const env = process.env;
const PORT = env.PORT ? +env.PORT : 3000;
const list = s => (s || '').split(',').map(x => x.trim()).filter(Boolean);
const DATA = env.DATA_DIR || path.join(__dirname, 'data');
const store = require('./lib/store')(DATA);
const auth = require('./lib/auth')(env);
const readJson = f => JSON.parse(fs.readFileSync(path.join(__dirname, f), 'utf8'));
const overrides = readJson('overrides.json'), bookmarks = readJson('bookmarks.json');
const DOZZLE_URL = env.DOZZLE_URL ?? 'http://dozzle.local';
const PUBLIC_READ = env.PUBLIC_READ !== '0';
const protect = { guests: list(env.PROTECT_GUESTS).map(Number), containers: list(env.PROTECT_CONTAINERS) };

const state = { nodes: {}, containers: [], kuma: {}, uptime: {}, events: [], errors: {}, updated: {}, hosts: {}, hostSnapshot: {} };

// ---------- HTTP helpers for agents, Docker and Kuma
function request(opts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ timeout: 10000, ...opts }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (res.statusCode >= 400) return reject(Object.assign(new Error(`${opts.path} -> HTTP ${res.statusCode} ${buf.toString().slice(0, 400)}`), { status: res.statusCode }));
        resolve(buf);
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${opts.host || 'docker'}${opts.path} timed out`)));
    req.on('error', reject);
    req.end(body);
  });
}
const urlOpts = (url, extra = {}) => { const u = new URL(url); return { host: u.hostname, port: u.port, path: u.pathname + u.search, ...extra }; };
const getUrl = (url, headers = {}, timeout) => request(urlOpts(url, { headers, ...(timeout ? { timeout } : {}) }));
function every(name, ms, fn, delay = 0) {
  const run = async () => {
    try { await fn(); state.errors[name] = null; state.updated[name] = Date.now(); }
    catch (e) { if (state.errors[name] !== e.message) console.error(name, e.message); state.errors[name] = e.message; }
    setTimeout(run, ms);
  };
  setTimeout(run, delay);
}

// ---------- collectors
const shared = { state, every, request, urlOpts, getUrl, store, agentToken: env.AGENT_TOKEN, actionToken: env.ACTION_TOKEN };
const pve = require('./lib/proxmox')({ ...shared, agentPort: 9101, protect: protect.guests,
  seeds: list(env.AGENTS).map(s => { const i = s.indexOf('='); return { name: s.slice(0, i), url: s.slice(i + 1) }; }) });
const docker = require('./lib/docker')({ ...shared, protect: protect.containers,
  hosts: list(env.DOCKER_HOSTS || 'selfhost=local@127.0.0.1').map(s => { const [name, rest] = s.split('='); const [target, ip] = rest.split('@'); return { name, local: target === 'local', url: target === 'local' ? null : target, ip }; }) });
if (env.KUMA_URL !== '') require('./lib/kuma')({ ...shared, url: env.KUMA_URL || 'http://host.docker.internal:3001' });
const buildServices = require('./lib/services')({ state, overrides });

// ---------- hardware: devices from the web UI (data/devices.json) and, as before, from dashboard.env
const slug = s => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'server';
const envDevices = [];
if (env.BMC_HOST) envDevices.push({ id: slug(env.BMC_NODE || 'pve'), name: env.BMC_NODE || 'pve', node: env.BMC_NODE || 'pve', driver: 'ipmi', mgmtUrl: `http://${env.BMC_HOST}/`, config: { host: env.BMC_HOST, port: 623, user: env.BMC_USER || 'admin', password: env.BMC_PASS || '', iface: 'lanplus', level: 'ADMINISTRATOR', cipher: '', bmcName: env.BMC_NAME || 'iRMC', wattSensor: '' } });
if (env.NAS_URL) envDevices.push(env.NAS_KEY
  ? { id: 'nas', name: env.NAS_NAME || 'NAS', driver: 'rackpanel', config: { url: env.NAS_URL, key: env.NAS_KEY } }
  : { id: 'nas', name: env.NAS_NAME || 'NAS', driver: 'synology', config: { url: env.NAS_URL, user: env.NAS_USER || 'admin', password: env.NAS_PASS || '' } });
const power = require('./lib/power')({ store, legacyId: env.BMC_HOST ? slug(env.BMC_NODE || 'pve') : null });
const devices = require('./lib/devices')({ store, envDevices, ctx: { agentPost: pve.agentPost },
  driverDirs: [path.join(__dirname, 'drivers'), env.CUSTOM_DRIVERS || path.join(__dirname, 'drivers-custom')],
  onSample: (dev, s) => { const p = n => s.sensors?.find(x => x.name === `PSU${n} Power`)?.value; power.sample(dev.id, s.watts, { on: s.power !== 'off', ...(p(1) != null ? { p1: p(1), p2: p(2) ?? null } : {}) }); } });
setInterval(() => { try { power.save(); } catch (e) { console.error('power', e.message); } }, 120e3);

function hardware() {
  const all = devices.list(), servers = all.filter(d => d.kind === 'server');
  // Proxmox nodes without any controller still belong into the server list
  for (const n of Object.keys(state.nodes)) if (!servers.some(s => s.node === n)) servers.push({ id: all.some(d => d.id === n) ? `node-${n}` : n, kind: 'server', name: n, node: n, driver: null, driverName: null, mgmtUrl: null, model: null, bmcName: null, online: false, error: null, updated: null, power: state.nodes[n].online ? 'on' : null, watts: null, caps: [], powerOps: [], sensors: [] });
  servers.sort((a, b) => (a.node || a.name).localeCompare(b.node || b.name));
  return { servers, storages: all.filter(d => d.kind === 'nas'), things: all.filter(d => d.kind !== 'server' && d.kind !== 'nas') };
}
// a smart plug in front of a server that already measures itself must not be counted twice
function meters() { const all = devices.list().filter(d => d.watts != null || power.known(d.id)), own = new Set(all.filter(d => d.kind === 'server').map(d => d.node).filter(Boolean)); return all.map(d => ({ id: d.id, name: d.name, inTotal: d.kind === 'server' || !own.has(d.node) })); }

// ---------- audit log
const AUDIT = 'audit.jsonl'; let audits = store.lines(AUDIT).length;
function audit(who, action, target, error = null) {
  const e = { ts: Date.now(), user: who.user, ip: who.ip || null, action, target: String(target).slice(0, 200), ok: !error, ...(error ? { error: String(error).slice(0, 300) } : {}) };
  console.log(`audit: ${e.user} ${action} ${e.target} ${e.ok ? 'ok' : 'FEHLER ' + e.error}`);
  try { store.append(AUDIT, JSON.stringify(e)); if (++audits > 6000) { const l = store.lines(AUDIT).slice(-5000); store.replace(AUDIT, l); audits = l.length; } } catch (x) { console.error('audit', x.message); }
}
async function audited(who, action, target, fn) { try { const r = await fn(); audit(who, action, target); return r; } catch (e) { audit(who, action, target, e.message); throw e; } }

const schedule = require('./lib/schedule')({ store, exists: id => !!devices.get(id),
  run: s => audited({ user: 'Zeitplan' }, `power ${s.op}`, s.server, () => devices.power(s.server, s.op)).catch(() => {}) });
setInterval(() => schedule.tick(), 10e3);

// ---------- Telegram bot
if (env.TELEGRAM_TOKEN) {
  const by = chat => ({ user: `Telegram ${chat}` });
  require('./telegram.js')({ state, guests: pve.guests, primaryNode: pve.primaryNode, buildServices, tailLogs: docker.tailLogs, protect, servers: () => devices.list().filter(d => d.kind === 'server'),
    guestAction: (id, op, chat) => audited(by(chat), `guest ${op}`, id, () => pve.guestAction(id, op)),
    containerAction: (key, op, chat) => audited(by(chat), `container ${op}`, key, () => docker.containerAction(key, op)),
    devicePower: (id, op, chat) => audited(by(chat), `power ${op}`, id, () => devices.power(id, op)),
    token: env.TELEGRAM_TOKEN, chatIds: list(env.TELEGRAM_CHAT_IDS).map(Number) });
}

// ---------- HTTP
const fail = (status, msg) => Object.assign(new Error(msg), { status });
const STATIC = { '/': 'index.html', '/tv': 'tv.html' };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const SAFE = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'SAMEORIGIN' };
const CSP = inline => `default-src 'self'; script-src 'self'${inline ? " 'unsafe-inline'" : ''}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'`;
function json(res, code, obj) { res.writeHead(code, { ...SAFE, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function readBody(req) {
  // X-Dash + JSON cannot be sent cross-site without a CORS preflight, which this server never allows
  if (req.headers['x-dash'] !== '1' || !/^application\/json\b/i.test(req.headers['content-type'] || '')) throw fail(403, 'Anfrage abgelehnt (Header X-Dash fehlt)');
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > 100e3) { reject(fail(413, 'Anfrage zu groß')); req.destroy(); } else chunks.push(c); });
    req.on('error', reject);
    req.on('end', () => { try { const j = JSON.parse(Buffer.concat(chunks).toString() || '{}'); if (!j || typeof j !== 'object' || Array.isArray(j)) throw 0; resolve(j); } catch { reject(fail(400, 'Kein gültiges JSON')); } });
  });
}
const confirmed = (b, want) => { if (String(b.confirm ?? '') !== String(want)) throw fail(400, 'Bestätigung fehlt oder stimmt nicht'); };
const OP_TEXT = op => (typeof op === 'string' ? op.slice(0, 20) : '?');

async function route(req, res, u) {
  const p = u.pathname, m = req.method, me = auth.who(req);
  const who = { user: me?.user, ip: req.headers['x-dash-secret'] && me?.mode === 'proxy' ? list(req.headers['x-forwarded-for'])[0] || req.socket.remoteAddress : req.socket.remoteAddress };
  if (p === '/api/me' && m === 'GET') return json(res, 200, { authed: !!me, user: me?.user || null, mode: me?.mode || auth.mode });
  if (p === '/api/login' && m === 'POST') {
    const b = await readBody(req);
    try { auth.login(req, res, b.password); } catch (e) { audit({ user: '–', ip: who.ip }, 'login', 'Dashboard', e.message); throw e; }
    audit({ user: 'admin', ip: who.ip }, 'login', 'Dashboard'); return json(res, 200, { ok: true });
  }
  if (p === '/api/logout' && m === 'POST') { await readBody(req); auth.logout(req, res); return json(res, 200, { ok: true }); }
  if (m === 'GET' && (p === '/api/state' || p === '/api/power')) {
    if (!PUBLIC_READ && !me) throw fail(401, 'Bitte anmelden');
    if (p === '/api/state') { const h = hardware(); return json(res, 200, { ...state, ...h, nas: h.storages[0] || null, protect, services: buildServices(), bookmarks, dozzleUrl: DOZZLE_URL, now: Date.now() }); }
    const servers = meters(), id = u.searchParams.get('server') || servers[0]?.id;
    if (!id || !servers.some(s => s.id === id)) return json(res, 200, { server: null, servers, range: '1h', step: 0, points: [], last: null, kwhToday: 0, kwhTotal: 0, since: null, days: [], stats: null, power: null, now: Date.now() });
    return json(res, 200, { ...power.api(id, u.searchParams.get('range')), servers, power: devices.get(id)?.power ?? null, now: Date.now() });
  }

  // everything below needs a login
  if (!me) throw fail(401, auth.mode === 'off' ? 'Verwaltung ist aus: ADMIN_PASSWORD in dashboard.env setzen' : 'Bitte anmelden');
  if (m === 'GET') {
    if (p === '/api/logs') {
      const key = u.searchParams.get('c') || '', t = parseInt(u.searchParams.get('tail') ?? '300', 10);
      if (!/^[\w.-]+\/[\w.-]+$/.test(key)) throw fail(400, 'Ungültiger Container');
      return docker.streamLogs(req, res, key, Math.min(2000, Math.max(0, Number.isNaN(t) ? 300 : t)));
    }
    if (p === '/api/audit') return json(res, 200, { ok: true, entries: store.lines(AUDIT).slice(-500).reverse().flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } }) });
    if (p === '/api/schedules') return json(res, 200, { ok: true, schedules: schedule.list() });
    if (p === '/api/drivers') return json(res, 200, { ok: true, drivers: devices.drivers() });
    if (p === '/api/devices') return json(res, 200, { ok: true, devices: devices.configs() });
    const g = /^\/api\/devices\/([a-z0-9-]{1,32})\/(boot|media|log)$/.exec(p);
    if (g) {
      const [, id, what] = g;
      if (what === 'boot') return json(res, 200, { ok: true, ...await devices.call(id, 'boot', 'bootGet') });
      if (what === 'media') return json(res, 200, { ok: true, ...await devices.call(id, 'media', 'mediaGet') });
      return json(res, 200, { ok: true, entries: (await devices.call(id, 'logs', 'log', u.searchParams.get('which') || '')).slice(0, 1000) });
    }
    throw fail(404, 'Nicht gefunden');
  }
  if (m === 'PUT' && p === '/api/schedules') { const b = await readBody(req); return json(res, 200, { ok: true, schedules: await audited(who, 'schedules', 'Zeitpläne', async () => schedule.replace(b.schedules)) }); }
  if (m !== 'POST') throw fail(405, 'Methode nicht erlaubt');
  const b = await readBody(req);
  if (p === '/api/containers') { await audited(who, `container ${OP_TEXT(b.op)}`, b.key, () => docker.containerAction(b.key, b.op)); return json(res, 200, { ok: true }); }
  if (p === '/api/devices') return json(res, 200, { ok: true, id: await audited(who, 'device save', b.id, async () => devices.put(b)) });
  if (p === '/api/devices/test') return json(res, 200, { ok: true, ...await devices.test(b) });
  let g = /^\/api\/guests\/(\d{3,9})$/.exec(p);
  if (g) { if (b.op === 'stop') confirmed(b, g[1]); const r = await audited(who, `guest ${OP_TEXT(b.op)}`, g[1], () => pve.guestAction(g[1], b.op)); return json(res, 200, { ok: true, task: r.task }); }
  g = /^\/api\/devices\/([a-z0-9-]{1,32})\/(power|uid|boot|media|reset|delete|trust)$/.exec(p);
  if (!g) throw fail(404, 'Nicht gefunden');
  const [, id, what] = g, act = (name, fn) => audited(who, name, id, fn).then(() => json(res, 200, { ok: true }));
  switch (what) {
    case 'power': confirmed(b, id); return act(`power ${OP_TEXT(b.op)}`, () => devices.power(id, b.op));
    case 'uid': return act(`uid ${b.on === true ? 'on' : 'off'}`, () => devices.call(id, 'uid', 'uid', b.on === true));
    case 'boot': return act(`boot ${OP_TEXT(b.device)}`, () => devices.call(id, 'boot', 'bootSet', String(b.device || '')));
    case 'reset': confirmed(b, id); return act('bmc reset', () => devices.call(id, 'reset', 'reset'));
    case 'delete': confirmed(b, id); return act('device delete', async () => devices.remove(id));
    case 'trust': return act('trust certificate', async () => devices.trust(id, b.fingerprint));
    case 'media':
      if (b.op === 'eject') return act('media eject', () => devices.call(id, 'media', 'mediaEject'));
      if (b.op !== 'insert') throw fail(400, 'Ungültige Aktion');
      if (typeof b.url !== 'string' || b.url.length > 500 || !/^https?:\/\/[^\s"<>]+$/i.test(b.url)) throw fail(400, 'ISO-Adresse muss mit http:// oder https:// beginnen');
      return act('media insert', () => devices.call(id, 'media', 'mediaInsert', b.url, b.bootOnce === true));
  }
}

function serveFile(res, name) {
  const file = path.join(__dirname, 'public', name);
  fs.readFile(file, (e, buf) => {
    if (e) { res.writeHead(404, SAFE); return res.end('not found'); }
    const ext = path.extname(name);
    res.writeHead(200, { ...SAFE, 'Content-Type': `${TYPES[ext] || 'application/octet-stream'}${ext === '.woff2' ? '' : '; charset=utf-8'}`, 'Cache-Control': 'no-cache', ...(ext === '.html' ? { 'Content-Security-Policy': CSP(name === 'tv.html') } : {}) });
    res.end(buf);
  });
}
const server = http.createServer((req, res) => {
  let u; try { u = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  const p = u.pathname;
  if (p === '/healthz') return res.end('ok');
  if (p.startsWith('/api/')) return route(req, res, u).catch(e => {
    if (res.headersSent) return res.end();
    const status = e.status >= 400 && e.status < 500 ? e.status : e.constructor.name === 'DeviceError' ? 502 : 500;
    if (status === 500) console.error(req.method, p, e.message);
    json(res, status, { ok: false, error: e.message });
  });
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, SAFE); return res.end(); }
  if (p === '/strom') { res.writeHead(302, { Location: '/#/strom' }); return res.end(); }
  const name = STATIC[p] || (/^\/[\w-]+\.(js|css|svg|woff2)$/.test(p) ? p.slice(1) : null);
  if (!name) { res.writeHead(404, SAFE); return res.end('not found'); }
  serveFile(res, name);
});
server.listen(PORT, () => {
  console.log(`dashboard on :${server.address().port} · Anmeldung: ${auth.mode} · Geräte: ${devices.list().map(d => d.id).join(', ') || 'keine'}`);
  if (auth.mode === 'off') console.warn('ADMIN_PASSWORD ist nicht gesetzt – das Dashboard ist nur lesbar');
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { power.save(); } catch (e) { console.error(e.message); } devices.stopAll(); process.exit(0); });
