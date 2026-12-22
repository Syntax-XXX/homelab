// Power meter: integrates watts to kWh per device and keeps the history on disk.
const R = { '15m': 900, '1h': 3600, '6h': 21600, '24h': 86400, '48h': 172800, '7d': 604800, '30d': 2592000, '1y': 31536000 };
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayKey = t => day.format(t);
const GAP = 180e3;   // longer gaps are not integrated: nobody knows what happened in between

module.exports = ({ store, legacyId = null, now = Date.now }) => {
  const meters = new Map();
  const file = id => `power-${id}.json`;
  if (legacyId && !store.exists(file(legacyId)) && store.exists('power.json')) { const old = store.read('power.json', null); if (old) store.write(file(legacyId), old); }
  function meter(id) {
    let m = meters.get(id);
    if (!m) { m = { raw: [], agg: [], kwhTotal: 0, days: {}, since: now(), last: null, ...store.read(file(id), {}), bucket: null, dirty: false }; meters.set(id, m); }
    return m;
  }
  function sample(id, w, extra = {}) {
    const m = meter(id), t = now(), s = { t, w, ...extra }, prev = m.last;
    if (prev && t > prev.t && t - prev.t < GAP) { const k = (prev.w + w) / 2 * (t - prev.t) / 3600e6; m.kwhTotal += k; const d = dayKey(t); m.days[d] = (m.days[d] || 0) + k; }
    m.last = s; m.raw.push(s); m.dirty = true;
    const drop = (a, cut) => { let i = 0; while (i < a.length && a[i].t < cut) i++; if (i) a.splice(0, i); };
    drop(m.raw, t - 48 * 3600e3); drop(m.agg, t - 366 * 86400e3);
    const b = Math.floor(t / 300e3) * 300e3;   // 5-minute averages, kept for a year
    if (!m.bucket || m.bucket.t !== b) {
      if (m.bucket) m.agg.push({ t: m.bucket.t, w: +(m.bucket.sum / m.bucket.n).toFixed(1), min: m.bucket.min, max: m.bucket.max });
      m.bucket = { t: b, sum: 0, n: 0, min: Infinity, max: -Infinity };
    }
    const k = m.bucket; k.sum += w; k.n++; k.min = Math.min(k.min, w); k.max = Math.max(k.max, w);
  }
  function save() { for (const [id, m] of meters) if (m.dirty) { const { bucket, dirty, ...d } = m; store.write(file(id), d); m.dirty = false; } }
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
