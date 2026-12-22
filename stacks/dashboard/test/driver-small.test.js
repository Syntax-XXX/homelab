// Smart plugs, Wake-on-LAN, SNMP, reachability.
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http'), dgram = require('node:dgram'), net = require('node:net'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const D = n => require('../drivers/' + n);
const web = async (t, fn) => { const s = http.createServer((q, r) => { const o = fn(q); r.writeHead(o.status || 200, o.headers); r.end(typeof o.raw === 'string' ? o.raw : JSON.stringify(o.json)); }); await new Promise(k => s.listen(0, '127.0.0.1', k)); t.after(() => s.close()); return `127.0.0.1:${s.address().port}`; };

test('Tasmota: Passwort mit Sonderzeichen, mehrere Kanäle, stiller Fehlschlag', async t => {
  let relay = 'ON', reply = null, asked = [];
  const host = await web(t, q => {
    const u = new URL(q.url, 'http://x'), c = u.searchParams.get('cmnd'); asked.push(c);
    if (u.searchParams.get('user') !== 'admin' || u.searchParams.get('password') !== 'a&b=c #%+ä') return { status: 401, json: { WARNING: 'Need user=<username>&password=<password>' } };
    if (c === 'Status 0') return { json: { Status: { DeviceName: 'Rack' }, StatusFWR: { Version: '14.2.0' }, StatusSTS: { UptimeSec: 5, POWER1: 'OFF', POWER2: relay }, StatusSNS: { ENERGY: { Power: [1, 42] } } } };
    if (reply && /\s/.test(c)) return { json: reply };
    if (/ /.test(c)) relay = c.split(' ')[1]; return { json: { POWER2: relay } };
  });
  const cfg = { host, channel: 2, password: 'a&b=c #%+ä' }, d = D('tasmota').create(cfg), s = await d.poll();
  assert.deepEqual([s.power, s.watts, s.model], ['on', 42, 'Rack']); await d.power('off'); assert.equal(relay, 'OFF');
  reply = { Command: 'Unknown' }; await assert.rejects(d.power('on'), /nicht geschaltet.*Unknown/); reply = {}; await assert.rejects(d.power('on'), /nicht geschaltet/);
  relay = 'ON'; await d.power('on');               // empty answer, but the plug did switch
  asked = []; await assert.rejects(D('tasmota').create({ ...cfg, password: 'x' }).poll(), { kind: 'auth' }); assert.equal(asked.length, 1);
  const old = await web(t, () => ({ json: { WARNING: 'Benötige user=<username>&password=<password>' } })); await assert.rejects(D('tasmota').create({ host: old }).poll(), { kind: 'auth' });
});

test('Shelly: Gen1 mit Basic, falsches Passwort, kein JSON', async t => {
  let on = true, tries = 0;
  const host = await web(t, q => {
    if (q.url === '/shelly') return { json: { type: 'SHPLG-S', fw: '1.14', auth: true } };
    if (!q.headers.authorization) return { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="sh"' }, json: {} }; tries++;
    if (q.headers.authorization !== 'Basic ' + Buffer.from('admin:pä:ss').toString('base64')) return { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="sh"' }, json: {} };
    if (q.url.startsWith('/relay/0?turn=')) { on = q.url.endsWith('=on'); return { json: { ison: on } }; }
    return { json: { relays: [{ ison: on }], meters: [{ power: 12.5 }] } };
  });
  const d = D('shelly').create({ host, password: 'pä:ss' }); let s = await d.poll(); assert.deepEqual([s.model, s.power, s.watts], ['SHPLG-S', 'on', 12.5]); await d.power('off'); assert.equal(on, false);
  tries = 0; await assert.rejects(D('shelly').create({ host, password: 'x' }).poll(), { kind: 'auth' }); assert.equal(tries, 1);
  for (const raw of ['<html>', 'null']) { const h = await web(t, () => ({ raw })); await assert.rejects(D('shelly').create({ host: h }).poll(), /keine Shelly/); }
  // channel without a relay: unknown, so the dashboard refuses to switch it
  s = await D('shelly').create({ host, password: 'pä:ss', channel: 3 }).poll(); assert.equal(s.power, 'unknown');
});

test('Steckdosen: Adresse', () => {
  for (const n of ['shelly', 'tasmota']) {
    for (const ok of ['192.0.2.1', 'dose.lan', '192.0.2.1:8080', '2001:db8::1', '[2001:db8::1]:80']) assert.doesNotThrow(() => D(n).validate({ host: ok }), ok);
    for (const bad of ['http://192.0.2.1', 'a/b', 'u@h', 'a b', 'x?y']) assert.throws(() => D(n).validate({ host: bad }), { status: 400 }, bad);
    assert.equal(D(n).create({ host: '2001:db8::1' }).mgmtUrl, 'http://[2001:db8::1]/');
  }
});

test('Wake-on-LAN: Paket, Weg über den Knoten, Zustand', async t => {
  const wol = D('wol'), mac = 'AA-bb-cc-dd-ee-0f', sent = [], real = dgram.createSocket; let broadcast = false, closed = 0;
  dgram.createSocket = type => { const s = real(type); s.send = (p, port, addr, cb) => { sent.push([p, port, addr]); cb(null); }; const b = s.setBroadcast.bind(s), c = s.close.bind(s); s.setBroadcast = v => { broadcast = v; b(v); }; s.close = () => { closed++; c(); }; return s; };
  t.after(() => { dgram.createSocket = real; });
  await wol.create({ mac, broadcast: '192.0.2.255' }, {}).power('on');
  assert.deepEqual(sent.map(s => [s[1], s[2]]), [[9, '192.0.2.255'], [7, '192.0.2.255']]); assert.equal(broadcast, true); assert.equal(closed, 1);
  assert.equal(sent[0][0].toString('hex'), 'ff'.repeat(6) + 'aabbccddee0f'.repeat(16)); assert.equal(sent[0][0].length, 102);
  const calls = []; await wol.create({ mac, via: 'pve1' }, { agentPost: async (...a) => calls.push(a) }).power('on'); assert.deepEqual(calls, [['pve1', '/wol', { mac }]]); assert.equal(sent.length, 2);
  await assert.rejects(wol.create({ mac, via: 'pve1' }, { agentPost: async () => { throw new Error('Knoten pve1 ist nicht erreichbar'); } }).power('on'), /nicht erreichbar/); await assert.rejects(wol.create({ mac, via: 'pve1' }, {}).power('on'), /Kein Agent/);
  const srv = net.createServer(c => c.destroy()); await new Promise(k => srv.listen(0, '127.0.0.1', k)); const { port } = srv.address();
  assert.equal((await wol.create({ mac, host: '127.0.0.1', port }, {}).poll()).power, 'on');
  assert.equal((await wol.create({ mac }, {}).poll()).power, 'unknown');
  assert.equal((await D('reach').create({ host: '127.0.0.1', port }).poll()).powerOps.length, 0); srv.close();
  for (const bad of ['', 'aa:bb:cc:dd:ee', 'aa:bb:cc:dd:ee:fg', 'aa:bb:cc:dd:ee:ff:00']) assert.throws(() => wol.validate({ mac: bad })); assert.throws(() => wol.validate({ mac, broadcast: 'evil.example' })); assert.doesNotThrow(() => wol.validate({ mac: 'aabbccddeeff', broadcast: '255.255.255.255' }));
});

test('SNMP: Neustart des Geräts, abgebrochene Tabelle, USV-Aussetzer, IPv6', async t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-snmp-')), PATH = process.env.PATH, f = n => path.join(bin, n), put = (n, v) => fs.writeFileSync(f(n), String(v));
  fs.writeFileSync(f('snmpget'), `#!/bin/sh\necho "$*" > ${bin}/get\necho ".1.3.6.1.2.1.1.1.0 \\"Switch\\""; echo ".1.3.6.1.2.1.1.3.0 $(cat ${bin}/up)"\n`, { mode: 0o755 });
  fs.writeFileSync(f('snmpbulkwalk'), `#!/bin/sh\nfor o; do :; done\n[ -f ${bin}/dead ] && { echo "Timeout: No Response from x" >&2; exit 1; }
case $o in *.2.2.1.3) echo "$o.1 6";; *.2.2.1.10|*.2.2.1.16) echo "$o.1 $(cat ${bin}/n)"; echo "Error: OID not increasing: x" >&2; exit 1;; *.1.33.1) [ -f ${bin}/ups ] || { echo "Timeout: No Response from x" >&2; exit 1; }; echo ".1.3.6.1.2.1.33.1.2.4.0 97"; echo ".1.3.6.1.2.1.33.1.2.1.0 2";; esac\n`, { mode: 0o755 });
  process.env.PATH = bin + ':' + PATH; const now = Date.now; let skew = 0; Date.now = () => now() + skew;
  const d = D('snmp').create({ host: '[2001:db8::1]', version: '2c' }); t.after(() => { process.env.PATH = PATH; Date.now = now; d.close(); fs.rmSync(bin, { recursive: true, force: true }); });
  put('up', 5000); put('n', 1000); let s = await d.poll(); assert.match(fs.readFileSync(f('get'), 'utf8'), /udp6:\[2001:db8::1\]:161/); assert.equal(s.ports[0].rx, null); assert.equal(s.sensors.length, 0);
  skew = 30e3; put('up', 8000); put('n', 4000); s = await d.poll(); assert.ok(Math.abs(s.ports[0].rx - 100) < 5);
  skew = 60e3; put('up', 100); put('n', 10); put('ups', 1); s = await d.poll(); assert.equal(s.ports[0].rx, null, 'kein falscher 32-Bit-Überlauf nach einem Neustart');
  assert.deepEqual(s.sensors.slice(0, 1).map(x => [x.name, x.value, x.status]), [['Akku', 97, 'ok']]);
  put('dead', 1); await assert.rejects(d.poll(), /Keine SNMP-Antwort/);
  const v = c => () => D('snmp').validate({ host: 'x', version: '3', user: 'u', ...c });
  assert.throws(v({ privPass: '12345678' }), /Verschlüsselung/); assert.throws(v({ authPass: 'kurz' }), /8 Zeichen/); assert.doesNotThrow(v({ authPass: '12345678', privPass: '12345678' }));
});
