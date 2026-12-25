// The real server.js in its own process against a fake Docker: sign-in, foreign names, log streams, shutdown, leaks.
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http'), net = require('node:net'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawn } = require('node:child_process');
const Auth = require('../lib/auth');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dash-test-')), sleep = ms => new Promise(r => setTimeout(r, ms));
const wait = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('Zeitüberschreitung: ' + fn); await sleep(30); } };
const frame = (s, stream = 1) => { const b = Buffer.from(s), h = Buffer.alloc(8); h[0] = stream; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
const now = '2026-12-22T10:00:00.000000000Z';

async function dockerd(t) {
  const d = { open: 0, streams: [], sent: 0, post: 204, names: ['web', 'dashboard'], inspect: 0 };
  const s = http.createServer(async (q, r) => {
    const J = (o, c = 200) => { r.writeHead(c); r.end(JSON.stringify(o)); };
    if (q.url.startsWith('/containers/json')) return J([...d.names.map((n, i) => ({ Id: `${i}`.repeat(64), Names: ['/' + n], Image: 'x', State: 'running', Status: 'Up', Labels: {}, Ports: [] })), { Id: 'f'.repeat(64), Names: null, State: 'removing', Status: '' }]);
    if (q.method === 'POST') { r.writeHead(d.post); return r.end(d.post >= 400 ? '{"message":"kaputt"}' : ''); }
    if (/\/json$/.test(q.url)) { await sleep(d.inspect); return J({ Config: { Tty: false } }); }
    if (q.url.includes('/stats')) return J({ cpu_stats: { cpu_usage: { total_usage: 2 }, system_cpu_usage: 20, online_cpus: 1 }, precpu_stats: { cpu_usage: { total_usage: 1 }, system_cpu_usage: 10 }, memory_stats: { usage: 5, limit: 10 } });
    if (!q.url.includes('follow=1')) { r.writeHead(200); return r.end(frame(`${now} ERROR boom\n`, 2)); }
    d.open++; r.on('close', () => { d.open--; }); r.writeHead(200); d.streams.push(r); d.onStream?.(r);
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r)); t.after(() => { s.closeAllConnections(); s.close(); });
  d.url = `http://127.0.0.1:${s.address().port}`; return d;
}
async function start(t, d, extra = {}) {
  const p = spawn(process.execPath, ['--expose-gc', path.join(__dirname, '../server.js')], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { PATH: process.env.PATH, PORT: '0', DATA_DIR: tmp(), KUMA_URL: '', AGENT_TOKEN: 'a', ACTION_TOKEN: 'b', DOCKER_HOSTS: `h=${d.url}@127.0.0.1`, PROTECT_CONTAINERS: 'h/dashboard', ADMIN_PASSWORD: 'richtig', ...extra } });
  t.after(() => p.kill('SIGKILL')); const s = { p, out: '' }; for (const o of [p.stdout, p.stderr]) o.on('data', c => { s.out += c; });
  s.exit = new Promise(r => p.on('exit', (code, sig) => r(code ?? sig)));
  s.port = +(await wait(() => { if (p.exitCode !== null) throw new Error(s.out); return /dashboard on :(\d+)/.exec(s.out)?.[1]; }));
  s.url = `http://127.0.0.1:${s.port}`;
  s.post = (u, b, h = {}) => fetch(s.url + u, { method: 'POST', body: JSON.stringify(b), headers: { 'Content-Type': 'application/json', 'X-Dash': '1', ...h } });
  s.state = async () => (await fetch(s.url + '/api/state')).json();
  // fetch() cannot set Host
  s.raw = (u, h = {}) => new Promise((ok, no) => http.get({ port: s.port, host: '127.0.0.1', path: u, headers: h, agent: false }, r => { let b = ''; r.on('data', c => { b += c; }); r.on('end', () => ok({ status: r.statusCode, body: b })); }).on('error', no));
  s.login = async (h = {}) => ({ cookie: (await s.post('/api/login', { password: 'richtig' }, h)).headers.get('set-cookie').split(';')[0] });
  await wait(async () => (await s.state()).containers.length === d.names.length);
  return s;
}
const stream = (s, c, on = () => {}) => new Promise((ok, no) => { const q = http.get({ port: s.port, host: '127.0.0.1', path: '/api/logs?c=h/web', headers: c, agent: false }, r => { r.text = ''; r.setEncoding('utf8'); r.on('data', x => { r.text += x; on(x); }); r.on('error', () => {}); r.q = q; ok(r); }); q.on('error', no); });

test('Client-Adresse: X-Forwarded-For zählt nur von eingetragenen Proxys, von rechts gelesen', t => {
  t.mock.method(console, 'error', () => {});
  const req = (ip, xff, h = {}) => ({ socket: { remoteAddress: ip }, headers: { ...(xff ? { 'x-forwarded-for': xff } : {}), ...h } });
  const a = Auth({ ADMIN_PASSWORD: 'x', TRUSTED_PROXIES: '172.16.0.0/12, quatsch, 10.0.0.0/x, fd00::1' });
  assert.equal(a.clientIp(req('192.0.2.7', '198.51.100.1')), '192.0.2.7', 'fremder Absender');
  assert.equal(a.clientIp(req('::ffff:172.18.0.2', '6.6.6.6, 192.0.2.7')), '192.0.2.7');
  assert.equal(a.clientIp(req('172.18.0.2', '192.0.2.7, 172.18.0.9')), '192.0.2.7');
  assert.equal(a.clientIp(req('172.18.0.2', '<script>')), '172.18.0.2'); assert.equal(a.clientIp(req('fd00::1', '2001:db8::1')), '2001:db8::1');
  assert.equal(a.clientIp(req(undefined)), '');
  const p = Auth({ PROXY_SECRET: 's', ADMIN_USERS: 'anna' }); assert.equal(p.clientIp(req('192.0.2.7', '6.6.6.6, 192.0.2.8', { 'x-dash-secret': 's' })), '192.0.2.8');
  // blocked per client, not for everybody behind the proxy; IPv6 per /64
  const res = { setHeader() {} }, wrong = ip => { try { a.login(req('172.18.0.2', ip), res, 'falsch'); } catch (e) { return e.status; } };
  for (let i = 0; i < 5; i++) { wrong('192.0.2.7'); wrong(`2001:db8:1:2::${i}`); }
  assert.deepEqual([wrong('192.0.2.7'), wrong('192.0.2.8'), wrong('2001:db8:1:2:9::1'), wrong('2001:db8:1:3::1')], [429, 403, 429, 403]);
  for (const x of [undefined, null, {}, ['x'], 5]) assert.throws(() => a.login(req('192.0.2.99'), res, x), /falsch/);
});

test('Fremder Hostname (DNS-Rebinding) sieht ohne Anmeldung nichts', async t => {
  const s = await start(t, await dockerd(t), { ALLOWED_HOSTS: 'dash.example.com' });
  for (const [h, want] of [['evil.example.net', 401], ['evil.example.net:3000', 401], ['127.0.0.1.evil.example', 401], ['dash.example.com', 200], ['192.0.2.1:3000', 200], ['[::1]:3000', 200], ['selfhost.local', 200], ['selfhost', 200]])
    for (const u of ['/api/state', '/api/power']) assert.equal((await s.raw(u, { Host: h })).status, want, h + u);
  assert.equal((await s.raw('/api/state', { Host: 'evil.example.net', ...await s.login() })).status, 200, 'angemeldet geht jeder Name');
});

test('Fehler von Docker melden niemanden ab; Protokoll nicht überschwemmbar, keine gefälschten Zeilen', async t => {
  const d = await dockerd(t), s = await start(t, d), c = await s.login();
  d.post = 401; let r = await s.post('/api/containers', { key: 'h/web', op: 'restart' }, c); assert.equal(r.status, 502); assert.equal((await r.json()).error, 'kaputt');
  assert.equal((await s.post('/api/containers', { key: 'h/dashboard', op: 'stop' }, c)).status, 403);
  assert.equal((await s.post('/api/containers', { key: 'h/x\naudit: admin gefälscht', op: 'stop' }, c)).status, 404); assert.equal(/^audit: admin gefälscht/m.test(s.out), false);
  for (let i = 0; i < 40; i++) await s.post('/api/login', { password: 'x' });
  const log = (await (await fetch(s.url + '/api/audit', { headers: c })).json()).entries.filter(e => e.action === 'login' && !e.ok); assert.equal(log.length, 5);
  r = await s.post('/api/login', { password: 'x'.repeat(200e3) }); assert.equal(r.status, 413); assert.equal((await fetch(s.url + '/healthz')).status, 200);
});

test('Log-Stream: Umlaute über Blockgrenzen, Abbruch, Abmelden, Fehler von Docker', async t => {
  const d = await dockerd(t), s = await start(t, d), c = await s.login();
  let r = await stream(s, c); await wait(() => d.open === 1);
  const b = Buffer.from(`${now} Grüße\n`), cut = b.indexOf(0xc3) + 1; d.streams[0].write(frame(b.subarray(0, cut))); d.streams[0].write(frame(b.subarray(cut))); await wait(() => r.text.includes('Grüße'));
  r.destroy(); await wait(() => d.open === 0);
  r = await stream(s, c); await wait(() => d.open === 1); d.streams.at(-1).write(frame(`${now} da\n`)); await wait(() => r.text.includes('"da"')); d.streams.at(-1).destroy(); await wait(() => /event: error\ndata: .*abgebrochen/.test(r.text) && r.complete);
  r = await stream(s, c); await wait(() => d.open === 1); d.streams.at(-1).end(); await wait(() => r.text.includes('event: end') && r.complete);
  // browser leaves while the server still asks Docker
  d.inspect = 300; d.names = ['web', 'neu']; await wait(async () => (await s.state()).containers.some(x => x.name === 'neu'));
  const q = http.get({ port: s.port, host: '127.0.0.1', path: '/api/logs?c=h/neu', headers: c, agent: false }); q.on('error', () => {}); await sleep(100); q.destroy(); await sleep(500); assert.equal(d.open, 0);
  assert.equal((await fetch(s.url + '/api/logs?c=h/web')).status, 401); assert.equal((await fetch(s.url + '/api/logs?c=h/gibtsnicht', { headers: c })).status, 404);
});

test('Log-Stream: langsamer Browser füllt nicht den Speicher', async t => {
  const d = await dockerd(t), s = await start(t, d), c = await s.login();
  const block = frame((`${now} ` + 'x'.repeat(1000) + '\n').repeat(60)); let sent = 0;
  d.onStream = r => { const go = () => { while (sent < 150e6 && !r.destroyed) { sent += block.length; if (!r.write(block)) return r.once('drain', go); } }; go(); };
  const k = net.connect(s.port, '127.0.0.1'); k.on('error', () => {}); k.pause(); k.write(`GET /api/logs?c=h/web HTTP/1.1\r\nHost: x\r\nCookie: ${c.cookie}\r\n\r\n`);
  await wait(() => sent > 1e6); let old; do { old = sent; await sleep(500); } while (sent !== old);
  assert.ok(sent < 40e6, `Docker durfte ${sent} Byte schicken`); assert.equal((await fetch(s.url + '/healthz')).status, 200);
  k.destroy(); await wait(() => d.open === 0);
});

test('Beenden: offene Log-Streams halten den Prozess nicht auf, laufende Aktion wird fertig', async t => {
  const d = await dockerd(t), s = await start(t, d), c = await s.login(), r = await stream(s, c); await wait(() => d.open === 1);
  const act = s.post('/api/containers', { key: 'h/web', op: 'restart' }, c); const t0 = Date.now(); await act; s.p.kill('SIGTERM');
  assert.equal(await s.exit, 0, s.out); assert.ok(Date.now() - t0 < 3000); await wait(() => r.complete || r.destroyed);
});

test('Tippfehler in dashboard.env und Schreibschutz: Dashboard läuft und sagt, was fehlt', async t => {
  const f = path.join(tmp(), 'f'); fs.writeFileSync(f, ''); const d = await dockerd(t);
  const s = await start(t, d, { DATA_DIR: path.join(f, 'data'), DOCKER_HOSTS: `h=${d.url}/@127.0.0.1,quatsch,b=ftp://x`, AGENTS: 'pve1,=http://x,p=nix' });
  const st = await wait(async () => { const x = await s.state(); return x.errors.Datenordner && x; }); assert.match(st.errors.Datenordner, /Nichts wird gespeichert.*chown/); assert.deepEqual(Object.keys(st.nodes), []);
  assert.match(s.out, /AGENTS: Eintrag „pve1“/); assert.match(s.out, /DOCKER_HOSTS: Eintrag „quatsch“/);
  const c = await s.login(); assert.equal((await s.post('/api/devices', { id: 'a', driver: 'reach', enabled: false, config: { host: '192.0.2.1' } }, c)).status, 500);
  assert.deepEqual((await (await fetch(s.url + '/api/devices', { headers: c })).json()).devices, []); assert.equal((await fetch(s.url + '/healthz')).status, 200);
});

test('Dauerlast: Speicher und offene Verbindungen bleiben stabil', { timeout: 60000 }, async t => {
  const d = await dockerd(t), probe = path.join(tmp(), 'probe.js');
  fs.writeFileSync(probe, "process.on('message', () => { gc(); gc(); process.send({ heap: process.memoryUsage().heapUsed, res: process.getActiveResourcesInfo().length }); }); process.channel?.unref();");
  const s = await start(t, d, { NODE_OPTIONS: `--require ${probe}` }), c = await s.login();
  const measure = () => new Promise(r => { s.p.once('message', r); s.p.send(1); });
  const round = async n => { for (let i = 0; i < n; i++) {
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => stream(s, c))); d.streams.splice(0).forEach(x => x.write(frame(`${now} hallo ${i}\n`)));
    await Promise.all([s.state(), s.raw('/'), s.raw('/api/audit', c), s.post('/api/devices', { id: 'a', driver: 'reach', enabled: true, config: { host: '127.0.0.1', port: 9 } }, c)]); rs.forEach(r => r.destroy());
  } await wait(() => d.open === 0); await sleep(300); return measure(); };
  await round(40); const a = await round(20), b = await round(150);
  t.diagnostic(`Heap ${(a.heap / 1e6).toFixed(1)} → ${(b.heap / 1e6).toFixed(1)} MB, Handles ${a.res} → ${b.res}`);
  assert.ok(b.heap - a.heap < 3e6, `Heap wächst: ${a.heap} → ${b.heap}`); assert.ok(b.res - a.res < 10, `Handles: ${a.res} → ${b.res}`); assert.equal(s.out.includes('MaxListeners'), false);
});
