// Startet das echte server.js mit simulierter Umgebung: iLO 3 (test/sim-ilo.js), Docker-Agent, Proxmox-Agent, Shelly-Steckdose.
'use strict';
const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawn } = require('node:child_process');
const assert = require('node:assert/strict'), simIlo = require('../test/sim-ilo');

const PASSWORD = 'e2e-passwort', ILO_PASSWORD = 'gut&<pass';
const XSS = '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>';
const GB = 1024 ** 3, sleep = ms => new Promise(r => setTimeout(r, ms));
const J = (res, o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(o == null ? '' : JSON.stringify(o)); };
const listen = handler => new Promise(r => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => r(s)); });
const port = s => s.address().port;
const read = req => new Promise(r => { let b = ''; req.on('data', c => { b += c; }).on('end', () => r(b ? JSON.parse(b) : {})); });

// ---------- Docker-Agent: nur die Pfade, die lib/docker.js benutzt
async function fakeDocker(names = ['dashboard', 'jellyfin', 'sonarr', 'altlast']) {
  const d = { posts: [], streams: new Set(), fail: null };
  d.list = names.map((name, i) => ({ Id: String(i + 1).padStart(4, '0').padEnd(64, 'a'), Names: ['/' + name], Image: `example/${name}:latest`, Created: 1, Ports: [{ PublicPort: 8000 + i, Type: 'tcp' }], Labels: { 'com.docker.compose.project': i % 2 ? 'media' : 'cloud' },
    State: name === 'altlast' ? 'exited' : 'running', Status: name === 'altlast' ? 'Exited (1) 3 days ago' : 'Up 5 days' }));
  const line = (msg, stream = 1, ts = Date.now()) => { const b = Buffer.from(`${new Date(ts).toISOString()} ${msg}\n`), h = Buffer.alloc(8); h[0] = stream; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
  d.log = msg => { for (const s of d.streams) s.write(line(msg)); };
  d.byName = n => d.list.find(c => c.Names[0] === '/' + n);
  d.server = await listen((req, res) => {
    const u = new URL(req.url, 'http://x'), m = /^\/containers\/(\w+)\/(\w+)$/.exec(u.pathname), c = m && d.list.find(x => x.Id.startsWith(m[1]));
    if (u.pathname === '/containers/json') return J(res, d.list);
    if (!c) return J(res, { message: 'no such container' }, 404);
    if (m[2] === 'json') return J(res, { Config: { Tty: false } });
    if (m[2] === 'stats') return J(res, { cpu_stats: { cpu_usage: { total_usage: 2e8 }, system_cpu_usage: 1e10, online_cpus: 4 }, precpu_stats: { cpu_usage: { total_usage: 1e8 }, system_cpu_usage: 0 }, memory_stats: { usage: 3e8, limit: 8 * GB, stats: { inactive_file: 1e7 } } });
    if (m[2] === 'logs') {
      res.writeHead(200); const t = Date.now();
      if (c.State === 'running') for (let i = 0; i < 60; i++) res.write(line(i % 20 === 19 ? `ERROR ${i} connection refused ${XSS}` : `INFO ${i} GET /items 200`, i % 20 === 19 ? 2 : 1, t - (61 - i) * 1000));
      if (u.searchParams.get('follow') !== '1') return res.end();
      d.streams.add(res); req.on('close', () => d.streams.delete(res)); return;
    }
    if (req.method !== 'POST') return J(res, {}, 404);
    d.posts.push(`${m[2]} ${c.Names[0].slice(1)}`);
    if (d.fail) return J(res, { message: d.fail }, 500);
    const run = m[2] !== 'stop'; c.State = run ? 'running' : 'exited'; c.Status = run ? 'Up 1 second' : 'Exited (0) 1 second ago'; J(res, null, 204);
  });
  return d;
}

// ---------- Proxmox-Agent (Knoten "pve4", hängt an der simulierten iLO)
async function fakeAgent(guestCount = 3) {
  const a = { posts: [], online: true };
  a.guests = Array.from({ length: guestCount }, (_, i) => ({ id: `qemu/${100 + i}`, vmid: 100 + i, name: ['opnsense', 'windows ' + XSS, 'build'][i] || `gast-${i}`, type: i === 2 ? 'lxc' : 'qemu', node: 'pve4', status: i === 2 ? 'stopped' : 'running', cpu: .03, maxcpu: 4, mem: 2 * GB, maxmem: 4 * GB, uptime: i === 2 ? 0 : 9e5, template: 0 }));
  a.server = await listen(async (req, res) => {
    if (!a.online) return req.destroy();
    if (req.url === '/history') return J(res, Array.from({ length: 60 }, (_, t) => ({ t, cpu: .1 + t / 1e3, mem: 2e10, rx: 1e5 * t, tx: 5e4, dr: 1e6, dw: 2e6 })));
    if (req.url === '/guest') { const b = await read(req), g = a.guests.find(x => x.vmid === b.vmid); a.posts.push(b); if (a.slow) return J(res, { ok: true, task: 'UPID:x', pending: true }); g.status = b.op === 'start' || b.op === 'reboot' ? 'running' : 'stopped'; g.uptime = 1; return J(res, { ok: true, task: 'UPID:x' }); }
    J(res, { live: { cpu: .12, iowait: .01, cores: 16, mem: { total: 64 * GB, used: 20 * GB }, swap: { total: 8 * GB, used: 0 }, rootfs: { total: 94 * GB, used: 30 * GB }, load: [1.2, .9, .7], uptime: 9e5, net: { eno1: { rx: 2e6, tx: 9e5, addr: '192.0.2.14/24', state: 'up', speed: 1000 } }, disk: { sda: { read: 1e6, write: 2e6 } } },
      slow: { guests: a.guests, nodes: [{ node: 'pve4', status: 'online' }], quorum: [{ type: 'cluster', name: 'beispiel', quorate: 1 }], version: { version: '9.1.2' }, cpuinfo: { model: 'Beispiel-CPU', sockets: 2 },
        storage: [{ storage: 'local', type: 'dir', active: 1, total: 94 * GB, used: 30 * GB, avail: 64 * GB, shared: 0 }], disks: [{ devpath: '/dev/sda', model: 'Beispiel-SSD', size: 1e12, health: 'PASSED', wearout: 97 }] } });
  });
  return a;
}

async function fakeShelly() {
  const p = { on: true, watts: 23.4 };
  p.server = await listen((req, res) => {
    if (req.url === '/shelly') return J(res, { gen: 2, app: 'PlugS', ver: '1.4' });
    if (req.url.startsWith('/rpc/Switch.Set')) p.on = req.url.includes('on=true');
    J(res, { output: p.on, apower: p.on ? p.watts : 0 });
  });
  return p;
}

// start({ hardware:false }) = frisch installiert, ohne alles
async function start({ hardware = true, containers, guests, env = {}, devices } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-e2e-')), w = { dir, closers: [] };
  const base = { PATH: process.env.PATH, DATA_DIR: dir, KUMA_URL: '', AGENT_TOKEN: 'a', ACTION_TOKEN: 'b', ADMIN_PASSWORD: PASSWORD };
  if (hardware) {
    [w.ilo, w.docker, w.agent, w.plug] = await Promise.all([simIlo(ILO_PASSWORD), fakeDocker(containers), fakeAgent(guests), fakeShelly()]);
    for (const x of [w.docker, w.agent, w.plug]) w.closers.push(() => { x.server.closeAllConnections(); x.server.close(); }); w.closers.push(() => w.ilo.close());
    Object.assign(base, { DOCKER_HOSTS: `selfhost=http://127.0.0.1:${port(w.docker.server)}@127.0.0.1`, AGENTS: `pve4=http://127.0.0.1:${port(w.agent.server)}`, PROTECT_CONTAINERS: 'selfhost/dashboard', PROTECT_GUESTS: '100' });
    w.iloConfig = { host: '127.0.0.1', port: w.ilo.port, user: 'Administrator', password: ILO_PASSWORD };
    fs.writeFileSync(path.join(dir, 'devices.json'), JSON.stringify(devices?.(w) || [
      { id: 'pve4', name: 'DL380 G7', driver: 'ilo-ribcl', node: 'pve4', mgmtUrl: 'https://192.0.2.4/', enabled: true, config: w.iloConfig },
      { id: 'plug', name: `Steckdose ${XSS}`, driver: 'shelly', node: '', mgmtUrl: '', enabled: true, config: { host: `127.0.0.1:${port(w.plug.server)}`, channel: 0, user: 'admin', password: '' } }]));
  } else base.DOCKER_HOSTS = 'selfhost=http://127.0.0.1:9@127.0.0.1';
  w.up = async (more = {}) => {
    w.proc = spawn(process.execPath, [path.join(__dirname, '../server.js')], { env: { ...base, PORT: String(w.port || 0), ...env, ...more }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; w.port = await new Promise((ok, no) => { const f = c => { out += c; const m = /dashboard on :(\d+)/.exec(out); if (m) ok(+m[1]); }; w.proc.stdout.on('data', f); w.proc.stderr.on('data', f); w.proc.on('exit', c => no(new Error(`server.js beendet (${c}): ${out}`))); });
    w.url = `http://127.0.0.1:${w.port}`;
  };
  w.down = () => new Promise(r => { if (w.proc.exitCode != null) return r(); w.proc.once('exit', r); w.proc.kill('SIGTERM'); setTimeout(() => w.proc.kill('SIGKILL'), 8000).unref(); });
  w.stop = async () => { await w.down(); w.closers.forEach(f => f()); fs.rmSync(dir, { recursive: true, force: true }); };
  w.state = async () => (await fetch(w.url + '/api/state')).json();
  w.until = async (fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { const s = await w.state(); if (fn(s)) return s; if (Date.now() > end) throw new Error('Zustand nicht erreicht: ' + fn); await sleep(100); } };
  try {
  await w.up();
  if (hardware) await w.until(s => s.containers.length === w.docker.list.length && s.nodes.pve4?.online && (devices || s.servers.some(d => d.caps.length)) && (devices || s.servers.every(d => d.online || !d.driver)));
  } catch (e) { await w.stop(); throw e; }   // keinen Prozess zurücklassen
  return w;
}

// ---------- Browser. BROWSER=firefox|webkit, falls installiert
let playwright; try { playwright = require('playwright'); } catch { console.error('Playwright fehlt, siehe e2e/README.md'); process.exit(1); }
const engine = process.env.BROWSER || 'chromium';
const launch = () => playwright[engine].launch();
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="#a5c"/></svg>';
// cdn: 'ok' | 'down' (abgelehnt) | 'hang' (Firewall verwirft Pakete)
async function open(browser, w, { login = false, cdn = 'ok', path: p = '/', width = 1440, height = 900, ...opt } = {}) {
  const cx = await browser.newContext({ viewport: { width, height }, locale: 'de-DE', timezoneId: 'Europe/Berlin', colorScheme: 'dark', ...opt }), pg = await cx.newPage();
  pg.problems = []; pg.setDefaultTimeout(12000);
  pg.on('pageerror', e => pg.problems.push(e.stack)); pg.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|net::ERR|EventSource/.test(m.text())) pg.problems.push(m.text()); });
  await cx.route('https://**', r => cdn === 'ok' ? r.fulfill({ contentType: 'image/svg+xml', body: ICON }) : cdn === 'down' ? r.abort('connectionrefused') : undefined);
  if (login) assert.equal((await cx.request.post(w.url + '/api/login', { headers: { 'X-Dash': '1' }, data: { password: PASSWORD } })).status(), 200);
  pg.go = async h => { await pg.goto(w.url + h, { waitUntil: 'domcontentloaded' }); if (!h.startsWith('/tv')) await pg.waitForSelector('#h1'); };
  pg.D = pg.locator('dialog[open]').last(); pg.submit = pg.D.locator('[type=submit]');
  pg.confirmWord = async word => { assert(await pg.submit.isDisabled(), 'Bestätigen muss gesperrt sein, bis das Wort stimmt'); await pg.D.locator('[name=word]').fill(word); await pg.submit.click(); };
  pg.row = (k, name) => pg.locator(`[data-k="${k}"]`).getByRole('button', { name, exact: true });
  await pg.go(p); return pg;
}
const clean = async pg => { assert.deepEqual(pg.problems, [], 'Fehler in der Browserkonsole'); assert.equal(await pg.evaluate(() => window.__xss), undefined, 'eingeschleustes HTML wurde ausgeführt'); };

module.exports = { start, open, fakeShelly, launch, clean, sleep, PASSWORD, XSS, port, playwright };
