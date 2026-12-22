// Power schedules ("pve1 every night at 23:30 off"). Only "on" and the soft shutdown – never a hard power-off.
const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour12: false, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function berlin(t) { const p = Object.fromEntries(fmt.formatToParts(t).map(x => [x.type, x.value])); return { day: DAYS.indexOf(p.weekday), time: `${p.hour}:${p.minute}`, date: `${p.year}-${p.month}-${p.day}` }; }
const mins = hm => +hm.slice(0, 2) * 60 + +hm.slice(3);
const bad = m => Object.assign(new Error(m), { status: 400 });

const FILE = 'schedules.json', TRIES = 3, CATCH_UP = 5;   // attempts per run, minutes that a hanging process may catch up

module.exports = ({ store, run, exists, retryMs = 60e3 }) => {
  let list = store.read(FILE, []), last = null;
  const usable = s => s && typeof s === 'object' && typeof s.id === 'string' && typeof s.server === 'string' && ['on', 'soft'].includes(s.op) && typeof s.time === 'string' && Array.isArray(s.days);
  list = (Array.isArray(list) ? list : []).filter(s => usable(s) || console.error(`${FILE}: ungültiger Eintrag übersprungen`));
  function replace(input) {
    if (!Array.isArray(input) || input.length > 100) throw bad('Ungültige Liste');
    const ids = new Set();
    const next = input.map((s, i) => {
      const id = /^[\w-]{1,40}$/.test(s?.id || '') ? s.id : `z${Date.now().toString(36)}${i}`;
      if (ids.has(id)) throw bad('Doppelte Kennung'); ids.add(id);
      const old = list.find(x => x.id === id);
      // a schedule whose device is gone may stay as it is, otherwise nobody could save the others
      if (typeof s?.server !== 'string' || (!exists(s.server) && old?.server !== s.server)) throw bad(`Unbekanntes Gerät: ${String(s?.server).slice(0, 40)}`);
      if (!['on', 'soft'].includes(s.op)) throw bad('Nur Einschalten und Herunterfahren sind planbar');
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time || '')) throw bad('Uhrzeit im Format HH:MM angeben');
      const days = [...new Set(Array.isArray(s.days) ? s.days : [])].filter(d => Number.isInteger(d) && d >= 0 && d <= 6).sort();
      if (!days.length) throw bad('Mindestens einen Wochentag wählen');
      return { id, server: s.server, op: s.op, time: s.time, days, enabled: s.enabled !== false, lastRun: old?.lastRun || null };
    });
    store.write(FILE, next);   // first the file: if that fails, nothing has changed
    return list = next;
  }
  function forget(server) { const next = list.filter(s => s.server !== server); if (next.length !== list.length) { store.write(FILE, next); list = next; } }

  // A controller that is briefly unreachable must not cost the whole night: try again, but only if the command never went out.
  async function attempt(s, key, n = 1) {
    try { await run(s); }
    catch (e) {
      if (n >= TRIES || e.sent || (e.status >= 400 && e.status < 500) || ['auth', 'cert'].includes(e.kind)) return;
      setTimeout(() => { const c = list.find(x => x.id === s.id); if (c?.enabled && c.lastRun === key && c.server === s.server && c.op === s.op && c.time === s.time) attempt(c, key, n + 1); }, retryMs).unref();
    }
  }
  // A run that was missed because the dashboard was down is NOT caught up: a server must not go off at a surprising time.
  function tick(t = Date.now()) {
    const cur = Math.floor(t / 60e3), due = [];
    for (let m = last !== null && cur > last && cur - last <= CATCH_UP ? last + 1 : cur; m <= cur; m++) {
      const n = berlin(m * 60e3), before = berlin((m - 1) * 60e3);
      // clocks go forward: 02:00–02:59 does not exist, those schedules run at 03:00
      const gap = before.date === n.date && mins(n.time) - mins(before.time) > 1;
      for (const s of list) {
        const key = `${n.date} ${s.time}`;
        if (s.enabled && s.days.includes(n.day) && s.lastRun !== key && (s.time === n.time || (gap && s.time > before.time && s.time < n.time))) { s.lastRun = key; due.push([s, key]); }
      }
    }
    last = cur;
    if (!due.length) return;
    // before switching: after a crash in the same minute it must not run again
    try { store.write(FILE, list); } catch (e) { console.error(`${FILE} nicht gespeichert: ${e.message}`); }
    for (const [s, key] of due) attempt(s, key);
  }
  return { list: () => list, replace, forget, tick };
};
module.exports.berlin = berlin;
