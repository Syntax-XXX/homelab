// Any IPMI 2.0 controller (Fujitsu iRMC, Supermicro, older iDRAC, IBM IMM, Lenovo ...) through ipmitool.
const { execFile } = require('node:child_process');
const { DeviceError } = require('../lib/net');

const UNIT = { 'degrees C': '°C', 'degrees F': '°F', Volts: 'V', Watts: 'W', Amps: 'A', percent: '%' };
const KIND = { '°C': 'temp', '°F': 'temp', RPM: 'fan', V: 'volt', W: 'power' };
const STATE = { ok: 'ok', nc: 'warn', lnc: 'warn', unc: 'warn', cr: 'crit', lcr: 'crit', ucr: 'crit', nr: 'crit', lnr: 'crit', unr: 'crit', ns: 'absent' };
function sensors(out) {
  const r = [];
  for (const line of out.split('\n')) {
    const f = line.split('|').map(x => x.trim()); if (f.length < 5) continue;
    const m = /^(-?[\d.]+)\s+(.+)$/.exec(f[4]), unit = m ? UNIT[m[2]] || m[2] : null;
    const status = STATE[f[2]] || 'unknown';
    r.push({ kind: KIND[unit] || (/^(psu|ps\d|power supply)/i.test(f[0]) ? 'psu' : 'other'), name: f[0], value: m ? +m[1] : null, unit, status: status === 'ok' && !m && /no reading/i.test(f[4]) ? 'absent' : status });
  }
  return r;
}
function watts(list, wanted) {
  const w = list.filter(s => s.unit === 'W' && s.value !== null);
  const pick = wanted ? w.find(s => s.name.toLowerCase() === wanted.toLowerCase()) : w.find(s => /^(total[ _]?power|pwr consumption|power meter|system[ _]?power|sys[ _]?power|total_power)$/i.test(s.name));
  if (pick || wanted) return pick?.value ?? null;
  const psu = w.filter(s => /^(psu?\s*\d|power supply \d)/i.test(s.name));
  return psu.length ? psu.reduce((a, s) => a + s.value, 0) : null;
}
const worst = l => ['crit', 'warn', 'ok'].find(x => l.some(s => s.status === x)) || 'unknown';
const GROUP = { temp: 'Temperatur', fan: 'Lüfter', volt: 'Spannung', psu: 'Netzteile' };
function sel(out) {
  return out.split('\n').map(l => l.split('|').map(x => x.trim())).filter(f => f.length >= 5).map(f => {
    const d = /^(\d\d)\/(\d\d)\/(\d{2,4})$/.exec(f[1]), text = [f[3], f[4], f[5]].filter(Boolean).join(' · ');
    const t = d ? `${d[3].length === 2 ? '20' + d[3] : d[3]}-${d[1]}-${d[2]} ${f[2].slice(0, 5)}` : null;
    return { severity: /deasserted/i.test(text) ? 'repaired' : /non-recoverable|critical|fail|uncorrect/i.test(text) ? 'crit' : /non-critical|going (low|high)|lost|redundancy|correctable/i.test(text) ? 'warn' : 'info', class: f[3], text, count: 1, first: t, last: t };
  }).reverse();
}
const BOOT = [['none', 'Normal'], ['pxe', 'Netzwerk (PXE)'], ['disk', 'Festplatte'], ['cdrom', 'CD/DVD'], ['bios', 'BIOS-Setup']].map(([id, label]) => ({ id, label }));

module.exports = {
  id: 'ipmi', name: 'IPMI 2.0', kind: 'server', desc: 'Fujitsu iRMC, Supermicro, Dell iDRAC, IBM/Lenovo IMM und jeder andere BMC mit „IPMI over LAN“',
  fields: [
    { key: 'host', label: 'Adresse', type: 'text', required: true, address: true, help: 'IP oder Name des BMC. IPMI over LAN muss dort eingeschaltet sein.' },
    { key: 'port', label: 'UDP-Port', type: 'number', default: 623, address: true },
    { key: 'user', label: 'Benutzer', type: 'text', required: true, default: 'admin' },
    { key: 'password', label: 'Passwort', type: 'password', required: true },
    { key: 'iface', label: 'Protokoll', type: 'select', default: 'lanplus', options: [{ value: 'lanplus', label: 'IPMI 2.0 (lanplus)' }, { value: 'lan', label: 'IPMI 1.5 (lan, unverschlüsselt)' }] },
    { key: 'cipher', label: 'Cipher Suite', type: 'number', help: 'Leer lassen. Alte BMCs brauchen manchmal 3.' },
    { key: 'level', label: 'Rechte', type: 'select', default: 'ADMINISTRATOR', options: [{ value: 'ADMINISTRATOR', label: 'Administrator' }, { value: 'OPERATOR', label: 'Operator' }] },
    { key: 'bmcName', label: 'Bezeichnung', type: 'text', default: 'BMC', help: 'z. B. iRMC' },
    { key: 'wattSensor', label: 'Watt-Sensor', type: 'text', help: 'Leer = automatisch' },
  ],
  validate(c) { if (/^-/.test(c.host)) throw Object.assign(new Error('Ungültige Adresse'), { status: 400 }); },
  create(cfg) {
    // the password goes through the environment (-E), never onto the command line
    let suite = cfg.cipher ?? '';
    const run = (args, timeout) => new Promise((resolve, reject) => execFile('ipmitool',
      ['-I', cfg.iface || 'lanplus', '-H', cfg.host, '-p', String(cfg.port || 623), '-U', cfg.user, '-L', cfg.level || 'ADMINISTRATOR', ...(suite !== '' ? ['-C', String(suite)] : []), '-E', ...args],
      { env: { PATH: process.env.PATH, HOME: '/tmp', IPMI_PASSWORD: cfg.password }, timeout, maxBuffer: 4 << 20 }, (e, out, se) => {
        if (!e) {
          // BMC does not list its cipher suites: ipmitool then waits 10 s before EVERY command and falls back to 3
          if (suite === '' && /unable to get channel cipher suites/i.test(String(se))) suite = 3;
          return resolve(String(out));
        }
        const msg = String(se || '').split('\n').filter(l => l && !/HPM\.x/.test(l)).pop() || (e.code === 'ENOENT' ? 'ipmitool ist nicht installiert' : e.killed ? 'BMC antwortet nicht' : e.message);
        reject(new DeviceError(msg.trim(), /password|HMAC|unauthorized|invalid user|RAKP 2|privilege/i.test(String(se)) ? 'auth' : undefined, { detail: String(se || '') }));
      }));
    // ipmitool starts with cipher suite 17; older BMCs only know 3
    const ipmi = (args, timeout = 40000) => run(args, timeout).catch(e => {
      if (suite !== '' || (cfg.iface || 'lanplus') !== 'lanplus' || !/invalid (authentication|integrity|confidentiality) algorithm|no matching cipher|cipher suite/i.test(e.detail || '')) throw e;
      suite = 3; return run(args, timeout);
    });
    let info = null, dcmi = null;
    return {
      interval: 20,
      async poll() {
        const st = await ipmi(['chassis', 'power', 'status']);
        if (!info) {
          info = { firmware: null, model: null };
          try { info.firmware = /Firmware Revision\s*:\s*(\S+)/.exec(await ipmi(['mc', 'info']))?.[1] || null; } catch {}
          try { const f = await ipmi(['fru', 'print', '0']); info.model = [/Product Manufacturer\s*:\s*(.+)/.exec(f)?.[1], /Product Name\s*:\s*(.+)/.exec(f)?.[1]].filter(Boolean).map(s => s.trim()).join(' ') || null; } catch {}
        }
        const list = sensors(await ipmi(['sdr', 'elist', 'full']));
        let w = watts(list, cfg.wattSensor);
        if (w === null && dcmi !== false) { try { const m = /Instantaneous power reading:\s*(\d+)\s*Watts/i.exec(await ipmi(['dcmi', 'power', 'reading'], 10000)); dcmi = !!m; w = m ? +m[1] : null; } catch { dcmi = false; } }
        const health = {}; for (const [k, label] of Object.entries(GROUP)) { const l = list.filter(s => s.kind === k && s.status !== 'absent'); if (l.length) health[label] = worst(l); }
        return { ...info, bmcName: cfg.bmcName || 'BMC', power: /is on/i.test(st) ? 'on' : /is off/i.test(st) ? 'off' : 'unknown', sensors: list, health, watts: w, uid: null,
          caps: ['power', 'uid', 'boot', 'logs', 'reset', ...(w !== null ? ['watts'] : [])], powerOps: ['on', 'soft', 'off', 'reset', 'cycle'], bootDevices: BOOT, logs: [{ id: 'sel', label: 'Ereignisprotokoll (SEL)' }] };
      },
      async power(op) { await ipmi(['chassis', 'power', op], 30000); },
      async uid(on) { await ipmi(['chassis', 'identify', on ? 'force' : '0']); },
      async bootGet() { const o = await ipmi(['chassis', 'bootparam', 'get', '5']); return { once: /Boot Device Selector\s*:\s*(.+)/.exec(o)?.[1].trim() || null, order: [] }; },
      async bootSet(d) { if (!BOOT.some(b => b.id === d)) throw new DeviceError('Ungültiges Startgerät'); await ipmi(['chassis', 'bootdev', d]); },
      async log() { return sel(await ipmi(['sel', 'elist'], 90000)); },
      async reset() { await ipmi(['mc', 'reset', 'cold']); },
    };
  },
  _test: { sensors, watts, sel },
};
