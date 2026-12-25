// Grundlagen: Formatierung, DOM-Abgleich, API, Dialoge, Meldungen. Läuft im <head>, damit das Farbschema vor dem ersten Bild steht.
'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const arr = x => Array.isArray(x) ? x : [];
const num = v => typeof v === 'number' && isFinite(v) ? v : null;
const DASH = '–';
const store = {
  get(k, d = null) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* privates Fenster */ } },
};

// ---------- Farbschema
const THEMES = { auto: 'System', light: 'Hell', dark: 'Dunkel' };
let theme = store.get('theme', 'auto'); if (!THEMES[theme]) theme = 'auto';
const applyTheme = () => { if (theme === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme; };
applyTheme();
const cssVar = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

// ---------- Formatierung: fehlende Werte sind immer "–", nie 0
const nf = (v, d = 0) => num(v) == null ? DASH : v.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d });
const unit = (v, u, d = 0) => num(v) == null ? DASH : nf(v, d) + '\u00a0' + u;
const share = (u, t) => num(u) == null || !num(t) ? null : u / t * 100;
const pc = (p, d = 0) => unit(p, '%', d);
function scaled(v, base, units, d) { if (num(v) == null) return DASH; let i = 0; while (Math.abs(v) >= base && i < units.length - 1) { v /= base; i++; } return nf(v, i === 0 ? 0 : d ?? (Math.abs(v) < 10 ? 1 : 0)) + '\u00a0' + units[i]; }
const bytes = (b, d = 1) => scaled(b, 1024, ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'], d);
const bits = B => scaled(num(B) == null ? null : B * 8, 1000, ['bit/s', 'kbit/s', 'Mbit/s', 'Gbit/s']);
const bps = B => scaled(B, 1000, ['B/s', 'KB/s', 'MB/s', 'GB/s']);
const speed = m => num(m) == null ? DASH : m >= 1000 ? nf(m / 1000, m % 1000 ? 1 : 0) + ' Gbit' : nf(m) + ' Mbit';
function dur(s) {
  if (typeof s === 'string') return esc(s) || DASH;
  if (num(s) == null) return DASH; s = Math.floor(s);
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  return d ? `${d} T ${h} h` : h ? `${h} h ${m} min` : m ? `${m} min` : `${s} s`;
}
function ago(ts) {
  if (num(ts) == null) return DASH;
  const s = Math.max(0, (now() - ts) / 1000);
  return s < 60 ? `vor ${Math.round(s)} s` : s < 3600 ? `vor ${Math.round(s / 60)} min` : s < 86400 ? `vor ${Math.round(s / 3600)} h` : `vor ${Math.round(s / 86400)} T`;
}
const two = n => String(n).padStart(2, '0');
const fmtDT = d => `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()}, ${two(d.getHours())}:${two(d.getMinutes())}`;
// Zeitangaben kommen je nach Quelle als Zahl, ISO- oder US-Datum; Unbekanntes bleibt, wie es ist.
function when(v) {
  if (v == null || v === '') return DASH;
  if (typeof v === 'number') return fmtDT(new Date(v < 1e11 ? v * 1000 : v));
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})/.exec(v);
  if (us) return `${two(us[2])}.${two(us[1])}.${us[3]}, ${two(us[4])}:${us[5]}`;
  const loc = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d:\d\d)(:\d\d)?$/.exec(v);   // ohne Zeitzone: Ortszeit des Geräts, nicht umrechnen
  if (loc) return `${loc[3]}.${loc[2]}.${loc[1]}, ${loc[4]}`;
  if (/^\d{4}-\d\d-\d\dT/.test(v)) { const d = new Date(v); if (!isNaN(d)) return fmtDT(d); }
  return String(v);
}
// Nur http/https (oder eigene Pfade) werden je zu einem Link.
function safeUrl(u) {
  if (typeof u !== 'string' || !u) return null;
  if (/^\/(?![/\\])/.test(u)) return u;
  try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:' ? x.href : null; } catch { return null; }
}
const link = (u, label, cls = '') => { const h = safeUrl(u); return h ? `<a class="${cls}" href="${esc(h)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : ''; };

// ---------- DOM-Abgleich: ändert nur, was sich unterscheidet. Fokus, Scrollstand, Eingaben und Bilder bleiben erhalten.
const keyOf = n => n.nodeType === 1 ? n.getAttribute('data-k') || n.id || null : null;
function morphNode(a, b) {
  if (a.nodeType !== 1) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
  if (a.dataset.keep && a.dataset.keep === b.dataset.keep) return;
  for (const { name, value } of [...b.attributes]) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  for (const { name } of [...a.attributes]) if (!b.hasAttribute(name) && !(name === 'open' && a.localName === 'details')) a.removeAttribute(name);
  morphKids(a, b);
}
function morphKids(a, b) {
  const want = new Set([...b.childNodes].map(keyOf).filter(Boolean)), have = new Map();
  for (const n of [...a.childNodes]) { const k = keyOf(n); if (k) { if (want.has(k) && !have.has(k)) have.set(k, n); else n.remove(); } }
  let cur = a.firstChild;
  for (const n of [...b.childNodes]) {
    const k = keyOf(n);
    let m = k ? have.get(k) : cur && !keyOf(cur) && cur.nodeType === n.nodeType && cur.nodeName === n.nodeName ? cur : null;
    if (m && m.nodeName !== n.nodeName) { if (m === cur) cur = cur.nextSibling; m.remove(); m = null; }
    if (!m) { a.insertBefore(n, cur); continue; }
    if (m === cur) cur = cur.nextSibling; else a.insertBefore(m, cur);
    morphNode(m, n);
  }
  while (cur) { const x = cur.nextSibling; cur.remove(); cur = x; }
}
function patch(el, html) {
  if (!el || el._h === html) return; el._h = html;
  const t = document.createElement('template'); t.innerHTML = html; morphKids(el, t.content);
}

// ---------- Meldungen
function toast(msg, kind = 'ok') {
  const d = document.createElement('div'); d.className = 'toast ' + kind;
  const p = document.createElement('p'); p.textContent = msg;
  const b = document.createElement('button'); b.type = 'button'; b.className = 'btn quiet'; b.textContent = 'Schließen'; b.onclick = () => d.remove();
  if (kind === 'bad') d.setAttribute('role', 'alert');
  d.append(p, b); $('toasts').append(d);
  while ($('toasts').children.length > 4) $('toasts').firstChild.remove();
  if (kind !== 'bad') setTimeout(() => d.remove(), 5000);
}

// ---------- Dialoge
// build(dlg, close) füllt den Dialog; das Ergebnis von close(x) wird zurückgegeben, Abbruch = null.
let dlgCount = 0;   // Dialoge können übereinander liegen (Anmeldung über einem Formular)
function openDialog(title, build, cls = '') {
  return new Promise(resolve => {
    const dlg = document.createElement('dialog'), tid = 'dlg-title-' + ++dlgCount; dlg.className = cls; dlg.setAttribute('aria-labelledby', tid);
    let result = null;
    const close = x => { result = x; dlg.close(); };
    dlg.innerHTML = `<form novalidate><h2 id="${tid}">${esc(title)}</h2><div class="dlg-body"></div><div class="dlg-end"><p class="dlg-err" role="alert" hidden></p><div class="dlg-foot"></div></div></form>`;
    dlg.addEventListener('close', () => { dlg.remove(); resolve(result); });
    build({ dlg, form: dlg.querySelector('form'), body: dlg.querySelector('.dlg-body'), foot: dlg.querySelector('.dlg-foot'), close,
      error(m) { if (m && !dlg.isConnected) return toast(m, 'bad'); const p = dlg.querySelector('.dlg-err'); p.textContent = m || ''; p.hidden = !m; } });   // inzwischen geschlossen: als Meldung zeigen
    document.body.append(dlg); dlg.showModal();
    dlg.querySelector('[data-first]')?.focus();
    dlg.addEventListener('click', e => { if (e.target.closest('[data-cancel]')) { e.preventDefault(); close(null); } });
  });
}
// Zurück-Taste: offene Dialoge gehören zur alten Seite
const closeDialogs = () => document.querySelectorAll('dialog[open]').forEach(d => d.close());
// word gesetzt = Text muss eingetippt werden
const confirmDialog = ({ title, text, warn, word, ok, danger }) => openDialog(title, d => {
  d.body.innerHTML = `${text ? `<p>${esc(text)}</p>` : ''}${warn ? `<p class="note warn">${esc(warn)}</p>` : ''}` +
    (word ? `<label class="fld"><span>Zum Bestätigen <b class="mono">${esc(word)}</b> eintippen</span><input data-first name="word" autocomplete="off" autocapitalize="off" spellcheck="false"></label>` : '');
  d.foot.innerHTML = `<button type="button" class="btn" data-cancel ${word ? '' : 'data-first'}>Abbrechen</button><button type="submit" class="btn ${danger ? 'danger' : 'primary'}" ${word ? 'disabled' : ''}>${esc(ok)}</button>`;
  const sub = d.foot.querySelector('[type=submit]'), inp = d.form.elements.word;
  if (inp) inp.oninput = () => { sub.disabled = inp.value.trim() !== word; };
  d.form.onsubmit = e => { e.preventDefault(); if (!inp || inp.value.trim() === word) d.close(true); };
}, danger ? 'danger' : '');

// ---------- API
let me = null;               // {authed,user,mode}
let clockSkew = 0;           // Serverzeit minus Browserzeit
const now = () => Date.now() + clockSkew;
class ApiError extends Error { constructor(m, status) { super(m); this.status = status; } }
async function http(method, url, body, timeout = 90000) {
  let r;
  const opt = { method, cache: 'no-store', signal: AbortSignal.timeout(timeout) };
  if (method !== 'GET') { opt.headers = { 'Content-Type': 'application/json', 'X-Dash': '1' }; opt.body = JSON.stringify(body ?? {}); }
  try { r = await fetch(url, opt); } catch (e) { throw new ApiError(e.name === 'TimeoutError' ? 'Zeitüberschreitung: keine Antwort vom Dashboard-Server.' : 'Keine Verbindung zum Dashboard-Server.', 0); }
  let j = null; try { j = await r.json(); } catch { /* keine JSON-Antwort */ }
  if (!r.ok || !j || j.ok === false) throw new ApiError(j?.error || (r.status === 401 ? 'Anmeldung nötig.' : `Unerwartete Antwort vom Server (HTTP ${r.status}).`), r.ok ? 500 : r.status);
  return j;
}
// Für Aktionen: bei 401 anmelden und die Anfrage einmal wiederholen.
async function api(method, url, body) {
  try { return await http(method, url, body); }
  catch (e) {
    if (e.status !== 401 || me?.mode === 'proxy' || me?.mode === 'off') throw e;
    if (!await login()) throw new ApiError('Nicht angemeldet, Aktion wurde nicht ausgeführt.', 401);
    return http(method, url, body);
  }
}
async function loadMe() { try { const m = await http('GET', '/api/me', null, 8000); if (m.mode) me = m; } catch { /* beim nächsten Mal */ } }
let loginOpen = null;
function login() {
  return loginOpen ??= openDialog('Anmelden', d => {
    d.body.innerHTML = '<p>Für Aktionen und geschützte Seiten brauchst du das Admin-Passwort.</p><input type="text" name="username" value="admin" autocomplete="username" hidden><label class="fld"><span>Passwort</span><input data-first type="password" name="password" autocomplete="current-password" required></label>';
    d.foot.innerHTML = '<button type="button" class="btn" data-cancel>Abbrechen</button><button type="submit" class="btn primary">Anmelden</button>';
    d.form.onsubmit = async e => {
      e.preventDefault(); const pw = d.form.elements.password, b = d.foot.querySelector('[type=submit]');
      if (!pw.value) return d.error('Bitte das Passwort eingeben.');
      b.disabled = true; d.error('');
      try { await http('POST', '/api/login', { password: pw.value }); await loadMe(); clearGated(); d.close(true); }
      catch (x) { d.error(x.status === 401 ? 'Das Passwort stimmt nicht.' : x.message); pw.select(); pw.focus(); }
      b.disabled = false;
    };
  }).then(ok => { loginOpen = null; render(); if (ok) pollNow(); return !!ok; });
}
async function logout() { try { await http('POST', '/api/logout', {}); } catch (e) { return toast(e.message, 'bad'); } await loadMe(); clearGated(); render(); pollNow(); }

// Geschützte Lesezugriffe mit Zwischenspeicher. Status: load | ok | auth | err
const gatedCache = new Map();
const clearGated = () => gatedCache.clear();
function gated(url, maxAge = Infinity) {
  let c = gatedCache.get(url);
  if (!c) gatedCache.set(url, c = { url, status: 'load', data: null, error: null, at: 0, busy: false });
  if (!me) return c;
  if (me.mode === 'password' && !me.authed) { c.status = 'auth'; return c; }
  if (!c.busy && (!c.at || c.status === 'auth' || Date.now() - c.at > maxAge)) refresh(url, c);   // auth: inzwischen in einem anderen Tab angemeldet
  return c;
}
async function refresh(url, c = gatedCache.get(url)) {
  if (!c) return; c.busy = true;
  try { c.data = await http('GET', url); c.status = 'ok'; c.error = null; }
  catch (e) { c.error = e.message; c.status = e.status === 401 && me?.mode === 'password' ? 'auth' : 'err'; if (c.status === 'auth') me.authed = false; }
  c.busy = false; c.at = Date.now(); render();
}
const reload = url => { const c = gatedCache.get(url); if (c && !c.busy) refresh(url, c); };
// Hinweis statt Inhalt, solange geschützte Daten fehlen; null = Daten sind da.
function gate(c) {
  if (c.status === 'auth') return '<div class="gate"><p>Das ist nur nach Anmeldung sichtbar.</p><button type="button" class="btn primary" data-act="login">Anmelden</button></div>';
  if (c.data) return null;
  if (c.status === 'err') return `<div class="gate"><p class="t-crit">${esc(c.error)}</p>${me?.mode === 'off' ? '' : btn(c.busy ? 'Lädt …' : 'Erneut versuchen', 'reload', { url: c.url })}</div>`;
  return '<p class="empty">Lade …</p>';
}

// ---------- Kleine Bausteine
const led = (cls, label) => `<span class="led ${cls}" ${label ? `role="img" aria-label="${esc(label)}" title="${esc(label)}"` : 'aria-hidden="true"'}></span>`;
const btn = (label, act, data = {}, cls = '') => `<button type="button" class="btn ${cls}" data-act="${act}" data-k="b-${esc(act + (data.op ?? data.on ?? ''))}" ${Object.entries(data).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')} ${me?.mode === 'off' && act !== 'reload' ? 'disabled title="Aktionen sind gesperrt: ADMIN_PASSWORD ist nicht gesetzt"' : ''}>${esc(label)}</button>`;
const lock = '<span class="lock"><svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 7V5a4 4 0 0 1 8 0v2h1v7H3V7zm2 0h4V5a2 2 0 0 0-4 0z" fill="currentColor"/></svg>geschützt</span>';
const level = (p, warn = 75, crit = 90) => p == null ? '' : p >= crit ? 'crit' : p >= warn ? 'warn' : '';
const bar = (p, w, c) => `<span class="bar ${level(p, w, c)}" aria-hidden="true"><i style="width:${p == null ? 0 : Math.max(0, Math.min(100, p)).toFixed(1)}%"></i></span>`;
function spark(series, { max, colors, h = 44, label = '' }) {
  const all = series.flat().filter(v => num(v) != null), n = Math.max(0, ...series.map(s => s.length));
  if (n < 2 || !all.length) return '<div class="spark none">noch kein Verlauf</div>';
  const top = max || Math.max(1e-9, all.reduce((a, b) => Math.max(a, b), 0)) * 1.15;
  return `<svg class="spark" viewBox="0 0 300 ${h}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">` + series.map((s, k) => {
    let d = '', pen = false;
    s.forEach((v, i) => { if (num(v) == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${(i / (n - 1) * 300).toFixed(1)} ${(h - 1 - Math.min(v, top) / top * (h - 3)).toFixed(1)}`; pen = true; });
    return `<path d="${d}" style="stroke:var(${colors[k]})"/>`;
  }).join('') + '</svg>';
}
const ICON_CDN = 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/';
const deadIcons = new Set(), goodIcons = new Set();   // bis ein Bild da ist (oder ohne Internet) steht der Anfangsbuchstabe
function icon(name, label) {
  const src = name ? ICON_CDN + encodeURIComponent(name) + '.svg' : null;
  return `<span class="icon" aria-hidden="true">${src && goodIcons.has(src) ? '' : esc(([...String(label || '?').trim()][0] || '?').toUpperCase())}${src && !deadIcons.has(src) ? `<img src="${esc(src)}" alt="" loading="lazy" width="26" height="26">` : ''}</span>`;
}
let iconRaf = 0;
const iconDone = set => e => {
  const i = e.target; if (i?.localName !== 'img' || !i.parentElement?.classList.contains('icon')) return;
  set.add(i.src); iconRaf ||= requestAnimationFrame(() => { iconRaf = 0; render(); });   // viele Bilder, ein Neuzeichnen
};
document.addEventListener('load', iconDone(goodIcons), true);
document.addEventListener('error', iconDone(deadIcons), true);
const table = (cls, head, rows, empty) => rows.length ? `<table class="tbl ${cls}"><thead><tr>${head.map(h => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>` : `<p class="empty">${esc(empty)}</p>`;
const td = (label, html, cls = '') => `<td data-l="${esc(label)}" class="${cls}">${html}</td>`;
const stat = (label, value, sub = '', cls = '') => `<div class="stat ${cls}"><span class="k">${esc(label)}</span><span class="v">${value}</span>${sub ? `<span class="s">${sub}</span>` : ''}</div>`;
