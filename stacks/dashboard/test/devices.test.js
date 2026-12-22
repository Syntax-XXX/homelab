// Device manager and store: races, failures, odd input. Uses a fake driver instead of real protocols.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const Store = require('../lib/store'), Devices = require('../lib/devices'), simIlo = require('./sim-ilo');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dash-test-'));
const wait = async (fn, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('Zeitüberschreitung: ' + fn); await new Promise(r => setTimeout(r, 20)); } };
const quiet = t => { for (const k of ['error', 'warn', 'log']) t.mock.method(console, k, () => {}); };

const fakeDir = tmp();
fs.writeFileSync(path.join(fakeDir, 'fake.js'), `module.exports = { id: 'fake', name: 'Fake', kind: 'server',
  fields: [{ key: 'host', label: 'Adresse', type: 'text', required: true, address: true }, { key: 'password', label: 'Passwort', type: 'password' }],
  create: (cfg, ctx) => globalThis.fakeHw(cfg, ctx) };`);
function hw() {
  const h = { ops: [], polls: 0, active: 0, max: 0, gate: null, power: 'on', extra: {} };
  globalThis.fakeHw = cfg => ({ interval: 3600,
    async poll() { h.polls++; h.max = Math.max(h.max, ++h.active); try { await h.gate; return { power: h.power, caps: ['power', 'watts'], powerOps: ['on', 'soft', 'off', 'reset'], watts: 50, ...h.extra }; } finally { h.active--; } },
    async power(op) { h.ops.push(`${cfg.host}:${op}`); await h.powerGate; if (h.powerError) throw new Error(h.powerError); } });
  return h;
}
const make = (t, o = {}) => { const store = o.store || Store(tmp()), dev = Devices({ store, driverDirs: [fakeDir], ...o }); t.after(() => dev.stopAll()); return { store, dev }; };
const cfg = (host = 'a', id = 'x') => ({ id, driver: 'fake', config: { host, password: 'pw' } });

test('Wartende Schaltaktion läuft nicht mehr, wenn das Gerät geändert oder gelöscht wird', async t => {
  const h = hw(), { dev } = make(t); dev.put(cfg()); await wait(() => dev.get('x').online);
  for (const change of [() => dev.put(cfg('b')), () => dev.remove('x')]) {
    let open; h.gate = new Promise(r => { open = r; });
    const p = dev.power('x', 'off'); await wait(() => h.active === 1); change(); open(); h.gate = null;
    await assert.rejects(p, /geändert oder entfernt/); assert.deepEqual(h.ops, []);
    if (dev.get('x')) await wait(() => dev.get('x').online);
  }
  assert.equal(h.max, 1, 'nie zwei Verbindungen zum selben Gerät');
});

test('Doppelter Klick schaltet nur einmal; gesendete, aber gescheiterte Befehle sind markiert', async t => {
  const h = hw(), { dev } = make(t); dev.put(cfg()); await wait(() => dev.get('x').online);
  let open; h.powerGate = new Promise(r => { open = r; });
  const a = dev.power('x', 'reset'); await assert.rejects(dev.power('x', 'reset'), e => e.status === 409); assert.equal(dev.busy(), true); open(); await a;
  assert.deepEqual(h.ops, ['a:reset']); assert.equal(dev.busy(), false);
  h.powerError = 'kaputt'; await assert.rejects(dev.power('x', 'soft'), e => e.sent === true);
});

test('Speichern scheitert: Gerät bleibt wie es war, kein Absturz', async t => {
  quiet(t); hw(); const { dev, store } = make(t); dev.put(cfg()); await wait(() => dev.get('x').online);
  const write = store.write; store.write = () => { throw new Error('ENOSPC'); };
  assert.throws(() => dev.put(cfg('b')), /ENOSPC/); assert.throws(() => dev.remove('x'), /ENOSPC/);
  assert.equal(dev.configs()[0].config.host, 'a'); store.write = write; dev.put(cfg('a', 'y'));
  assert.deepEqual(store.read('devices.json').map(d => [d.id, d.config.host]), [['x', 'a'], ['y', 'a']]);
});

test('Ein defekter Stromzähler macht das Gerät nicht „offline“; Treiberwerte überschreiben keine Kennung', async t => {
  quiet(t); const h = hw(); h.extra = { id: 'fremd', name: 'fremd', kind: 'nas' };
  const { dev } = make(t, { onSample: () => { throw new Error('Datei defekt'); } }); dev.put(cfg()); await wait(() => dev.get('x').online);
  assert.deepEqual([dev.get('x').id, dev.get('x').name, dev.get('x').kind], ['x', 'x', 'server']);
});

test('Umgebungs-Geräte sind nicht über eine Liste als Kennung ersetzbar; Zugangsdaten nicht in Adressen', t => {
  hw(); const { dev } = make(t, { envDevices: [{ ...cfg('env'), name: 'x' }] });
  for (const id of ['x', ['x'], 5, null, { toString: () => 'x' }]) assert.throws(() => dev.put({ ...cfg('b'), id }));
  assert.equal(dev.configs()[0].source, 'env');
  assert.throws(() => dev.put({ ...cfg('a', 'z'), mgmtUrl: 'https://root:geheim@bmc/' }), /Zugangsdaten/);
  assert.throws(() => dev.put(cfg('http://root:geheim@bmc/', 'z')), /eigenen Felder/);
});

test('devices.json: defekte Einträge stören nicht, fehlender Treiber bleibt sichtbar und löschbar', t => {
  quiet(t); hw(); const store = Store(tmp());
  store.write('devices.json', [null, 7, { id: 'a' }, { id: 'weg', driver: 'gibtsnicht', name: 'W', config: { password: 'geheim' } }, { id: 'ohne', driver: 'fake' }]);
  const { dev } = make(t, { store });
  assert.deepEqual(dev.list().map(d => d.id), ['weg', 'ohne']); assert.match(dev.get('weg').error, /Treiber gibtsnicht fehlt/);
  assert.equal(JSON.stringify(dev.configs()).includes('geheim'), false); dev.remove('weg'); assert.equal(dev.get('weg'), null);
});

test('Zertifikat: Test schickt das gespeicherte Passwort nicht an ein fremdes Zertifikat; Kennung „constructor“; volle Platte', async t => {
  quiet(t); const sim = await simIlo(), store = Store(tmp()), dev = Devices({ store, driverDirs: [path.join(__dirname, '../drivers')] });
  t.after(() => { dev.stopAll(); sim.close(); });
  const c = { id: 'constructor', driver: 'ilo-ribcl', config: { host: '127.0.0.1', port: sim.port, user: 'Administrator', password: 'gut&<pass' } };
  const write = store.write; store.write = (n, d) => { if (n === 'pins.json') throw new Error('ENOSPC'); write(n, d); };
  dev.put(c); await wait(() => dev.get('constructor').online); store.write = write;
  sim.newCert(); const n = sim.logins;
  await assert.rejects(dev.test({ ...c, config: { ...c.config, password: '' } }), /Zertifikat hat sich geändert/); assert.equal(sim.logins, n);
});

test('Store: kaputte Datei wird gesichert, alte Datei überlebt einen Schreibfehler, Schreibtest', t => {
  quiet(t); const dir = tmp(), s = Store(dir); fs.writeFileSync(path.join(dir, 'a.json'), '{"x":');
  assert.equal(s.read('a.json', 1), 1); assert.ok(fs.readdirSync(dir).some(f => f.startsWith('a.json.kaputt-')));
  s.write('b.json', { v: 1 }); const loop = {}; loop.l = loop; assert.throws(() => s.write('b.json', loop));
  t.mock.method(fs, 'renameSync', () => { throw new Error('ENOSPC'); }); assert.throws(() => s.write('b.json', { v: 2 })); t.mock.restoreAll();
  assert.deepEqual(s.read('b.json'), { v: 1 }); assert.equal(fs.existsSync(path.join(dir, 'b.json.tmp')), false);
  assert.equal(s.check(), null); fs.writeFileSync(path.join(dir, 'f'), ''); quiet(t); assert.match(Store(path.join(dir, 'f', 'data')).check(), /ENOTDIR/);
});
