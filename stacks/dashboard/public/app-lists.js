// Gäste und Container
'use strict';
const logHref = key => '#/logs/' + key.split('/').map(encodeURIComponent).join('/');
function guestTable(list, withNode = true) {
  return table('guests', ['Name', 'ID', ...(withNode ? ['Knoten'] : []), 'Status', 'CPU', 'RAM', 'Läuft seit', 'Aktionen'], list.map(g => {
    const on = g.status === 'running', st = on ? ['ok', 'läuft'] : g.status === 'unknown' ? ['off', 'unbekannt'] : ['off', g.status === 'stopped' ? 'gestoppt' : g.status || DASH];
    return `<tr data-k="g-${esc(g.vmid)}">${td('Name', `${led(st[0])} <b>${esc(guestName(g))}</b>`, 'main')}${td('ID', `${g.type === 'lxc' ? 'LXC' : 'VM'} ${esc(g.vmid)}`, 'nw')}${withNode ? td('Knoten', `<a href="#/server/${encodeURIComponent(servers().find(d => d.node === g.node)?.id || g.node)}">${esc(g.node)}</a>`) : ''}${td('Status', esc(st[1]))}${td('CPU', on && num(g.cpu) != null ? pc(g.cpu * 100, 1) : DASH, 'n')}${td('RAM', on ? `${bytes(g.mem)} / ${bytes(g.maxmem, 0)}` : bytes(g.maxmem, 0), 'n nw')}${td('Läuft seit', on ? dur(g.uptime) : DASH, 'n nw')}${td('Aktionen', `<div class="btns">${guestButtons(g)}</div>`, 'act')}</tr>`;
  }), 'Keine Gäste gefunden.');
}
const flt = { g: { q: '', node: '', type: '', status: '' }, c: { q: '', host: '', status: '' } };
const sel = (f, key, label, opts) => `<label class="flt"><span>${label}</span><select data-flt="${f}" data-key="${key}">${opts.map(([v, l]) => `<option value="${esc(v)}" ${flt[f][key] === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
const search = (f, ph) => `<label class="flt grow"><span>Suche</span><input type="search" id="flt-${f}" data-flt="${f}" data-key="q" placeholder="${ph}" autocomplete="off"></label>`;
document.addEventListener('input', e => { const f = e.target.dataset?.flt; if (f) { flt[f][e.target.dataset.key] = e.target.value; render(); } });
const restore = f => first => { if (first) $('flt-' + f).value = flt[f].q; };

pages.gaeste = {
  title: 'Gäste',
  render() {
    const all = guests(), f = flt.g, q = f.q.trim().toLowerCase();
    const list = all.filter(g => (!f.node || g.node === f.node) && (!f.type || g.type === f.type) && (!f.status || (f.status === 'on') === (g.status === 'running')) && (!q || `${guestName(g)} ${g.vmid}`.toLowerCase().includes(q)));
    return head('Gäste', cluster() ? `${all.filter(g => g.status === 'running').length} von ${all.length} laufen` : 'keine Daten') + (cluster() && !primary() ? '<p class="note warn">Kein Proxmox-Knoten erreichbar, gezeigt wird der letzte bekannte Stand.</p>' : '') +
      `<div class="filters">${search('g', 'Name oder ID')}${sel('g', 'node', 'Knoten', [['', 'Alle'], ...[...new Set(all.map(g => g.node))].map(n => [n, n])])}${sel('g', 'type', 'Art', [['', 'Alle'], ['qemu', 'VM'], ['lxc', 'LXC']])}${sel('g', 'status', 'Status', [['', 'Alle'], ['on', 'läuft'], ['off', 'läuft nicht']])}</div>` +
      (all.length && !list.length ? '<p class="empty">Kein Gast passt zu diesen Filtern.</p>' : guestTable(list));
  },
  after: restore('g'),
};
pages.container = {
  title: 'Container',
  render() {
    const all = containers(), f = flt.c, q = f.q.trim().toLowerCase(), hosts = [...new Set([...Object.keys(S.hosts || {}), ...all.map(c => c.host)])];
    const list = all.filter(c => (!f.host || c.host === f.host) && (!f.status || (f.status === 'on' ? c.state === 'running' : f.status === 'off' ? c.state !== 'running' : ctState(c).cls === 'crit' || c.logs?.errors)) && (!q || `${c.name} ${c.image}`.toLowerCase().includes(q)));
    return head('Container', `${all.filter(c => c.state === 'running').length} von ${all.length} laufen`) +
      `<div class="filters">${search('c', 'Name oder Abbild')}${sel('c', 'host', 'Host', [['', 'Alle'], ...hosts.map(h => [h, h])])}${sel('c', 'status', 'Status', [['', 'Alle'], ['on', 'läuft'], ['off', 'läuft nicht'], ['bad', 'auffällig']])}</div>` +
      hosts.filter(h => !f.host || h === f.host).map(h => {
        const cs = list.filter(c => c.host === h), H = S.hosts?.[h]; if (!cs.length && H?.online !== false) return '';
        return sec(h, (H?.online === false ? `<p class="note warn">Host nicht erreichbar${H.error ? ': ' + esc(H.error) : ''}${H.lastSeen ? `, zuletzt ${ago(H.lastSeen)}` : ''}.</p>` : '') + (cs.length ? table('cts', ['Name', 'Status', 'CPU', 'RAM', 'Logs, 1 h', 'Aktionen'], cs.map(c => {
          const st = ctState(c), run = c.state === 'running';
          return `<tr data-k="c-${esc(c.key)}">${td('Name', `${led(st.cls)} <b>${esc(c.name)}</b><span class="img mono">${esc(c.image)}</span>`, 'main')}${td('Status', `<span class="${st.cls === 'crit' ? 't-crit' : ''}">${esc(st.label)}</span><span class="s">${esc(c.status)}</span>`)}${td('CPU', run && num(c.stats?.cpu) != null ? pc(c.stats.cpu * 100, 1) : DASH, 'n')}${td('RAM', run ? bytes(c.stats?.mem) : DASH, 'n')}${td('Logs, 1 h', `<a href="${esc(logHref(c.key))}">${c.logs ? c.logs.errors ? `<span class="t-crit">${nf(c.logs.errors)} Fehler</span>` : c.logs.warnings ? `<span class="t-warn">${nf(c.logs.warnings)} Warnungen</span>` : 'unauffällig' : 'ansehen'}</a>`, 'nw')}${td('Aktionen', `<div class="btns">${ctButtons(c)}</div>`, 'act')}</tr>`;
        }), '') : ''), H?.ip ? esc(H.ip) : '');
      }).join('') + (all.length && !list.length ? '<p class="empty">Kein Container passt zu diesen Filtern.</p>' : !all.length ? '<p class="empty">Keine Container gefunden.</p>' : '');
  },
  after: restore('c'),
};
