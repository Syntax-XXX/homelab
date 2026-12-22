// Any smart plug running Tasmota.
const { DeviceError, request } = require('../lib/net');
const { isIPv6 } = require('node:net');
const HOST = /^(\[[\da-f:.]+\]|[\w.-]+)(:\d{1,5})?$/i;
module.exports = {
  id: 'tasmota', name: 'Tasmota', kind: 'plug', desc: 'Schaltsteckdosen mit Tasmota-Firmware (Nous, Gosund, Sonoff ...)',
  fields: [
    { key: 'host', label: 'Adresse', type: 'text', required: true, address: true },
    { key: 'channel', label: 'Kanal', type: 'number', default: 1 },
    { key: 'user', label: 'Benutzer', type: 'text', default: 'admin' },
    { key: 'password', label: 'Passwort', type: 'password', help: 'Nur wenn am Gerät gesetzt' },
  ],
  validate(c) { if (!HOST.test(c.host) && !isIPv6(c.host)) throw Object.assign(new Error('Ungültige Adresse (nur IP oder Name, ohne http://)'), { status: 400 }); },
  create(cfg) {
    const ch = +cfg.channel || 1, base = `http://${isIPv6(cfg.host) ? `[${cfg.host}]` : cfg.host}`;
    async function cmd(c) {
      const q = new URLSearchParams({ ...(cfg.password ? { user: cfg.user || 'admin', password: cfg.password } : {}), cmnd: c }).toString().replace(/\+/g, '%20');
      const r = await request(`${base}/cm?${q}`, { timeout: 8000 });
      if (r.status === 401) throw new DeviceError('Anmeldung an Tasmota fehlgeschlagen', 'auth');
      let j; try { j = JSON.parse(r.body); } catch {} if (!j || typeof j !== 'object') throw new DeviceError('Das ist kein Tasmota-Gerät');
      if (/user=|passwor[dt]/i.test(j.WARNING || '')) throw new DeviceError('Anmeldung an Tasmota fehlgeschlagen', 'auth');
      return j;
    }
    return {
      interval: 10, mgmtUrl: base + '/',
      async poll() {
        const s = await cmd('Status 0'), sts = s.StatusSTS || {}, p = sts[`POWER${ch}`] ?? (ch === 1 ? sts.POWER : undefined);
        const e = s.StatusSNS?.ENERGY?.Power, w = Array.isArray(e) ? e[ch - 1] : e, watts = typeof w === 'number' ? w : null;
        return { model: s.Status?.DeviceName || 'Tasmota', firmware: s.StatusFWR?.Version || null, uptime: sts.UptimeSec ?? null, power: p === 'ON' ? 'on' : p === 'OFF' ? 'off' : 'unknown', watts, caps: ['power', ...(watts !== null ? ['watts'] : [])], powerOps: ['on', 'off'] };
      },
      async power(op) { 
        // Tasmota answers an unknown channel or a blocked relay with HTTP 200, too
        const want = op === 'on' ? 'ON' : 'OFF', state = x => x[`POWER${ch}`] ?? x.POWER, r = await cmd(`Power${ch} ${want}`);
        const got = state(r) ?? (Object.keys(r).length ? undefined : state(await cmd(`Power${ch}`)));      // {} = answer got lost in the device log
        if (got !== want) throw new DeviceError(`Tasmota hat nicht geschaltet (Antwort: ${got ?? r.Command ?? r.WARNING ?? 'leer'})`.slice(0, 120));
      },
    };
  },
};
