// node --test   (needs openssl for the simulated iLO certificate)
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawn } = require('node:child_process');
const simIlo = require('./sim-ilo'), Store = require('../lib/store'), Devices = require('../lib/devices'), Power = require('../lib/power'), Schedule = require('../lib/schedule');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dash-test-'));
const wait = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('Zeitüberschreitung: ' + fn); await new Promise(r => setTimeout(r, 50)); } };
const drivers = [path.join(__dirname, '../drivers')];
const web = handler => new Promise(r => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => r(s)); });
const J = (res, o, code = 200, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(o)); };

test('iLO 3: Werte, Aktionen, Sicherheitsregeln', async t => {
  const sim = await simIlo(), store = Store(tmp()), dev = Devices({ store, driverDirs: drivers });
  t.after(() => { dev.stopAll(); sim.close(); });
  const cfg = { id: 'pve4', name: 'pve4', node: 'pve4', driver: 'ilo-ribcl', config: { host: '127.0.0.1', port: sim.port, user: 'Administrator', password: 'gut&<pass' } };
  const probe = await dev.test(cfg);
  assert.equal(probe.status.model, 'ProLiant DL380 G7'); assert.match(probe.fingerprint, /^[0-9A-F:]{95}$/); assert.equal(store.exists('devices.json'), false);
  dev.put(cfg);
  const s = await wait(() => dev.get('pve4').online && dev.get('pve4'));
  assert.deepEqual([...sim.protocols], ['TLSv1']); assert.deepEqual(sim.tlsErrors, [], 'Login darf nie unverschlüsselt gehen');
  assert.equal(s.bmcName, 'iLO 3'); assert.equal(s.power, 'on'); assert.equal(s.watts, 108); assert.equal(s.health['Lüfter'], 'warn'); assert.equal(s.health.Temperatur, 'ok');
  const by = n => s.sensors.find(x => x.name === n);
  assert.deepEqual([by('Fan 2').status, by('01-Inlet Ambient').value, by('03-CPU 2').status, by('03-CPU 2').value, by('Power Supply 1').status, by('Power Supply 2').status], ['crit', 20, 'absent', null, 'ok', 'absent']);
  await dev.call('pve4', 'uid', 'uid', true); assert.equal(sim.uid, 'ON');
  await dev.call('pve4', 'boot', 'bootSet', 'NETWORK'); assert.deepEqual(await dev.call('pve4', 'boot', 'bootGet'), { once: 'NETWORK', order: ['CDROM', 'HDD'] });
  await assert.rejects(dev.call('pve4', 'boot', 'bootSet', 'X"/><RESET_RIB/>'));
  await dev.call('pve4', 'media', 'mediaInsert', 'http://192.168.1.5/a.iso?x=1&y=2', true); assert.equal(sim.vm, 'http://192.168.1.5/a.iso?x=1&amp;y=2');
  assert.equal((await dev.call('pve4', 'media', 'mediaGet')).url, 'http://192.168.1.5/a.iso?x=1&y=2');
  const log = await dev.call('pve4', 'logs', 'log', 'iml');
  assert.deepEqual(log.map(e => [e.severity, e.text, e.last]), [['crit', 'Fan 2 failed > now', null], ['warn', 'POST Error: 1785 <b>', '2011-05-06 22:41']]);
  await assert.rejects(dev.power('pve4', 'on'), /schon eingeschaltet/);
  await dev.power('pve4', 'soft'); assert.equal(sim.power, 'OFF');
  // the power button would switch a server that is off back ON
  const n = sim.cmds.length; await assert.rejects(dev.power('pve4', 'soft'), /schon ausgeschaltet/); await assert.rejects(dev.power('pve4', 'off')); assert.equal(sim.cmds.length, n);
  await dev.power('pve4', 'on'); assert.equal(sim.power, 'ON');
  await assert.rejects(dev.power('pve4', 'explode'), /Ungültige/);
});

test('Gerät: geändertes Zertifikat wird vor dem Login abgelehnt, falsches Passwort nicht wiederholt', async t => {
  const sim = await simIlo(), dev = Devices({ store: Store(tmp()), driverDirs: drivers });
  t.after(() => { dev.stopAll(); sim.close(); });
  const base = { driver: 'ilo-ribcl', config: { host: '127.0.0.1', port: sim.port, user: 'Administrator', password: 'gut&<pass' } };
  dev.put({ ...base, id: 'a' }); await wait(() => dev.get('a').online);
  sim.newCert(); const n = sim.logins;
  await assert.rejects(dev.power('a', 'soft'), /Zertifikat hat sich geändert/); assert.equal(sim.logins, n); assert.equal(sim.power, 'ON');
  const c = dev.get('a').certChanged; assert.throws(() => dev.trust('a', 'falsch')); dev.trust('a', c.new); await wait(() => dev.get('a').online);
  dev.put({ ...base, id: 'b', config: { ...base.config, password: 'falsch' } });
  await wait(() => /Anmeldung/.test(dev.get('b').error || '')); assert.equal(dev.get('b').online, false);
  const k = sim.bodies.filter(x => x.includes('falsch')).length; await new Promise(r => setTimeout(r, 2500)); assert.equal(sim.bodies.filter(x => x.includes('falsch')).length, k); assert.equal(k, 1);
});

test('Geräteverwaltung: Passwörter bleiben geheim und an ihre Adresse gebunden', t => {
  const dir = tmp(), dev = Devices({ store: Store(dir), driverDirs: drivers }); t.after(() => dev.stopAll());
  const d = { id: 'sw', driver: 'shelly', enabled: false, config: { host: '192.0.2.1', password: 'geheim' } };
  dev.put(d); assert.equal(JSON.stringify(dev.configs()).includes('geheim'), false); assert.deepEqual(dev.configs()[0].secretsSet, ['password']);
  dev.put({ ...d, name: 'Neu', config: { host: '192.0.2.1' } }); assert.match(fs.readFileSync(path.join(dir, 'devices.json'), 'utf8'), /geheim/);
  assert.throws(() => dev.put({ ...d, config: { host: '192.0.2.66' } }), /Passwort neu/);
  assert.equal(fs.statSync(path.join(dir, 'devices.json')).mode & 0o077, 0);
  for (const id of ['../x', '', 'A', '__proto__']) assert.throws(() => dev.put({ ...d, id }));
  assert.throws(() => dev.put({ ...d, id: 'x', mgmtUrl: 'javascript:alert(1)' }));
  assert.throws(() => dev.put({ id: 'x', driver: 'ipmi', config: { host: '-oProxy', user: 'a', password: 'b' } }));
  dev.remove('sw'); assert.equal(dev.list().length, 0);
});

test('Redfish: alte und neue Schemata', async t => {
  const pw = { state: 'On' }, posts = []; const S = {
    '/redfish/v1/': { Systems: { '@odata.id': '/redfish/v1/Systems' }, Managers: { '@odata.id': '/redfish/v1/Managers' }, Chassis: { '@odata.id': '/redfish/v1/Chassis' } },
    '/redfish/v1/Systems': { Members: [{ '@odata.id': '/redfish/v1/Systems/1' }] }, '/redfish/v1/Managers': { Members: [{ '@odata.id': '/redfish/v1/Managers/1' }] }, '/redfish/v1/Chassis': { Members: [{ '@odata.id': '/redfish/v1/Chassis/1' }] },
    '/redfish/v1/Managers/1': { Model: 'iDRAC', FirmwareVersion: '2.8', Actions: { '#Manager.Reset': { target: '/redfish/v1/Managers/1/Actions/Manager.Reset' } } },
    '/redfish/v1/Chassis/1': { Thermal: { '@odata.id': '/redfish/v1/Chassis/1/Thermal' }, Power: { '@odata.id': '/redfish/v1/Chassis/1/Power' } },
    '/redfish/v1/Chassis/1/Thermal': { Temperatures: [{ Name: 'Inlet', ReadingCelsius: 21, Status: { State: 'Enabled', Health: 'OK' } }], Fans: [{ Name: 'Fan1', Reading: 3000, ReadingUnits: 'RPM', Status: { Health: 'Critical' } }] },
    '/redfish/v1/Chassis/1/Power': { PowerControl: [{ PowerConsumedWatts: 140 }], PowerSupplies: [] } };
  const srv = await web((q, r) => {
    if (q.url !== '/redfish/v1/' && q.headers.authorization !== 'Basic ' + Buffer.from('root:x').toString('base64')) return J(r, {}, 401);
    if (q.method !== 'GET') { let b = ''; q.on('data', c => { b += c; }); q.on('end', () => { posts.push([q.method, q.url, JSON.parse(b), q.headers['if-match']]); r.writeHead(204); r.end(); }); return; }
    if (q.url === '/redfish/v1/Systems/1') return J(r, { Manufacturer: 'Dell', Model: 'R630', PowerState: pw.state, IndicatorLED: 'Off', Status: { Health: 'OK' }, Boot: { BootSourceOverrideEnabled: 'Disabled', 'BootSourceOverrideTarget@Redfish.AllowableValues': ['None', 'Pxe'] }, Actions: { '#ComputerSystem.Reset': { target: '/redfish/v1/Systems/1/Actions/ComputerSystem.Reset', 'ResetType@Redfish.AllowableValues': ['On', 'ForceOff', 'GracefulShutdown'] } } }, 200, { ETag: 'W/"7"' });
    S[q.url] ? J(r, S[q.url]) : J(r, {}, 404);
  });
  const dev = Devices({ store: Store(tmp()), driverDirs: drivers }); t.after(() => { dev.stopAll(); srv.close(); });
  dev.put({ id: 'r', driver: 'redfish', config: { url: `http://127.0.0.1:${srv.address().port}`, user: 'root', password: 'x' } });
  const s = await wait(() => dev.get('r').online && dev.get('r'));
  assert.deepEqual([s.model, s.watts, s.powerOps, s.bootDevices.map(b => b.id), s.sensors[1].status], ['Dell R630', 140, ['on', 'soft', 'off'], ['None', 'Pxe'], 'crit']);
  await assert.rejects(dev.power('r', 'cycle'), /kann dieses Gerät nicht/);
  await dev.power('r', 'soft'); await dev.call('r', 'boot', 'bootSet', 'Pxe');
  assert.deepEqual(posts.map(p => [p[0], p[2], p[3]]), [['POST', { ResetType: 'GracefulShutdown' }, undefined], ['PATCH', { Boot: { BootSourceOverrideEnabled: 'Once', BootSourceOverrideTarget: 'Pxe' } }, 'W/"7"']]);
});

test('Shelly (Digest), Tasmota, RackPanel', async t => {
  const crypto = require('node:crypto'), h = s => crypto.createHash('sha256').update(s).digest('hex'); let on = true, bytes = 1000;
  const shelly = await web((q, r) => {
    if (q.url === '/shelly') return J(r, { gen: 2, app: 'PlugSG3', ver: '1.4' });
    const a = Object.fromEntries([...(q.headers.authorization || '').matchAll(/(\w+)="?([^",]+)"?/g)].map(m => [m[1], m[2]]));
    if (a.response !== h([h('admin:sh:pw'), 'N1', a.nc, a.cnonce, 'auth', h('GET:' + q.url)].join(':'))) return J(r, {}, 401, { 'WWW-Authenticate': 'Digest qop="auth", realm="sh", nonce="N1", algorithm=SHA-256' });
    if (q.url.includes('Switch.Set')) { on = q.url.includes('on=true'); return J(r, {}); } J(r, { output: on, apower: 42.5 });
  });
  const tas = await web((q, r) => J(r, { Status: { DeviceName: 'Rack' }, StatusSTS: { POWER: 'ON' }, StatusSNS: { ENERGY: { Power: 77 } } }));
  const rp = await web((q, r) => { if (q.headers['x-api-key'] !== 'rp_1') return J(r, { message: 'no' }, 401); J(r, { success: 200, data: q.url === '/api/stats' ? { cpu: 12, mem: { total: 512, used: 100 }, net: [{ name: 'eth0', bytesRecv: bytes += 5000, bytesSent: 1 }], uptime: 9 } : { model: 'Synology RS812', os: 'Debian 12', cpu_temp: 40, volumes: [{ path: '/volume1', fs: 'ext4', size: 10, used: 5 }], raid: [{ mount: '/volume1', level: 'raid1', status: '[2/1] [U_]' }], disks: [{ name: 'sda', model: 'WD', size: 4, temperature: 0, health: false, standby: true }, { name: 'sdb', model: 'WD', size: 4, temperature: 33, health: true, reallocated: 8 }] } }); });
  const dev = Devices({ store: Store(tmp()), driverDirs: drivers }); t.after(() => { dev.stopAll(); shelly.close(); tas.close(); rp.close(); });
  const at = s => `127.0.0.1:${s.address().port}`;
  dev.put({ id: 's', driver: 'shelly', config: { host: at(shelly), password: 'pw' } }); dev.put({ id: 't', driver: 'tasmota', config: { host: at(tas) } }); dev.put({ id: 'n', driver: 'rackpanel', config: { url: 'http://' + at(rp), key: 'rp_1' } });
  await wait(() => dev.list().every(d => d.online));
  assert.deepEqual([dev.get('s').watts, dev.get('s').power, dev.get('t').watts, dev.get('t').power], [42.5, 'on', 77, 'on']);
  await dev.power('s', 'off'); assert.equal(on, false);
  const n = dev.get('n'); assert.equal(n.volumes[0].status, 'crit'); assert.deepEqual(n.disks.map(d => [d.status, d.smart, d.temp]), [['off', 'ok', null], ['ok', 'warn', 33]]); assert.equal(n.net[0].rx, null);
});

test('SNMP- und IPMI-Auswertung', () => {
  const { parse, rate } = require('../drivers/snmp')._test, { sensors, watts, sel } = require('../drivers/ipmi')._test;
  assert.deepEqual(parse('.1.3.6.1.2.1.1.1.0 "Cisco \\"IOS\\"\nZeile 2"\n.1.3.6.1.2.1.1.3.0 123\n.1.9.0 No Such Instance currently exists at this OID\n'), { '.1.3.6.1.2.1.1.1.0': 'Cisco "IOS"\nZeile 2', '.1.3.6.1.2.1.1.3.0': '123' });
  assert.equal(rate('100', '4294967196', 10, 32), 20); assert.equal(rate('5', '10', 1, 64), null); assert.equal(rate('18446744073709551615', '18446744073709551515', 10, 64), 10);
  const l = sensors('Ambient          | 32h | ok  | 55.0 | 24 degrees C\nFAN1 SYS         | 70h | lcr | 29.0 | 0 RPM\nTotal Power      | 90h | ok  | 7.1 | 228 Watts\nPSU2             | 91h | ns  | 10.2 | No Reading\n');
  assert.deepEqual(l.map(s => [s.kind, s.value, s.status]), [['temp', 24, 'ok'], ['fan', 0, 'crit'], ['power', 228, 'ok'], ['psu', null, 'absent']]);
  assert.equal(watts(l), 228); assert.equal(watts([{ name: 'PSU1 Power', unit: 'W', value: 100 }, { name: 'PSU2 Power', unit: 'W', value: 90 }]), 190); assert.equal(watts([]), null);
  assert.deepEqual(sel('   1 | 12/20/2026 | 04:47:22 | Fan FAN1 | Lower Critical going low  | Asserted\n').map(e => [e.severity, e.last]), [['crit', '2026-12-20 04:47']]);
});

test('IPMI: alte BMCs ohne Cipher Suite 17, Passwort nie in der Befehlszeile', async t => {
  const bin = tmp(), log = path.join(bin, 'log'), PATH = process.env.PATH;
  fs.writeFileSync(path.join(bin, 'ipmitool'), `#!/bin/sh
echo "$* PW=$IPMI_PASSWORD" >> ${log}
case "$*" in *"-C 3"*) ;; *) echo "Unable to Get Channel Cipher Suites" >&2;; esac
case "$*" in *"power status"*) echo "Chassis Power is on";; *elist*) echo "Total Power | 90h | ok | 7.1 | 228 Watts";; esac
`, { mode: 0o755 });
  process.env.PATH = bin + ':' + PATH; t.after(() => { process.env.PATH = PATH; });
  const r = await Devices({ store: Store(tmp()), driverDirs: drivers }).test({ id: 'i', driver: 'ipmi', config: { host: '192.0.2.3', user: 'admin', password: 'geheim' } });
  assert.deepEqual([r.status.power, r.status.watts], ['on', 228]);
  const l = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(l.filter(x => !x.includes('-C 3')).length, 1); assert.ok(l.every(x => x.endsWith('PW=geheim') && !x.replace('PW=geheim', '').includes('geheim')));
});

test('Stromzähler: kWh, Lücken, Tageswechsel, Übernahme der alten Daten', () => {
  const store = Store(tmp()); store.write('power.json', { raw: [], agg: [], kwhTotal: 5, days: {}, since: 1, last: null });
  let now = Date.parse('2026-12-21T22:59:30Z'); const p = Power({ store, legacyId: 'pve1', now: () => now });
  for (let i = 0; i <= 360; i++) { p.sample('pve1', 360); now += 10e3; }
  let a = p.api('pve1', '6h'); assert.ok(Math.abs(a.kwhTotal - 5.36) < 1e-6); assert.equal(a.days.length, 2); assert.equal(a.days[1].d, '2026-12-22');
  now += 3600e3; p.sample('pve1', 360); assert.ok(Math.abs(p.api('pve1', '6h').kwhTotal - 5.36) < 1e-6, 'Lücke nicht mitzählen');
  p.save(); assert.ok(Math.abs(Power({ store, legacyId: 'pve1', now: () => now }).api('pve1', '1h').kwhTotal - 5.36) < 1e-6);
  assert.equal(p.api('leer', 'quatsch').stats, null);
});

test('Zeitpläne: Berliner Zeit, einmal pro Minute, keine harten Aktionen', () => {
  const runs = [], s = Schedule({ store: Store(tmp()), exists: id => id === 'pve1', run: x => runs.push(x.op) });
  s.replace([{ server: 'pve1', op: 'soft', time: '23:30', days: [2], enabled: true }]);
  s.tick(Date.parse('2026-12-22T22:30:05Z')); s.tick(Date.parse('2026-12-22T22:30:45Z')); s.tick(Date.parse('2026-12-22T22:31:05Z')); s.tick(Date.parse('2026-12-23T22:30:05Z'));
  assert.deepEqual(runs, ['soft']); s.tick(Date.parse('2026-07-07T21:30:00Z')); assert.equal(runs.length, 2, 'Sommerzeit');
  for (const bad of [{ op: 'off' }, { time: '24:00' }, { days: [] }, { server: 'x' }]) assert.throws(() => s.replace([{ server: 'pve1', op: 'on', time: '08:00', days: [1], ...bad }]));
  assert.equal(Schedule.berlin(Date.parse('2026-12-22T23:00:00Z')).time, '00:00');
});

test('HTTP: Login, CSRF-Schutz, geschützte Container, Protokoll', async t => {
  const calls = [], dir = tmp();
  const dockerd = await web((q, r) => { calls.push(q.method + ' ' + q.url); if (q.url.startsWith('/containers/json')) return J(r, ['web', 'dashboard'].map((n, i) => ({ Id: `${i}`.repeat(64), Names: ['/' + n], Image: 'x', State: 'running', Status: 'Up', Labels: {}, Ports: [] }))); if (q.method === 'POST') { r.writeHead(204); return r.end(); } J(r, {}, 404); });
  const run = extra => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(__dirname, '../server.js')], { env: { PATH: process.env.PATH, PORT: '0', DATA_DIR: tmp(), KUMA_URL: '', AGENT_TOKEN: 'a', ACTION_TOKEN: 'b', DOCKER_HOSTS: `h=http://127.0.0.1:${dockerd.address().port}@127.0.0.1`, PROTECT_CONTAINERS: 'h/dashboard', ...extra } });
    t.after(() => p.kill()); let o = ''; const f = c => { o += c; const m = /dashboard on :(\d+)/.exec(o); if (m) resolve(`http://127.0.0.1:${m[1]}`); }; p.stdout.on('data', f); p.stderr.on('data', f); p.on('exit', () => reject(new Error(o)));
  });
  t.after(() => dockerd.close());
  const base = await run({ DATA_DIR: dir, ADMIN_PASSWORD: 'richtig', PROXY_SECRET: 'ps', ADMIN_USERS: 'anna' });
  const post = (p, b, h = {}, root = base) => fetch(root + p, { method: 'POST', body: JSON.stringify(b), headers: { 'Content-Type': 'application/json', 'X-Dash': '1', ...h } });
  await wait(async () => (await (await fetch(base + '/api/state')).json()).containers.length === 2);
  for (const p of ['/api/logs?c=h/web', '/api/audit', '/api/devices', '/api/drivers', '/api/schedules']) assert.equal((await fetch(base + p)).status, 401, p);
  assert.equal((await post('/api/containers', { key: 'h/web', op: 'stop' })).status, 401);
  assert.equal((await post('/api/login', { password: 'falsch' })).status, 403);
  const login = await post('/api/login', { password: 'richtig' }), cookie = login.headers.get('set-cookie'); assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const c = { cookie: cookie.split(';')[0] };
  assert.equal((await fetch(base + '/api/containers', { method: 'POST', body: '{"key":"h/web","op":"stop"}', headers: { ...c, 'Content-Type': 'text/plain' } })).status, 403, 'ohne X-Dash');
  assert.equal((await post('/api/containers', { key: 'h/web', op: 'restart' }, c)).status, 200); assert.ok(calls.some(x => x.startsWith('POST /containers/000000000000/restart')));
  const prot = await post('/api/containers', { key: 'h/dashboard', op: 'stop' }, c); assert.equal(prot.ok, false); assert.match((await prot.json()).error, /geschützt/);
  assert.equal((await post('/api/devices', { id: 'dose', driver: 'shelly', enabled: false, config: { host: '192.0.2.9' } }, c)).status, 200);
  assert.match((await (await post('/api/devices/dose/power', { op: 'off' }, c)).json()).error, /Bestätigung/);
  assert.equal((await fetch(base + '/api/audit', { headers: { 'x-forwarded-preferred-username': 'anna' } })).status, 401, 'SSO-Header ohne Geheimnis');
  assert.equal((await fetch(base + '/api/audit', { headers: { 'x-forwarded-preferred-username': 'fremd', 'x-dash-secret': 'ps' } })).status, 401);
  const audit = await (await fetch(base + '/api/audit', { headers: { 'x-forwarded-preferred-username': 'anna', 'x-dash-secret': 'ps' } })).json();
  assert.ok(audit.entries.some(e => e.action === 'container restart' && e.ok)); assert.ok(audit.entries.some(e => e.action === 'login' && !e.ok)); assert.equal(JSON.stringify(audit).includes('richtig'), false);
  for (const p of ['/../server.js', '/%2e%2e/server.js', '/data/devices.json', '//']) assert.notEqual((await fetch(base + p)).status, 200, p);
  for (let i = 0; i < 5; i++) await post('/api/login', { password: 'x' }); assert.equal((await post('/api/login', { password: 'richtig' })).status, 429);
  const off = await run({}); assert.equal((await post('/api/login', { password: '' }, {}, off)).status, 403); assert.equal((await post('/api/containers', { key: 'h/web', op: 'stop' }, {}, off)).status, 401);
});
