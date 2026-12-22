// Device manager: loads the driver plugins, polls every device and guards every action.
// A driver only knows its protocol; safety rules (power state, confirmation, back-off) live here.
const fs = require('node:fs');
const path = require('node:path');
const { DeviceError } = require('./net');

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const POWER_OPS = ['on', 'soft', 'off', 'reset', 'cycle'];
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

function loadDrivers(dirs) {
  const out = new Map();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.js')).sort()) {
      try {
        const d = require(path.join(dir, f));
        if (!d?.id || !d.name || !Array.isArray(d.fields) || typeof d.create !== 'function') throw new Error('id, name, fields oder create() fehlt');
        out.set(d.id, d);
      } catch (e) { console.error(`Treiber ${f} übersprungen: ${e.message}`); }
    }
  }
  return out;
}

module.exports = ({ store, driverDirs, envDevices = [], ctx = {}, onSample = () => {} }) => {
  const drivers = loadDrivers(driverDirs);
  const FILE = 'devices.json', PINS = 'pins.json';
  let saved = store.read(FILE, []);
  if (!Array.isArray(saved)) saved = [];
  const pins = store.read(PINS, {});
  const live = new Map();   // id -> runtime

  const addressOf = (drv, cfg) => drv.fields.filter(f => f.address).map(f => String(cfg[f.key] ?? '')).join('|');
  const secretsOf = drv => drv.fields.filter(f => f.type === 'password').map(f => f.key);

  function clean(input, old) {
    const id = String(input.id || ''), drv = drivers.get(input.driver);
    if (!ID.test(id)) throw err('Kennung: nur a–z, 0–9 und Bindestrich, höchstens 32 Zeichen');
    if (!drv) throw err('Unbekannter Treiber');
    const text = (v, n = 80) => String(v ?? '').trim().slice(0, n);
    const cfgIn = input.config && typeof input.config === 'object' ? input.config : {}, config = {};
    const keep = old && old.driver === input.driver;
    for (const f of drv.fields) {
      let v = cfgIn[f.key];
      if (f.type === 'password') { config[f.key] = typeof v === 'string' ? v : ''; continue; }
      if (v === undefined || v === null || v === '') v = f.default ?? '';
      if (f.type === 'number' && v !== '') { v = Number(v); if (!Number.isFinite(v)) throw err(`${f.label}: Zahl erwartet`); if (/port/i.test(f.key) && (v < 1 || v > 65535 || v % 1)) throw err(`${f.label}: 1–65535`); }
      else if (f.type === 'bool') v = v === true || v === 'true';
      else if (f.type === 'select') { if (!f.options.some(o => o.value === v)) throw err(`${f.label}: ungültige Auswahl`); }
      else { v = String(v).trim(); if (v.length > 500 || /[\0-\x1f]/.test(v)) throw err(`${f.label}: ungültige Zeichen`); }
      if (f.required && v === '') throw err(`${f.label} fehlt`);
      config[f.key] = v;
    }
    // A stored password is only reused for the same address – otherwise it could be sent to a foreign host.
    const moved = keep && addressOf(drv, old.config) !== addressOf(drv, config);
    for (const k of secretsOf(drv)) if (!config[k] && keep && old.config[k]) {
      if (moved) throw err('Adresse geändert – bitte das Passwort neu eingeben');
      config[k] = old.config[k];
    }
    for (const f of drv.fields) if (f.type === 'password' && f.required && !config[f.key]) throw err(`${f.label} fehlt`);
    const mgmtUrl = text(input.mgmtUrl, 300);
    if (mgmtUrl && !/^https?:\/\//i.test(mgmtUrl)) throw err('Web-Oberfläche: Adresse muss mit http:// oder https:// beginnen');
    drv.validate?.(config);
    return { id, name: text(input.name) || id, driver: drv.id, node: text(input.node), mgmtUrl, enabled: input.enabled !== false, config };
  }

  const build = (dev, pin) => drivers.get(dev.driver).create(dev.config, { ...ctx, pin, id: dev.id });

  function start(dev, source) {
    const drv = drivers.get(dev.driver);
    if (!drv) { console.error(`Gerät ${dev.id}: Treiber ${dev.driver} fehlt`); return; }
    const pin = { get: () => pins[dev.id], set: fp => { pins[dev.id] = fp; store.write(PINS, pins); } };
    const rt = { dev, drv, source, stopped: false, chain: Promise.resolve(), timer: null,
      status: { online: false, error: null, updated: null, power: null, watts: null } };
    live.set(dev.id, rt);
    if (!dev.enabled) { rt.status.error = 'deaktiviert'; return; }
    try { rt.inst = build(dev, pin); } catch (e) { rt.status.error = e.message; return; }
    const loop = async () => {
      let wait = (rt.inst.interval || 30) * 1000;
      try { await exclusive(rt, () => refresh(rt)); rt.fails = 0; }
      catch (e) {
        // wrong login: do not lock the account. Some BMCs only say "no session" for it, so every repeated failure slows down.
        rt.fails = (rt.fails || 0) + 1;
        wait = e.kind === 'auth' ? 15 * 60e3 : Math.max(wait, Math.min(120e3, wait * 2 ** (rt.fails - 1)));
      }
      if (!rt.stopped) rt.timer = setTimeout(loop, wait);
    };
    rt.timer = setTimeout(loop, 500 + Math.random() * 1500);
  }
  function stop(id) { const rt = live.get(id); if (!rt) return; rt.stopped = true; clearTimeout(rt.timer); try { rt.inst?.close?.(); } catch {} live.delete(id); }

  // Controllers handle very few sessions: one request at a time per device.
  function exclusive(rt, fn) { const p = rt.chain.then(fn, fn); rt.chain = p.catch(() => {}); return p; }

  async function refresh(rt) {
    try {
      const s = await rt.inst.poll();
      if (rt.stopped) return;
      rt.status = { ...rt.status, power: null, watts: null, ...s, online: s.online ?? true, error: s.error || null, certChanged: null, updated: Date.now() };
      if (rt.status.online && Number.isFinite(rt.status.watts)) onSample(rt.dev, rt.status);
    } catch (e) {
      rt.status = { ...rt.status, online: false, power: null, watts: null, error: e.message, certChanged: e.certChanged || null };
      throw e;
    }
  }

  const need = id => { const rt = live.get(id); if (!rt) throw err('Gerät nicht gefunden', 404); if (!rt.inst) throw err(rt.status.error || 'Gerät ist nicht aktiv'); return rt; };
  const can = (rt, cap) => { if (!(rt.status.caps || []).includes(cap)) throw err('Das kann dieses Gerät nicht'); };

  async function power(id, op) {
    const rt = need(id);
    if (!POWER_OPS.includes(op)) throw err('Ungültige Aktion');
    return exclusive(rt, async () => {
      await refresh(rt);     // decide on the real state, not on a cached one
      can(rt, 'power');
      if (!(rt.status.powerOps || []).includes(op)) throw err('Das kann dieses Gerät nicht');
      const pw = rt.status.power;
      if (op === 'on' && pw === 'on') throw err('Ist schon eingeschaltet', 409);
      // e.g. a "press power button" on a switched-off server would switch it ON
      if (op !== 'on' && pw !== 'on') throw err(pw === 'off' ? 'Ist schon ausgeschaltet' : 'Zustand unbekannt – aus Sicherheit abgebrochen', 409);
      await rt.inst.power(op);
      for (const ms of [5000, 20000]) setTimeout(() => { if (!rt.stopped) exclusive(rt, () => refresh(rt)).catch(() => {}); }, ms).unref?.();
    });
  }
  const call = (id, cap, method, ...args) => { const rt = need(id); return exclusive(rt, () => { can(rt, cap); return rt.inst[method](...args); }); };

  function view(rt) {
    const { dev, drv, status } = rt;
    return { id: dev.id, kind: drv.kind, name: dev.name, node: dev.node || null, driver: drv.id, driverName: drv.name, mgmtUrl: dev.mgmtUrl || rt.inst?.mgmtUrl || null,
      model: null, bmcName: null, caps: [], powerOps: [], sensors: [], ...status };
  }
  const describe = d => {
    const drv = drivers.get(d.dev.driver), config = { ...d.dev.config }, secretsSet = [];
    for (const k of drv ? secretsOf(drv) : Object.keys(config)) { if (config[k]) secretsSet.push(k); delete config[k]; }
    return { ...d.dev, config, secretsSet, source: d.source };
  };

  function save() { store.write(FILE, saved); }
  function put(input) {
    const cur = live.get(input.id);
    if (cur?.source === 'env') throw err('Dieses Gerät kommt aus dashboard.env und lässt sich nur dort ändern');
    const old = saved.find(d => d.id === input.id), dev = clean(input, old);
    if (saved.length >= 200 && !old) throw err('Zu viele Geräte');
    if (old && (old.driver !== dev.driver || addressOf(drivers.get(dev.driver), old.config) !== addressOf(drivers.get(dev.driver), dev.config))) { delete pins[dev.id]; store.write(PINS, pins); }
    saved = [...saved.filter(d => d.id !== dev.id), dev]; save();
    stop(dev.id); start(dev, 'file');
    return dev.id;
  }
  async function test(input) {
    const old = saved.find(d => d.id === input.id), dev = clean(input, old);
    let fingerprint = null;
    const inst = build(dev, { get: () => null, set: fp => { fingerprint = fp; } });
    try { const s = await inst.poll(); return { status: { online: s.online ?? true, model: s.model, firmware: s.firmware, bmcName: s.bmcName, power: s.power, watts: s.watts, caps: s.caps || [] }, fingerprint }; }
    finally { inst.close?.(); }
  }
  function remove(id) {
    const rt = live.get(id); if (!rt) throw err('Gerät nicht gefunden', 404);
    if (rt.source === 'env') throw err('Dieses Gerät kommt aus dashboard.env und lässt sich nur dort entfernen');
    saved = saved.filter(d => d.id !== id); save(); stop(id); delete pins[id]; store.write(PINS, pins);
  }
  function trust(id, fp) {
    const rt = need(id), c = rt.status.certChanged;
    if (!c || c.new !== fp) throw err('Der Fingerabdruck passt nicht zum aktuellen Zertifikat', 409);
    pins[id] = fp; store.write(PINS, pins); rt.status.certChanged = null;
    exclusive(rt, () => refresh(rt)).catch(() => {});
  }

  for (const d of envDevices) if (drivers.has(d.driver)) start({ enabled: true, node: '', mgmtUrl: '', ...d }, 'env');
  for (const d of saved) if (!live.has(d.id)) start(d, 'file');

  return {
    power, put, test, remove, trust, call,
    list: () => [...live.values()].map(view),
    get: id => { const rt = live.get(id); return rt ? view(rt) : null; },
    configs: () => [...live.values()].map(describe),
    drivers: () => [...drivers.values()].map(({ id, name, kind, desc, fields }) => ({ id, name, kind, desc, fields: fields.map(({ address, ...f }) => f) })),
    stopAll: () => [...live.keys()].forEach(stop),
  };
};
module.exports.DeviceError = DeviceError;
