// Synology DSM (mock with the answers of DSM 6 and 7 as recorded by py-synologydsm-api) and RackPanel.
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http');
const drv = require('../drivers/synology'), J = (r, o, code = 200) => { r.writeHead(code, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(o)); };
async function dsm(t, { auth = { path: 'auth.cgi', maxVersion: 6 }, password = 'p&w=1 +%ä' } = {}) {
  const m = { logins: 0, logouts: 0, sid: null, calls: [], error: {}, upgrade: { update: { available: true, version: 'DSM 6.2.4-25556' } } };
  const srv = http.createServer((q, r) => { let b = ''; q.on('data', c => { b += c; }); q.on('end', () => {
    const p = Object.fromEntries(new URLSearchParams(b)), file = q.url.replace('/webapi/', ''); m.calls.push(`${file} ${p.api} v${p.version} ${p.method}`);
    assert.equal(q.url.includes('?'), false, 'keine Zugangsdaten in der Adresse');
    if (p.api === 'SYNO.API.Info') return J(r, { success: true, data: { 'SYNO.API.Auth': { minVersion: 1, ...auth } } });
    if (p.api === 'SYNO.API.Auth') {
      if (file !== auth.path) return J(r, {}, 404);
      if (p.method === 'logout') { m.logouts++; assert.equal(p._sid, m.sid); return J(r, { success: true }); }
      m.logins++; if (m.error.login || p.account !== 'dash' || p.passwd !== password) return J(r, { success: false, error: { code: m.error.login || 400 } });
      m.sid = 'S' + m.logins; return J(r, { success: true, data: { sid: m.sid } });
    }
    if (p._sid !== m.sid) return J(r, { success: false, error: { code: 119 } });
    if (m.error[p.api]) return J(r, { success: false, error: { code: m.error[p.api] } });
    J(r, { success: true, data: { 'SYNO.Core.System.Utilization': { cpu: { user_load: 3, system_load: 2, other_load: 1 }, memory: { total_real: 1000, avail_real: 200, buffer: 50, cached: 350, real_usage: 40 }, network: [{ device: 'total', rx: 9, tx: 9 }, { device: 'eth0', rx: 5, tx: 6 }] },
      'SYNO.Core.System': { model: 'RS812', firmware_ver: 'DSM 6.2.4-25556', sys_temp: 40, up_time: '75:12:9' }, 'SYNO.Core.Upgrade.Server': m.upgrade,
      'SYNO.Storage.CGI.Storage': { volumes: [{ id: 'volume_1', status: 'normal', fs_type: 'ext4', device_type: 'raid_5', raidType: 'single', size: { total: '1000', used: '400' } }, { id: 'volume_2', status: 'crashed' }, { id: 'volume_3', status: 'degrade', size: { total: '1', used: '1' } }],
        disks: [['sda', 'normal', 'normal', 33], ['sdb', 'normal', 'safe', 0], ['nvme0', 'normal', '90%', 40], ['nvme1', 'normal', '4%', 40], ['sdc', 'not_use', 'normal', 30], ['sdd', 'system_partition_failed', 'normal', 30]].map(([id, status, smart_status, temp]) => ({ id, vendor: 'WDC', model: ' WD40 ', status, smart_status, temp, size_total: '4000787030016' })) } }[p.api] });
  }); });
  await new Promise(k => srv.listen(0, '127.0.0.1', k)); t.after(() => srv.close());
  m.dev = (over = {}) => drv.create({ url: `http://127.0.0.1:${srv.address().port}/`, user: 'dash', password, ...over }, {}); return m;
}

for (const [name, auth, login] of [['DSM 6', { path: 'auth.cgi', maxVersion: 6 }, 'auth.cgi SYNO.API.Auth v6 login'], ['DSM 7', { path: 'entry.cgi', maxVersion: 7 }, 'entry.cgi SYNO.API.Auth v6 login']])
  test(`Synology ${name}: Werte, Abmelden`, async t => {
    const m = await dsm(t, { auth }), d = m.dev(), s = await d.poll();
    assert.ok(m.calls.includes(login)); assert.deepEqual([s.model, s.temp, s.uptime, s.cpuPct, s.update], ['RS812', 40, 270729, 6, 'DSM 6.2.4-25556']);
    assert.deepEqual(s.mem, { total: 1024000, used: 409600 }); assert.deepEqual(s.net, [{ dev: 'eth0', rx: 5, tx: 6 }]);
    assert.deepEqual(s.volumes.map(v => [v.status, v.raid, v.used, v.total]), [['ok', 'raid_5', 400, 1000], ['crit', null, null, null], ['warn', null, 1, 1]]);
    assert.deepEqual(s.disks.map(x => [x.status, x.smart, x.temp]), [['ok', 'ok', 33], ['ok', 'ok', null], ['ok', 'ok', 40], ['ok', 'warn', 40], ['off', 'ok', 30], ['crit', 'ok', 30]]);
    const n = m.calls.length; await d.poll(); assert.equal(m.calls.length - n, 1); assert.equal(m.logins, 1);
    d.close(); for (let i = 0; i < 50 && !m.logouts; i++) await new Promise(r => setTimeout(r, 20)); assert.equal(m.logouts, 1);
  });

test('Synology: abgelaufene Sitzung einmal erneuern, fehlende Rechte nicht', async t => {
  const m = await dsm(t), d = m.dev(); await d.poll(); m.sid = 'neu'; await d.poll(); assert.equal(m.logins, 2);
  m.error['SYNO.Core.System.Utilization'] = 105; await assert.rejects(d.poll(), e => e.kind === 'auth' && /Rechte/.test(e.message)); assert.equal(m.logins, 2);
  m.error['SYNO.Core.System.Utilization'] = 119; await assert.rejects(d.poll(), /Fehler 119/); assert.equal(m.logins, 3);
});

test('Synology: falsches Passwort, 2FA und gesperrte IP kosten genau einen Versuch', async t => {
  const m = await dsm(t); await assert.rejects(m.dev({ password: 'x' }).poll(), { kind: 'auth' }); assert.equal(m.logins, 1);
  for (const [code, text] of [[403, /zweiten Faktor/], [407, /gesperrt/], [499, /499/]]) { m.error.login = code; await assert.rejects(m.dev().poll(), e => e.kind === 'auth' && text.test(e.message)); }
  assert.equal(m.logins, 4);
});

test('Synology: Aktualisierungsprüfung darf scheitern', async t => { const m = await dsm(t); m.error['SYNO.Core.Upgrade.Server'] = 5200; assert.equal((await m.dev().poll()).update, null); });

test('RackPanel: ausgefallene Platte im RAID, auch ohne eigenen Einhängepunkt', async t => {
  const raid = [{ name: 'md2', level: 'raid5', state: 'active', status: '[4/3] [UUU_]', mount: '/data' }, { name: 'md3', level: 'raid1', state: 'active', status: '[2/1] [U_]', mount: '' }, { name: 'md4', level: 'raid1', state: 'active', status: '[2/2] [UU]', mount: '' }];
  const srv = http.createServer((q, r) => J(r, { code: 200, message: 'ok', data: q.url === '/api/overview' ? { model: 'NAS', volumes: [{ path: '/data', fs: 'ext4', size: 10, used: 5 }, { path: '/', fs: 'ext4', size: 4, used: 1 }], raid } : { cpu: 1, mem: {}, net: null, uptime: 9 } })); await new Promise(k => srv.listen(0, '127.0.0.1', k)); t.after(() => srv.close());
  const s = await require('../drivers/rackpanel').create({ url: `http://127.0.0.1:${srv.address().port}`, key: 'rp_x' }, {}).poll(); assert.deepEqual(s.volumes.map(v => [v.id, v.status]), [['/data', 'crit'], ['/', 'ok'], ['md3', 'crit']]);
});

test('RackPanel: Fehlerantworten', async t => {
  let answer = [200, null]; const srv = http.createServer((q, r) => J(r, answer[1], answer[0])); await new Promise(k => srv.listen(0, '127.0.0.1', k)); t.after(() => srv.close());
  const d = require('../drivers/rackpanel').create({ url: `http://127.0.0.1:${srv.address().port}`, key: 'rp_x' }, {});
  await assert.rejects(d.poll(), /kein RackPanel/); answer = [500, { code: 500, message: 'x', data: null }]; await assert.rejects(d.poll(), /RackPanel: x/);
  answer = [401, { code: 401, message: 'invalid API key' }]; await assert.rejects(d.poll(), { kind: 'auth' });
});
