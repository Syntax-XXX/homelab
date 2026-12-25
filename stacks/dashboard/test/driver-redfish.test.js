// Redfish driver. The shapes come from public dumps of iLO 5, iDRAC 9, Lenovo XCC, Supermicro and the DMTF rackmount mockup.
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http');
const drv = require('../drivers/redfish'), R = '/redfish/v1', id = p => ({ '@odata.id': R + p }), list = (...p) => ({ Members: p.map(id) });
async function bmc(t, extra = {}) {
  const b = { reqs: [], posts: [], res: {
    '/': { Systems: id('/Systems'), Managers: id('/Managers'), Chassis: id('/Chassis') }, '/Systems': list('/Systems/1'), '/Managers': list('/Managers/1'), '/Chassis': list('/Chassis/1'),
    '/Systems/1': { Model: 'X', PowerState: 'On', Status: { Health: 'OK' }, Actions: { '#ComputerSystem.Reset': { target: R + '/Systems/1/reset', 'ResetType@Redfish.AllowableValues': ['On', 'ForceOff', 'PushPowerButton', 'ForceRestart'] } } },
    '/Managers/1': { Name: 'BMC' }, '/Chassis/1': {}, ...extra } };
  const srv = http.createServer((q, r) => {
    const p = q.url.replace(R, '') || '/'; b.reqs.push(p);
    if (q.method !== 'GET') { q.resume(); b.posts.push(p); r.writeHead(204); return r.end(); }
    let v = b.res[p]; if (typeof v === 'function') v = v();
    if (typeof v === 'number') { r.writeHead(v); return r.end('{}'); }
    r.writeHead(v === undefined ? 404 : 200, { 'Content-Type': 'application/json' }); r.end(typeof v === 'string' ? v : JSON.stringify(v ?? {}));
  });
  await new Promise(k => srv.listen(0, '127.0.0.1', k)); t.after(() => srv.close());
  b.dev = (cfg = {}) => drv.create({ url: `http://127.0.0.1:${srv.address().port}`, user: 'u', password: 'p', ...cfg }, {}); return b;
}

test('Redfish: mehrere Knoten – nie raten, welcher geschaltet wird', async t => {
  const b = await bmc(t, { '/Systems': list('/Systems/node-a', '/Systems/1') });
  await assert.rejects(b.dev().poll(), /mehrere Systeme.*node-a, 1/); await assert.rejects(b.dev({ system: 'node-b' }).poll(), /node-b.*vorhanden: node-a, 1/);
  assert.equal((await b.dev({ system: '1' }).poll()).power, 'on');
});

test('Redfish: PushPowerButton nicht drücken, wenn der Server inzwischen aus ist', async t => {
  const b = await bmc(t), d = b.dev(); await d.poll(); b.res['/Systems/1'].PowerState = 'Off';
  for (const op of ['soft', 'off', 'reset']) await assert.rejects(d.power(op), /nicht \(mehr\)/);
  assert.deepEqual(b.posts, []); await d.power('on'); assert.equal(b.posts.length, 1);
});

test('Redfish: fehlende Rechte oder Fehler bei Teilen machen den Server nicht „offline“', async t => {
  const b = await bmc(t, { '/Chassis/1': { Thermal: id('/T'), Power: id('/P') }, '/T': 500, '/P': 403, '/Managers/1': { LogServices: id('/L'), VirtualMedia: id('/V') }, '/L': 503, '/V': 403 });
  const s = await b.dev().poll(); assert.deepEqual([s.power, s.sensors, s.watts], ['on', [], null]); assert.deepEqual(s.caps, ['power']);
});

test('Redfish: falsches Passwort – ein Versuch; halbe Antwort ist ein Fehler', async t => {
  const b = await bmc(t, { '/Systems': 401 }); await assert.rejects(b.dev().poll(), { kind: 'auth' }); assert.deepEqual(b.reqs, ['/', '/Systems']);
  const c = await bmc(t, { '/Systems/1': '{"PowerState":"On","Sta' }); await assert.rejects(c.dev().poll(), /unvollständige/);
  // password changed while running: sub-requests must report it, not hide it
  const d = await bmc(t, { '/Chassis/1': 401 }); await assert.rejects(d.dev().poll(), { kind: 'auth' });
});

test('Redfish: neues Schema mit $expand, gleichnamige Netzteile, Protokoll ohne Massenabruf', async t => {
  const ex = '?$expand=.($levels=1)', psu = h => ({ Name: 'HpeServerPowerSupply', Status: { State: 'Enabled', Health: h } });
  const entries = Array.from({ length: 300 }, (_, i) => `/E/${i}`);
  const b = await bmc(t, { '/': { Systems: id('/Systems'), ProtocolFeaturesSupported: { ExpandQuery: { NoLinks: true } } }, '/Chassis': undefined,
    '/Systems/1': { PowerState: 'On', Links: { Chassis: [id('/Chassis/1')], ManagedBy: [id('/Managers/1')] }, LogServices: id('/L') },
    '/Chassis/1': { PowerSubsystem: id('/PS'), Sensors: id('/S'), EnvironmentMetrics: id('/EM') }, '/EM': { PowerWatts: { Reading: 88.5 } }, '/PS': { PowerSupplies: id('/PSU') },
    ['/PSU' + ex]: { Members: [psu('OK'), psu('Critical')] }, ['/S' + ex]: { Members: [{ Name: 'Inlet', ReadingType: 'Temperature', ReadingUnits: 'Cel', Reading: 22, Status: { Health: 'OK' } }] },
    '/L': list('/L/1'), '/L/1': { Name: 'LogService', Id: 'SEL', Entries: id('/Es') }, '/Es': list(...entries), ...Object.fromEntries(entries.map((e, i) => [e, { Message: 'm' + i, Created: new Date(1e12 + i * 1000).toISOString() }])) });
  const d = b.dev(), s = await d.poll();
  assert.deepEqual(s.sensors.map(x => [x.kind, x.name, x.status]), [['psu', 'HpeServerPowerSupply 1', 'ok'], ['psu', 'HpeServerPowerSupply 2', 'crit'], ['temp', 'Inlet', 'ok']]);
  assert.equal(s.watts, 88.5); assert.equal(s.logs[0].label, 'SEL');
  const n = b.reqs.length, log = await d.log(s.logs[0].id); assert.equal(log[0].text, 'm299'); assert.equal(log.length, 60); assert.ok(b.reqs.length - n <= 61);
});
