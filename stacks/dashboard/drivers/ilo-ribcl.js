// HP iLO 3 (G6/G7) and iLO 4 (Gen8/Gen9) over RIBCL: XML posted to https://<ilo>/ribcl.
const { DeviceError, request } = require('../lib/net');

const unesc = s => s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[\da-f]+);/gi, (m, e) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[e.toLowerCase()]
  ?? String.fromCodePoint(Math.min(0x10ffff, /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)))));
const escAttr = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// iLO answers with several XML documents in a row, is sloppy about whitespace and forgets to escape quotes inside values
// (known from python-hpilo) -> tolerant parser. A quote only ends a value if an attribute or the end of the tag follows.
const VALUE = String.raw`"(?:[^"]|"(?!\s*(?:\/?>|[\w.:-]+\s*=)))*"|'[^']*'`;
const TAG = new RegExp(String.raw`<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:${VALUE}))*)\s*(\/?)>`, 'g');
const ATTR = new RegExp(String.raw`([\w.:-]+)\s*=\s*(${VALUE})`, 'g');
function parse(xml) {
  const root = { tag: '#', a: {}, c: [] }, stack = [root];
  for (const m of xml.matchAll(TAG)) {
    if (!m[2]) continue;
    const tag = m[2].toUpperCase();
    if (m[1]) { const i = stack.findLastIndex(n => n.tag === tag); if (i > 0) stack.length = i; continue; }
    const node = { tag, a: {}, c: [] };
    for (const x of m[3].matchAll(ATTR)) node.a[x[1].toUpperCase()] = unesc(x[2].slice(1, -1).replace(/[\0-\x08\x0b\x0c\x0e-\x1f]/g, ''));
    stack.at(-1).c.push(node);
    if (!m[4]) stack.push(node);
  }
  return root;
}
const find = (n, tag) => { for (const c of n?.c || []) { if (c.tag === tag) return c; const f = find(c, tag); if (f) return f; } return null; };
const all = (n, tag, out = []) => { for (const c of n?.c || []) { if (c.tag === tag) out.push(c); all(c, tag, out); } return out; };
const val = (n, tag) => { const c = n?.c.find(x => x.tag === tag); return c ? c.a.VALUE?.trim() : undefined; };
const num = v => { const m = /^-?\d+(\.\d+)?/.exec(v ?? ''); return m ? +m[0] : null; };

function level(s) {
  s = (s || '').toLowerCase();
  if (/not (present|installed)|absent|^n\/a$/.test(s)) return 'absent';
  if (/^(ok|good(,.*)?|redundant|fully redundant)$/.test(s)) return 'ok';        // "Good, In Use", "Good, Standby"
  if (/predictive/.test(s)) return 'warn';
  if (/fail|fault|critical|bad|error|voltage lost/.test(s)) return 'crit';
  if (/degraded|not redundant|mismatch|caution|warn|non-?redundant|unplugged/.test(s)) return 'warn';
  return 'unknown';
}
const SUB = { FANS: 'Lüfter', TEMPERATURE: 'Temperatur', POWER_SUPPLIES: 'Netzteile', VRM: 'Spannungsregler', DRIVE: 'Laufwerke', STORAGE: 'Speicher', BATTERY: 'Batterie', PROCESSOR: 'Prozessor', PROCESSORS: 'Prozessor', MEMORY: 'Arbeitsspeicher', NETWORK: 'Netzwerk', BIOS_HARDWARE: 'BIOS/Hardware' };
const RANK = { absent: 0, unknown: 1, ok: 2, warn: 3, crit: 4 };

function health(doc) {
  const d = find(doc, 'GET_EMBEDDED_HEALTH_DATA') || find(doc, 'GET_EMBEDDED_HEALTH');
  if (!d) return null;
  const sensors = [], sub = {}, limit = v => num(v) || null;      // 0 = no threshold
  const part = tag => d.c.find(x => x.tag === tag);              // direct children only: HEALTH_AT_A_GLANCE uses the same names again
  for (const f of all(part('FANS'), 'FAN')) sensors.push({ kind: 'fan', name: val(f, 'LABEL') || 'Lüfter', value: num(val(f, 'SPEED')), unit: '%', status: level(val(f, 'STATUS')) });
  for (const t of all(part('TEMPERATURE'), 'TEMP')) {
    const value = num(val(t, 'CURRENTREADING')), st = level(val(t, 'STATUS'));
    // sockets without CPU/DIMM report "n/a"
    sensors.push({ kind: 'temp', name: val(t, 'LABEL') || 'Sensor', where: val(t, 'LOCATION') || null, value, unit: '°C', status: value === null ? 'absent' : st, caution: limit(val(t, 'CAUTION')), critical: limit(val(t, 'CRITICAL')) });
  }
  for (const p of all(part('POWER_SUPPLIES'), 'SUPPLY')) {
    const present = val(p, 'PRESENT'), st = level(val(p, 'STATUS') ?? val(p, 'SUPPLY_STATUS'));
    sensors.push({ kind: 'psu', name: val(p, 'LABEL') || val(p, 'SUPPLY_LABEL') || 'Netzteil', value: null, unit: null, info: [val(p, 'MODEL'), val(p, 'CAPACITY')].filter(x => x && !/^n\/a\b/i.test(x)).join(' · ') || null, status: /^no$/i.test(present || '') ? 'absent' : st });
  }
  for (const s of part('HEALTH_AT_A_GLANCE')?.c || []) {
    if (!('STATUS' in s.a)) continue;            // REDUNDANCY lines are not a fault on single-PSU machines
    const k = SUB[s.tag] || s.tag, l = level(s.a.STATUS);
    if (l !== 'absent' && RANK[l] >= RANK[sub[k] ?? 'absent']) sub[k] = l;
  }
  return { sensors, health: sub, watts: num(val(find(d, 'POWER_SUPPLY_SUMMARY'), 'PRESENT_POWER_READING')) };
}

// "05/06/2011 22:41" is iLO local time without a zone: keep it as text in ISO order
const when = s => { const m = /^(\d\d)\/(\d\d)\/(\d{4}) (\d\d:\d\d)/.exec(s || ''); return m ? `${m[3]}-${m[1]}-${m[2]} ${m[4]}` : null; };
const SEV = { informational: 'info', caution: 'warn', critical: 'crit', repaired: 'repaired' };
const events = doc => all(find(doc, 'EVENT_LOG'), 'EVENT').map(e => ({ severity: SEV[(e.a.SEVERITY || '').toLowerCase()] || 'info', class: e.a.CLASS || '', text: (e.a.DESCRIPTION || '').trim(), count: num(e.a.COUNT) ?? 1, first: when(e.a.INITIAL_UPDATE), last: when(e.a.LAST_UPDATE) })).reverse();

const POWER = {
  on: '<SET_HOST_POWER HOST_POWER="Yes"/>', soft: '<PRESS_PWR_BTN/>', off: '<HOLD_PWR_BTN/>', reset: '<RESET_SERVER/>', cycle: '<COLD_BOOT_SERVER/>',
};
const BOOT = [['NORMAL', 'Normal'], ['CDROM', 'CD/DVD (auch virtuell)'], ['HDD', 'Festplatte'], ['NETWORK', 'Netzwerk (PXE)'], ['RBSU', 'BIOS-Setup (RBSU)'], ['USB', 'USB']].map(([id, label]) => ({ id, label }));

module.exports = {
  id: 'ilo-ribcl', name: 'HP iLO 3 / iLO 4', kind: 'server', desc: 'ProLiant G6, G7, Gen8 und Gen9 über RIBCL (HTTPS)',
  fields: [
    { key: 'host', label: 'Adresse', type: 'text', required: true, address: true, help: 'IP oder Name des iLO, nicht des Servers' },
    { key: 'port', label: 'HTTPS-Port', type: 'number', default: 443, address: true },
    { key: 'user', label: 'Benutzer', type: 'text', required: true, default: 'Administrator' },
    { key: 'password', label: 'Passwort', type: 'password', required: true },
  ],
  validate(c) {
    if (/[\s/@?#\\]/.test(c.host)) throw Object.assign(new Error('Ungültige Adresse'), { status: 400 });
    if (/["\r\n]/.test(c.password)) throw Object.assign(new Error('Das iLO-Passwort darf kein Anführungszeichen (") enthalten – RIBCL kann es nicht übertragen'), { status: 400 });
  },
  create(cfg, ctx) {
    const host = cfg.host.includes(':') && !cfg.host.startsWith('[') ? `[${cfg.host}]` : cfg.host, port = cfg.port || 443;
    const base = `https://${host}${port === 443 ? '' : ':' + port}`;
    async function run(block, mode, inner, { want, timeout = 45000 } = {}) {
      // the password must NOT be XML-escaped: iLO does not unescape it
      const xml = `<RIBCL VERSION="2.0">\r\n<LOGIN USER_LOGIN="${escAttr(cfg.user)}" PASSWORD="${cfg.password}">\r\n<${block} MODE="${mode}">\r\n${inner}\r\n</${block}>\r\n</LOGIN>\r\n</RIBCL>\r\n`;
      const r = await request(base + '/ribcl', { method: 'POST', parts: ['<?xml version="1.0"?>\r\n', xml], headers: { 'Content-Type': 'text/xml' }, timeout, legacy: true, pin: ctx.pin });
      if (r.status === 404) throw new DeviceError('Kein RIBCL unter dieser Adresse – ist das wirklich ein iLO 3 oder 4?');
      if (r.status === 401) throw new DeviceError('iLO-Anmeldung fehlgeschlagen', 'auth');
      if (r.status !== 200) throw new DeviceError(`iLO antwortet mit HTTP ${r.status}`);
      const doc = parse(r.body.toString('latin1'));
      const res = all(doc, 'RESPONSE');
      if (!res.length) throw new DeviceError('Keine gültige RIBCL-Antwort');
      const bad = res.map(x => ({ code: parseInt(x.a.STATUS, 16), msg: x.a.MESSAGE || '' })).find(x => x.code !== 0);
      if (bad) {
        if ([0x5f, 0x0a].includes(bad.code) || /login (failed|credentials|name was not found)|logged-?on user/i.test(bad.msg)) throw new DeviceError('iLO-Anmeldung fehlgeschlagen', 'auth');
        if (!want || !find(doc, want)) throw new DeviceError(`iLO: ${bad.msg || 'Fehler 0x' + bad.code.toString(16)}`, [0x3c, 0x01].includes(bad.code) || /syntax error|not supported/i.test(bad.msg) ? 'unsupported' : undefined, { ribcl: true });
      }
      doc.failed = !!bad;
      return doc;
    }
    const onOff = v => (/^on$/i.test(v || '') ? 'on' : /^off$/i.test(v || '') ? 'off' : null);
    const state = async () => onOff(find(await run('SERVER_INFO', 'read', '<GET_HOST_POWER_STATUS/>', { want: 'GET_HOST_POWER' }), 'GET_HOST_POWER')?.a.HOST_POWER) || 'unknown';
    const optional = async (inner, want) => { try { return await run('SERVER_INFO', 'read', inner, { want }); } catch (e) { if (!e.ribcl) throw e; return null; } };
    let info = null, slow = null, slowAt = 0, noWattsUntil = 0, single = false;
    // One login for all quick values: every login costs a TLS handshake and a line in the iLO event log.
    async function quick() {
      const noWatts = Date.now() < noWattsUntil;
      if (!single) {
        const doc = await optional('<GET_HOST_POWER_STATUS/><GET_UID_STATUS/>' + (noWatts ? '' : '<GET_POWER_READINGS/>'), 'GET_HOST_POWER');
        if (doc && !doc.failed) return doc;
        single = true;                                  // this firmware lacks one of them: ask one by one from now on
      }
      const parts = [await run('SERVER_INFO', 'read', '<GET_HOST_POWER_STATUS/>', { want: 'GET_HOST_POWER' }), await optional('<GET_UID_STATUS/>', 'GET_UID_STATUS')];
      if (!noWatts) { const p = await optional('<GET_POWER_READINGS/>', 'GET_POWER_READINGS'); if (p) parts.push(p); else { noWattsUntil = Date.now() + 3600e3; single = false; } }   // no licence or not supported
      return { c: parts.filter(Boolean) };
    }
    return {
      interval: 30, mgmtUrl: base + '/',
      async poll() {
        if (!info) {
          const fw = find(await run('RIB_INFO', 'read', '<GET_FW_VERSION/>', { want: 'GET_FW_VERSION' }), 'GET_FW_VERSION')?.a || {};
          let model = null; try { model = val(find(await run('SERVER_INFO', 'read', '<GET_PRODUCT_NAME/>', { want: 'GET_PRODUCT_NAME' }), 'GET_PRODUCT_NAME'), 'PRODUCT_NAME') || null; } catch (e) { if (e.kind === 'auth') throw e; }
          info = { firmware: [fw.FIRMWARE_VERSION, fw.FIRMWARE_DATE].filter(Boolean).join(' · ') || null, bmcName: (fw.MANAGEMENT_PROCESSOR || 'iLO').replace(/^iLO(\d)/, 'iLO $1'), licence: fw.LICENSE_TYPE || null, model };
        }
        const q = await quick(), out = { ...info, power: onOff(find(q, 'GET_HOST_POWER')?.a.HOST_POWER) || 'unknown', uid: onOff(find(q, 'GET_UID_STATUS')?.a.UID) };
        // the health tree takes an iLO 3 several seconds
        if (Date.now() - slowAt > 55000) {
          try { slow = health(await run('SERVER_INFO', 'read', '<GET_EMBEDDED_HEALTH/>', { want: 'GET_EMBEDDED_HEALTH_DATA', timeout: 90000 })); }
          catch (e) { if (!e.ribcl) throw e; slow = null; }      // not available right now, e.g. while the server starts
          slowAt = Date.now();
        }
        Object.assign(out, slow && { sensors: slow.sensors, health: slow.health, watts: slow.watts });
        const p = find(q, 'GET_POWER_READINGS'), w = num(val(p, 'PRESENT_POWER_READING'));
        if (w !== null) out.watts = w;
        if (p) { out.wattsAvg = num(val(p, 'AVERAGE_POWER_READING')); out.wattsMax = num(val(p, 'MAXIMUM_POWER_READING')); }
        out.caps = ['power', 'uid', 'boot', 'media', 'logs', 'reset', ...(out.watts != null ? ['watts'] : [])];
        out.powerOps = Object.keys(POWER); out.bootDevices = BOOT; out.logs = [{ id: 'iml', label: 'IML (Hardware)' }, { id: 'ilo', label: 'iLO-Ereignisse' }];
        return out;
      },
      async power(op) {
        // Reading all sensors can take a minute. If the server went off meanwhile, the power button would switch it ON again.
        const now = await state();
        if (op === 'on' ? now === 'on' : now !== 'on') throw new DeviceError(op === 'on' ? 'Server ist schon eingeschaltet' : 'Server ist nicht (mehr) eingeschaltet – abgebrochen');
        await run('SERVER_INFO', 'write', POWER[op]);
      },
      async uid(on) { await run('SERVER_INFO', 'write', `<UID_CONTROL UID="${on ? 'Yes' : 'No'}"/>`); },
      async bootGet() {
        const o = find(await run('SERVER_INFO', 'read', '<GET_ONE_TIME_BOOT/>', { want: 'ONE_TIME_BOOT' }), 'ONE_TIME_BOOT') ;
        const type = find(o, 'BOOT_TYPE'); let order = [];
        try { order = all(find(await run('SERVER_INFO', 'read', '<GET_PERSISTENT_BOOT/>', { want: 'PERSISTENT_BOOT' }), 'PERSISTENT_BOOT'), 'DEVICE').map(d => (d.a.DISPLAY_NAME || d.a.DESCRIPTION || d.a.VALUE || '').replace(/\s+/g, ' ').trim()).filter(Boolean); } catch (e) { if (e.kind === 'auth') throw e; }
        return { once: type?.a.VALUE || type?.a.DEVICE || null, order };
      },
      async bootSet(device) { if (!BOOT.some(b => b.id === device)) throw new DeviceError('Ungültiges Startgerät'); await run('SERVER_INFO', 'write', `<SET_ONE_TIME_BOOT VALUE="${device}"/>`); },
      async mediaGet() { const v = find(await run('RIB_INFO', 'read', '<GET_VM_STATUS DEVICE="CDROM"/>', { want: 'GET_VM_STATUS' }), 'GET_VM_STATUS')?.a || {}; return { inserted: /^yes$/i.test(v.IMAGE_INSERTED || ''), url: v.IMAGE_URL || null, bootOption: v.BOOT_OPTION || null }; },
      async mediaInsert(url, bootOnce) {
        await run('RIB_INFO', 'write', `<INSERT_VIRTUAL_MEDIA DEVICE="CDROM" IMAGE_URL="${escAttr(url)}"/>`);
        await run('RIB_INFO', 'write', `<SET_VM_STATUS DEVICE="CDROM"><VM_BOOT_OPTION VALUE="${bootOnce ? 'BOOT_ONCE' : 'CONNECT'}"/><VM_WRITE_PROTECT VALUE="YES"/></SET_VM_STATUS>`);
      },
      async mediaEject() { await run('RIB_INFO', 'write', '<EJECT_VIRTUAL_MEDIA DEVICE="CDROM"/>'); },
      async log(which) { return events(which === 'ilo' ? await run('RIB_INFO', 'read', '<GET_EVENT_LOG/>', { want: 'EVENT_LOG', timeout: 90000 }) : await run('SERVER_INFO', 'read', '<GET_EVENT_LOG/>', { want: 'EVENT_LOG', timeout: 90000 })); },
      async reset() { info = null; await run('RIB_INFO', 'write', '<RESET_RIB/>'); },
    };
  },
  _test: { parse, health, events, find },
};
