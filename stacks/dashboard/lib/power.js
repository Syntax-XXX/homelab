// Power meter: integrates watts to kWh per device and keeps the history on disk.
const R = { '15m': 900, '1h': 3600, '6h': 21600, '24h': 86400, '48h': 172800, '7d': 604800, '30d': 2592000, '1y': 31536000 };
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayKey = t => day.format(t);
const GAP = 180e3;   // longer gaps are not integrated: nobody knows what happened in between

module.exports = ({ store, legacyId = null, now = Date.now }) => {
  const meters = new Map();
  const file = id => `power-${id}.json`;
  try { if (legacyId && !store.exists(file(legacyId)) && store.exists('power.json')) { const old = store.read('power.json', null); if (old) store.write(file(legacyId), old); } }
  catch (e) { console.error(`Alte Stromdaten nicht übernommen: ${e.message}`); }
  // The full history grows to several MB per device and is written rarely; the counters go into a small file every minute.
  const TOTALS = 'power.totals.json';
  let totals = store.read(TOTALS, {}); if (!totals || typeof totals !== 'object') totals = {};
  const num = (v, d) => (Number.isFinite(v) ? v : d), points = a => (Array.isArray(a) ? a.filter(p => p && Number.isFinite(p.t) && Number.isFinite(p.w)) : []);
  function meter(id) {
    let m = meters.get(id);
    if (m) return m;
    const f = store.read(file(id), null) || {};
    m = { raw: points(f.raw), agg: points(f.agg), kwhTotal: num(f.kwhTotal, 0), days: f.days && typeof f.days === 'object' ? f.days : {}, since: num(f.since, now()), last: points([f.last])[0] || null, bucket: null, dirty: false };
    const s = Object.hasOwn(totals, id) ? totals[id] : null;   // newer than the history after a crash
    if (s && num(s.kwhTotal, 0) > m.kwhTotal) { m.kwhTotal = s.kwhTotal; m.last = points([s.last])[0] || m.last; for (const [d, k] of Object.entries(s.days || {})) m.days[d] = Math.max(m.days[d] || 0, num(k, 0)); }
    if (m.last) { const b = Math.floor(m.last.t / 300e3) * 300e3; for (const p of m.raw) if (p.t >= b) bucket(m, p.t, p.w); }   // the 5 minutes that were running at the last stop
    meters.set(id, m);
    return m;
  }
  function bucket(m, t, w) {
    const b = Math.floor(t / 300e3) * 300e3;   // 5-minute averages, kept for a year
    if (!m.bucket || m.bucket.t !== b) {
      if (m.bucket) m.agg.push({ t: m.bucket.t, w: +(m.bucket.sum / m.bucket.n).toFixed(1), min: m.bucket.min, max: m.bucket.max });
      m.bucket = { t: b, sum: 0, n: 0, min: Infinity, max: -Infinity };
    }
    const k = m.bucket; k.sum += w; k.n++; k.min = Math.min(k.min, w); k.max = Math.max(k.max, w);
  }
  function sample(id, w, extra = {}) {
    const m = meter(id), t = now(), s = { t, w, ...extra }, prev = m.last;
    if (prev && t > prev.t && t - prev.t < GAP) { const k = (prev.w + w) / 2 * (t - prev.t) / 3600e6; m.kwhTotal += k; const d = dayKey(t); m.days[d] = (m.days[d] || 0) + k; }
    // the clock was ahead and has been corrected: points from the future would stay in every chart
    if (prev && t < prev.t) { m.raw = m.raw.filter(p => p.t <= t); m.agg = m.agg.filter(p => p.t <= t); m.bucket = null; }
    m.last = s; m.raw.push(s); m.dirty = true;
    const drop = (a, cut) => { let i = 0; while (i < a.length && a[i].t < cut) i++; if (i) a.splice(0, i); };
    drop(m.raw, t - 48 * 3600e3); drop(m.agg, t - 366 * 86400e3);
    bucket(m, t, w);
  }
  function save(full = true) {
    let error = null; const next = { ...totals };
    for (const [id, m] of meters) if (m.last) next[id] = { kwhTotal: m.kwhTotal, days: Object.fromEntries(Object.entries(m.days).sort().slice(-2)), last: { t: m.last.t, w: m.last.w } };
    try { if ([...meters.values()].some(m => m.dirty)) { store.write(TOTALS, next); totals = next; } } catch (e) { error = e; }
    // one unwritable file must not cost the others
    if (full) for (const [id, m] of meters) if (m.dirty) { try { const { bucket, dirty, ...d } = m; store.write(file(id), d); m.dirty = false; } catch (e) { error = e; } }
    if (error) throw error;
  }
  function api(id, range) {
    if (!R[range]) range = '1h';
    const m = meter(id), sec = R[range], from = now() - sec * 1000, src = (sec <= 172800 ? m.raw : m.agg).filter(p => p.t >= from);
    let points = src;
    if (src.length > 1500) {             // keep peaks when thinning out
      const n = Math.ceil(src.length / 1500); points = [];
      for (let i = 0; i < src.length; i += n) { const c = src.slice(i, i + n); points.push({ t: c[0].t, w: +(c.reduce((a, p) => a + p.w, 0) / c.length).toFixed(1), min: Math.min(...c.map(p => p.min ?? p.w)), max: Math.max(...c.map(p => p.max ?? p.w)) }); }
    }
    const step = points.length > 1 ? Math.round((points.at(-1).t - points[0].t) / (points.length - 1) / 1000) : 0;
    return { server: id, range, step, points, last: m.last, kwhTotal: m.kwhTotal, kwhToday: m.days[dayKey(now())] || 0, since: m.since,
      days: Object.entries(m.days).sort().slice(-31).map(([d, k]) => ({ d, kwh: +k.toFixed(3) })),
      stats: src.length ? { min: src.reduce((a, p) => Math.min(a, p.min ?? p.w), Infinity), max: src.reduce((a, p) => Math.max(a, p.max ?? p.w), -Infinity), avg: src.reduce((a, p) => a + p.w, 0) / src.length } : null };
  }
  return { sample, save, api, known: id => meters.has(id) || store.exists(file(id)) };
};
