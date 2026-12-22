// IPMI driver against a fake ipmitool. The messages are the ones ipmitool 1.8.19 prints against ipmi_sim.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const drv = require('../drivers/ipmi'), { psus, sel, sensors } = drv._test;
const NOSESSION = 'Error: Unable to establish IPMI v2 / RMCP+ session';

function fake(t, script) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-ipmi-')), PATH = process.env.PATH, log = path.join(bin, 'log');
  fs.writeFileSync(path.join(bin, 'ipmitool'), `#!/bin/sh\nD=${bin}\necho "$*" >> $D/log\n${script}\n`, { mode: 0o755 });
  process.env.PATH = bin + ':' + PATH; t.after(() => { process.env.PATH = PATH; fs.rmSync(bin, { recursive: true, force: true }); });
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}
const make = (over = {}) => drv.create({ host: '192.0.2.3', user: 'admin', password: 'x', cipher: 3, ...over });

test('IPMI: falsches Passwort wird erkannt und nur einmal versucht', async t => {
  // without -v ipmitool only prints the last line, exactly like for a BMC that does not answer
  const f = fake(t, `case "$*" in *" -v "*) echo "> RAKP 2 HMAC is invalid" >&2;; esac; echo "${NOSESSION}" >&2; exit 1`);
  await assert.rejects(make().poll(), e => e.kind === 'auth' && /abgelehnt/.test(e.message));
  assert.equal(f.calls().length, 1);
  // the same with automatic cipher suite: the text "Cipher Suites" in the output must not trigger a second login
  fake(t, `echo "Unable to Get Channel Cipher Suites" >&2; echo "> RAKP 2 HMAC is invalid" >&2; echo x >> ${f.bin}/n; exit 1`);
  await assert.rejects(make({ cipher: '' }).poll(), { kind: 'auth' }); assert.equal(fs.readFileSync(path.join(f.bin, 'n'), 'utf8'), 'x\n');
});

test('IPMI: belegte Sitzungen und tote BMCs sind kein falsches Passwort', async t => {
  const f = fake(t, `cat $D/msg >&2; exit 1`), say = m => fs.writeFileSync(path.join(f.bin, 'msg'), m + '\n' + NOSESSION + '\n');
  say('RAKP 2 message indicates an error : insufficient resources for session');
  await assert.rejects(make().poll(), e => e.kind === undefined && /keine freie Sitzung/.test(e.message));
  say('Get Auth Capabilities error'); await assert.rejects(make().poll(), e => e.kind === undefined && /antwortet nicht/.test(e.message));
  for (const m of ['RAKP 2 message indicates an error : unauthorized name', 'RAKP 2 message indicates an error : unauthorized role requested']) { say(m); await assert.rejects(make().poll(), { kind: 'auth' }); }
});

test('IPMI: kein Schaltbefehl, wenn der Server inzwischen aus ist', async t => {
  const f = fake(t, `case "$*" in *status*) echo "Chassis Power is $(cat $D/pw)";; *"chassis power"*) echo "set $*" >> $D/set;; esac`), set = path.join(f.bin, 'set');
  fs.writeFileSync(path.join(f.bin, 'pw'), 'off'); const d = make();
  for (const op of ['cycle', 'reset', 'soft', 'off']) await assert.rejects(d.power(op), /nicht \(mehr\) eingeschaltet/);
  assert.equal(fs.existsSync(set), false);
  await d.power('on'); fs.writeFileSync(path.join(f.bin, 'pw'), 'on'); await d.power('cycle');
  assert.deepEqual(fs.readFileSync(set, 'utf8').trim().split('\n').map(l => l.split(' ').pop()), ['on', 'cycle']);
});

test('IPMI: defektes zweites Netzteil fällt auf, DCMI-Aussetzer schaltet die Wattwerte nicht dauerhaft ab', async t => {
  const f = fake(t, `case "$*" in *status*) echo "Chassis Power is on";; *"sdr elist"*) echo "Ambient | 32h | ok | 55.0 | 24 degrees C";;
    *"sdr type"*) printf 'PSU1 Status | c8h | ok | 10.1 | Presence detected\\nPSU2 Status | c9h | ok | 10.2 | Presence detected, Failure detected\\n';;
    *dcmi*) [ -f $D/dcmi ] || exit 1; echo "    Instantaneous power reading:                   111 Watts";; esac`);
  const d = make(); let s = await d.poll();
  assert.equal(s.power, 'on'); assert.equal(s.health.Netzteile, 'crit'); assert.equal(s.watts, null);
  fs.writeFileSync(path.join(f.bin, 'dcmi'), ''); const n = f.calls().length; await d.poll(); assert.equal(f.calls().slice(n).some(c => /dcmi|sdr type/.test(c)), false, 'nicht bei jeder Abfrage');
  const now = Date.now; Date.now = () => now() + 11 * 60e3; t.after(() => { Date.now = now; }); s = await d.poll(); assert.equal(s.watts, 111);
});

test('IPMI: hängendes ipmitool blockiert das Gerät nicht', async t => {
  fake(t, `trap '' INT; case "$*" in *status*) echo "Chassis Power is on";; *identify*) exec sleep 60;; esac`);
  const real = setTimeout; global.setTimeout = (fn, ms, ...a) => real(fn, ms > 5000 ? 300 : ms, ...a); t.after(() => { global.setTimeout = real; });
  await assert.rejects(make().uid(true), /antwortet nicht/);
});

test('IPMI: Auswertung und Eingabeprüfung', () => {
  assert.deepEqual(psus('PSU1 | c8h | ok | 10.1 | Presence detected\nPSU2 | c9h | ok | 10.2 | Presence detected, Power Supply AC lost\nPSU3 | cah | ns | 10.3 | No Reading\nPSU4 | cbh | ok | 10.4 | Presence detected, Predictive failure\nPSU1 Power | cch | ok | 10.1 | 110 Watts\n').map(p => p.status), ['ok', 'crit', 'absent', 'warn']);
  assert.deepEqual(sensors('Power Supply 1 | 10h | ok | 10.1 | 110 Watts, Presence detected').map(s => [s.kind, s.value, s.unit]), [['power', 110, 'W']]);
  const e = sel('   1 | 12/20/2026 | 04:47:22 UTC | Fan F1 | Lower Non-critical going low  | Asserted | Reading 1 < Threshold 2 RPM\n   2 |  Pre-Init  |0000000005| Memory M | Uncorrectable ECC | Asserted\n   3 | 12/21/26 | 05:00:00 UTC | Temp | Upper Critical going high | Deasserted\n');
  assert.deepEqual(e.map(x => [x.severity, x.last]), [['repaired', '2026-12-21 05:00'], ['crit', null], ['warn', '2026-12-20 04:47']]);
  const v = c => () => drv.validate({ host: '192.0.2.3', user: 'a', password: 'b', ...c });
  assert.doesNotThrow(v({ host: '2001:db8::3', password: 'a'.repeat(20) })); assert.throws(v({ password: 'a'.repeat(21) }), /20 Zeichen/); assert.throws(v({ iface: 'lan', password: 'a'.repeat(17) }), /16 Zeichen/); assert.throws(v({ host: '-x' })); assert.throws(v({ user: 'a'.repeat(17) }));
});
