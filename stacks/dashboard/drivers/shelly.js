// Shelly plugs and relays, all generations.
const { DeviceError, request, basic, digest } = require('../lib/net');
const { isIPv6 } = require('node:net');
const HOST = /^(\[[\da-f:.]+\]|[\w.-]+)(:\d{1,5})?$/i;
module.exports = {
  id: 'shelly', name: 'Shelly', kind: 'plug', desc: 'Schaltsteckdosen und Relais (Gen1 bis Gen4), mit Strommessung',
  fields: [
    { key: 'host', label: 'Adresse', type: 'text', required: true, address: true },
    { key: 'channel', label: 'Kanal', type: 'number', default: 0 },
    { key: 'user', label: 'Benutzer', type: 'text', default: 'admin' },
    { key: 'password', label: 'Passwort', type: 'password', help: 'Nur wenn am Gerät gesetzt' },
  ],
  validate(c) { if (!HOST.test(c.host) && !isIPv6(c.host)) throw Object.assign(new Error('Ungültige Adresse (nur IP oder Name, ohne http://)'), { status: 400 }); },
  create(cfg) {
    const base = `http://${isIPv6(cfg.host) ? `[${cfg.host}]` : cfg.host}`, ch = +cfg.channel || 0;
    async function get(p) {
      let r = await request(base + p, { timeout: 8000 });
      if (r.status === 401 && cfg.password) {
        const c = r.headers['www-authenticate'] || '';
        r = await request(base + p, { timeout: 8000, headers: { Authorization: /^digest/i.test(c) ? digest(c, { user: cfg.user || 'admin', pass: cfg.password, method: 'GET', uri: p }) : basic(cfg.user || 'admin', cfg.password) } });
      }
      if (r.status === 401) throw new DeviceError('Anmeldung an der Shelly fehlgeschlagen', 'auth');
      if (r.status !== 200) throw new DeviceError(`Shelly antwortet mit HTTP ${r.status}`);
      let j; try { j = JSON.parse(r.body); } catch {} if (!j || typeof j !== 'object') throw new DeviceError('Das ist keine Shelly');
      return j;
    }
    let info = null;
    return {
      interval: 10, mgmtUrl: base + '/',
      async poll() {
        info ??= await get('/shelly');
        const common = { model: info.app || info.model || info.type || 'Shelly', firmware: info.ver || info.fw || null };
        let on, watts;
        if ((info.gen || 1) >= 2) { const s = await get(`/rpc/Switch.GetStatus?id=${ch}`); on = s.output; watts = s.apower; }
        else { const s = await get('/status'); on = s.relays?.[ch]?.ison; watts = s.meters?.[ch]?.power ?? s.emeters?.[ch]?.power; }
        const w = typeof watts === 'number' ? watts : null;
        return { ...common, power: on === true ? 'on' : on === false ? 'off' : 'unknown', watts: w, caps: ['power', ...(w !== null ? ['watts'] : [])], powerOps: ['on', 'off'] };
      },
      async power(op) { info ??= await get('/shelly'); await get((info.gen || 1) >= 2 ? `/rpc/Switch.Set?id=${ch}&on=${op === 'on'}` : `/relay/${ch}?turn=${op === 'on' ? 'on' : 'off'}`); },
    };
  },
};
