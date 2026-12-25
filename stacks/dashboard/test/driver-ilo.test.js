// iLO driver: safety of the power button, few logins, odd answers. Answer formats: python-hpilo, proliantutils, centreon-plugins.
const test = require('node:test'), assert = require('node:assert/strict');
const simIlo = require('./sim-ilo'), drv = require('../drivers/ilo-ribcl'), { parse, health, events, find } = drv._test;
async function setup(t, password = 'gut&<pass') {
  const sim = await simIlo(password); t.after(() => sim.close());
  return { sim, ilo: drv.create({ host: '127.0.0.1', port: sim.port, user: 'Administrator', password }, {}) };
}

test('iLO: Server geht während der Sensorabfrage aus – der Einschaltknopf wird nicht gedrückt', async t => {
  const { sim, ilo } = await setup(t);
  sim.onHealth = () => { sim.power = 'OFF'; };
  assert.equal((await ilo.poll()).power, 'on');            // state read before the slow sensor tree
  for (const op of ['soft', 'off', 'reset', 'cycle']) await assert.rejects(ilo.power(op), /nicht \(mehr\) eingeschaltet/);
  assert.deepEqual(sim.cmds, []); assert.equal(sim.power, 'OFF');
  await ilo.power('on'); assert.equal(sim.power, 'ON'); await assert.rejects(ilo.power('on'), /schon/); assert.equal(sim.cmds.length, 1);
});

test('iLO: ein Login für Zustand, UID und Watt', async t => {
  const { sim, ilo } = await setup(t); await ilo.poll(); const n = sim.logins;
  const s = await ilo.poll(); assert.equal(sim.logins - n, 1); assert.deepEqual([s.power, s.uid, s.watts, s.wattsAvg, s.wattsMax], ['on', 'off', 108, 106, 157]);
});

for (const [name, e, watts] of [['Lizenz fehlt', ['0x0082', 'This feature requires an installed license key'], 109], ['Firmware bricht das Skript ab', ['0x0001', 'Error: Line #11: syntax error near "GET_POWER_READINGS".', true], 109]])
  test('iLO: Wattwerte nicht verfügbar – ' + name, async t => {
    const { sim, ilo } = await setup(t); sim.errors.GET_POWER_READINGS = e;
    let s = await ilo.poll(); assert.deepEqual([s.power, s.uid, s.watts], ['on', 'off', watts]);
    const n = sim.logins; s = await ilo.poll(); assert.deepEqual([s.power, s.uid, s.watts], ['on', 'off', watts]); assert.equal(sim.logins - n, 1);
  });

test('iLO: Sensorbaum gerade nicht lesbar – Zustand bleibt sichtbar', async t => {
  const { sim, ilo } = await setup(t); sim.errors.GET_EMBEDDED_HEALTH = ['0x0036', 'Health data is not available.'];
  const s = await ilo.poll(); assert.equal(s.power, 'on'); assert.equal(s.sensors, undefined); assert.equal(s.watts, 108);
});

test('iLO: Passwort mit Sonderzeichen geht unverändert über die Leitung, falsches Passwort kostet einen Versuch', async t => {
  const { sim, ilo } = await setup(t, `ä'<&>%$§ \\ x`.replace(/[ä§]/g, 'a')); assert.equal((await ilo.poll()).power, 'on');
  const bad = drv.create({ host: '127.0.0.1', port: sim.port, user: 'Administrator', password: 'falsch' }, {}), n = sim.logins;
  await assert.rejects(bad.poll(), { kind: 'auth' }); assert.equal(sim.logins - n, 1);
  assert.throws(() => drv.validate({ host: 'x', password: 'a"b' }), { status: 400 }); assert.throws(() => drv.validate({ host: 'x@y', password: 'a' }), { status: 400 });
});

test('iLO: Auswertung – fehlerhaftes XML, Netzteil- und Laufwerkszustände', () => {
  const doc = parse('<RIBCL VERSION="2.22"/>\r\n<EVENT_LOG DESCRIPTION="IML">\n<EVENT SEVERITY="Critical" CLASS="Power" LAST_UPDATE="05/06/2011 22:41" INITIAL_UPDATE="" COUNT="1" DESCRIPTION="Supply "Bay 2" failed\x01 > now"/>\n<EVENT SEVERITY="Repaired" COUNT="2" DESCRIPTION=""/>\n</EVENT_LOG></RIBCL>');
  assert.deepEqual(events(doc).map(e => [e.severity, e.text]), [['repaired', ''], ['crit', 'Supply "Bay 2" failed > now']]);
  const psu = (n, st, p = 'Yes') => `<SUPPLY><LABEL VALUE = "Power Supply ${n}"/><PRESENT VALUE = "${p}"/><STATUS VALUE = "${st}"/><CAPACITY VALUE = "N/A Watts"/></SUPPLY>`;
  const states = ['Good, In Use', 'Good, Standby', 'Failed', 'Input Voltage Lost', 'Mismatched Power Supplies', 'Predictive Failure', 'Fault', 'Not Installed'];
  // HEALTH_AT_A_GLANCE first: it reuses the names FANS and TEMPERATURE
  const h = health(parse(`<GET_EMBEDDED_HEALTH_DATA><HEALTH_AT_A_GLANCE><TEMPERATURE STATUS= "OK"/><POWER_SUPPLIES REDUNDANCY= "Not Redundant"/><STORAGE STATUS= "Degraded"/></HEALTH_AT_A_GLANCE>
    <TEMPERATURE><TEMP><LABEL VALUE = "01-Inlet"/><STATUS VALUE = "OK"/><CURRENTREADING VALUE = "21" UNIT="Celsius"/><CAUTION VALUE = "42"/><CRITICAL VALUE = "0"/></TEMP></TEMPERATURE>
    <POWER_SUPPLIES>${states.map((s, i) => psu(i + 1, s)).join('')}${psu(9, 'Unknown', 'No')}</POWER_SUPPLIES></GET_EMBEDDED_HEALTH_DATA>`));
  assert.deepEqual(h.sensors.filter(s => s.kind === 'psu').map(s => s.status), ['ok', 'ok', 'crit', 'crit', 'warn', 'warn', 'crit', 'absent', 'absent']);
  assert.deepEqual(h.sensors.find(s => s.kind === 'temp'), { kind: 'temp', name: '01-Inlet', where: null, value: 21, unit: '°C', status: 'ok', caution: 42, critical: null });
  assert.deepEqual(h.health, { Temperatur: 'ok', Speicher: 'warn' }); assert.equal(h.sensors[1].info, null);
  assert.equal(find(parse('<A X="1" Y=\'2"\'/>'), 'A').a.Y, '2"');
});
