// RackPanel (github.com/Syntax-XXX/rackpanel): NAS web UI, read with an API key ("Read only" is enough).
const { DeviceError, request } = require('../lib/net');
module.exports = {
  id: 'rackpanel', name: 'RackPanel', kind: 'nas', desc: 'NAS mit RackPanel (RSRB, Debian)',
  fields: [
    { key: 'url', label: 'Adresse', type: 'text', required: true, address: true, help: 'z. B. http://192.168.1.20' },
    { key: 'key', label: 'API-Schlüssel', type: 'password', required: true, help: 'In RackPanel: System → API-Schlüssel, „Nur lesen“ genügt' },
  ],
  validate(c) { if (!/^https?:\/\/[^/]+\/?$/.test(c.url)) throw Object.assign(new Error('Adresse muss mit http:// oder https:// beginnen'), { status: 400 }); },
  create(cfg, ctx) {
    const base = cfg.url.replace(/\/$/, '');
    async function get(p) {
      const r = await request(base + p, { headers: { 'X-API-Key': cfg.key }, timeout: 30000, pin: ctx.pin });
      if (r.status === 401 || r.status === 403) throw new DeviceError('RackPanel lehnt den API-Schlüssel ab', 'auth');
      let j; try { j = JSON.parse(r.body); } catch {} if (!j || typeof j !== 'object') throw new DeviceError('Das ist kein RackPanel');
      if (r.status !== 200 || !('data' in j)) throw new DeviceError(`RackPanel: ${j.message || 'HTTP ' + r.status}`);
      return j.data;
    }
    const broken = r => /_/.test(r.status || '') || r.state === 'inactive';          // "[4/3] [UUU_]"
    let ov = null, ovAt = 0, prev = null;
    return {
      interval: 20, mgmtUrl: base + '/',
      async poll() {
        if (!ov || Date.now() - ovAt > 5 * 60e3) { ov = await get('/api/overview'); ovAt = Date.now(); }   // SMART data is expensive on a small NAS
        const s = await get('/api/stats'), now = Date.now() / 1000, m = s.mem || {};
        const net = (s.net || []).map(i => { const o = prev?.net.find(x => x.name === i.name), dt = prev ? now - prev.t : 0, d = (a, b) => (o && dt > 0 && a >= b ? (a - b) / dt : null); return { dev: i.name, rx: d(i.bytesRecv, o?.bytesRecv), tx: d(i.bytesSent, o?.bytesSent) }; });
        prev = { t: now, net: s.net || [] };
        const total = m.total ?? null, used = m.used ?? (total != null && m.available != null ? total - m.available : null);
        return { model: ov.model || null, os: ov.os || null, version: ov.version || null, cpuPct: typeof s.cpu === 'number' ? s.cpu : null, mem: { total, used }, temp: ov.cpu_temp || null, uptime: s.uptime ?? null, update: null, net,
          volumes: (ov.volumes || []).map(v => { const r = (ov.raid || []).find(x => x.mount === v.path); return { id: v.path, status: r && broken(r) ? 'crit' : 'ok', raid: r?.level || null, fs: v.fs, used: v.used, total: v.size }; })
            // a degraded array under LVM or encryption has no mount point of its own, but must not go unnoticed
            .concat((ov.raid || []).filter(r => broken(r) && !(ov.volumes || []).some(v => v.path === r.mount)).map(r => ({ id: r.name, status: 'crit', raid: r.level || null, fs: null, used: null, total: null }))),
          disks: (ov.disks || []).map(d => ({ id: d.name, model: d.model, size: d.size, status: d.standby ? 'off' : 'ok', smart: d.health === false && !d.standby ? 'crit' : d.reallocated > 0 || d.pending > 0 ? 'warn' : 'ok', temp: d.temperature || null })), caps: [], powerOps: [] };
      },
    };
  },
};
