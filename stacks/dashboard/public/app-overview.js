// Übersicht: erst was nicht stimmt, dann Server, Strom, Speicher, Geräte, Dienste.
'use strict';
const pages = {};
const head = (title, sub = '', right = '') => `<div class="ph"><h1 tabindex="-1" id="h1">${esc(title)}</h1>${sub ? `<p class="sub">${sub}</p>` : ''}${right ? `<div class="ph-r">${right}</div>` : ''}</div>`;
const sec = (title, body, right = '', cls = '', k = title) => `<section class="sec ${cls}" data-k="sec-${esc(k)}"><div class="sec-h"><h2>${esc(title)}</h2>${right ? `<span class="sec-r">${right}</span>` : ''}</div>${body}</section>`;
// Frisch installiert: sagen, was als Nächstes zu tun ist, statt leere Kästen zu zeigen
function firstSteps() {
  if (devices().length) return '';
  const off = me?.mode === 'off', inn = !!me?.authed, step = (done, t, body) => `<li class="${done ? 'done' : ''}"><b>${t}${done ? ' <span class="s">erledigt</span>' : ''}</b>${done ? '' : body}</li>`;
  return `<section class="sec first" data-k="first"><h2>Erste Schritte</h2><p>Das Dashboard läuft, kennt aber noch keine Geräte.</p><ol>${off ? step(false, 'Passwort setzen', '<p>In der Datei <code>dashboard.env</code> einen Wert bei <code>ADMIN_PASSWORD</code> eintragen und im selben Ordner <code>docker compose up -d</code> ausführen. Vorher ist alles nur lesbar.</p>') : ''}${me?.mode === 'proxy' ? '' : step(inn, 'Anmelden', off ? '<p>Danach erscheint oben rechts der Knopf „Anmelden“.</p>' : `<p>Mit dem Passwort aus <code>ADMIN_PASSWORD</code> in <code>dashboard.env</code>.</p>${btn('Anmelden', 'login', {}, 'primary')}`)}${step(false, 'Erstes Gerät hinzufügen', `<p>Einen Server mit iLO, iDRAC, iRMC oder IPMI, einen PC, ein NAS, eine Steckdose oder einen Switch. Du brauchst die Adresse im Netzwerk und meist Benutzer und Passwort des Geräts. Die Verbindung lässt sich vor dem Speichern testen.</p>${off ? '' : btn('Gerät hinzufügen', 'firstdev', {}, inn ? 'primary' : '')}`)}</ol><p class="s">Proxmox-Knoten (<code>AGENTS</code>) und Docker-Hosts (<code>DOCKER_HOSTS</code>) stehen in <code>dashboard.env</code>.</p></section>`;
}
const SEV = { 1: ['warn', 'Warnung'], 2: ['crit', 'Störung'] };

function findingsHtml() {
  const f = findings();
  if (!f.length && !devices().length && !containers().length) return '';   // nichts eingerichtet ist nicht „alles in Ordnung“
  if (!f.length) return `<div class="allok">${led('ok')}<p><b>Keine Störungen.</b> Server, Speicher, Container und Dienste melden nichts Auffälliges.</p></div>`;
  const n2 = f.filter(x => x.sev === 2).length, n1 = f.length - n2, show = x => {
    const [cls, word] = SEV[x.sev], inner = `<span class="sev ${cls}">${word}</span><span class="f-what">${esc(x.what)}</span><span class="f-text">${esc(x.text)}</span>`;
    return `<li>${x.href ? `<a href="${esc(x.href)}">${inner}</a>` : `<div>${inner}</div>`}</li>`;
  };
  return `<section class="find ${n2 ? 'crit' : 'warn'}" data-k="find"><h2>${[n2 && `${n2} ${n2 === 1 ? 'Störung' : 'Störungen'}`, n1 && `${n1} ${n1 === 1 ? 'Warnung' : 'Warnungen'}`].filter(Boolean).join(', ')}</h2><ul>${f.slice(0, 6).map(show).join('')}</ul>${f.length > 6 ? `<details><summary>${f.length - 6} weitere anzeigen</summary><ul>${f.slice(6).map(show).join('')}</ul></details>` : ''}</section>`;
}

const meter = (label, p, txt) => `<span class="m"><span class="k">${esc(label)}</span><span class="v">${txt ?? pc(p)}</span>${bar(p)}</span>`;
const inlet = d => arr(d.sensors).find(x => x.kind === 'temp' && num(x.value) != null && x.status !== 'absent' && /ambient|inlet|raum|einlass|umgebung/i.test(x.name)) || null;
function wattHtml(d) {
  const w = wattsOf(d);
  return w ? `<span class="watt" ${w.via ? `title="gemessen über ${esc(devName(w.via))}"` : ''}>${nf(w.w)}<small>W</small></span>` : '<span class="watt none" title="keine Strommessung">–<small>W</small></span>';
}
function rackUnit(d, full) {
  const st = devState(d), n = nodeOf(d), l = n?.online ? n.live : null, amb = inlet(d);
  return `<article class="unit ${st.cls === 'off' ? 'is-off' : ''} ${full ? 'full' : ''}" data-k="u-${esc(d.id)}">
    <span class="ear" aria-hidden="true"></span>
    <div class="u-id">${led(st.cls)}<div><a class="u-name" href="${devHref(d)}">${esc(devName(d))}</a><span class="u-model">${esc([...devIds(d), d.model !== devName(d) && d.model, n && !d.driver && 'ohne Verwaltungsgerät'].filter(Boolean).join(', '))}</span></div></div>
    <div class="u-state ${st.cls}">${esc(st.label)}${d.uid === 'on' ? '<span class="uid">Ortungslicht an</span>' : ''}</div>
    <div class="u-m">${n ? meter('CPU', l && num(l.cpu) != null ? l.cpu * 100 : null) + meter('RAM', share(l?.mem?.used, l?.mem?.total)) : ''}${amb ? `<span class="m"><span class="k">Zuluft</span><span class="v">${esc(unit(amb.value, amb.unit || '°C'))}</span></span>` : ''}</div>
    ${wattHtml(d)}
    ${full ? `<div class="u-act btns">${powerButtons(d)}</div>` : ''}
    <span class="ear r" aria-hidden="true"></span></article>`;
}
const rack = (list, full) => list.length ? `<div class="rack">${list.map(d => rackUnit(d, full)).join('')}</div>` : '<p class="empty">Noch keine Server. <a href="#/geraete">Unter „Geräte“ anlegen</a></p>';

function powerBox() {
  const ms = meters(); if (!ms.length) return '<p class="empty">Kein Gerät misst Strom.</p>';
  const count = ms.filter(d => !d.dup), vals = count.map(d => fresh(d) ? num(d.watts) : null), known = vals.filter(v => v != null), sum = known.length ? known.reduce((a, b) => a + b, 0) : null;
  const kwh = Power.today(count.map(d => d.id));
  return `<div class="bigwatt">${nf(sum)}<small>W</small></div><p class="s">${known.length < vals.length ? `${known.length} von ${vals.length} Geräten liefern gerade Werte` : `Summe aus ${vals.length} ${vals.length === 1 ? 'Gerät' : 'Geräten'}`}</p>
    <dl class="kv"><div><dt>Heute</dt><dd>${kwh == null ? DASH : `${nf(kwh, 2)} kWh, ${nf(kwh * Power.price(), 2)} €`}</dd></div><div><dt>Hochgerechnet</dt><dd>${sum == null ? DASH : `${nf(sum * 0.72 * Power.price(), 2)} € im Monat`}</dd></div></dl>`;
}
const volRow = (name, tag, used, total, note = '', cls = '') => { const p = share(used, total); return `<li class="vol"><span class="vol-n">${esc(name)}${tag ? ` <span class="muted">${esc(tag)}</span>` : ''}</span><span class="vol-p ${cls || level(p, 90, 96)}">${note || pc(p)}</span>${bar(p, 90, 96)}<span class="s">${bytes(used)} von ${bytes(total)}${num(used) != null && num(total) != null ? `, ${bytes(total - used)} frei` : ''}</span></li>`; };
function storageBox() {
  const pv = pveStorages(), nas = storages().map(x => {
    const d = { ...x, group: 'storage' }, s = devState(d);
    return `<div class="nas" data-k="nas-${esc(d.id)}"><div class="nas-h">${led(s.cls)}<a href="${devHref(d)}">${esc(d.name || d.id)}</a><span class="muted">${esc(d.model || '')}</span>${d.update ? '<span class="tag">Update da</span>' : ''}</div>
      ${d.online === false ? `<p class="t-crit s">Nicht erreichbar${d.error ? ': ' + esc(d.error) : ''}</p>` : `<p class="s">CPU ${pc(d.cpuPct)}, RAM ${pc(share(d.mem?.used, d.mem?.total))}, ${unit(d.temp, '°C')}</p>`}
      <ul class="vols">${arr(d.volumes).map(v => volRow(v.id, v.raid, v.used, v.total, isBad(v.status) ? esc(v.status) : '', isBad(v.status) ? 'crit' : '')).join('')}</ul></div>`;
  }).join('');
  const on = pv.filter(x => x.active).sort((a, b) => (share(b.used, b.total) || 0) - (share(a.used, a.total) || 0)), off = [...new Set(pv.filter(x => !x.active).map(x => x.storage))];
  const pvRow = x => volRow(x.storage, x.type + (x.shared ? '' : ', ' + x.node), x.used, x.total);
  return nas + (on.length ? `<h3>Proxmox-Speicher</h3><ul class="vols">${on.slice(0, 4).map(pvRow).join('')}</ul>${on.length > 4 ? `<details class="more"><summary>${on.length - 4} weitere Speicher</summary><ul class="vols">${on.slice(4).map(pvRow).join('')}</ul></details>` : ''}` : '') +
    (off.length ? `<p class="s">Inaktiv: ${esc(off.join(', '))}</p>` : '') || '<p class="empty">Keine Daten.</p>';
}
function thingUnit(x) {
  const d = { ...x, group: 'thing' }, st = devState(d), ports = arr(d.ports);
  return `<li class="thing" data-k="t-${esc(d.id)}">${led(st.cls)}<div class="th-n"><a href="${devHref(d)}">${esc(d.name || d.id)}</a><span class="muted">${esc([d.driverName, d.node && 'für ' + d.node].filter(Boolean).join(', '))}</span></div>
    <span class="u-state ${st.cls}">${esc(st.label)}</span>${has(d, 'watts') ? `<span class="watt sm">${nf(fresh(d) ? d.watts : null)}<small>W</small></span>` : ports.length ? `<span class="s">${ports.filter(p => p.up).length} von ${ports.length} Ports aktiv</span>` : ''}</li>`;
}

let svcQuery = '';
function serviceTile(sv) {
  const st = svcState(sv), c = containers().find(x => x.key === sv.container), k = S.kuma?.[sv.kuma], up = S.uptime?.[sv.kuma];
  const info = c && c.state === 'running' ? `CPU ${num(c.stats?.cpu) == null ? DASH : pc(c.stats.cpu * 100, 1)}, RAM ${bytes(c.stats?.mem)}${c.logs?.errors ? `, <span class="t-crit">${nf(c.logs.errors)} Fehler im Log</span>` : c.logs?.warnings ? `, <span class="t-warn">${nf(c.logs.warnings)} Warnungen</span>` : ''}` : c ? esc(ctState(c).label) : num(k?.ms) != null ? `Antwort in ${nf(k.ms)} ms` : '';
  const tip = [k && 'Uptime Kuma: ' + SVC_LABEL[st], num(up?.u24) != null && `24 h: ${nf(up.u24 * 100, 2)} %`, sv.auto && 'automatisch erkannt'].filter(Boolean).join(' · ');
  const href = safeUrl(sv.url), tag = href ? 'a' : 'div';
  return `<${tag} class="svc ${st === 'crit' ? 'bad' : ''}" data-k="s-${esc(sv.group + '|' + sv.name + '|' + (sv.container || ''))}" ${href ? `href="${esc(href)}" ${sv.self ? '' : 'target="_blank" rel="noopener noreferrer"'}` : ''} title="${esc(tip)}">${icon(sv.icon, sv.name)}<span class="svc-t"><b>${esc(sv.name)}</b><span class="muted">${esc(sv.desc)}</span>${info ? `<span class="s">${info}</span>` : ''}</span><span class="svc-s ${st}">${st ? led(st) : ''}<span class="${st === 'ok' ? 'vh' : ''}">${SVC_LABEL[st]}</span></span></${tag}>`;
}
function servicesHtml() {
  const q = svcQuery.trim().toLowerCase(), hit = (...t) => !q || t.some(x => String(x || '').toLowerCase().includes(q));
  const sv = arr(S.services).filter(x => hit(x.name, x.desc, x.group)), groups = [...new Set(sv.map(x => x.group))];
  const bm = arr(S.bookmarks).flatMap(g => arr(g.items).map(b => ({ ...b, group: g.group }))).filter(b => safeUrl(b.url) && hit(b.name, b.group));
  return '<div class="grps">' + groups.map(g => { const it = sv.filter(x => x.group === g); return `<div class="grp" data-k="g-${esc(g)}" style="--n:${Math.min(4, it.length)}"><h3>${esc(g)} <span class="muted">${it.filter(x => svcState(x) === 'ok').length} von ${it.length} erreichbar</span></h3><div class="svcs">${it.map(serviceTile).join('')}</div></div>`; }).join('') +
    (bm.length ? `<div class="grp" data-k="g-lesezeichen" style="--n:${Math.min(4, bm.length)}"><h3>Lesezeichen</h3><div class="svcs">${bm.map(b => `<a class="svc bm" href="${esc(safeUrl(b.url))}" target="_blank" rel="noopener noreferrer"><span class="icon" aria-hidden="true">${esc(b.abbr || '')}</span><span class="svc-t"><b>${esc(b.name)}</b><span class="muted">${esc(b.group)}</span></span></a>`).join('')}</div></div>` : '') + '</div>' +
    (q && !sv.length && !bm.length ? `<p class="empty">Kein Dienst passt zu „${esc(svcQuery)}“. Enter sucht im Web.</p>` : '');
}
pages[''] = {
  title: 'Übersicht',
  render() {
    Power.warm();
    const gs = guests(), cs = containers(), ev = arr(S.events).filter(e => !e.noise);
    const sum = `<a href="#/gaeste">${cluster() ? `${gs.filter(g => g.status === 'running').length} von ${gs.length} Gästen laufen` : 'Gäste: –'}</a><a href="#/container">${cs.filter(c => c.state === 'running').length} von ${cs.length} Containern laufen</a><a href="#/logs/alle">${ev.length ? `${ev.length} auffällige Logzeilen in der letzten Stunde` : 'Logs unauffällig'}</a>`;
    return head('Übersicht', `<span class="sums">${sum}</span>`) + firstSteps() + findingsHtml() +
      (devices().length || pveStorages().length ? `<div class="cols"><div>${sec('Server', rack(servers()), '<a href="#/server">Alle Details</a>')}${things().length ? sec('Steckdosen, Netzwerk, Sonstiges', `<ul class="things">${things().map(thingUnit).join('')}</ul>`, '', '', 'things') : ''}</div><div>${sec('Strom', powerBox(), '<a href="#/strom">Verlauf</a>')}${sec('Speicher', storageBox())}</div></div>` : '') +
      sec('Dienste', servicesHtml(), `<form class="find-svc" id="svcform" role="search"><label class="vh" for="svcq">Dienste filtern, Enter sucht im Web</label><input type="search" id="svcq" placeholder="Filtern, Enter sucht im Web" autocomplete="off"></form>`);
  },
  after(first) {
    if (!first) return;
    const q = $('svcq'); q.value = svcQuery; q.oninput = () => { svcQuery = q.value; render(); };
    $('svcform').onsubmit = e => { e.preventDefault(); if (q.value.trim()) window.open('https://duckduckgo.com/?q=' + encodeURIComponent(q.value.trim()), '_blank', 'noopener'); };
  },
};
