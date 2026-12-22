// Auswertung des Zustands: Geräte, Befunde, laufende Aktionen. Keine Hersteller- oder Treibernamen, alles folgt aus caps/kind/driverName.
'use strict';
let S = null;                 // letzter Zustand von /api/state
let lastOk = 0, failSince = 0;

// ---------- Geräte
const servers = () => {
  const list = arr(S?.servers).slice(), seen = new Set(list.map(x => x.node).filter(Boolean));
  for (const n of Object.keys(S?.nodes || {})) if (!seen.has(n)) list.push({ id: n, node: n, name: n, driver: null, caps: [], online: null, power: null });
  return list.sort((a, b) => String(a.id).localeCompare(String(b.id), 'de', { numeric: true }));
};
const storages = () => S?.storages ? arr(S.storages) : S?.nas ? [{ id: 'nas', ...S.nas }] : [];
const things = () => arr(S?.things);
const devices = () => [...servers().map(d => ({ ...d, group: 'server' })), ...storages().map(d => ({ ...d, group: 'storage' })), ...things().map(d => ({ ...d, group: 'thing' }))];
const deviceById = id => devices().find(d => d.id === id);
const devName = d => d.name || d.id;
// Kennung und Knoten nur, wenn sie nicht schon im Namen stehen
const devIds = d => [...new Set([d.id, d.node])].filter(x => x && x !== devName(d));
const devHref = d => `#/${d.group === 'server' || !d.group ? 'server' : 'geraete'}/${encodeURIComponent(d.id)}`;
const nodeOf = d => d.node ? S?.nodes?.[d.node] || null : null;
const has = (d, c) => arr(d.caps).includes(c);
const bmcLabel = d => d.bmcName || 'Verwaltungscontroller';
const fresh = (d, ms = 120000) => d.online !== false && num(d.updated) != null && now() - d.updated < ms;
// Watt eines Geräts; ohne eigenen Sensor zählt eine Steckdose, die demselben Knoten zugeordnet ist.
function wattsOf(d) {
  if (has(d, 'watts')) return { w: fresh(d) ? num(d.watts) : null, via: null };
  const plug = d.group !== 'thing' && d.node && things().find(t => t.node === d.node && has(t, 'watts'));
  return plug ? { w: fresh(plug) ? num(plug.watts) : null, via: plug } : null;
}
// Alles mit eigener Messung. dup = hängt an einem Gerät, das selbst misst, zählt also nicht zur Summe.
function meters() {
  const known = new Map(Object.values(Power.data).flatMap(p => arr(p?.servers)).map(x => [x.id, x.inTotal]));   // sagt der Server, sonst aus der Zuordnung ableiten
  const own = new Set(devices().filter(d => d.group !== 'thing' && has(d, 'watts') && d.node).map(d => d.node));
  return devices().filter(d => has(d, 'watts')).map(d => ({ ...d, dup: known.get(d.id) === false || known.get(d.id) !== true && d.group === 'thing' && own.has(d.node) }));
}

const HEALTH_BAD = { warn: 1, crit: 2 };
const isOff = d => d.power === 'off' && (d.online !== false || !d.error);
const isBad = s => /fail|crit|crash|degrad|error|bad|fault|abnormal/i.test(s || '');
const isGood = s => /^(passed|ok|normal|good|healthy|initialized)$/i.test(s || '');
const goodCls = s => isBad(s) ? 'crit' : isGood(s) ? 'ok' : '';
// Lüfter und Temperaturen eines ausgeschalteten Geräts sind kein Fehler.
const badSensors = d => d.online === false ? [] : arr(d.sensors).filter(x => HEALTH_BAD[x.status] && !(isOff(d) && (x.kind === 'fan' || x.kind === 'temp')));
const badHealth = d => d.online === false ? [] : Object.entries(d.health || {}).filter(([k, v]) => HEALTH_BAD[v] && !(isOff(d) && /fan|temp/i.test(k)));

function devState(d) {
  const n = nodeOf(d), up = !!n?.online;
  if (d.certChanged) return { cls: 'crit', label: 'Zertifikat geändert' };
  if (isOff(d) && !up) return { cls: 'off', label: 'ausgeschaltet' };
  const alarm = Math.max(0, ...badSensors(d).map(x => HEALTH_BAD[x.status]), ...badHealth(d).map(([, v]) => HEALTH_BAD[v]));
  const tint = (cls, label) => alarm > 1 ? { cls: 'crit', label: label + ', Störung' } : alarm ? { cls: cls === 'crit' ? cls : 'warn', label: label + ', Warnung' } : { cls, label };
  if (d.online === false) return up ? { cls: 'warn', label: 'läuft, Verwaltung nicht erreichbar' } : { cls: 'crit', label: 'nicht erreichbar' };
  if (d.online == null) return n ? up ? { cls: 'ok', label: 'läuft' } : { cls: 'warn', label: 'nicht erreichbar' } : { cls: 'off', label: 'noch keine Daten' };
  if (d.power === 'on') return n && !up ? tint('warn', 'an, System antwortet nicht') : tint('ok', d.group === 'thing' ? 'an' : 'läuft');
  if (up) return tint('ok', 'läuft');
  return tint(d.power === 'unknown' ? 'off' : 'ok', d.power === 'unknown' ? 'Zustand unbekannt' : 'erreichbar');
}

// Gäste und Clusterinfos: Sicht des ersten erreichbaren Knotens, sonst letzter bekannter Stand
const primary = () => { const ns = Object.values(S?.nodes || {}); return ns.find(n => n.online && n.slow) || null; };
const cluster = () => primary() || Object.values(S?.nodes || {}).find(n => n.slow) || null;
const guests = () => arr(cluster()?.slow?.guests).slice().sort((a, b) => String(a.node).localeCompare(String(b.node)) || a.vmid - b.vmid);
const guestName = g => g.name || (g.type === 'lxc' ? 'CT ' : 'VM ') + g.vmid;
const guestLocked = g => arr(S?.protect?.guests).map(String).includes(String(g.vmid));
const ctLocked = c => arr(S?.protect?.containers).includes(c.key);
const containers = () => arr(S?.containers);
function ctState(c) {
  if (c.state !== 'running') return { cls: c.state === 'restarting' || c.state === 'dead' ? 'crit' : 'off', label: { exited: 'gestoppt', created: 'nie gestartet', paused: 'pausiert', restarting: 'startet ständig neu', dead: 'defekt' }[c.state] || c.state || 'unbekannt' };
  if (c.health === 'unhealthy') return { cls: 'crit', label: 'läuft, Prüfung schlägt fehl' };
  if (c.health === 'health: starting') return { cls: 'warn', label: 'startet' };
  return { cls: 'ok', label: 'läuft' };
}
const exitCode = c => { const m = /Exited \((\d+)\)/.exec(c.status || ''); return m ? +m[1] : null; };

// Dienststatus: zuerst Uptime Kuma, dann Container, dann Knoten
function svcState(sv) {
  if (sv.pveNode) {
    if (S.nodes?.[sv.pveNode]?.online) return 'ok';
    const d = servers().find(x => x.node === sv.pveNode); if (d && isOff(d)) return 'off';
    return arr(primary()?.slow?.nodes).find(x => x.node === sv.pveNode)?.status === 'online' ? 'ok' : 'crit';
  }
  const k = S.kuma?.[sv.kuma]?.status;
  if (k === 1) return 'ok'; if (k === 0) return 'crit'; if (k === 2) return 'warn'; if (k === 3) return 'info';
  const c = sv.container && containers().find(c => c.key === sv.container);
  return c ? c.state === 'running' ? 'ok' : 'crit' : '';
}
const SVC_LABEL = { ok: 'erreichbar', crit: 'gestört', warn: 'wird geprüft', info: 'Wartung', off: 'Server aus', '': 'nicht überwacht' };

const ifaceLabel = (name, v) => name === 'tailscale0' || v.addr?.startsWith('100.') ? 'Tailscale' : v.addr?.startsWith('10.40.32.') ? 'LAN' : v.addr?.startsWith('192.168.50.') ? 'Storage' : v.usb ? 'USB-LAN' : 'LAN';

// ---------- Befunde: was ist gerade nicht in Ordnung?
const HEALTH_NAMES = { fans: 'Lüfter', fan: 'Lüfter', temperature: 'Temperatur', temperatures: 'Temperatur', temp: 'Temperatur', power: 'Stromversorgung', power_supplies: 'Netzteile', psu: 'Netzteile', processor: 'Prozessor', cpu: 'Prozessor', memory: 'Arbeitsspeicher', storage: 'Speicher', network: 'Netzwerk', bios_hardware: 'BIOS/Hardware', battery: 'Batterie', vrm: 'Spannungsregler', drive: 'Laufwerke', system: 'System' };
const healthName = k => HEALTH_NAMES[k.toLowerCase()] || k;
const sensorVal = x => x.status === 'absent' ? 'nicht bestückt' : num(x.value) == null ? DASH : unit(x.value, x.unit || '', Number.isInteger(x.value) ? 0 : Math.abs(x.value) < 10 ? 2 : 1);
function findings() {
  const out = [], add = (sev, what, text, href) => out.push({ sev, what, text, href });
  const quorum = arr(primary()?.slow?.quorum).find(x => x.type === 'cluster');
  if (quorum && !quorum.quorate) add(2, 'Proxmox-Cluster', 'Kein Quorum. Die Konfiguration ist schreibgeschützt, Gäste lassen sich nicht starten oder ändern, bis genug Knoten wieder da sind.', '#/server');
  const said = new Set();
  for (const d of devices()) {
    const n = nodeOf(d), href = devHref(d), name = devName(d);
    if (d.certChanged) { add(2, name, 'Das TLS-Zertifikat hat sich geändert. Bis zur Prüfung wird keine Verbindung aufgebaut.', href); said.add(d.error); continue; }
    if (isOff(d) && !n?.online) continue;
    if (d.online === false) { add(n?.online || d.group === 'thing' ? 1 : 2, name, (n?.online ? `Verwaltung (${bmcLabel(d)}) nicht erreichbar, das System läuft` : 'Nicht erreichbar') + (d.error ? `: ${d.error}` : ''), href); said.add(d.error); if (!n?.online) continue; }
    else if (n && !n.online && !(d.online && d.power !== 'on' && d.power != null)) add(d.driver ? 2 : 1, name, `Proxmox auf ${d.node} antwortet nicht` + (n.lastSeen ? `, zuletzt gesehen ${ago(n.lastSeen)}` : '') + (d.power === 'on' ? '. Der Server ist eingeschaltet, vielleicht startet er noch.' : '.'), href);
    const bs = badSensors(d);
    for (const x of bs) add(HEALTH_BAD[x.status], name, `${x.name}: ${sensorVal(x)}` + (num(x.critical) != null && x.kind === 'temp' ? ` (kritisch ab ${nf(x.critical)})` : x.status === 'crit' ? ', gestört' : ', auffällig'), href);
    if (!bs.length) for (const [k, v] of badHealth(d)) add(HEALTH_BAD[v], name, `${healthName(k)}: ${v === 'crit' ? 'Störung' : 'Warnung'}`, href);
    if (d.group === 'storage') {
      for (const v of arr(d.volumes)) { if (isBad(v.status)) add(2, name, `Volume ${v.id}: ${v.status}`, href); const p = share(v.used, v.total); if (p >= 90) add(p >= 96 ? 2 : 1, name, `Volume ${v.id} ist zu ${pc(p)} voll`, href); }
      for (const v of arr(d.disks)) if (isBad(v.status) || isBad(v.smart)) add(2, name, `Platte ${v.id}: ${isBad(v.smart) ? 'SMART ' + v.smart : v.status}`, href);
    }
    if (n?.online) {
      for (const k of arr(n.slow?.disks)) if (isBad(k.health)) add(2, name, `Platte ${k.devpath}: SMART ${k.health}`, href);
      const p = share(n.live?.rootfs?.used, n.live?.rootfs?.total); if (p >= 90) add(p >= 96 ? 2 : 1, name, `Systemplatte ist zu ${pc(p)} voll`, href);
      const m = share(n.live?.mem?.used, n.live?.mem?.total); if (m >= 95) add(1, name, `Arbeitsspeicher ist zu ${pc(m)} belegt`, href);
    }
  }
  for (const x of pveStorages()) { const p = share(x.used, x.total); if (x.active && p >= 90) add(p >= 96 ? 2 : 1, 'Speicher ' + x.storage, `zu ${pc(p)} voll${x.shared ? '' : ` (${x.node})`}`, '#/server'); }
  for (const [k, h] of Object.entries(S.hosts || {})) if (h.online === false) { add(2, 'Docker ' + k, 'Host nicht erreichbar' + (h.error ? `: ${h.error}` : ''), '#/container'); said.add('docker'); }
  for (const c of containers()) {
    const st = ctState(c), code = exitCode(c), href = '#/logs/' + c.key.split('/').map(encodeURIComponent).join('/');
    if (st.cls === 'crit') add(2, c.name, `Container ${st.label} (${c.host})`, href);
    else if (code && code !== 143 && code !== 137) add(arr(S.services).some(s => s.container === c.key) ? 2 : 1, c.name, `Container mit Fehlercode ${code} beendet (${c.host})`, href);
  }
  const ctBad = new Set(containers().filter(c => ctState(c).cls === 'crit' || ![null, 0, 137, 143].includes(exitCode(c))).map(c => c.key));
  for (const sv of arr(S.services)) if (!sv.pveNode && svcState(sv) === 'crit' && !ctBad.has(sv.container)) add(2, sv.name, S.kuma?.[sv.kuma]?.status === 0 ? 'Uptime Kuma meldet den Dienst als gestört' : 'Container läuft nicht', sv.container ? '#/logs/' + sv.container : null);
  for (const [k, v] of Object.entries(S.errors || {})) if (v && !said.has(k) && ![...said].some(x => x && x !== 'docker' && (String(v).includes(x)))) add(/^[A-Z]/.test(k) ? 2 : 1, /^[A-Z]/.test(k) ? k : 'Abfrage ' + k, String(v), null);   // groß geschrieben: Meldung des Servers selbst
  return out.sort((a, b) => b.sev - a.sev);
}
// Proxmox-Speicher aller Knoten, gemeinsame nur einmal
function pveStorages() {
  const seen = new Map();
  for (const n of Object.values(S.nodes || {})) for (const x of arr(n.slow?.storage)) {
    const k = x.shared ? x.storage : n.name + '/' + x.storage, old = seen.get(k);
    if (!old || !old.fresh && n.online) seen.set(k, { ...x, node: n.name, fresh: n.online });
  }
  return [...seen.values()].sort((a, b) => (b.total || 0) - (a.total || 0));
}

// ---------- Laufende Aktionen: angezeigt, bis sich der Zustand wirklich ändert oder 90 s um sind
const pending = new Map();
const PEND_MS = 90000;
const pend = (key, label, done) => pending.set(key, { label, done, t: Date.now(), sent: false });
function checkPending() {
  for (const [k, p] of pending) {
    if (!p.sent) continue;
    let ok = false; try { ok = p.done(p); } catch { /* Ziel gerade nicht im Zustand */ }
    if (ok) { pending.delete(k); toast(`${p.label}: erledigt.`); }
    else if (Date.now() - p.t > (p.slow ? 10 * 60000 : PEND_MS)) { pending.delete(k); toast(`${p.label}: nach ${p.slow ? '10 Minuten' : '90 Sekunden'} noch keine Änderung zu sehen. Der Vorgang kann weiterlaufen.`, 'warn'); }
  }
}
const pendHtml = key => { const p = pending.get(key); return p ? `<span class="pend" tabindex="-1" data-k="pend"><span class="pend-b" aria-hidden="true"></span>${esc(p.label)}: ${p.sent ? `${p.slow ? 'läuft noch' : 'warte auf Änderung'} (${Math.round((Date.now() - p.t) / 1000)} s)` : 'wird gesendet …'}</span>` : ''; };
const upSecs = s => { const m = /^Up (?:(Less than a|About an?|\d+)) (second|minute|hour|day|week|month)/.exec(s || ''); return m ? (/^\d/.test(m[1]) ? +m[1] : m[1][0] === 'L' ? 0 : 1) * { second: 1, minute: 60, hour: 3600, day: 86400, week: 604800, month: 2592000 }[m[2]] : null; };

const running = new Set();   // Anfragen unterwegs: ein Doppelklick schickt nichts zweimal
async function act({ dialog, key, label, url, body, done, after, still }) {
  const once = url + JSON.stringify(body);
  if (key && pending.has(key) || running.has(once)) return; running.add(once);   // gilt schon, während der Dialog offen ist
  if (dialog && !await confirmDialog(dialog)) return running.delete(once);
  if (S && still && !still()) { running.delete(once); return toast(`${label}: nicht ausgeführt, der Zustand hat sich inzwischen geändert.`, 'warn'); }
  if (key && pending.has(key)) return running.delete(once);
  if (key) { pend(key, label, done); render(); }
  try {
    const r = await api('POST', url, body);
    const p = key && pending.get(key); if (p) { p.sent = true; p.t = Date.now(); if (r.pending) { p.slow = true; toast(`${label}: angenommen, läuft noch. Das kann einige Minuten dauern.`); } }   // Proxmox-Aufgabe nach 30 s nicht fertig
    if (!key) toast(`${label}: erledigt.`);
    after?.(r); pollNow();
  } catch (e) { if (key) pending.delete(key); toast(`${label}: ${e.message}`, e.status === 409 ? 'warn' : 'bad'); }
  running.delete(once); render();
}

const POWER = {
  on: ['Einschalten', false, 'on'], soft: ['Herunterfahren', false, 'off'], reset: ['Harter Neustart', true, null], cycle: ['Aus und wieder an', true, null], off: ['Hart ausschalten', true, 'off'],
};
const POWER_TEXT = {
  on: 'wird eingeschaltet.', soft: 'bekommt den Befehl zum sauberen Herunterfahren. Das kann ein paar Minuten dauern.',
  reset: 'wird sofort neu gestartet, ohne das Betriebssystem zu beenden. Ungespeicherte Daten gehen verloren.',
  cycle: 'wird stromlos geschaltet und startet dann neu. Ungespeicherte Daten gehen verloren.', off: 'wird sofort ausgeschaltet, ohne das Betriebssystem zu beenden. Ungespeicherte Daten gehen verloren.',
};
// Welche Schaltvorgänge sind gerade sinnvoll und unterstützt?
function powerOps(d) {
  if (!has(d, 'power') || d.certChanged) return [];
  const ops = arr(d.powerOps);
  if (d.power === 'on') return d.online === false ? [] : ['soft', 'reset', 'cycle', 'off'].filter(o => ops.includes(o));
  const canWake = d.power === 'off' || ops.every(o => o === 'on');   // reine Aufweck-Geräte melden oft keinen Zustand
  return canWake && ops.includes('on') && !(d.online === false && d.error && d.power !== 'off') && (d.power === 'off' || !nodeOf(d)?.online) ? ['on'] : [];
}
const devKey = d => 'dev:' + d.id;
const powerButtons = d => pendHtml(devKey(d)) || powerOps(d).map(o => btn(POWER[o][0], 'power', { id: d.id, op: o }, o === 'on' ? 'primary' : POWER[o][1] ? 'danger' : '')).join('');

const actions = {
  login: () => login(), logout: () => logout(), reload: b => reload(b.dataset.url),
  power(b) {
    const d = deviceById(b.dataset.id), op = b.dataset.op; if (!d || !POWER[op]) return;
    const [label, hard, target] = POWER[op], up0 = nodeOf(d)?.live?.uptime, node = nodeOf(d);
    const busy = op === 'on' || !d.node ? [] : guests().filter(g => g.node === d.node && g.status === 'running');
    act({ key: devKey(d), label: `${devName(d)}: ${label}`, url: `/api/devices/${encodeURIComponent(d.id)}/power`, body: { op, confirm: d.id }, still: () => { const x = deviceById(d.id); return x && powerOps(x).includes(op); },
      dialog: { title: `${devName(d)}: ${label}`, text: `${devName(d)} ${POWER_TEXT[op]}`, word: hard ? d.id : null, danger: hard, ok: label,
        warn: busy.length ? `Betroffen ${busy.length === 1 ? 'ist 1 laufender Gast' : `sind ${busy.length} laufende Gäste`}: ${busy.slice(0, 12).map(guestName).join(', ')}${busy.length > 12 ? ` und ${busy.length - 12} weitere` : ''}.` : d.group === 'thing' && d.node && op !== 'on' ? `An diesem Gerät hängt ${d.node}.` : '' },
      done(p) {
        const x = deviceById(d.id); if (target) return x.power === target || target === 'on' && !!nodeOf(x)?.online;
        const n = nodeOf(x); if (x.power === 'off' || node?.online && n && !n.online) p.down = true;
        return p.down ? x.power === 'on' && (!node?.online || n?.online) : num(up0) != null && n?.online && n.live?.uptime < up0;
      } });
  },
  uid(b) {
    const d = deviceById(b.dataset.id), on = b.dataset.on === '1'; if (!d) return;
    act({ key: `uid:${d.id}`, label: `${devName(d)}: Ortungslicht ${on ? 'an' : 'aus'}`, url: `/api/devices/${encodeURIComponent(d.id)}/uid`, body: { on }, done: () => deviceById(d.id).uid === (on ? 'on' : 'off') });
  },
  bmcReset(b) {
    const d = deviceById(b.dataset.id); if (!d) return; const name = bmcLabel(d);
    act({ key: `bmc:${d.id}`, label: `${devName(d)}: ${name} neu starten`, url: `/api/devices/${encodeURIComponent(d.id)}/reset`, body: { confirm: d.id },
      dialog: { title: `${name} von ${devName(d)} neu starten`, text: 'Nur die Verwaltung startet neu, der Server selbst läuft weiter. Sensoren und Schaltfunktionen fehlen für ein bis zwei Minuten.', word: d.id, danger: true, ok: 'Neu starten' },
      done(p) { const x = deviceById(d.id); if (x.online === false) p.down = true; return p.down && x.online; } });
  },
  guest(b) {
    const g = guests().find(x => String(x.vmid) === b.dataset.id), op = b.dataset.op; if (!g || !GUEST[op]) return;
    const [label, text] = GUEST[op], hard = op === 'stop', id = String(g.vmid), up0 = g.uptime;
    act({ key: 'guest:' + id, label: `${guestName(g)}: ${label}`, url: `/api/guests/${encodeURIComponent(id)}`, body: hard ? { op, confirm: id } : { op }, still: () => { const x = guests().find(y => String(y.vmid) === id); return x && guestOps(x).includes(op); },
      dialog: { title: `${guestName(g)} (${id}): ${label}`, text, word: hard ? id : null, danger: hard, ok: label },
      done(p) { const x = guests().find(y => String(y.vmid) === id); if (op === 'start') return x.status === 'running'; if (op !== 'reboot') return x.status !== 'running'; if (x.status !== 'running') p.down = true; return x.status === 'running' && (p.down || x.uptime < up0); } });
  },
  container(b) {
    const c = containers().find(x => x.key === b.dataset.id), op = b.dataset.op; if (!c || !CT[op]) return;
    const up0 = upSecs(c.status);
    act({ key: 'ct:' + c.key, label: `${c.name}: ${CT[op][0]}`, url: '/api/containers', body: { key: c.key, op }, still: () => { const x = containers().find(y => y.key === c.key); return x && ctOps(x).includes(op); },
      dialog: { title: `${c.name}: ${CT[op][0]}`, text: `Der Container ${c.key} ${CT[op][1]}`, ok: CT[op][0], danger: op === 'stop' },
      done(p) { const x = containers().find(y => y.key === c.key), run = x.state === 'running'; if (op === 'start') return run; if (op === 'stop') return !run; if (!run) p.down = true; const u = upSecs(x.status); return run && (p.down || u != null && u < 60 && (up0 >= 60 || u < up0)); } });
  },
};
const GUEST = {
  start: ['Starten', 'Der Gast wird gestartet.'], shutdown: ['Herunterfahren', 'Das Betriebssystem im Gast wird sauber beendet.'],
  reboot: ['Neu starten', 'Das Betriebssystem im Gast wird sauber neu gestartet.'], stop: ['Hart stoppen', 'Der Gast wird sofort beendet, als würde man den Stecker ziehen. Ungespeicherte Daten gehen verloren.'],
};
const CT = { start: ['Starten', 'wird gestartet.'], restart: ['Neu starten', 'wird beendet und neu gestartet.'], stop: ['Stoppen', 'wird beendet und bleibt aus, bis du ihn wieder startest.'] };
const guestOps = g => g.status === 'running' ? guestLocked(g) ? [] : ['shutdown', 'reboot', 'stop'] : g.status === 'stopped' ? ['start'] : [];
const ctOps = c => c.state === 'running' || c.state === 'restarting' || c.state === 'paused' ? ctLocked(c) ? [] : ['restart', 'stop'] : ['start'];
function guestButtons(g) {
  const p = pendHtml('guest:' + g.vmid); if (p) return p;
  if (g.template) return '<span class="muted">Vorlage</span>';
  if (!S.nodes?.[g.node]?.online && !primary() || g.status === 'unknown') return '<span class="muted">Knoten aus</span>';
  return (guestLocked(g) ? lock : '') + guestOps(g).map(o => btn(GUEST[o][0], 'guest', { id: g.vmid, op: o }, o === 'stop' ? 'danger' : '')).join('');
}
function ctButtons(c) {
  const p = pendHtml('ct:' + c.key); if (p) return p;
  if (S.hosts?.[c.host]?.online === false) return '<span class="muted">Host aus</span>';
  return (ctLocked(c) ? lock : '') + ctOps(c).map(o => btn(CT[o][0], 'container', { id: c.key, op: o }, o === 'stop' ? 'danger' : '')).join('');
}
