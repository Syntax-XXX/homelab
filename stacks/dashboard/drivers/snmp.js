// Read-only SNMP for switches, routers, access points, UPS, printers, NAS ... (net-snmp tools)
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isIPv6 } = require('node:net');
const { DeviceError } = require('../lib/net');

const SYS = { descr: '.1.3.6.1.2.1.1.1.0', uptime: '.1.3.6.1.2.1.1.3.0', name: '.1.3.6.1.2.1.1.5.0' };
const IF = { type: '.1.3.6.1.2.1.2.2.1.3', descr: '.1.3.6.1.2.1.2.2.1.2', oper: '.1.3.6.1.2.1.2.2.1.8', in32: '.1.3.6.1.2.1.2.2.1.10', out32: '.1.3.6.1.2.1.2.2.1.16', name: '.1.3.6.1.2.1.31.1.1.1.1', in64: '.1.3.6.1.2.1.31.1.1.1.6', out64: '.1.3.6.1.2.1.31.1.1.1.10', speed: '.1.3.6.1.2.1.31.1.1.1.15' };
const UPS = { battery: '.1.3.6.1.2.1.33.1.2.4.0', minutes: '.1.3.6.1.2.1.33.1.2.3.0', status: '.1.3.6.1.2.1.33.1.2.1.0', load: '.1.3.6.1.2.1.33.1.4.4.1.5', watts: '.1.3.6.1.2.1.33.1.4.4.1.4' };
// -On -Oe -Ot -Oq -OU: ".1.3.6... value"
function parse(out) {
  const r = {};
  for (const m of out.matchAll(/^(\.[\d.]+) ("(?:[^"\\]|\\.)*"|.*)$/gm)) { const v = m[2].trim(); if (!/^No (Such|more)/i.test(v)) r[m[1]] = v.startsWith('"') ? v.slice(1, -1).replace(/\\(.)/g, '$1') : v; }
  return r;
}
const num = v => (v === undefined || !/^-?\d+$/.test(v) ? null : +v);
const column = (t, oid) => Object.fromEntries(Object.entries(t).filter(([k]) => k.startsWith(oid + '.')).map(([k, v]) => [k.slice(oid.length + 1), v]));
function rate(now, prev, dt, bits) { if (now === undefined || prev === undefined || !(dt > 0)) return null; let d = BigInt(now) - BigInt(prev); if (d < 0n) { if (bits !== 32) return null; d += 1n << 32n; } return Number(d) / dt; }
const quote = s => '"' + String(s).replace(/(["\\])/g, '\\$1') + '"';

module.exports = {
  id: 'snmp', name: 'SNMP', kind: 'network', desc: 'Switches, Router, Access Points, USV, NAS, Drucker: Ports, Durchsatz, Laufzeit (nur lesen)',
  fields: [
    { key: 'host', label: 'Adresse', type: 'text', required: true, address: true },
    { key: 'port', label: 'UDP-Port', type: 'number', default: 161, address: true },
    { key: 'version', label: 'Version', type: 'select', default: '2c', options: [{ value: '2c', label: 'v2c (Community)' }, { value: '1', label: 'v1 (Community)' }, { value: '3', label: 'v3 (Benutzer, verschlüsselt)' }] },
    { key: 'community', label: 'Community', type: 'password', help: 'Für v1 und v2c. Leer = public' },
    { key: 'user', label: 'Benutzer (v3)', type: 'text' },
    { key: 'authProto', label: 'Anmeldung (v3)', type: 'select', default: 'SHA', options: ['SHA', 'SHA-256', 'MD5'].map(v => ({ value: v, label: v })) },
    { key: 'authPass', label: 'Passwort (v3)', type: 'password' },
    { key: 'privProto', label: 'Verschlüsselung (v3)', type: 'select', default: 'AES', options: ['AES', 'DES'].map(v => ({ value: v, label: v })) },
    { key: 'privPass', label: 'Schlüssel (v3)', type: 'password' },
  ],
  validate(c) {
    if (/^-|[\s/@,]/.test(c.host)) throw Object.assign(new Error('Ungültige Adresse'), { status: 400 });
    for (const k of ['community', 'authPass', 'privPass']) if (/[\r\n]/.test(c[k] || '')) throw Object.assign(new Error('Ungültige Zeichen im Passwort'), { status: 400 });
    if (c.version === '3' && c.privPass && !c.authPass) throw Object.assign(new Error('SNMP v3: Verschlüsselung geht nur zusammen mit einem Passwort'), { status: 400 });
    if (c.version === '3') for (const k of ['authPass', 'privPass']) if (c[k] && c[k].length < 8) throw Object.assign(new Error('SNMP v3: Passwort und Schlüssel brauchen mindestens 8 Zeichen'), { status: 400 });
    if (c.version === '3' && !c.user) throw Object.assign(new Error('SNMP v3 braucht einen Benutzer'), { status: 400 });
  },
  create(cfg) {
    // secrets go into a private snmp.conf, never onto the command line
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-snmp-'));
    const conf = [`defVersion ${cfg.version || '2c'}`];
    if (cfg.version === '3') {
      conf.push(`defSecurityName ${quote(cfg.user)}`, `defSecurityLevel ${cfg.authPass ? (cfg.privPass ? 'authPriv' : 'authNoPriv') : 'noAuthNoPriv'}`);
      if (cfg.authPass) conf.push(`defAuthType ${cfg.authProto || 'SHA'}`, `defAuthPassphrase ${quote(cfg.authPass)}`);
      if (cfg.privPass) conf.push(`defPrivType ${cfg.privProto || 'AES'}`, `defPrivPassphrase ${quote(cfg.privPass)}`);
    } else conf.push(`defCommunity ${quote(cfg.community || 'public')}`);
    fs.writeFileSync(path.join(dir, 'snmp.conf'), conf.join('\n') + '\n', { mode: 0o600 });
    const v6 = cfg.host.replace(/^\[|\]$/g, ''), target = isIPv6(v6) ? `udp6:[${v6}]:${cfg.port || 161}` : `udp:${cfg.host}:${cfg.port || 161}`;
    const run = (tool, oids) => new Promise((resolve, reject) => execFile(tool, ['-m', '', '-On', '-Oq', '-Oe', '-Ot', '-t', '3', '-r', '1', ...(tool === 'snmpbulkwalk' ? ['-Cr20'] : []), target, ...oids],
      { env: { PATH: process.env.PATH, HOME: dir, SNMPCONFPATH: dir, SNMP_PERSISTENT_DIR: dir }, timeout: 40000, maxBuffer: 16 << 20 }, (e, out, se) => {
        if (!e) return resolve(parse(String(out)));
        const m = String(se).trim().split('\n').pop() || '';
        if (e.code === 'ENOENT') return reject(new DeviceError('net-snmp ist nicht installiert'));
        if (/authentication failure|unknown user|decryption|unsupported security level|authorizationerror/i.test(se)) return reject(new DeviceError('SNMP-Anmeldung fehlgeschlagen', 'auth'));
        if (/noSuchName/i.test(se) || /noSuchName/i.test(out)) return resolve(parse(String(out)));
        const some = tool !== 'snmpget' && parse(String(out));          // e.g. "OID not increasing" at the end of a table
        if (some && Object.keys(some).length) return resolve(some);
        const dead = e.killed || /timeout|no response/i.test(m);
        reject(new DeviceError(dead ? 'Keine SNMP-Antwort (Adresse, Community oder Freigabe prüfen)' : `SNMP: ${m || `Fehler ${e.code}`}`, undefined, { dead }));
      }));
    const walk = oid => run(cfg.version === '1' ? 'snmpwalk' : 'snmpbulkwalk', [oid]);
    let prev = null, isUps = null;
    return {
      interval: 30,
      async poll() {
        const s = await run('snmpget', Object.values(SYS)), up = num(s[SYS.uptime]);
        if (prev && up !== null && up < prev.up) prev = null;          // restarted: counters begin at 0
        if (!Object.keys(s).length) throw new DeviceError('Gerät liefert keine SNMP-Systemdaten');
        const t = {}; let dead = 0;         // some devices stay silent for a table they do not have; twice in a row means it is gone
        for (const oid of Object.values(IF)) { try { Object.assign(t, await walk(oid)); dead = 0; } catch (e) { if (e.kind === 'auth' || (e.dead && ++dead > 1)) throw e; } }
        const now = Date.now() / 1000, C = Object.fromEntries(Object.entries(IF).map(([k, o]) => [k, column(t, o)]));
        const ports = Object.keys(C.type).filter(i => ['6', '71', '117'].includes(C.type[i])).sort((a, b) => a - b).map(i => {
          const big = C.in64[i] !== undefined, k = big ? ['in64', 'out64', 64] : ['in32', 'out32', 32], dt = prev ? now - prev.t : 0;
          return { name: C.name[i] || C.descr[i] || `Port ${i}`, up: C.oper[i] === '1', speed: num(C.speed[i]) || null, rx: rate(C[k[0]][i], prev?.C[k[0]][i], dt, k[2]), tx: rate(C[k[1]][i], prev?.C[k[1]][i], dt, k[2]) };
        });
        prev = { t: now, up, C };
        const sensors = []; let watts = null;
        if (isUps !== false) {
          const u = await walk('.1.3.6.1.2.1.33.1').catch(() => null), found = !!u && Object.keys(u).length > 0;
          if (u && !isUps) isUps = found;                 // no answer: ask again next time
          if (found) {
            const first = o => Object.values(column(u, o))[0], st = u[UPS.status];
            sensors.push({ kind: 'other', name: 'Akku', value: num(u[UPS.battery]), unit: '%', status: { 2: 'ok', 3: 'warn', 4: 'crit' }[st] || 'unknown' }, { kind: 'other', name: 'Restlaufzeit', value: num(u[UPS.minutes]), unit: 'min', status: 'ok' }, { kind: 'other', name: 'Auslastung', value: num(first(UPS.load)), unit: '%', status: 'ok' });
            watts = Object.values(column(u, UPS.watts)).map(num).filter(x => x !== null).reduce((a, b) => (a ?? 0) + b, null);
          }
        }
        return { model: (s[SYS.descr] || '').split(/\r?\n/)[0].slice(0, 160) || null, bmcName: s[SYS.name] || null, uptime: up === null ? null : up / 100, ports, sensors, watts, caps: watts !== null ? ['watts'] : [], powerOps: [] };
      },
      close() { fs.rmSync(dir, { recursive: true, force: true }); },
    };
  },
  _test: { parse, rate },
};
