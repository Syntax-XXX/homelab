// Synology DSM 6/7 over the DSM web API (read-only).
const { DeviceError, request } = require('../lib/net');
const lvl = s => (s === 'normal' ? 'ok' : s === 'not_use' ? 'off' : /crash|fail|critical/i.test(s || '') ? 'crit' : s ? 'warn' : 'unknown');
module.exports = {
  id: 'synology', name: 'Synology DSM', kind: 'nas', desc: 'Synology-NAS mit DSM 6 oder 7',
  fields: [
    { key: 'url', label: 'Adresse', type: 'text', required: true, address: true, help: 'z. B. http://192.168.1.20:5000' },
    { key: 'user', label: 'Benutzer', type: 'text', required: true, default: 'admin' },
    { key: 'password', label: 'Passwort', type: 'password', required: true },
  ],
  validate(c) { if (!/^https?:\/\/[^/]+\/?$/.test(c.url)) throw Object.assign(new Error('Adresse muss mit http:// oder https:// beginnen'), { status: 400 }); },
  create(cfg, ctx) {
    const base = cfg.url.replace(/\/$/, ''); let sid = null, slow = null, slowAt = 0;
    async function dsm(api, version, method, extra = {}, retry = true) {
      const auth = api === 'SYNO.API.Auth';
      const body = new URLSearchParams({ api, version: String(version), method, ...extra, ...(sid && !auth ? { _sid: sid } : {}) }).toString();
      const r = await request(`${base}/webapi/${auth ? 'auth.cgi' : 'entry.cgi'}`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 25000, pin: ctx.pin });
      let j; try { j = JSON.parse(r.body); } catch { throw new DeviceError('Das ist kein Synology DSM'); }
      if (j.success) return j.data;
      const code = j.error?.code;
      if (retry && !auth && [105, 106, 107, 119].includes(code)) { sid = null; await login(); return dsm(api, version, method, extra, false); }
      throw new DeviceError(auth && code >= 400 ? 'DSM-Anmeldung fehlgeschlagen' : `DSM ${api} Fehler ${code}`, auth && code >= 400 ? 'auth' : undefined);
    }
    async function login() { sid = (await dsm('SYNO.API.Auth', 3, 'login', { account: cfg.user, passwd: cfg.password, session: 'Dashboard', format: 'sid' })).sid; }
    return {
      interval: 60, mgmtUrl: base + '/',
      async poll() {
        if (!sid) await login();
        const u = await dsm('SYNO.Core.System.Utilization', 1, 'get');
        if (!slow || Date.now() - slowAt > 10 * 60e3) {
          const info = await dsm('SYNO.Core.System', 1, 'info'), st = await dsm('SYNO.Storage.CGI.Storage', 1, 'load_info');
          let update = null; try { const x = await dsm('SYNO.Core.Upgrade.Server', 1, 'check'); update = x.available ? x.version : null; } catch {}
          const up = /^(\d+):(\d+):(\d+)$/.exec(info.up_time || '');
          slow = { model: info.model, os: info.firmware_ver, temp: +info.sys_temp || null, uptime: up ? up[1] * 3600 + up[2] * 60 + +up[3] : null, update,
            volumes: (st.volumes || []).map(v => ({ id: v.id, status: lvl(v.status), fs: v.fs_type, raid: v.raidType, used: +v.size.used, total: +v.size.total })),
            disks: (st.disks || []).map(d => ({ id: d.id, model: [d.vendor, d.model].filter(Boolean).join(' ').trim(), size: +d.size_total || null, status: lvl(d.status), smart: lvl(d.smart_status), temp: +d.temp > 0 ? +d.temp : null })) };
          slowAt = Date.now();
        }
        const m = u.memory || {}, total = (m.total_real || 0) * 1024;
        return { ...slow, cpuPct: (u.cpu?.user_load || 0) + (u.cpu?.system_load || 0) + (u.cpu?.other_load || 0), mem: { total: total || null, used: total ? total - ((m.avail_real || 0) + (m.cached || 0)) * 1024 : null },
          net: (u.network || []).filter(x => x.device !== 'total').map(x => ({ dev: x.device, rx: x.rx, tx: x.tx })), caps: [], powerOps: [] };
      },
      close() { if (sid) dsm('SYNO.API.Auth', 3, 'logout', { session: 'Dashboard', _sid: sid }, false).catch(() => {}); },
    };
  },
};
