// DMTF Redfish: iLO 5/6/7, iDRAC 7+, Supermicro X10+, Lenovo XCC, Fujitsu iRMC S5+, OpenBMC ...
const { DeviceError, request, basic } = require('../lib/net');

const HEALTH = { OK: 'ok', Warning: 'warn', Critical: 'crit' };
const stat = s => s?.State === 'Absent' ? 'absent' : HEALTH[s?.Health || s?.HealthRollup] || (s?.State === 'Enabled' ? 'ok' : 'unknown');
const n = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const OPS = { on: ['On', 'ForceOn'], soft: ['GracefulShutdown', 'PushPowerButton'], off: ['ForceOff'], reset: ['ForceRestart', 'GracefulRestart'], cycle: ['PowerCycle', 'FullPowerCycle'] };
const BOOT = { None: 'Normal', Pxe: 'Netzwerk (PXE)', Cd: 'CD/DVD (auch virtuell)', Hdd: 'Festplatte', Usb: 'USB', BiosSetup: 'BIOS-Setup' };

module.exports = {
  id: 'redfish', name: 'Redfish', kind: 'server', desc: 'HPE iLO 5 und neuer, Dell iDRAC 7+, Supermicro, Lenovo XCC, OpenBMC und andere moderne BMCs',
  fields: [
    { key: 'url', label: 'Adresse', type: 'text', required: true, address: true, help: 'z. B. https://192.168.1.50' },
    { key: 'user', label: 'Benutzer', type: 'text', required: true },
    { key: 'password', label: 'Passwort', type: 'password', required: true },
    { key: 'system', label: 'System', type: 'text', help: 'Nur bei Blade-/Mehrknoten-Systemen: Id des Systems. Leer = erstes.' },
  ],
  validate(c) { let u; try { u = new URL(c.url); } catch {} if (!u || !/^https?:$/.test(u.protocol)) throw Object.assign(new Error('Adresse muss mit https:// beginnen'), { status: 400 }); },
  create(cfg, ctx) {
    const origin = new URL(cfg.url).origin;
    async function call(method, p, body, tolerate) {
      const url = new URL(p, origin); if (url.origin !== origin) throw new DeviceError('BMC verweist auf eine fremde Adresse');
      const headers = { Accept: 'application/json', 'OData-Version': '4.0', Authorization: basic(cfg.user, cfg.password) };
      if (body) headers['Content-Type'] = 'application/json';
      if (method === 'PATCH') { const g = await request(url, { headers, legacy: true, pin: ctx.pin }); if (g.headers.etag) headers['If-Match'] = g.headers.etag; }
      const r = await request(url, { method, headers, body: body ? JSON.stringify(body) : null, timeout: 30000, legacy: true, pin: ctx.pin });
      let j = null; try { j = JSON.parse(r.body.toString('utf8') || 'null'); } catch {}
      if (r.status < 300) return j ?? {};
      if (r.status === 401 || r.status === 403) throw new DeviceError(r.status === 401 ? 'Anmeldung am BMC fehlgeschlagen' : 'Dem BMC-Benutzer fehlen Rechte (oder eine Lizenz)', r.status === 401 ? 'auth' : undefined);
      if (tolerate && [404, 405, 501].includes(r.status)) return null;
      const info = j?.error?.['@Message.ExtendedInfo']?.[0]?.Message || j?.error?.message;
      throw new DeviceError(`BMC: ${info || 'HTTP ' + r.status}`, r.status === 404 ? 'unsupported' : undefined);
    }
    const get = p => (p ? call('GET', p, null, true) : null);
    const members = async p => (await get(p))?.Members?.map(m => m['@odata.id']).filter(Boolean) || [];
    let paths = null, resetMap = null;
    async function discover() {
      if (paths) return paths;
      const root = await get('/redfish/v1/'); if (!root?.Systems) throw new DeviceError('Kein Redfish unter dieser Adresse');
      const systems = await members(root.Systems['@odata.id']);
      const sys = cfg.system ? systems.find(s => s.replace(/\/$/, '').endsWith('/' + cfg.system)) : systems[0];
      if (!sys) throw new DeviceError(cfg.system ? `System „${cfg.system}“ nicht gefunden` : 'BMC meldet kein System');
      const s = await get(sys);
      return paths = { sys, mgr: s?.Links?.ManagedBy?.[0]?.['@odata.id'] || (await members(root.Managers?.['@odata.id']))[0], chassis: s?.Links?.Chassis?.[0]?.['@odata.id'] || (await members(root.Chassis?.['@odata.id']))[0] };
    }
    async function resets(s) {
      const a = s.Actions?.['#ComputerSystem.Reset']; if (!a?.target) return { target: null, map: {} };
      let allowed = a['ResetType@Redfish.AllowableValues'];
      if (!allowed && a['@Redfish.ActionInfo']) allowed = (await get(a['@Redfish.ActionInfo']))?.Parameters?.find(p => p.Name === 'ResetType')?.AllowableValues;
      const map = {}; for (const [op, names] of Object.entries(OPS)) { const hit = allowed ? names.find(x => allowed.includes(x)) : ['on', 'soft', 'off', 'reset'].includes(op) && names[0]; if (hit) map[op] = hit; }
      return { target: a.target, map };
    }
    async function cdrom() {
      const p = await discover(), out = [];
      for (const base of [p.mgr, p.sys]) for (const m of await members((await get(base))?.VirtualMedia?.['@odata.id'])) out.push(await get(m));
      return out.find(m => m?.MediaTypes?.some(t => /CD|DVD/i.test(t))) || null;
    }
    async function logServices() {
      const p = await discover(), out = [];
      for (const base of [p.sys, p.mgr]) for (const m of await members((await get(base))?.LogServices?.['@odata.id'])) { const l = await get(m); if (l?.Entries) out.push({ id: m.replace(/^\/redfish\/v1\//, ''), label: l.Name && l.Name !== 'Log Service' ? l.Name : l.Id, entries: l.Entries['@odata.id'] }); }
      return out;
    }
    let logs = null, hasMedia = null, bmc = null;
    return {
      interval: 30, mgmtUrl: origin + '/',
      async poll() {
        const p = await discover(), s = await get(p.sys); if (!s) { paths = null; throw new DeviceError('System nicht gefunden'); }
        resetMap = await resets(s);
        if (!bmc) { const m = await get(p.mgr); bmc = { firmware: m?.FirmwareVersion || null, bmcName: m?.Model || m?.Name || 'BMC', canReset: !!m?.Actions?.['#Manager.Reset']?.target }; }
        logs ??= await logServices().catch(e => { if (e.kind === 'auth') throw e; return []; });
        hasMedia ??= await cdrom().then(Boolean, () => false);
        const ch = await get(p.chassis), sensors = []; let watts = null, wattsAvg = null, wattsMax = null;
        const th = await get(ch?.Thermal?.['@odata.id']), pw = await get(ch?.Power?.['@odata.id']);
        for (const t of th?.Temperatures || []) sensors.push({ kind: 'temp', name: t.Name || t.MemberId, value: t.Status?.State === 'Absent' ? null : n(t.ReadingCelsius), unit: '°C', status: stat(t.Status), caution: n(t.UpperThresholdNonCritical), critical: n(t.UpperThresholdCritical) });
        for (const f of th?.Fans || []) sensors.push({ kind: 'fan', name: f.Name || f.FanName || f.MemberId, value: n(f.Reading), unit: /percent/i.test(f.ReadingUnits || '') ? '%' : 'RPM', status: stat(f.Status) });
        for (const u of pw?.PowerSupplies || []) sensors.push({ kind: 'psu', name: u.Name || u.MemberId, value: n(u.LastPowerOutputWatts), unit: 'W', info: [u.Model, u.PowerCapacityWatts && u.PowerCapacityWatts + ' W'].filter(Boolean).join(' · ') || null, status: stat(u.Status) });
        const pc = pw?.PowerControl?.[0]; if (pc) { watts = n(pc.PowerConsumedWatts); wattsAvg = n(pc.PowerMetrics?.AverageConsumedWatts); wattsMax = n(pc.PowerMetrics?.MaxConsumedWatts); }
        if (watts === null) watts = n((await get(ch?.EnvironmentMetrics?.['@odata.id']))?.PowerWatts?.Reading);
        if (!th && ch?.Sensors) {        // newer schema without Thermal
          const list = (await members(ch.Sensors['@odata.id'])).slice(0, 60);
          for (let i = 0; i < list.length; i += 4) for (const x of await Promise.all(list.slice(i, i + 4).map(get))) {
            if (!x) continue; const kind = { Temperature: 'temp', Rotational: 'fan', Voltage: 'volt', Power: 'power' }[x.ReadingType] || 'other';
            sensors.push({ kind, name: x.Name || x.Id, value: n(x.Reading), unit: { Cel: '°C', '{rev}/min': 'RPM', '%': '%', V: 'V', W: 'W' }[x.ReadingUnits] || x.ReadingUnits || null, status: stat(x.Status), caution: n(x.Thresholds?.UpperCaution?.Reading), critical: n(x.Thresholds?.UpperCritical?.Reading) });
          }
        }
        const health = {}; const add = (k, v) => { const l = stat(v); if (v && l !== 'absent') health[k] = l; };
        add('System', s.Status); add('Prozessor', s.ProcessorSummary?.Status); add('Arbeitsspeicher', s.MemorySummary?.Status); add('Gehäuse', ch?.Status);
        const led = typeof s.LocationIndicatorActive === 'boolean' ? s.LocationIndicatorActive : s.IndicatorLED && s.IndicatorLED !== 'Unknown' ? s.IndicatorLED !== 'Off' : null;
        const targets = s.Boot?.['BootSourceOverrideTarget@Redfish.AllowableValues'], ops = Object.keys(resetMap.map);
        const bootDevices = s.Boot ? Object.entries(BOOT).filter(([k]) => !targets || k === 'None' || targets.includes(k)).map(([id, label]) => ({ id, label })) : [];
        return { firmware: bmc.firmware, bmcName: bmc.bmcName, model: [s.Manufacturer, s.Model].filter(Boolean).join(' ') || null, power: { On: 'on', Off: 'off' }[s.PowerState] || 'unknown', uid: led === null ? null : led ? 'on' : 'off', sensors, health, watts, wattsAvg, wattsMax,
          caps: [ops.length && 'power', led !== null && 'uid', bootDevices.length && 'boot', hasMedia && 'media', logs.length && 'logs', bmc.canReset && 'reset', watts !== null && 'watts'].filter(Boolean), powerOps: ops, bootDevices, logs: logs.map(({ id, label }) => ({ id, label })) };
      },
      async power(op) { if (!resetMap?.map[op]) throw new DeviceError('Wird nicht unterstützt'); await call('POST', resetMap.target, { ResetType: resetMap.map[op] }); },
      async uid(on) { const p = await discover(), s = await get(p.sys); await call('PATCH', p.sys, typeof s.LocationIndicatorActive === 'boolean' ? { LocationIndicatorActive: on } : { IndicatorLED: on ? 'Lit' : 'Off' }); },
      async bootGet() { const s = await get((await discover()).sys); return { once: s.Boot?.BootSourceOverrideEnabled === 'Disabled' ? 'None' : s.Boot?.BootSourceOverrideTarget || null, order: s.Boot?.BootOrder || [] }; },
      async bootSet(d) { if (!BOOT[d]) throw new DeviceError('Ungültiges Startgerät'); await call('PATCH', (await discover()).sys, { Boot: d === 'None' ? { BootSourceOverrideEnabled: 'Disabled' } : { BootSourceOverrideEnabled: 'Once', BootSourceOverrideTarget: d } }); },
      async mediaGet() { const m = await cdrom(); return { inserted: !!m?.Inserted, url: m?.Image || null, bootOption: null }; },
      async mediaInsert(url, bootOnce) {
        const m = await cdrom(); if (!m) throw new DeviceError('Kein virtuelles CD-Laufwerk');
        const t = m.Actions?.['#VirtualMedia.InsertMedia']?.target;
        if (t) await call('POST', t, { Image: url }); else await call('PATCH', m['@odata.id'], { Image: url, Inserted: true });
        if (bootOnce) await this.bootSet('Cd');
      },
      async mediaEject() { const m = await cdrom(); if (!m) throw new DeviceError('Kein virtuelles CD-Laufwerk'); const t = m.Actions?.['#VirtualMedia.EjectMedia']?.target; if (t) await call('POST', t, {}); else await call('PATCH', m['@odata.id'], { Image: null, Inserted: false }); },
      async log(which) {
        const l = (logs ??= await logServices()).find(x => x.id === which); if (!l) throw new DeviceError('Protokoll nicht gefunden');
        const list = []; let next = l.entries;
        for (let i = 0; next && i < 10 && list.length < 500; i++) { const j = await get(next); for (const m of j?.Members || []) { const e = m.Message || m.Created ? m : await get(m['@odata.id']); if (e) list.push(e); } next = j?.['Members@odata.nextLink']; }
        return list.map(e => ({ severity: { OK: 'info', Warning: 'warn', Critical: 'crit' }[e.Severity] || 'info', class: e.SensorType || e.EntryType || '', text: e.Message || '', count: 1, first: e.Created || null, last: e.Created || null })).sort((a, b) => (Date.parse(b.last) || 0) - (Date.parse(a.last) || 0));
      },
      async reset() { const m = await get((await discover()).mgr), a = m?.Actions?.['#Manager.Reset']; if (!a?.target) throw new DeviceError('Wird nicht unterstützt'); const v = a['ResetType@Redfish.AllowableValues']; await call('POST', a.target, { ResetType: !v || v.includes('GracefulRestart') ? 'GracefulRestart' : v.includes('ForceRestart') ? 'ForceRestart' : v[0] }); bmc = null; },
    };
  },
};
