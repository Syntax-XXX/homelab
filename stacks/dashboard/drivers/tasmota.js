// Any smart plug running Tasmota.
const { DeviceError, request } = require('../lib/net');
module.exports = {
  id: 'tasmota', name: 'Tasmota', kind: 'plug', desc: 'Schaltsteckdosen mit Tasmota-Firmware (Nous, Gosund, Sonoff ...)',
  fields: [
    { key: 'host', label: 'Adresse', type: 'text', required: true, address: true },
    { key: 'channel', label: 'Kanal', type: 'number', default: 1 },
    { key: 'user', label: 'Benutzer', type: 'text', default: 'admin' },
    { key: 'password', label: 'Passwort', type: 'password', help: 'Nur wenn am Gerät gesetzt' },
  ],
  create(cfg) {
    const ch = +cfg.channel || 1;
    async function cmd(c) {
      const q = new URLSearchParams({ ...(cfg.password ? { user: cfg.user || 'admin', password: cfg.password } : {}), cmnd: c }).toString().replace(/\+/g, '%20');
      const r = await request(`http://${cfg.host}/cm?${q}`, { timeout: 8000 });
      if (r.status === 401) throw new DeviceError('Anmeldung an Tasmota fehlgeschlagen', 'auth');
      let j; try { j = JSON.parse(r.body); } catch { throw new DeviceError('Das ist kein Tasmota-Gerät'); }
      if (/need user|password/i.test(j.WARNING || '')) throw new DeviceError('Anmeldung an Tasmota fehlgeschlagen', 'auth');
      return j;
    }
    return {
      interval: 10, mgmtUrl: `http://${cfg.host}/`,
      async poll() {
        const s = await cmd('Status 0'), sts = s.StatusSTS || {}, p = sts[`POWER${ch}`] ?? (ch === 1 ? sts.POWER : undefined);
        const e = s.StatusSNS?.ENERGY?.Power, w = Array.isArray(e) ? e[ch - 1] : e, watts = typeof w === 'number' ? w : null;
        return { model: s.Status?.DeviceName || 'Tasmota', firmware: s.StatusFWR?.Version || null, uptime: sts.UptimeSec ?? null, power: p === 'ON' ? 'on' : p === 'OFF' ? 'off' : 'unknown', watts, caps: ['power', ...(watts !== null ? ['watts'] : [])], powerOps: ['on', 'off'] };
      },
      async power(op) { await cmd(`Power${ch} ${op === 'on' ? 'ON' : 'OFF'}`); },
    };
  },
};
