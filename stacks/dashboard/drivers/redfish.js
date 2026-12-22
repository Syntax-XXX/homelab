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
    { key: 'system', label: 'System', type: 'text', help: 'Nur bei Blade-/Mehrknoten-Systemen: Id des Systems. Die möglichen Ids zeigt „Testen“.' },
  ],
  validate(c) { let u; try { u = new URL(c.url); } catch {} if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password) throw Object.assign(new Error('Adresse muss mit https:// beginnen'), { status: 400 }); },
  create(cfg, ctx) {
    const origin = new URL(cfg.url).origin;
    async function call(method, p, body, tolerate) {
      const url = new URL(p, origin); if (url.origin !== origin) throw new DeviceError('BMC verweist auf eine fremde Adresse');
      const headers = { Accept: 'application/json', 'OData-Version': '4.0', Authorization: basic(cfg.user, cfg.password) };
      if (body) headers['Content-Type'] = 'application/json';
      if (method === 'PATCH') { const g = await request(url, { headers, legacy: true, pin: ctx.pin }); if (g.status === 401) throw new DeviceError('Anmeldung am BMC fehlgeschlagen', 'auth'); if (g.headers.etag) headers['If-Match'] = g.headers.etag; }
      const r = await request(url, { method, headers, body: body ? JSON.stringify(body) : null, timeout: 30000, legacy: true, pin: ctx.pin });
      let j = null; try { j = JSON.parse(r.body.toString('utf8') || 'null'); } catch {}
      if (r.status < 300) {
        // half an answer must not look like a healthy server without sensors
        if (method === 'GET' && (!j || typeof j !== 'object')) throw new DeviceError('BMC liefert eine unvollständige Antwort');
        return j ?? {};
      }
      if (r.status === 401 || r.status === 403) throw new DeviceError(r.status === 401 ? 'Anmeldung am BMC fehlgeschlagen' : 'Dem BMC-Benutzer fehlen Rechte (oder eine Lizenz)', r.status === 401 ? 'auth' : undefined, { http: r.status });
      if (tolerate && [404, 405, 501].includes(r.status)) return null;
      const info = j?.error?.['@Message.ExtendedInfo']?.[0]?.Message || j?.error?.message;
      throw new DeviceError(`BMC: ${info || 'HTTP ' + r.status}`, r.status === 404 ? 'unsupported' : undefined, { http: r.status });
    }
    const get = async p => (p ? call('GET', p, null, true) : null);
    // Sensors, logs ...: one part the BMC refuses (rights, licence, HTTP 500) must not make the whole server look offline.
    const part = p => get(p).catch(e => { if (!e.http || e.kind === 'auth') throw e; return null; });
    const members = async p => (await part(p))?.Members?.map(m => m['@odata.id']).filter(Boolean) || [];
    const chunked = async (list, fn) => { const out = []; for (let i = 0; i < list.length; i += 4) out.push(...await Promise.all(list.slice(i, i + 4).map(fn))); return out.filter(Boolean); };
    let paths = null, resetMap = null, canExpand = false;
    // All members with contents: in one request if the BMC can expand, otherwise one by one (at most max, the newest ones).
    async function contents(p, max) {
      const c = (canExpand && await part(p + (p.includes('?') ? '&' : '?') + '$expand=.($levels=1)')) || await part(p), list = c?.Members || [];
      return list.some(m => Object.keys(m).length > 1) ? list : chunked(list.map(m => m['@odata.id']).filter(Boolean).slice(-max), part);
    }
    async function discover() {
      if (paths) return paths;
      const root = await get('/redfish/v1/'); if (!root?.Systems) throw new DeviceError('Kein Redfish unter dieser Adresse');
      canExpand = !!root.ProtocolFeaturesSupported?.ExpandQuery?.NoLinks;
      const systems = (await get(root.Systems['@odata.id']))?.Members?.map(m => m['@odata.id']).filter(Boolean) || [], idOf = s => decodeURIComponent(s.replace(/\/$/, '').split('/').pop());
      // never guess: the order may change and the wrong node would be switched off
      if (!cfg.system && systems.length > 1) throw new DeviceError(`Der BMC verwaltet mehrere Systeme – bitte unter „System“ eines eintragen: ${systems.map(idOf).join(', ')}`);
      const sys = cfg.system ? systems.find(s => idOf(s) === cfg.system) : systems[0];
      if (!sys) throw new DeviceError(cfg.system ? `System „${cfg.system}“ nicht gefunden, vorhanden: ${systems.map(idOf).join(', ') || 'keins'}` : 'BMC meldet kein System');
      const s = await get(sys);
      return paths = { sys, mgr: s?.Links?.ManagedBy?.[0]?.['@odata.id'] || (await members(root.Managers?.['@odata.id']))[0], chassis: s?.Links?.Chassis?.[0]?.['@odata.id'] || (await members(root.Chassis?.['@odata.id']))[0] };
    }
    async function resets(s) {
      const a = s.Actions?.['#ComputerSystem.Reset']; if (!a?.target) return { target: null, map: {} };
      let allowed = a['ResetType@Redfish.AllowableValues'];
      if (!allowed && a['@Redfish.ActionInfo']) allowed = (await part(a['@Redfish.ActionInfo']))?.Parameters?.find(p => p.Name === 'ResetType')?.AllowableValues;
      const map = {}; for (const [op, names] of Object.entries(OPS)) { const hit = allowed ? names.find(x => allowed.includes(x)) : ['on', 'soft', 'off', 'reset'].includes(op) && names[0]; if (hit) map[op] = hit; }
      return { target: a.target, map };
    }
    async function cdrom() {
      const p = await discover(), out = [];
      for (const base of [p.mgr, p.sys]) for (const m of await members((await part(base))?.VirtualMedia?.['@odata.id'])) out.push(await part(m));
      return out.find(m => m?.MediaTypes?.some(t => /CD|DVD/i.test(t))) || null;
    }
    async function logServices() {
      const p = await discover(), out = [];
      for (const base of [p.sys, p.mgr]) for (const m of await members((await part(base))?.LogServices?.['@odata.id'])) { const l = out.some(x => m.endsWith('/' + x.id)) ? null : await part(m); if (l?.Entries) out.push({ id: m.replace(/^\/redfish\/v1\//, ''), label: l.Name && !/^log ?service$/i.test(l.Name) ? l.Name : l.Id, entries: l.Entries['@odata.id'] }); }
      return out;
    }
    let logs = null, hasMedia = null, bmc = null, extrasAt = 0;
    return {
      interval: 30, mgmtUrl: origin + '/',
      async poll() {
        const p = await discover(), s = await get(p.sys); if (!s) { paths = null; throw new DeviceError('System nicht gefunden'); }
        resetMap = await resets(s);
        if (!bmc) { const m = await part(p.mgr); bmc = { firmware: m?.FirmwareVersion || null, bmcName: m?.Model || m?.Name || 'BMC', canReset: !!m?.Actions?.['#Manager.Reset']?.target }; }
        if ((!logs || hasMedia === null) && Date.now() - extrasAt > 10 * 60e3) {     // many small requests: once, and after a failure not again right away
          extrasAt = Date.now(); logs = await logServices(); hasMedia = !!await cdrom();
        }
        const ch = await part(p.chassis), sensors = []; let watts = null, wattsAvg = null, wattsMax = null;
        const th = await part(ch?.Thermal?.['@odata.id']), pw = await part(ch?.Power?.['@odata.id']);
        for (const t of th?.Temperatures || []) sensors.push({ kind: 'temp', name: t.Name || t.MemberId, value: t.Status?.State === 'Absent' ? null : n(t.ReadingCelsius), unit: '°C', status: stat(t.Status), caution: n(t.UpperThresholdNonCritical), critical: n(t.UpperThresholdCritical) });
        for (const f of th?.Fans || []) sensors.push({ kind: 'fan', name: f.Name || f.FanName || f.MemberId, value: n(f.Reading), unit: /percent/i.test(f.ReadingUnits || '') ? '%' : 'RPM', status: stat(f.Status) });
        const newPsus = pw ? null : (await part(ch?.PowerSubsystem?.['@odata.id']))?.PowerSupplies?.['@odata.id'];      // schema without Power
        const psus = pw?.PowerSupplies || (newPsus ? await contents(newPsus, 8) : []);
        for (const [i, u] of psus.entries()) sensors.push({ kind: 'psu', name: psus.some(o => o !== u && o.Name === u.Name) ? `${u.Name || 'Netzteil'} ${i + 1}` : u.Name || u.MemberId || `Netzteil ${i + 1}`, value: n(u.LastPowerOutputWatts), unit: 'W', info: [u.Model, u.PowerCapacityWatts && u.PowerCapacityWatts + ' W'].filter(Boolean).join(' · ') || null, status: stat(u.Status) });
        const pc = pw?.PowerControl?.[0]; if (pc) { watts = n(pc.PowerConsumedWatts); wattsAvg = n(pc.PowerMetrics?.AverageConsumedWatts); wattsMax = n(pc.PowerMetrics?.MaxConsumedWatts); }
        if (watts === null) watts = n((await part(ch?.EnvironmentMetrics?.['@odata.id']))?.PowerWatts?.Reading);
        if (!th && ch?.Sensors) {        // newer schema without Thermal
          for (const x of await contents(ch.Sensors['@odata.id'], 60)) {
            const kind = { Temperature: 'temp', Rotational: 'fan', Voltage: 'volt', Power: 'power' }[x.ReadingType] || 'other';
            sensors.push({ kind, name: x.Name || x.Id, value: n(x.Reading), unit: { Cel: '°C', '{rev}/min': 'RPM', '%': '%', V: 'V', W: 'W' }[x.ReadingUnits] || x.ReadingUnits || null, status: stat(x.Status), caution: n(x.Thresholds?.UpperCaution?.Reading), critical: n(x.Thresholds?.UpperCritical?.Reading) });
          }
        }
        const health = {}; const add = (k, v) => { const l = stat(v); if (v && l !== 'absent') health[k] = l; };
        add('System', s.Status); add('Prozessor', s.ProcessorSummary?.Status); add('Arbeitsspeicher', s.MemorySummary?.Status); add('Gehäuse', ch?.Status);
        const led = typeof s.LocationIndicatorActive === 'boolean' ? s.LocationIndicatorActive : s.IndicatorLED && s.IndicatorLED !== 'Unknown' ? s.IndicatorLED !== 'Off' : null;
        const targets = s.Boot?.['BootSourceOverrideTarget@Redfish.AllowableValues'], ops = Object.keys(resetMap.map);
        const bootDevices = s.Boot ? Object.entries(BOOT).filter(([k]) => !targets || k === 'None' || targets.includes(k)).map(([id, label]) => ({ id, label })) : [];
        return { firmware: bmc.firmware, bmcName: bmc.bmcName, model: [s.Manufacturer, s.Model].filter(Boolean).join(' ') || null, power: { On: 'on', Off: 'off' }[s.PowerState] || 'unknown', uid: led === null ? null : led ? 'on' : 'off', sensors, health, watts, wattsAvg, wattsMax,
          caps: [ops.length && 'power', led !== null && 'uid', bootDevices.length && 'boot', hasMedia && 'media', logs?.length && 'logs', bmc.canReset && 'reset', watts !== null && 'watts'].filter(Boolean), powerOps: ops, bootDevices, logs: (logs || []).map(({ id, label }) => ({ id, label })) };
      },
      async power(op) {
        if (!resetMap?.map[op]) throw new DeviceError('Wird nicht unterstützt');
        // "PushPowerButton" switches a server ON that went off while the sensors were read
        const now = (await get((await discover()).sys))?.PowerState;
        if (op === 'on' ? now === 'On' : now !== 'On') throw new DeviceError(op === 'on' ? 'Server ist schon eingeschaltet' : 'Server ist nicht (mehr) eingeschaltet – abgebrochen');
        await call('POST', resetMap.target, { ResetType: resetMap.map[op] });
      },
      async uid(on) { const p = await discover(), s = await get(p.sys); await call('PATCH', p.sys, typeof s.LocationIndicatorActive === 'boolean' ? { LocationIndicatorActive: on } : { IndicatorLED: on ? 'Lit' : 'Off' }); },
      async bootGet() { const s = await get((await discover()).sys) || {}; return { once: s.Boot?.BootSourceOverrideEnabled === 'Disabled' ? 'None' : s.Boot?.BootSourceOverrideTarget || null, order: s.Boot?.BootOrder || [] }; },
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
        const list = [], refs = []; let next = l.entries;
        for (let i = 0; next && i < 10 && list.length + refs.length < 1000; i++) {
          const j = await get(next); for (const m of j?.Members || []) if (m.Message || m.Created) list.push(m); else if (m['@odata.id']) refs.push(m['@odata.id']);
          next = j?.['Members@odata.nextLink'];
        }
        // every entry a request of its own: only the newest, otherwise a slow BMC is busy for minutes
        if (refs.length) list.push(...await chunked(refs.slice(-60), part));
        return list.map(e => ({ severity: { OK: 'info', Warning: 'warn', Critical: 'crit' }[e.Severity] || 'info', class: e.SensorType || e.EntryType || '', text: e.Message || e.MessageId || '', count: 1, first: e.Created || null, last: e.Created || null })).sort((a, b) => (Date.parse(b.last) || 0) - (Date.parse(a.last) || 0));
      },
      async reset() { const m = await get((await discover()).mgr), a = m?.Actions?.['#Manager.Reset']; if (!a?.target) throw new DeviceError('Wird nicht unterstützt'); const v = a['ResetType@Redfish.AllowableValues']; await call('POST', a.target, { ResetType: !v || v.includes('GracefulRestart') ? 'GracefulRestart' : v.includes('ForceRestart') ? 'ForceRestart' : v[0] }); bmc = null; },
    };
  },
};
