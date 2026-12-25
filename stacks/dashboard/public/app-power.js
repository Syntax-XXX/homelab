// Strom: Live-Leistung, Verlauf, kWh pro Tag, Kosten – pro Gerät und als Summe.
'use strict';
const RANGES = [['15m', '15 min'], ['1h', '1 h'], ['6h', '6 h'], ['24h', '24 h'], ['48h', '48 h'], ['7d', '7 Tage'], ['30d', '30 Tage'], ['1y', '1 Jahr']];
const Power = {
  range: RANGES.some(r => r[0] === store.get('power.range')) ? store.get('power.range') : '1h', data: {}, err: {}, busy: false, at: 0, hover: null, hide: new Set(), drawn: null,
  price() { const v = parseFloat(store.get('power.price', '0.35')); return v >= 0 ? v : 0.35; },
  ids() { return meters().map(d => d.id); },
  // Übersicht braucht nur "heute": höchstens einmal pro Minute holen
  warm() { if (Date.now() - this.at > 60000) this.load(); },
  today(ids) { const v = ids.map(i => num(this.data[i]?.kwhToday)); return add2(v); },
  every() { return { '15m': 10, '1h': 10, '6h': 30, '24h': 60, '48h': 60 }[this.range] * 1000 || 300000; },
  async load(force) {
    if (this.busy && !force) return; this.busy = true; this.at = Date.now(); const r = this.range;
    await Promise.all(this.ids().map(async id => {
      try { const d = await http('GET', `/api/power?server=${encodeURIComponent(id)}&range=${r}`, null, 20000); if (r === this.range) { this.data[id] = { ...d, asked: r }; delete this.err[id]; } }
      catch (e) { if (r === this.range) this.err[id] = e.message; }
    }));
    this.busy = false; this.drawn = null; render();
  },
  // Mittelwerte je Zeitfenster, damit auch 100 000 Punkte flüssig bleiben
  buckets(pts, key, B) {
    const out = []; let c = null;
    for (const p of pts) { const v = num(p[key]); if (v == null) continue; const t = Math.floor(p.t / B) * B; if (!c || c.t0 !== t) { c = { t0: t, t: t + B / 2, s: 0, n: 0, min: Infinity, max: -Infinity }; out.push(c); } c.s += v; c.n++; c.min = Math.min(c.min, key === 'w' ? num(p.min) ?? v : v); c.max = Math.max(c.max, key === 'w' ? num(p.max) ?? v : v); }
    for (const x of out) x.v = x.s / x.n; return out;
  },
  span: { '15m': 900, '1h': 3600, '6h': 21600, '24h': 86400, '48h': 172800, '7d': 604800, '30d': 2592000, '1y': 31536000 },
  series(one) {
    const span = this.span[this.range] * 1000, ds = (one ? [one] : meters().filter(d => !d.dup).map(d => d.id)).map(id => this.data[id]).filter(d => d?.asked === this.range), step = Math.max(10, ...ds.map(d => num(d.step) || 10)) * 1000;
    if (one) {
      const d = ds[0], P = arr(d?.points), B = Math.max(step, span / 500), agg = B > step || P.some(p => p.max != null);
      return { B: Math.max(B, step), agg, list: [{ k: 'w', name: 'Gesamt', color: '--c0', pts: this.buckets(P, 'w', B), band: agg }, { k: 'p1', name: 'Netzteil 1', color: '--c1', pts: this.buckets(P, 'p1', B) }, { k: 'p2', name: 'Netzteil 2', color: '--c2', pts: this.buckets(P, 'p2', B) }].filter(s => s.k === 'w' || s.pts.length) };
    }
    const B = Math.max(step * 3, span / 400), ms = meters().filter(d => !d.dup && this.data[d.id]?.asked === this.range && this.data[d.id].last);
    const each = ms.map(d => ({ k: d.id, name: devName(d), since: num(this.data[d.id].since) || 0, pts: this.buckets(arr(this.data[d.id].points), 'w', B) }));
    // Geräte ohne einen einzigen Messwert zählen nicht. Summe nur, wo jedes schon messende Gerät einen Wert hat. Lücken bleiben Lücken.
    const maps = each.map(s => new Map(s.pts.map(p => [p.t0, p.v]))), ts = [...new Set(each.flatMap(s => s.pts.map(p => p.t0)))].sort((a, b) => a - b);
    const add = (idx, strict) => ts.flatMap(t => { let v = 0, n = 0; for (const i of idx) { const x = maps[i].get(t); if (x == null) { if (strict && each[i].pts.length && each[i].since < t + B) return []; } else { v += x; n++; } } return n ? [{ t0: t, t: t + B / 2, v }] : []; });
    const cols = ['--c1', '--c2', '--c3'], list = [{ k: 'sum', name: 'Summe', color: '--c0', pts: add(each.map((_, i) => i), true) }];
    if (each.length > 1) { each.slice(0, 3).forEach((s, i) => list.push({ ...s, color: cols[i] })); if (each.length > 3) list.push({ k: 'rest', name: 'Übrige', color: '--faint', pts: add(each.map((_, i) => i).slice(3), true) }); }
    return { B, agg: false, list };
  },
};
document.addEventListener('visibilitychange', () => { if (!document.hidden) Power.at = 0; });
actions.range = b => { Power.range = b.dataset.r; store.set('power.range', Power.range); Power.hover = null; Power.drawn = null; Power.load(true); render(); };
actions.series = b => { const k = b.dataset.s; Power.hide.has(k) ? Power.hide.delete(k) : Power.hide.add(k); Power.drawn = null; render(); };

const euro = k => k == null ? DASH : nf(k * Power.price(), 2) + ' €';
const add2 = v => { const x = v.filter(y => y != null); return x.length ? x.reduce((a, b) => a + b, 0) : null; };
pages.strom = {
  title: 'Strom', key: () => 'strom',
  render(a) {
    const ms = meters(), one = a[0] || null, d1 = one && ms.find(d => d.id === one);
    if (Date.now() - Power.at > Power.every()) Power.load();
    if (!ms.length) return head('Strom') + '<p class="empty">Kein Gerät misst Strom. Server mit Leistungssensor oder messende Steckdosen lassen sich unter <a href="#/geraete">Geräte</a> anlegen.</p>';
    if (one && !d1) return head('Strom') + `<p class="empty">„${esc(one)}“ misst keinen Strom. <a href="#/strom">Zur Summe</a></p>`;
    const use = one ? [d1] : ms.filter(d => !d.dup), D = id => Power.data[id], live = d => { const l = D(d.id)?.last, ok = l && now() - l.t < 60000; return ok ? num(l.w) : fresh(d) ? num(d.watts) : null; };
    const vals = use.map(live), known = vals.filter(v => v != null), w = known.length ? add2(known) : null, sumK = k => { const v = use.map(d => num(D(d.id)?.[k])); return add2(v); }, silent = use.filter(d => D(d.id) && !D(d.id).last).map(devName);
    const today = sumK('kwhToday'), total = sumK('kwhTotal'), since = use.map(d => num(D(d.id)?.since)).filter(x => x != null), x = one && D(one), L = x?.last;
    const old = one && L && now() - L.t > 60000 ? `Letzter Wert ${nf(L.w)} W ${ago(L.t)}` : '';
    const nav = `<nav class="tabs" aria-label="Gerät"><a href="#/strom" ${one ? '' : 'aria-current="page"'}>Summe</a>${ms.map(d => `<a href="#/strom/${encodeURIComponent(d.id)}" ${one === d.id ? 'aria-current="page"' : ''}>${esc(devName(d))}</a>`).join('')}</nav>`;
    const tiles = `<div class="stats power">${stat('Aktuell', `${nf(w)}<small>W</small>`, old || (one ? L ? `gemessen ${ago(L.t)}` : '' : known.length < vals.length ? `${known.length} von ${vals.length} Geräten liefern Werte` : `Summe aus ${vals.length} ${vals.length === 1 ? 'Gerät' : 'Geräten'}`), 'big')}${one && (num(L?.p1) != null || num(L?.p2) != null) ? stat('Netzteil 1', unit(L.p1, 'W')) + stat('Netzteil 2', unit(L.p2, 'W')) : ''}${stat('Heute', unit(today, 'kWh', 2), euro(today))}${stat('Gezählt', unit(total, 'kWh', total < 10 ? 2 : 1), since.length ? `${euro(total)} seit ${fmtDT(new Date(Math.min(...since))).slice(0, 10)}` : '')}${stat('Hochgerechnet', w == null ? DASH : nf(w * 0.72 * Power.price(), 2) + ' €', w == null ? '' : `im Monat, ${nf(w * 0.024, 2)} kWh am Tag, ${nf(w * 8.76 * Power.price())} € im Jahr`)}</div>`;
    const errs = use.filter(d => Power.err[d.id]).map(d => `${devName(d)}: ${Power.err[d.id]}`);
    const ser = Power.series(one), st = one ? x?.asked === Power.range ? x.stats : null : null, legend = ser.list.length > 1 ? `<span class="legend">${ser.list.map(s => `<button type="button" data-act="series" data-s="${esc(s.k)}" aria-pressed="${!Power.hide.has(s.k)}"><i style="background:var(${s.color})"></i>${esc(s.name)}</button>`).join('')}</span>` : '';
    const days = new Map(); for (const d of use) for (const y of arr(D(d.id)?.days)) days.set(y.d, (days.get(y.d) || 0) + (num(y.kwh) || 0));
    const dl = [...days].sort().slice(-31), mx = Math.max(0.001, ...dl.map(d => d[1])), tk = new Date(now()).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }), dsum = add2(dl.map(d => d[1]));
    const de = d => `${d.slice(8)}.${d.slice(5, 7)}.`;
    return head('Strom', '', `<label class="price"><span>Strompreis</span><input id="price" type="number" step="0.01" min="0" inputmode="decimal"><span>€/kWh</span></label>`) + nav + (errs.length ? `<p class="note warn">Zählerdaten nicht abrufbar: ${esc(errs.join('; '))}</p>` : '') + tiles +
      sec('Verlauf', `<div class="bar-row"><span class="seg" role="group" aria-label="Zeitraum">${RANGES.map(([k, l]) => `<button type="button" data-act="range" data-r="${k}" aria-pressed="${Power.range === k}">${l}</button>`).join('')}</span>${legend}</div>
        <div class="chart" id="chart" data-keep="chart" tabindex="0" role="group" aria-label="Leistungsverlauf, Werte mit den Pfeiltasten links und rechts"><canvas id="cv"></canvas><div class="tip" id="tip" hidden></div></div><p class="vh" aria-live="polite" id="tipsay" data-keep="tipsay"></p>
        <p class="s">${st ? `Minimum ${nf(st.min)} W, Mittel ${nf(st.avg)} W, Maximum ${nf(st.max)} W, ${nf(arr(x.points).length)} Messpunkte${x.step > 10 ? ` (${nf(x.step / 60)}-Minuten-Mittel)` : ''}` : one ? x ? 'Noch keine Messwerte in diesem Zeitraum.' : 'Lade …' : `Die Summe hat Lücken, wo ein Gerät keinen Wert geliefert hat.${silent.length ? ` Noch nie gemessen: ${esc(silent.join(', '))}.` : ''}`}</p>`) +
      sec('Verbrauch pro Tag', dl.length ? `<div class="days" aria-hidden="true">${dl.map(([d, k]) => `<div class="${d === tk ? 'today' : ''}" data-k="d-${esc(d)}" title="${esc(de(d))}: ${nf(k, 2)} kWh, ${euro(k)}"><span style="height:${(k / mx * 100).toFixed(1)}%"></span><em>${esc(de(d))}</em></div>`).join('')}</div><p class="s">${dl.length} ${dl.length === 1 ? 'Tag' : 'Tage'}: ${nf(dsum, 2)} kWh, ${euro(dsum)}</p><details class="more"><summary>Als Tabelle</summary>${table('', ['Tag', 'kWh', 'Kosten'], dl.slice().reverse().map(([d, k]) => `<tr>${td('Tag', esc(de(d)), 'main')}${td('kWh', nf(k, 2), 'n')}${td('Kosten', euro(k), 'n')}</tr>`), '')}</details>` : '<p class="empty">Der erste Tag läuft, Balken erscheinen ab jetzt täglich.</p>') +
      (one ? d1.dup ? `<p class="note">${esc(devName(d1))} versorgt ein Gerät, das selbst misst${d1.node ? ` (${esc(d1.node)})` : ''}, und zählt daher nicht zur Summe.</p>` : '' : sec('Pro Gerät', table('', ['Gerät', 'Aktuell', 'Heute', 'Gezählt', 'Kosten heute'], ms.map(d => `<tr>${td('Gerät', `<a href="#/strom/${encodeURIComponent(d.id)}"><b>${esc(devName(d))}</b></a>${d.dup ? ` <span class="muted">zählt nicht zur Summe, das Gerät dahinter misst selbst</span>` : ''}`, 'main')}${td('Aktuell', unit(live(d), 'W'), 'n')}${td('Heute', unit(num(D(d.id)?.kwhToday), 'kWh', 2), 'n')}${td('Gezählt', unit(num(D(d.id)?.kwhTotal), 'kWh', 1), 'n')}${td('Kosten heute', euro(num(D(d.id)?.kwhToday)), 'n')}</tr>`), '')));
  },
  after(first, a) {
    if (first) {
      const p = $('price'); if (p) { p.value = Power.price(); p.oninput = () => { if (p.value !== '' && +p.value >= 0) { store.set('power.price', p.value); render(); } }; }
      const c = $('chart'); if (!c) return; Power.drawn = null;
      const at = x => { Power.hover = x; Power.draw(); };
      c.onpointermove = e => at(e.clientX - c.getBoundingClientRect().left); c.onpointerleave = () => at(null); c.onblur = () => at(null);
      c.onkeydown = e => { if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return; e.preventDefault(); const w = c.clientWidth; at(Math.max(50, Math.min(w - 12, (Power.hover ?? w - 12) + (e.key === 'ArrowLeft' ? -8 : 8)))); $('tipsay').textContent = $('tip').hidden ? '' : [...$('tip').children].map(x => x.textContent.trim()).join(', '); };
    }
    Power.one = a[0] || null; if (Power.drawn !== Power.one + Power.range + Power.at) { Power.drawn = Power.one + Power.range + Power.at; Power.cur = Power.series(Power.one); } Power.draw();
  },
  leave() { Power.cur = null; Power.hover = null; },
};
Power.draw = function () {
  const box = $('chart'), cv = $('cv'), tip = $('tip'); if (!box || !this.cur) return;
  const W = box.clientWidth, H = box.clientHeight, dpr = devicePixelRatio || 1, g = cv.getContext('2d');
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H); tip.hidden = true;
  const list = this.cur.list.filter(s => !this.hide.has(s.k) && s.pts.length), all = list.flatMap(s => s.pts), muted = cssVar('--muted'), line = cssVar('--line');
  g.font = '11px system-ui, sans-serif'; g.fillStyle = muted;
  if (all.length < 2) { g.fillText(Object.keys(this.data).length ? 'Noch zu wenige Messwerte für eine Kurve.' : 'Lade Messwerte …', 14, 24); return; }
  let t0 = Infinity, t1 = -Infinity, top = 10; for (const p of all) { t0 = Math.min(t0, p.t); t1 = Math.max(t1, p.t); top = Math.max(top, p.max ?? p.v); } t1 = Math.max(t1, t0 + 1);
  const pl = 52, pr = 12, pt = 8, pb = 24, cw = W - pl - pr, ch = H - pt - pb, st = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000].find(s => top / s <= 5) || 5000, hi = Math.ceil(top * 1.05 / st) * st;
  const X = t => pl + (t - t0) / (t1 - t0) * cw, Y = v => pt + ch - v / hi * ch;
  g.strokeStyle = line; g.lineWidth = 1; g.textAlign = 'right';
  for (let v = 0; v <= hi; v += st) { const y = Math.round(Y(v)) + .5; g.beginPath(); g.moveTo(pl, y); g.lineTo(W - pr, y); g.stroke(); g.fillText(v + ' W', pl - 8, y + 4); }
  const span = t1 - t0, n = Math.max(1, Math.floor(cw / 110)), lab = d => span > 3 * 864e5 ? `${two(d.getDate())}.${two(d.getMonth() + 1)}.` : `${two(d.getHours())}:${two(d.getMinutes())}`;
  for (let i = 0; i <= n; i++) { g.textAlign = i === 0 ? 'left' : i === n ? 'right' : 'center'; g.fillText(lab(new Date(t0 + span * i / n)), pl + cw * i / n, H - 6); }
  const gap = this.cur.B * 3.5;
  for (const s of list.slice().reverse()) {
    const col = cssVar(s.color), runs = []; let prev = null;
    for (const p of s.pts) { if (!prev || p.t - prev.t > gap) runs.push([]); runs[runs.length - 1].push(p); prev = p; }
    for (const r of runs) {
      if (s.band && r.length > 1) { g.globalAlpha = .16; g.fillStyle = col; g.beginPath(); r.forEach((p, i) => i ? g.lineTo(X(p.t), Y(p.max)) : g.moveTo(X(p.t), Y(p.max))); for (let i = r.length - 1; i >= 0; i--) g.lineTo(X(r[i].t), Y(r[i].min)); g.fill(); g.globalAlpha = 1; }
      g.strokeStyle = col; g.lineWidth = s === list[0] ? 2 : 1.5; g.lineJoin = 'round'; g.beginPath(); r.forEach((p, i) => i ? g.lineTo(X(p.t), Y(p.v)) : g.moveTo(X(p.t), Y(p.v))); if (r.length === 1) g.lineTo(X(r[0].t) + 1.5, Y(r[0].v)); g.stroke();
    }
  }
  if (this.hover == null || this.hover < pl - 4 || this.hover > W - pr + 4) return;
  const t = t0 + (this.hover - pl) / cw * span, near = pts => { let b = null; for (const p of pts) if (!b || Math.abs(p.t - t) < Math.abs(b.t - t)) b = p; return b; }, ref = near(all), x = X(ref.t);
  g.strokeStyle = muted; g.beginPath(); g.moveTo(x, pt); g.lineTo(x, pt + ch); g.stroke();
  const rows = list.map(s => { const p = near(s.pts), ok = p && Math.abs(p.t - ref.t) <= this.cur.B; if (ok) { g.fillStyle = cssVar('--panel'); g.beginPath(); g.arc(x, Y(p.v), 6, 0, 7); g.fill(); g.fillStyle = cssVar(s.color); g.beginPath(); g.arc(x, Y(p.v), 4, 0, 7); g.fill(); } return `<div><i style="background:var(${s.color})"></i><b>${ok ? nf(p.v) + ' W' : DASH}</b> ${esc(s.name)}${ok && s.band && p.max - p.min >= 1 ? ` <span class="muted">${nf(p.min)} bis ${nf(p.max)} W</span>` : ''}</div>`; });
  const d = new Date(ref.t); tip.innerHTML = `<div class="muted">${esc(fmtDT(d))}${span < 7200e3 ? ':' + two(d.getSeconds()) : ''}</div>${rows.join('')}`; tip.hidden = false;
  tip.style.left = Math.max(0, x + 12 + tip.offsetWidth > W ? x - 12 - tip.offsetWidth : x + 12) + 'px';
};
addEventListener('resize', () => Power.draw());
