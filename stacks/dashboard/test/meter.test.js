// Power meter and schedules: restarts, crashes, wrong clocks, daylight saving time, full disk.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const Store = require('../lib/store'), Power = require('../lib/power'), Schedule = require('../lib/schedule');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dash-test-'));
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, `${m || ''} ${a} statt ${b}`);
const quiet = t => t.mock.method(console, 'error', () => {});
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('Stromzähler: Absturz zwischen zwei vollen Sicherungen verliert keine kWh', () => {
  const store = Store(tmp()); let now = Date.parse('2026-12-21T12:00:00Z'); const mk = () => Power({ store, now: () => now }); let p = mk();
  const run = n => { for (let i = 0; i < n; i++) { p.sample('a', 360); now += 10e3; } };
  run(61); p.save(); run(60); p.save(false);
  p = mk(); assert.equal(p.api('a', '1h').points.length, 61, 'Verlauf nur bis zur vollen Sicherung');
  near(p.api('a', '1h').kwhTotal, 0.12); run(61); near(p.api('a', '1h').kwhTotal, 0.181, 'kurzer Neustart wird überbrückt');
  near(p.api('a', '1h').kwhToday, 0.181);
});
test('Stromzähler: Neustart verliert keinen 5-Minuten-Wert und zählt keinen doppelt', () => {
  const store = Store(tmp()); let now = Date.parse('2026-12-21T12:00:00Z'), p = Power({ store, now: () => now });
  for (let i = 0; i < 90; i++) { p.sample('a', i); now += 10e3; if (i === 44) { p.save(); p = Power({ store, now: () => now }); } }
  assert.deepEqual(p.api('a', '7d').points.map(x => [x.w, x.min, x.max]), [[14.5, 0, 29], [44.5, 30, 59]]);
});
test('Stromzähler: defekte Dateien, zurückgestellte Uhr, Schreibfehler', t => {
  quiet(t); const store = Store(tmp()); for (const [n, d] of [['a', { raw: null, agg: 7, kwhTotal: 'x', days: null, last: {} }], ['b', []], ['c', { raw: [null, { t: 1 }] }]]) store.write(`power-${n}.json`, d);
  fs.writeFileSync(path.join(store.dir, 'power-d.json'), '{kaputt'); store.write('power.totals.json', [1]);
  let now = Date.parse('2030-01-01T00:00:00Z'); const p = Power({ store, now: () => now });
  for (const id of ['a', 'b', 'c', 'd']) { p.sample(id, 100); now += 10e3; p.sample(id, 100); assert.equal(p.api(id, '1h').points.length, 2); }
  now = Date.parse('2026-12-21T12:00:00Z'); p.sample('a', 5); assert.deepEqual(p.api('a', '1h').points.map(x => x.w), [5]);
  const write = store.write; store.write = (n, d) => { if (n === 'power-a.json') throw new Error('ENOSPC'); write(n, d); };
  assert.throws(() => p.save(), /ENOSPC/); assert.ok(store.read('power-d.json').raw.length, 'andere Geräte werden trotzdem gesichert');
  store.write = write; p.save(); assert.equal(store.read('power-a.json').raw.length, 1);
  assert.doesNotThrow(() => Power({ store: { ...store, exists: n => n === 'power.json', write: () => { throw new Error('EROFS'); } , read: (n, f) => (n === 'power.json' ? {} : f) }, legacyId: 'x' }));
});

const sched = (t, over = {}) => { const runs = [], store = over.store || Store(tmp()); return { runs, store, s: Schedule({ store, exists: id => ['a', 'b'].includes(id), run: x => { runs.push(x.op); }, ...over }) }; };
const z = o => ({ id: 'z', server: 'a', op: 'soft', time: '23:30', days: [0, 1, 2, 3, 4, 5, 6], enabled: true, ...o });
const at = s => Date.parse(s);

test('Zeitplan: Neustart in derselben Minute, kurzer Hänger, langer Ausfall', () => {
  const { s, runs, store } = sched(); s.replace([z()]);
  s.tick(at('2026-12-22T22:30:05Z')); const again = sched(null, { store }); again.s.tick(at('2026-12-22T22:30:40Z')); assert.deepEqual([runs.length, again.runs.length], [1, 0]);
  s.tick(at('2026-12-23T22:29:50Z')); s.tick(at('2026-12-23T22:32:10Z')); assert.equal(runs.length, 2, 'Hänger über die Minute hinweg');
  s.tick(at('2026-12-24T22:20:00Z')); s.tick(at('2026-12-24T23:20:00Z')); assert.equal(runs.length, 2, 'verpasst heißt verpasst');
});
test('Zeitplan: Zeitumstellung', () => {
  const { s, runs } = sched(); s.replace([z({ time: '02:30', op: 'on' })]);
  const min = (from, n) => { for (let i = 0; i < n * 6; i++) s.tick(at(from) + i * 10e3); };
  min('2027-03-28T00:50:00Z', 80); assert.equal(runs.length, 1, 'die Stunde fehlt: einmal um 03:00');
  min('2027-10-31T00:20:00Z', 120); assert.equal(runs.length, 2, 'die Stunde kommt doppelt: nur einmal');
});
test('Zeitplan: volle Platte stoppt weder Prozess noch Schaltung, lastRun steht vor dem Schalten in der Datei', t => {
  quiet(t); const store = Store(tmp()); let saved; const { s, runs } = sched(t, { store, run: () => { saved = store.read('schedules.json')[0].lastRun; } });
  s.replace([z()]); s.tick(at('2026-12-22T22:30:05Z')); assert.equal(saved, '2026-12-22 23:30');
  const f = sched(t, { store }); store.write = () => { throw new Error('ENOSPC'); };
  f.s.tick(at('2026-12-23T22:30:05Z')); assert.equal(f.runs.length, 1); assert.throws(() => f.s.replace([]), /ENOSPC/); assert.equal(f.s.list().length, 1); void runs;
});
test('Zeitplan: neuer Versuch nur, wenn der Befehl nie gesendet wurde', async () => {
  const go = async (err, change) => { let n = 0; const { s } = sched(null, { retryMs: 10, run: async () => { n++; throw err; } }); s.replace([z()]); s.tick(at('2026-12-22T22:30:05Z')); change?.(s); await sleep(120); return n; };
  assert.equal(await go(new Error('nicht erreichbar')), 3);
  assert.equal(await go(Object.assign(new Error('x'), { sent: true })), 1);
  assert.equal(await go(Object.assign(new Error('Ist schon aus'), { status: 409 })), 1);
  assert.equal(await go(Object.assign(new Error('Login'), { kind: 'auth' })), 1);
  assert.equal(await go(new Error('nicht erreichbar'), s => s.replace([z({ enabled: false })])), 1, 'abgeschaltet');
});
test('Zeitplan: gelöschtes Gerät blockiert die Liste nicht, defekte Datei stört nicht', t => {
  quiet(t); const store = Store(tmp()); store.write('schedules.json', [null, { id: 1 }, z({ server: 'weg' }), z({ id: 'y' })]);
  const { s } = sched(t, { store }); assert.equal(s.list().length, 2); s.tick();
  s.replace([...s.list(), z({ id: 'neu', server: 'b' })]); assert.equal(s.list().length, 3);
  assert.throws(() => s.replace([z({ id: 'neu', server: 'weg2' })])); assert.throws(() => s.replace([null])); s.forget('weg'); assert.deepEqual(store.read('schedules.json').map(x => x.id), ['y', 'neu']);
});
