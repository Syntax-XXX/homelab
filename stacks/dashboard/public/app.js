// Start: Navigation, Routen, Abfragetakt
'use strict';
const NAV = [['', 'Übersicht'], ['server', 'Server'], ['gaeste', 'Gäste'], ['container', 'Container'], ['logs', 'Logs'], ['strom', 'Strom'], ['zeitplaene', 'Zeitpläne'], ['protokoll', 'Protokoll'], ['geraete', 'Geräte']];
let cur = null;
function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(p => { try { return decodeURIComponent(p); } catch { return p; } });
  const name = parts[0] || ''; return pages[name] ? { name, args: parts.slice(1) } : { name: '', args: [] };
}
let rendering = false;
function render() {
  if (rendering) { queueMicrotask(render); return; }
  rendering = true;
  try { draw(); $('oops')?.remove(); }
  catch (e) {   // unerwartete Daten dürfen die Abfragen nicht anhalten
    console.error(e); if (!$('oops')) { const p = document.createElement('p'); p.id = 'oops'; p.className = 'note crit'; p.textContent = `Diese Seite lässt sich gerade nicht vollständig anzeigen (${e.message}). Die anderen Seiten gehen weiter.`; $('banner').after(p); }
  } finally { rendering = false; }
}
// Verschwindet das Element mit dem Fokus (z. B. ein Knopf nach dem Auslösen), bleibt der Fokus in der Nähe statt am Seitenanfang.
function keepFocus(update) {
  const el = document.activeElement, up = []; if (el && $('page').contains(el)) for (let x = el.parentElement; x && x !== $('page'); x = x.parentElement) up.push(x);
  update(); if (!up.length || document.activeElement === el && el.isConnected) return;
  const box = up.find(x => x.isConnected && x !== $('page').firstElementChild && x.querySelector('.pend, a[href], button:not(:disabled), input, select'));
  (box?.querySelector('.pend') || box?.querySelector('a[href], button:not(:disabled), input, select') || $('h1'))?.focus({ preventScroll: true });
}
function draw() {
  const r = route(), p = pages[r.name], key = p.key ? p.key(r.args) : [r.name, ...r.args].join('/'), first = !cur || cur.key !== key;
  if (first && cur) cur.page.leave?.();
  const c = { crit: 0, warn: 0 }; if (S) for (const f of findings()) f.sev === 2 ? c.crit++ : c.warn++;
  patch($('nav'), `<ul>${NAV.map(([h, l]) => `<li><a href="#/${h}" ${r.name === h ? 'aria-current="page"' : ''}>${l}${h === '' && c.crit + c.warn ? `<span class="cnt ${c.crit ? 'crit' : 'warn'}" title="offene Meldungen">${c.crit + c.warn}</span>` : ''}</a></li>`).join('')}<li class="ext"><a href="/tv">TV-Ansicht</a></li></ul>${me?.mode === 'off' ? '<p class="s">Nur Ansicht. Für Aktionen ADMIN_PASSWORD setzen.</p>' : ''}`);
  patch($("theme"), `<span class="lbl">Design:&nbsp;</span>${THEMES[theme]}`);
  patch($('user'), !me || me.mode === 'off' ? '' : me.authed ? `<span class="who">${esc(me.user || 'angemeldet')}</span>${me.mode === 'password' ? '<button type="button" class="btn quiet" data-act="logout">Abmelden</button>' : ''}` : me.mode === 'password' ? '<button type="button" class="btn" data-act="login">Anmelden</button>' : '');
  const down = failSince && lastOk && Date.now() - lastOk > 7000;
  document.body.classList.toggle('stale', !!down);
  patch($('conn'), down || failSince && !lastOk ? `${led('crit')}keine Verbindung` : lastOk ? `${led('ok')}<span class="live-t">aktuell</span>` : needLogin ? 'nicht angemeldet' : 'verbinde …');
  patch($('banner'), down ? `<p class="note crit">Keine Verbindung zum Dashboard-Server. Gezeigt wird der Stand von ${esc(fmtDT(new Date(lastOk)).slice(12))} Uhr, ein neuer Versuch läuft alle paar Sekunden.</p>` : failSince && !lastOk ? '<p class="note crit">Der Dashboard-Server antwortet nicht. Ein neuer Versuch läuft alle paar Sekunden.</p>' : '');
  if (needLogin) { cur?.page.leave?.(); cur = null; patch($('page'), me?.mode === 'password' ? `<div data-k="r-login">${head('Anmeldung nötig')}${gate({ status: 'auth' })}</div>` : `<p class="empty">${esc(needLogin)}</p>${me?.mode === 'proxy' ? '<p class="empty">Die Anmeldung läuft über den vorgeschalteten Proxy.</p>' : ''}`); $('page')._h = null; return; }
  if (!S) return;
  const html = `<div data-k="r-${esc(key)}" class="${p.wide ? 'p-wide' : ''}">${p.render(r.args)}</div>`;
  if (first) { $('page')._h = null; $('page').textContent = ''; }
  keepFocus(() => patch($('page'), html));
  const moved = cur && first; cur = { key, page: p };
  document.title = (r.name === '' ? 'Homelab' : `${p.titleFor?.(r.args) || p.title} – Homelab`);
  p.after?.(first, r.args);
  if (first) scrollTo(0, num(history.state?.y) ?? 0);   // Zurück: an die alte Stelle
  if (moved) $('h1')?.focus({ preventScroll: true });
}

let needLogin = false, timer = 0, inFlight = false, again = false;
async function poll() {
  clearTimeout(timer); if (inFlight) { again = true; return; } inFlight = true;
  try {
    const s = await http('GET', '/api/state', null, 10000);
    clockSkew = num(s.now) != null ? s.now - Date.now() : 0; S = s; lastOk = Date.now(); failSince = 0; checkPending();
    needLogin = false;
  } catch (e) {   // 401: Lesen ist nur nach Anmeldung erlaubt
    if (e.status === 401) { needLogin = e.message; S = null; failSince = 0; lastOk = 0; await loadMe(); } else failSince ||= Date.now();
  }
  if (!me) await loadMe();
  inFlight = false; clearTimeout(timer); if (!document.hidden) timer = setTimeout(poll, again ? 300 : 3000); again = false; render();
}
const pollNow = () => poll();
document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimeout(timer); else { loadMe().then(render); poll(); } });

document.addEventListener('click', e => { const b = e.target.closest('[data-act]'); if (b && !b.disabled) actions[b.dataset.act]?.(b); });
$('theme').onclick = () => { const k = Object.keys(THEMES); theme = k[(k.indexOf(theme) + 1) % k.length]; store.set('theme', theme); applyTheme(); render(); };
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => Power.draw());
const setMenu = on => { document.body.classList.toggle('menu-open', on); $('menu').setAttribute('aria-expanded', on); };
$('menu').onclick = () => setMenu(!document.body.classList.contains('menu-open'));
$('nav').addEventListener('click', e => { if (e.target.closest('a')) setMenu(false); });
$('skip').onclick = e => { e.preventDefault(); $('h1')?.focus(); };
addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('menu-open')) { setMenu(false); $('menu').focus(); } });
history.scrollRestoration = 'manual'; let scrollT = 0;
addEventListener('scroll', () => { clearTimeout(scrollT); const at = location.hash; scrollT = setTimeout(() => { if (at === location.hash) try { history.replaceState({ y: scrollY }, ''); } catch { /* zu oft (Safari) */ } }, 150); }, { passive: true });
addEventListener('hashchange', () => { clearTimeout(scrollT); closeDialogs(); setMenu(false); render(); });
const clock = () => { const d = new Date(); $('clock').textContent = d.toLocaleDateString('de-DE', { weekday: 'short', day: 'numeric', month: 'long' }) + ', ' + d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }); };
clock(); setInterval(clock, 5000); setInterval(loadMe, 60000);
loadMe().then(() => { render(); poll(); });
