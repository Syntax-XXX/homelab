// Synology DSM 6/7 over the DSM web API (read-only).
const { DeviceError, request } = require('../lib/net');
// smart_status is "normal", "safe" or, for SSDs, the remaining life like "90%"; "background" = check or expansion is running
function lvl(s) {
  s = String(s ?? '').toLowerCase(); const life = /^(\d+)%$/.exec(s);
  if (life) return +life[1] > 10 ? 'ok' : 'warn';
  if (/^(normal|safe|online|background)$/.test(s)) return 'ok';
  if (/^(not_use|initialized)$/.test(s)) return 'off';
  return /crash|fail|critical/.test(s) ? 'crit' : s ? 'warn' : 'unknown';
}
const LOGIN = { 400: 'Benutzer oder Passwort falsch', 401: 'Konto ist deaktiviert', 402: 'Konto darf sich hier nicht anmelden', 403: 'Konto verlangt einen zweiten Faktor – eigenes Konto ohne 2FA anlegen', 404: 'zweiter Faktor falsch', 406: 'Konto verlangt einen zweiten Faktor – eigenes Konto ohne 2FA anlegen', 407: 'die IP des Dashboards ist auf der NAS gesperrt (Sicherheit → Konto → Automatische Blockierung)', 408: 'Passwort abgelaufen', 409: 'Passwort abgelaufen', 410: 'Passwort muss geändert werden' };
module.exports = {
  id: 'synology', name: 'Synology DSM', kind: 'nas', desc: 'Synology-NAS mit DSM 6 oder 7',
  fields: [
    { key: 'url', label: 'Adresse', type: 'text', required: true, address: true, help: 'z. B. http://192.168.1.20:5000' },
    { key: 'user', label: 'Benutzer', type: 'text', required: true, default: 'admin' },
    { key: 'password', label: 'Passwort', type: 'password', required: true },
  ],
  validate(c) { if (!/^https?:\/\/[^/]+\/?$/.test(c.url)) throw Object.assign(new Error('Adresse muss mit http:// oder https:// beginnen'), { status: 400 }); },
  create(cfg, ctx) {
    const base = cfg.url.replace(/\/$/, ''); let sid = null, slow = null, slowAt = 0, authApi = null;
    async function dsm(api, version, method, extra = {}, retry = true) {
      const auth = api === 'SYNO.API.Auth';
      const body = new URLSearchParams({ api, version: String(version), method, ...extra, ...(sid && !auth ? { _sid: sid } : {}) }).toString();
      const j = await post(auth ? authApi.path : 'entry.cgi', body);
      if (j.success) return j.data;
      const code = j.error?.code;
      if (auth && code >= 400) throw new DeviceError(`DSM-Anmeldung fehlgeschlagen: ${LOGIN[code] || 'Fehler ' + code}`, 'auth');
      // 106 timeout, 107 replaced by another login, 119 unknown session. NOT 105: that is missing rights and a new login would not help.
      if (retry && !auth && [106, 107, 119].includes(code)) { await login(); return dsm(api, version, method, extra, false); }
      throw new DeviceError(code === 105 || code === 160 ? 'Dem DSM-Benutzer fehlen Rechte (Gruppe „administrators“ nötig)' : `DSM ${api} Fehler ${code}`, code === 105 || code === 160 ? 'auth' : undefined);
    }
    async function post(path, body) {
      const r = await request(`${base}/webapi/${path}`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 25000, pin: ctx.pin });
      let j; try { j = JSON.parse(r.body); } catch {} if (!j || typeof j !== 'object') throw new DeviceError(r.status === 200 ? 'Das ist kein Synology DSM' : `DSM antwortet mit HTTP ${r.status}`);
      return j;
    }
    async function login() {
      sid = null;
      if (!authApi) {        // DSM 6: auth.cgi, DSM 7: entry.cgi
        const a = (await post('query.cgi', 'api=SYNO.API.Info&version=1&method=query&query=SYNO.API.Auth')).data?.['SYNO.API.Auth'];
        authApi = { path: /^[\w./-]+\.cgi$/.test(a?.path || '') && !a.path.includes('..') ? a.path : 'auth.cgi', version: Math.min(6, a?.maxVersion || 3) };
      }
      sid = (await dsm('SYNO.API.Auth', authApi.version, 'login', { account: cfg.user, passwd: cfg.password, session: 'Dashboard', format: 'sid' }))?.sid || null;
      if (!sid) throw new DeviceError('DSM liefert keine Sitzung');
    }
    return {
      interval: 60, mgmtUrl: base + '/',
      async poll() {
        if (!sid) await login();
        const u = await dsm('SYNO.Core.System.Utilization', 1, 'get');
        if (!slow || Date.now() - slowAt > 10 * 60e3) {
          const info = await dsm('SYNO.Core.System', 1, 'info'), st = await dsm('SYNO.Storage.CGI.Storage', 1, 'load_info');
          let update = null; try { const x = await dsm('SYNO.Core.Upgrade.Server', 1, 'check'); const v = x?.update || x; update = v?.available ? v.version || 'verfügbar' : null; } catch {}      // asks Synology's servers; not important
          const up = /^(\d+):(\d+):(\d+)$/.exec(info.up_time || '');
          slow = { model: info.model, os: info.firmware_ver, temp: +info.sys_temp || null, uptime: up ? up[1] * 3600 + up[2] * 60 + +up[3] : null, update,
            volumes: (st.volumes || []).map(v => ({ id: v.id, status: lvl(v.status), fs: v.fs_type, raid: v.device_type || v.raidType || null, used: +v.size?.used || null, total: +v.size?.total || null })),
            disks: (st.disks || []).map(d => ({ id: d.id, model: [d.vendor, d.model].filter(Boolean).join(' ').trim(), size: +d.size_total || null, status: lvl(d.status), smart: lvl(d.smart_status), temp: +d.temp > 0 ? +d.temp : null })) };
          slowAt = Date.now();
        }
        const m = u.memory || {}, total = (m.total_real || 0) * 1024;
        return { ...slow, cpuPct: (u.cpu?.user_load || 0) + (u.cpu?.system_load || 0) + (u.cpu?.other_load || 0), mem: { total: total || null, used: total ? total - ((m.avail_real || 0) + (m.buffer || 0) + (m.cached || 0)) * 1024 : null },
          net: (u.network || []).filter(x => x.device !== 'total').map(x => ({ dev: x.device, rx: x.rx, tx: x.tx })), caps: [], powerOps: [] };
      },
      close() { if (sid) dsm('SYNO.API.Auth', authApi.version, 'logout', { session: 'Dashboard', _sid: sid }, false).catch(() => {}); },
    };
  },
};
