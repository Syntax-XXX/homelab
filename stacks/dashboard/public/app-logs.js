// Live-Logs: alle Auffälligkeiten oder der Strom eines Containers (Server-Sent Events).
'use strict';
const Logs = {
  sel: store.get('logs.sel') || 'alle', es: null, level: 'all', q: '', filter: '', follow: true, count: 0, issues: '', state: '', lastTs: 0, lastMsgs: new Set(), endedAt: 0, el: null, buf: [], raf: 0,
  LV: { error: 'ERR', warn: 'WRN', info: 'INF', debug: 'DBG' }, MAX: 3000,
  visible(lv, msg) {
    if (this.level === 'warn' && lv !== 'warn' && lv !== 'error' || this.level === 'error' && lv !== 'error') return false;
    return !this.q || msg.toLowerCase().includes(this.q.toLowerCase());
  },
  // Treffer als Textknoten + <mark>, nie als HTML
  mark(el, msg) {
    el.textContent = ''; if (!this.q) { el.textContent = msg; return; }
    const low = msg.toLowerCase(), q = this.q.toLowerCase(); let i = 0, j;
    if (low.length !== msg.length) { el.textContent = msg; return; }
    while ((j = low.indexOf(q, i)) >= 0) { el.append(msg.slice(i, j)); const m = document.createElement('mark'); m.textContent = msg.slice(j, j + q.length); el.append(m); i = j + q.length; }
    el.append(msg.slice(i));
  },
  line(e, src) {
    const lv = this.LV[e.level] ? e.level : 'info', msg = String(e.msg ?? ''), t = new Date(e.ts), d = document.createElement('div');
    d.className = `ln lv-${lv}`; d.hidden = !this.visible(lv, msg); d._lv = lv; d._msg = msg;
    d.innerHTML = `<time title="${esc(fmtDT(t))}">${two(t.getHours())}:${two(t.getMinutes())}:${two(t.getSeconds())}</time><span class="lv" ${e.stderr ? 'title="stderr"' : ''}>${this.LV[lv]}</span><span class="m">${src ? `<a class="src" href="${esc(logHref(e.key || ''))}">${esc(src)}</a> ` : ''}<span class="t"></span></span>`;
    this.mark(d.querySelector('.t'), msg); return d;
  },
  note(t) { this.el.innerHTML = `<p class="lstate">${esc(t)}</p>`; },
  counter() {
    const c = $('lcount'); if (!c || !this.el) return;
    const shown = this.el.querySelectorAll('.ln:not([hidden])').length, total = this.el.querySelectorAll('.ln').length;
    c.textContent = `${shown === total ? nf(total) : `${nf(shown)} von ${nf(total)}`} Zeilen${this.sel === 'alle' ? '' : ', ' + this.state}`;
  },
  bottom() { if (this.follow && this.el) this.el.scrollTop = this.el.scrollHeight; },
  refilter() {
    for (const d of this.el.querySelectorAll('.ln')) { d.hidden = !this.visible(d._lv, d._msg); this.mark(d.querySelector('.t'), d._msg); }
    this.counter(); this.bottom();
  },
  showIssues() {
    const ev = arr(S.events).filter(e => !e.noise), key = ev.map(e => e.ts + e.key + e.msg).join('|'); if (key === this.issues) return; this.issues = key;
    if (!ev.length) { this.note('Keine Warnungen oder Fehler in der letzten Stunde.'); return this.counter(); }
    this.el.replaceChildren(...ev.slice().sort((a, b) => a.ts - b.ts).map(e => this.line(e, e.container))); this.counter(); this.bottom();
  },
  close() { this.es?.close(); this.es = null; cancelAnimationFrame(this.raf); this.raf = 0; this.buf = []; },
  open(keep) {
    this.close(); this.issues = ''; this.endedAt = 0;
    if (!keep) { this.el.textContent = ''; this.lastTs = 0; this.lastMsgs.clear(); }
    if (this.sel === 'alle') return this.showIssues();
    this.missing = !containers().some(c => c.key === this.sel);
    if (this.missing) return this.note('Diesen Container gibt es nicht (mehr).');
    if (me?.mode === 'password' && !me.authed) { this.state = 'nicht angemeldet'; this.el.innerHTML = gate({ status: 'auth' }); return this.counter(); }
    if (!keep) this.note('Verbinde …'); this.state = 'verbinde';
    const es = this.es = new EventSource(`/api/logs?c=${encodeURIComponent(this.sel)}&tail=400`);
    const flush = () => {
      this.raf = 0; this.el.querySelector('.lstate')?.remove();
      this.el.append(...this.buf.map(e => this.line(e))); this.buf = [];
      while (this.el.children.length > this.MAX) this.el.firstChild.remove();
      this.counter(); this.bottom();
    };
    es.onmessage = m => {
      let e; try { e = JSON.parse(m.data); } catch { return; }
      // nach einer Neuverbindung kommen alte Zeilen noch einmal
      if (e.ts < this.lastTs || e.ts === this.lastTs && this.fresh && this.lastMsgs.has(e.msg)) return;
      if (e.ts > this.lastTs) { this.lastTs = e.ts; this.lastMsgs.clear(); this.fresh = false; }
      this.lastMsgs.add(e.msg); this.buf.push(e); if (!this.raf) this.raf = requestAnimationFrame(flush);
    };
    es.onopen = () => { this.fresh = true; this.state = 'live'; this.counter(); setTimeout(() => { if (this.es === es && this.el.querySelector('.lstate')) this.note('Verbunden, noch keine Ausgabe.'); }, 1500); };
    es.addEventListener('end', () => { es.close(); this.endedAt = Date.now(); this.state = 'Ausgabe beendet'; this.counter(); });
    es.onerror = async ev => {
      if (this.es !== es || this.endedAt) return;
      if (ev.data) { es.close(); let m = ''; try { m = JSON.parse(ev.data).msg; } catch { /* ohne Text */ } this.state = 'Fehler: ' + (m || 'Verbindung abgebrochen'); this.endedAt = Date.now(); this.counter(); await loadMe(); if (this.es === es && this.el && me?.mode === 'password' && !me.authed) this.open(); return; }   // z. B. in einem anderen Tab abgemeldet
      this.state = 'getrennt, verbinde neu'; this.counter();
      if (es.readyState !== 2) return;            // Browser verbindet selbst neu
      this.endedAt = Date.now(); await loadMe();  // endgültig abgelehnt: abgemeldet oder Server neu gestartet
      if (this.es === es && this.el && me?.mode === 'password' && !me.authed) this.open();
    };
  },
  select(k) { if (k === this.sel && this.el?.childNodes.length) return; this.sel = k; store.set('logs.sel', k); if (this.el) this.open(); },
};
actions.follow = () => { Logs.follow = !Logs.follow; render(); Logs.bottom(); };
actions.clearlog = () => { if (Logs.sel !== 'alle') { Logs.el.textContent = ''; Logs.counter(); } };
actions.loglevel = b => { Logs.level = b.dataset.l; render(); Logs.refilter(); };

pages.logs = {
  title: 'Logs', key: () => 'logs', wide: true,
  render(a) {
    const want = a.length ? a.join('/') : null; if (want) { Logs.sel = want; store.set('logs.sel', want); }
    else if (containers().length && !containers().some(x => x.key === Logs.sel)) Logs.sel = 'alle';   // gemerkter Container ist weg
    const cs = containers(), issues = arr(S.events).filter(e => !e.noise).length, f = Logs.filter.toLowerCase(), c = cs.find(x => x.key === Logs.sel), cur = k => Logs.sel === k ? 'aria-current="true"' : '';
    const item = x => `<li data-k="l-${esc(x.key)}"><a class="ci" ${cur(x.key)} href="${esc(logHref(x.key))}">${led(ctState(x).cls, ctState(x).label)}<span class="nm" title="${esc(x.name)}">${esc(x.name)}</span><span class="n ${x.logs?.errors ? 't-crit' : ''}">${x.logs?.errors ? nf(x.logs.errors) + ' Fehler' : num(x.stats?.cpu) != null ? pc(x.stats.cpu * 100, 1) : ''}</span></a></li>`;
    const hosts = [...new Set(cs.map(x => x.host))], all = `<li><a class="ci" ${cur('alle')} href="#/logs/alle">${led(issues ? 'warn' : 'ok')}<span class="nm">Alle Auffälligkeiten</span><span class="n">${nf(issues)}</span></a></li>`;
    const h = arr(c?.hist), dz = safeUrl(S.dozzleUrl), ms = (l, v, s) => `<figure><figcaption><span>${l}</span><b>${v}</b></figcaption>${s}</figure>`;
    return head('Logs', '', dz ? link(dz, 'Dozzle öffnen') : '') + `<div class="logs">
      <aside class="ls"><label class="vh" for="cfilter">Container filtern</label><input type="search" id="cfilter" placeholder="Container filtern" autocomplete="off"><div class="cl"><ul>${all}</ul>${hosts.map(x => { const l = cs.filter(y => y.host === x && y.name.toLowerCase().includes(f)); return l.length ? `<h3>${esc(x)} <span>${l.filter(y => y.state === 'running').length}/${l.length}</span></h3><ul>${l.map(item).join('')}</ul>` : ''; }).join('')}</div></aside>
      <section class="lm" aria-label="Logausgabe"><label class="lsel"><span class="vh">Container</span><select id="csel"><option value="alle" ${Logs.sel === 'alle' ? 'selected' : ''}>Alle Auffälligkeiten (${issues})</option>${cs.map(x => `<option value="${esc(x.key)}" ${Logs.sel === x.key ? 'selected' : ''}>${esc(x.key)}, ${esc(ctState(x).label)}</option>`).join('')}</select></label>
      <div class="lh">${c ? `<div class="lt"><h2>${led(ctState(c).cls)} ${esc(c.name)}</h2><p class="s brk">${esc(c.host)}, ${esc(c.image)}, ${esc(c.status)}</p></div><div class="lg">${ms('CPU', num(c.stats?.cpu) == null ? DASH : pc(c.stats.cpu * 100, 1), spark([h.map(p => p.cpu * 100)], { colors: ['--c1'], h: 26, label: 'CPU-Verlauf' }))}${ms('RAM', bytes(c.stats?.mem), spark([h.map(p => p.mem)], { colors: ['--c1'], h: 26, label: 'RAM-Verlauf' }))}</div><div class="btns">${ctButtons(c)}${dz && c.id && c.host === 'selfhost' ? link(dz.replace(/\/$/, '') + '/container/' + encodeURIComponent(c.id), 'In Dozzle', 'btn') : ''}</div>` : `<div class="lt"><h2>${Logs.sel === 'alle' ? 'Alle Auffälligkeiten' : esc(Logs.sel)}</h2><p class="s">Warnungen und Fehler aller Container der letzten Stunde, jede Minute aktualisiert</p></div>`}</div>
      <div class="lb"><label class="vh" for="lq">Logs durchsuchen</label><input type="search" id="lq" placeholder="Logs durchsuchen" autocomplete="off"><span class="seg" role="group" aria-label="Stufe">${[['all', 'Alle'], ['warn', 'ab Warnung'], ['error', 'Fehler']].map(([k, l]) => `<button type="button" data-act="loglevel" data-l="${k}" aria-pressed="${Logs.level === k}">${l}</button>`).join('')}</span><button type="button" class="btn" data-act="follow" aria-pressed="${Logs.follow}">Mitlaufen</button><button type="button" class="btn" data-act="clearlog" ${Logs.sel === 'alle' ? 'disabled' : ''}>Leeren</button><span class="s" id="lcount" data-keep="lcount"></span></div>
      <div id="lines" class="lines" data-keep="lines" tabindex="0" role="region" aria-label="Logzeilen"></div></section></div>`;
  },
  after(first) {
    if (first) {
      Logs.el = $('lines'); $('cfilter').value = Logs.filter; $('lq').value = Logs.q; let t;
      $('cfilter').oninput = e => { Logs.filter = e.target.value.trim(); render(); };
      $('lq').oninput = e => { clearTimeout(t); t = setTimeout(() => { Logs.q = e.target.value.trim(); if (Logs.el) Logs.refilter(); }, 150); };
      $('csel').onchange = e => { location.hash = e.target.value === 'alle' ? '#/logs/alle' : logHref(e.target.value); };
      // Hochscrollen hält an, am Ende läuft es weiter
      Logs.el.onscroll = () => { const l = Logs.el, end = l.scrollHeight - l.scrollTop - l.clientHeight < 30; if (end !== Logs.follow) { Logs.follow = end; document.querySelector('[data-act=follow]')?.setAttribute('aria-pressed', end); } };
      Logs.shown = null;
    }
    $('csel').value = Logs.sel;
    const auth = !!me?.authed;
    if (Logs.missing && containers().some(c => c.key === Logs.sel)) Logs.shown = null;   // Containerliste kam erst später oder der Container ist wieder da
    if (Logs.shown !== Logs.sel || Logs.sel !== 'alle' && Logs.auth !== auth) { Logs.shown = Logs.sel; Logs.auth = auth; Logs.follow = true; Logs.open(); render(); }
    else if (Logs.sel === 'alle') Logs.showIssues();
    else if (Logs.endedAt && Date.now() - Logs.endedAt > 4000 && containers().find(c => c.key === Logs.sel)?.state === 'running') Logs.open(true);
  },
  leave() { Logs.close(); Logs.el = null; Logs.shown = null; },
};
