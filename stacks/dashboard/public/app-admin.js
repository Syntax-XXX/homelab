// Zeitpläne, Protokoll und Geräteverwaltung (alles nur nach Anmeldung)
'use strict';
const DAYS = [[1, 'Mo'], [2, 'Di'], [3, 'Mi'], [4, 'Do'], [5, 'Fr'], [6, 'Sa'], [0, 'So']];
const Sched = { url: '/api/schedules', draft: null, base: null, busy: false, n: 0 };
const schedOps = d => arr(d?.powerOps).filter(o => o === 'on' || o === 'soft');
const schedTargets = () => devices().filter(d => has(d, 'power') && schedOps(d).length);
const schedDirty = () => Sched.draft && JSON.stringify(Sched.draft) !== Sched.base;
addEventListener('beforeunload', e => { if (schedDirty()) e.preventDefault(); });
pages.zeitplaene = {
  title: 'Zeitpläne',
  render() {
    const c = gated(Sched.url, 30000), g = gate(c), h = head('Zeitpläne', 'Geräte zu festen Zeiten einschalten oder herunterfahren, Ortszeit Berlin'); if (g) return h + g;
    if (!Sched.draft || !schedDirty() && Sched.src !== c.data && Sched.base !== JSON.stringify(arr(c.data.schedules))) { Sched.src = c.data; Sched.draft = structuredClone(arr(c.data.schedules)); Sched.base = JSON.stringify(Sched.draft); Sched.keys = Sched.draft.map(() => ++Sched.n); }
    const T = schedTargets(), dirty = schedDirty(), dis = me?.mode === 'off' ? 'disabled' : '';
    return h + errLine(c) + (Sched.draft.length ? `<ul class="scheds">${Sched.draft.map((s, i) => {
      const d = deviceById(s.server), k = Sched.keys[i], ops = d ? schedOps(d) : [];
      return `<li class="${s.enabled ? '' : 'is-off'}" data-k="z-${k}"><label class="flt"><span>Gerät</span><select data-z="${i}" data-key="server">${T.some(x => x.id === s.server) ? '' : `<option value="${esc(s.server)}" selected>${esc(s.server || 'bitte wählen')}${s.server ? ' (nicht schaltbar)' : ''}</option>`}${T.map(x => `<option value="${esc(x.id)}" ${x.id === s.server ? 'selected' : ''}>${esc(devName(x))}</option>`).join('')}</select></label>
        <label class="flt"><span>Aktion</span><select data-z="${i}" data-key="op">${[...new Set([...ops, s.op])].map(o => `<option value="${esc(o)}" ${o === s.op ? 'selected' : ''}>${esc(POWER[o]?.[0] || o)}</option>`).join('')}</select></label>
        <label class="flt"><span>Uhrzeit</span><input type="time" data-z="${i}" data-key="time" value="${esc(s.time)}" required></label>
        <fieldset class="dayset"><legend>Tage</legend>${DAYS.map(([v, l]) => `<label><input type="checkbox" data-z="${i}" data-day="${v}" ${arr(s.days).includes(v) ? 'checked' : ''}><span>${l}</span></label>`).join('')}</fieldset>
        <label class="chk"><input type="checkbox" data-z="${i}" data-key="enabled" ${s.enabled ? 'checked' : ''}>aktiv</label>
        <span class="s last">${s.lastRun ? 'Zuletzt ' + esc(when(s.lastRun?.ts ?? s.lastRun)) : 'Noch nicht gelaufen'}</span>
        <button type="button" class="btn quiet" data-act="zdel" data-i="${i}" ${dis}>Entfernen</button></li>`;
    }).join('')}</ul>` : '<p class="empty">Noch keine Zeitpläne. Ein typischer Anfang: werktags um 7:00 einschalten, um 23:00 herunterfahren.</p>') +
      `<div class="savebar"><button type="button" class="btn" data-act="zadd" ${T.length && !dis ? '' : 'disabled'}>Zeitplan hinzufügen</button><button type="button" class="btn primary" data-act="zsave" ${dirty && !Sched.busy && !dis ? '' : 'disabled'}>${Sched.busy ? 'Speichert …' : 'Speichern'}</button>${dirty ? '<button type="button" class="btn quiet" data-act="zreset">Verwerfen</button><span class="t-warn">Nicht gespeicherte Änderungen</span>' : ''}</div>${T.length ? '' : '<p class="s">Kein Gerät lässt sich per Zeitplan schalten.</p>'}`;
  },
  after() {   // Formularfelder folgen dem Entwurf, auch nach Verwerfen
    document.querySelectorAll('[data-z]').forEach(el => { const s = Sched.draft?.[el.dataset.z]; if (!s) return; if (el.dataset.day) el.checked = arr(s.days).includes(+el.dataset.day); else if (el.type === 'checkbox') el.checked = !!s.enabled; else if (el.value !== String(s[el.dataset.key]) && el !== document.activeElement) el.value = s[el.dataset.key]; });
  },
};
document.addEventListener('input', e => {
  const el = e.target, i = el.dataset?.z; if (i == null) return; const s = Sched.draft[i]; if (!s) return;
  if (el.dataset.day) { const v = +el.dataset.day, set = new Set(s.days); el.checked ? set.add(v) : set.delete(v); s.days = [...set].sort(); }
  else if (el.type === 'checkbox') s.enabled = el.checked;
  else s[el.dataset.key] = el.value;
  if (el.dataset.key === 'server') { const o = schedOps(deviceById(s.server)); if (o.length && !o.includes(s.op)) s.op = o[0]; }
  render();
});
actions.zadd = () => { const d = schedTargets()[0]; Sched.draft.push({ server: d.id, op: schedOps(d)[0], time: '07:00', days: [1, 2, 3, 4, 5], enabled: true, lastRun: null }); Sched.keys.push(++Sched.n); render(); };
actions.zdel = b => { Sched.draft.splice(+b.dataset.i, 1); Sched.keys.splice(+b.dataset.i, 1); render(); document.querySelector('[data-act=zadd]')?.focus(); };
actions.zreset = () => { Sched.draft = null; render(); };
actions.zsave = async () => {
  const bad = Sched.draft.find(s => !s.server || !/^\d\d:\d\d$/.test(s.time) || !arr(s.days).length);
  if (bad) return toast(!bad.server ? 'Bitte überall ein Gerät wählen.' : !arr(bad.days).length ? `Der Zeitplan für ${devName(deviceById(bad.server) || { id: bad.server })} braucht mindestens einen Tag.` : `Der Zeitplan für ${devName(deviceById(bad.server) || { id: bad.server })} braucht eine Uhrzeit.`, 'bad');
  Sched.busy = true; render();
  try {
    // gespeichert wird die ganze Liste: Änderungen aus einem anderen Fenster nicht still überschreiben
    const plain = l => JSON.stringify(arr(l).map(({ lastRun, ...s }) => s)), cur = (await api('GET', Sched.url)).schedules;
    if (plain(cur) !== plain(JSON.parse(Sched.base)) && !await confirmDialog({ title: 'Zeitpläne wurden anderswo geändert', text: 'Seit du diese Seite geöffnet hast, wurden Zeitpläne in einem anderen Fenster gespeichert. Speichern ersetzt sie durch deinen Stand.', ok: 'Trotzdem speichern', danger: true })) { Sched.busy = false; return render(); }
    const sent = JSON.stringify(Sched.draft); await api('PUT', Sched.url, { schedules: JSON.parse(sent) }); toast('Zeitpläne gespeichert.');
    if (JSON.stringify(Sched.draft) === sent) Sched.draft = null; else Sched.base = sent;   // währenddessen weiter bearbeitet: Eingaben behalten
 const c = gatedCache.get(Sched.url); if (c) await refresh(Sched.url, c); else gated(Sched.url); }
  catch (e) { toast('Speichern fehlgeschlagen: ' + e.message, 'bad'); }
  Sched.busy = false; render();
};

let auditQ = '';
const OPS = { 'power on': 'Einschalten', 'power soft': 'Herunterfahren', 'power off': 'Hart ausschalten', 'power reset': 'Harter Neustart', 'power cycle': 'Aus und wieder an', 'guest start': 'Gast starten', 'guest shutdown': 'Gast herunterfahren', 'guest stop': 'Gast hart stoppen', 'guest reboot': 'Gast neu starten',
  'container start': 'Container starten', 'container stop': 'Container stoppen', 'container restart': 'Container neu starten', 'uid on': 'Ortungslicht an', 'uid off': 'Ortungslicht aus', 'bmc reset': 'Verwaltung neu starten', 'device save': 'Gerät speichern', 'device delete': 'Gerät löschen', 'trust certificate': 'Zertifikat akzeptieren', 'media insert': 'Abbild einlegen', 'media eject': 'Abbild auswerfen', schedules: 'Zeitpläne speichern', login: 'Anmeldung' };
const opText = a => OPS[a] || (/^boot /.test(a) ? 'Startgerät: ' + a.slice(5) : a || DASH);
pages.protokoll = {
  title: 'Protokoll',
  render() {
    const url = '/api/audit', c = gated(url, 30000), g = gate(c), h = head('Protokoll', 'Wer hat wann was ausgelöst', g ? '' : btn('Neu laden', 'reload', { url })); if (g) return h + g;
    const q = auditQ.trim().toLowerCase(), all = arr(c.data.entries), l = all.filter(e => !q || [e.user, e.ip, opText(e.action), e.target, e.error].join(' ').toLowerCase().includes(q));
    return h + errLine(c) + `<div class="filters"><label class="flt grow"><span>Suche</span><input type="search" id="auditq" placeholder="Benutzer, Ziel, Aktion" autocomplete="off"></label></div>` + table('audit', ['Zeit', 'Aktion', 'Ziel', 'Ergebnis', 'Benutzer', 'Adresse'], l.map(e => `<tr>${td('Zeit', esc(when(e.ts)), 'nw')}${td('Aktion', esc(opText(e.action)), 'main')}${td('Ziel', esc(e.target || DASH), 'brk')}${td('Ergebnis', e.ok ? 'ausgeführt' : `<span class="t-crit">fehlgeschlagen</span>${e.error ? `<span class="s brk">${esc(e.error)}</span>` : ''}`)}${td('Benutzer', esc(e.user || DASH))}${td('Adresse', esc(e.ip || DASH), 'mono')}</tr>`), all.length ? 'Kein Eintrag passt zur Suche.' : 'Noch keine Einträge.');
  },
  after() { const q = $('auditq'); if (q && !q.oninput) { q.value = auditQ; q.oninput = () => { auditQ = q.value; render(); }; } },
};

// ---------- Geräteverwaltung: Formulare entstehen aus den Feldbeschreibungen der Treiber
const KINDS = { server: 'Server', nas: 'Netzwerkspeicher', plug: 'Steckdosen', network: 'Netzwerk', other: 'Sonstiges' };
const DEV = '/api/devices', DRV = '/api/drivers';
pages.geraete = {
  title: 'Geräte',
  titleFor: a => deviceById(a[0])?.name || 'Geräte',
  render(a) {
    if (a[0]) return deviceDetail(a[0]);
    const c = gated(DEV, 30000), dr = gated(DRV), g = gate(c) || gate(dr), h = head('Geräte', 'Hardware, die das Dashboard abfragt und steuert', g ? '' : btn('Gerät hinzufügen', 'devadd', {}, 'primary')); if (g) return h + g;
    const drv = id => arr(dr.data.drivers).find(x => x.id === id), kind = x => KINDS[drv(x.driver)?.kind] ? drv(x.driver).kind : 'other';
    const rows = k => arr(c.data.devices).filter(x => kind(x) === k).map(x => {
      const d = deviceById(x.id), st = x.enabled === false ? { cls: 'off', label: 'deaktiviert' } : d ? devState(d) : { cls: 'off', label: 'noch keine Daten' };
      return `<tr data-k="dv-${esc(x.id)}">${td('Gerät', `${led(st.cls)} ${d ? `<a href="${devHref(d)}"><b>${esc(devName(x))}</b></a>` : `<b>${esc(devName(x))}</b>`}<span class="s">${devName(x) === x.id ? '' : esc(x.id)}</span>`, 'main')}${td('Anbindung', esc(drv(x.driver)?.name || x.driver))}${td('Knoten', esc(x.node || DASH))}${td('Status', `<span class="${st.cls === 'crit' ? 't-crit' : ''}">${esc(st.label)}</span>${d?.certChanged ? `<div class="btns">${btn('Zertifikat prüfen', 'trust', { id: x.id }, 'danger')}</div>` : ''}`)}${td('Aktionen', x.source === 'env' ? '<span class="muted">fest in der Serverkonfiguration, nur lesbar</span>' : `<div class="btns">${btn('Bearbeiten', 'devedit', { id: x.id })}${btn('Löschen', 'devdel', { id: x.id }, 'danger')}</div>`, 'act')}</tr>`;
    });
    return h + errLine(c) + (Object.keys(KINDS).map(k => { const r = rows(k); return r.length ? sec(KINDS[k], table('devs', ['Gerät', 'Anbindung', 'Knoten', 'Status', 'Aktionen'], r, '')) : ''; }).join('') || '<p class="empty">Noch keine Geräte. Füge deinen ersten Server, ein NAS, eine Steckdose oder einen Switch hinzu.</p>');
  },
  after(first, a) { if (wantNew && !a[0] && gatedCache.get(DEV)?.data && gatedCache.get(DRV)?.data) { wantNew = false; deviceForm(null); } },
  leave() { wantNew = false; },
};
let wantNew = false;   // aus „Erste Schritte“: Formular öffnen, sobald (nach der Anmeldung) alles geladen ist
actions.firstdev = () => { addEventListener('hashchange', () => { wantNew = true; render(); }, { once: true }); location.hash = '#/geraete'; };
// Beim Zertifikat stehen beide Fingerabdrücke direkt im Dialog
actions.trust = b => {
  const d = deviceById(b.dataset.id), cc = d?.certChanged; if (!cc?.new) return;
  openDialog(`Zertifikat von ${devName(d)} hat sich geändert`, x => {
    x.body.innerHTML = `<p>Vergleiche den neuen Fingerabdruck mit dem, den das Gerät selbst anzeigt.</p><dl class="fp"><dt>Bisher</dt><dd class="mono">${esc(cc.old || DASH)}</dd><dt>Jetzt</dt><dd class="mono">${esc(cc.new)}</dd></dl><p class="note warn">Akzeptiere es nur, wenn du den Grund kennst, etwa ein Firmware-Update. Sonst könnte jemand die Verbindung abfangen und das Passwort mitlesen.</p>`;
    x.foot.innerHTML = '<button type="button" class="btn" data-cancel data-first>Gesperrt lassen</button><button type="submit" class="btn danger">Neues Zertifikat akzeptieren</button>';
    x.form.onsubmit = e => { e.preventDefault(); x.close(true); };
  }, 'danger').then(ok => ok && act({ label: `${devName(d)}: Zertifikat akzeptiert`, url: `${DEV}/${encodeURIComponent(d.id)}/trust`, body: { fingerprint: cc.new } }));
};
actions.devadd = () => deviceForm(null);
actions.devedit = b => deviceForm(arr(gatedCache.get(DEV)?.data?.devices).find(x => x.id === b.dataset.id));
actions.devdel = b => { const id = b.dataset.id, nm = devName(arr(gatedCache.get(DEV)?.data?.devices).find(x => x.id === id) || { id }); act({ label: `${nm}: Gerät löschen`, url: `${DEV}/${encodeURIComponent(id)}/delete`, body: { confirm: id }, dialog: { title: `${nm} löschen`, text: 'Das Dashboard fragt das Gerät nicht mehr ab. Am Gerät selbst ändert sich nichts.', word: id, danger: true, ok: 'Löschen' }, after: () => reload(DEV) }); };

function deviceForm(cur) {
  const drivers = arr(gatedCache.get(DRV)?.data?.drivers), taken = new Set(arr(gatedCache.get(DEV)?.data?.devices).map(x => x.id));
  return openDialog(cur ? `${devName(cur)} bearbeiten` : 'Gerät hinzufügen', d => {
    const known = drivers.some(x => x.id === cur?.driver), groups = Object.keys(KINDS).map(k => [k, drivers.filter(x => (KINDS[x.kind] ? x.kind : 'other') === k)]).filter(([, l]) => l.length);
    d.body.innerHTML = `<label class="fld"><span>Anbindung</span><select name="driver" ${cur ? '' : 'data-first'} required>${cur ? known ? '' : `<option value="${esc(cur.driver)}">${esc(cur.driver)} (unbekannt)</option>` : '<option value="">bitte wählen</option>'}${groups.map(([k, l]) => `<optgroup label="${KINDS[k]}">${l.map(x => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('')}</optgroup>`).join('')}</select><small id="drvdesc"></small></label>
      <div class="two"><label class="fld"><span>Bezeichnung</span><input name="name" maxlength="80" autocomplete="off" placeholder="z. B. Server im Keller"></label><label class="fld"><span>Kurzname (ID)</span><input name="id" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" ${cur ? 'readonly' : ''} required><small>${cur ? 'Lässt sich nachträglich nicht ändern.' : 'Entsteht aus der Bezeichnung. Kleinbuchstaben, Ziffern und Bindestrich, später nicht änderbar.'}</small></label></div>
      <div id="drvfields"></div>
      <div class="two"><label class="fld"><span>Proxmox-Knoten</span><input name="node" list="nodelist" autocomplete="off"><datalist id="nodelist">${Object.keys(S?.nodes || {}).map(n => `<option value="${esc(n)}">`).join('')}</datalist><small>Leer lassen, wenn keiner dazugehört. Bei Steckdosen: was daran hängt.</small></label><label class="fld"><span>Adresse der Weboberfläche</span><input name="mgmtUrl" type="url" placeholder="https://…" autocomplete="off"></label></div>
      <label class="chk"><input type="checkbox" name="enabled">Gerät abfragen</label><div id="testout" role="status"></div>`;
    d.foot.innerHTML = '<button type="button" class="btn" id="devtest">Verbindung testen</button><span class="grow"></span><button type="button" class="btn" data-cancel>Abbrechen</button><button type="submit" class="btn primary">Speichern</button>';
    const f = d.form.elements, vals = { ...(cur?.config || {}) }, secrets = new Set(arr(cur?.secretsSet)), q = s => d.dlg.querySelector(s);
    f.driver.value = cur?.driver || ''; f.id.value = cur?.id || ''; f.name.value = cur?.name || ''; f.node.value = cur?.node || ''; f.mgmtUrl.value = cur?.mgmtUrl || ''; f.enabled.checked = cur ? cur.enabled !== false : true;
    // Kurzname folgt der Bezeichnung, bis man ihn selbst ändert
    let auto = !cur; f.id.addEventListener('input', () => { auto = !f.id.value; });
    f.name.addEventListener('input', () => { if (!auto) return; const base = f.name.value.toLowerCase().replace(/[äöüß]/g, c => ({ ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss' }[c])).replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 28).replace(/-+$/, ''); let id = base, n = 2; while (id && taken.has(id)) id = `${base}-${n++}`; f.id.value = id; });
    const fields = () => arr(drivers.find(x => x.id === f.driver.value)?.fields), input = x => f['cfg.' + x.key];
    const read = () => fields().forEach(x => { const i = input(x); if (i) vals[x.key] = x.type === 'bool' ? i.checked : i.value; });
    let shown = [];
    const draw = () => {
      q('#drvdesc').textContent = drivers.find(x => x.id === f.driver.value)?.desc || '';
      shown = fields();
      q('#drvfields').innerHTML = shown.map(x => {
        const n = `name="${esc('cfg.' + x.key)}"`, help = [x.help, x.type === 'password' && secrets.has(x.key) && 'Ist gespeichert. Leer lassen, um es zu behalten; nach einer geänderten Adresse neu eingeben.'].filter(Boolean).join(' ');
        const sm = help ? `<small>${esc(help)}</small>` : '';
        if (x.type === 'bool') return `<label class="chk"><input type="checkbox" ${n}>${esc(x.label)}</label>${sm ? `<p class="s">${esc(help)}</p>` : ''}`;
        if (x.type === 'select') return `<label class="fld"><span>${esc(x.label)}</span><select ${n}>${x.required ? '' : '<option value="">–</option>'}${arr(x.options).map(o => `<option value="${esc(o.value)}">${esc(o.label ?? o.value)}</option>`).join('')}</select>${sm}</label>`;
        return `<label class="fld"><span>${esc(x.label)}${x.required ? '' : ' <i>optional</i>'}</span><input ${n} type="${x.type === 'password' ? 'password' : x.type === 'number' ? 'number' : 'text'}" ${x.type === 'number' ? 'step="any"' : ''} autocomplete="${x.type === 'password' ? 'new-password' : 'off'}" ${x.type === 'password' && secrets.has(x.key) ? 'placeholder="gespeichert"' : ''}>${sm}</label>`;
      }).join('');
      for (const x of shown) { const i = input(x), v = vals[x.key] ?? x.default; if (x.type === 'bool') i.checked = v === true || v === 'true'; else if (v != null) i.value = v; }
    };
    f.driver.onchange = () => { for (const x of shown) { const i = d.form.elements['cfg.' + x.key]; if (i) vals[x.key] = x.type === 'bool' ? i.checked : i.value; } secrets.clear(); if (cur && f.driver.value === cur.driver) arr(cur.secretsSet).forEach(k => secrets.add(k)); draw(); };
    draw();
    const body = () => {
      read(); const id = f.id.value.trim(), fail = (el, m) => { d.error(m); el?.setAttribute('aria-invalid', 'true'); el?.focus(); return null; }; d.form.querySelectorAll('[aria-invalid]').forEach(x => x.removeAttribute('aria-invalid'));
      if (!f.driver.value) return fail(f.driver, 'Bitte eine Anbindung wählen.');
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) return fail(f.id, 'Der Kurzname darf nur Kleinbuchstaben, Ziffern und Bindestriche enthalten und muss mit Buchstabe oder Ziffer beginnen.');
      if (!cur && taken.has(id)) return fail(f.id, `Den Kurznamen „${id}“ gibt es schon.`);
      const url = f.mgmtUrl.value.trim(); if (url && !/^https?:\/\//i.test(url)) return fail(f.mgmtUrl, 'Die Weboberfläche braucht eine Adresse mit http:// oder https://.');
      const config = {};
      for (const x of fields()) {
        const v = x.type === 'bool' ? vals[x.key] : String(vals[x.key] ?? '').trim(), pwd = x.type === 'password';
        if (x.type === 'bool') { config[x.key] = v; continue; }
        if (v === '') { if (x.required && !(pwd && secrets.has(x.key))) return fail(input(x), `„${x.label}“ fehlt.`); continue; }
        if (x.type === 'number' && isNaN(+v)) return fail(input(x), `„${x.label}“ muss eine Zahl sein.`);
        config[x.key] = x.type === 'number' ? +v : pwd ? input(x).value : v;
      }
      d.error(''); return { id, name: f.name.value.trim() || id, driver: f.driver.value, node: f.node.value.trim() || null, mgmtUrl: url || null, enabled: f.enabled.checked, config };
    };
    const lockBtns = on => d.foot.querySelectorAll('button:not([data-cancel])').forEach(b => { b.disabled = on; });
    q('#devtest').onclick = async () => {
      const b = body(); if (!b) return; const out = q('#testout'); lockBtns(true); out.innerHTML = '<p class="note">Teste Verbindung …</p>';
      try {
        const r = await api('POST', DEV + '/test', b), s = r.status || {}, bits = [s.model, s.bmcName, s.firmware && 'Firmware ' + s.firmware, PW[s.power] && 'Strom ' + PW[s.power], num(s.watts) != null && nf(s.watts) + ' W'].filter(Boolean).join(', ');
        out.innerHTML = `<p class="note ${s.online === false ? 'warn' : 'good'}">${s.online === false ? 'Das Gerät antwortet nicht' + (s.error ? ': ' + esc(s.error) : '.') : `Verbindung steht${bits ? ': ' + esc(bits) : ''}.`}${r.fingerprint ? `<br>Zertifikat: <span class="mono brk">${esc(r.fingerprint)}</span>` : ''}</p>`;
      } catch (e) { out.innerHTML = `<p class="note crit">Test fehlgeschlagen: ${esc(e.message)}</p>`; }
      lockBtns(false); out.scrollIntoView({ block: 'nearest' });
    };
    d.form.onsubmit = async e => {
      e.preventDefault(); const b = body(); if (!b) return; lockBtns(true);
      try { await api('POST', DEV, b); toast(`Gerät ${b.id} gespeichert.`); reload(DEV); pollNow(); d.close(true); } catch (x) { d.error(x.message); }
      lockBtns(false);
    };
  }, 'wide');
}
