// Power schedules ("pve1 every night at 23:30 off"). Only "on" and the soft shutdown – never a hard power-off.
const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour12: false, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function berlin(t) { const p = Object.fromEntries(fmt.formatToParts(t).map(x => [x.type, x.value])); return { day: DAYS.indexOf(p.weekday), time: `${p.hour}:${p.minute}`, date: `${p.year}-${p.month}-${p.day}` }; }
const bad = m => Object.assign(new Error(m), { status: 400 });

module.exports = ({ store, run, exists }) => {
  let list = store.read('schedules.json', []); if (!Array.isArray(list)) list = [];
  function replace(input) {
    if (!Array.isArray(input) || input.length > 100) throw bad('Ungültige Liste');
    const ids = new Set();
    list = input.map((s, i) => {
      const id = /^[\w-]{1,40}$/.test(s?.id || '') ? s.id : `z${Date.now().toString(36)}${i}`;
      if (ids.has(id)) throw bad('Doppelte Kennung'); ids.add(id);
      if (!exists(s.server)) throw bad(`Unbekanntes Gerät: ${s.server}`);
      if (!['on', 'soft'].includes(s.op)) throw bad('Nur Einschalten und Herunterfahren sind planbar');
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time || '')) throw bad('Uhrzeit im Format HH:MM angeben');
      const days = [...new Set(Array.isArray(s.days) ? s.days : [])].filter(d => Number.isInteger(d) && d >= 0 && d <= 6).sort();
      if (!days.length) throw bad('Mindestens einen Wochentag wählen');
      return { id, server: s.server, op: s.op, time: s.time, days, enabled: s.enabled !== false, lastRun: list.find(x => x.id === id)?.lastRun || null };
    });
    store.write('schedules.json', list);
    return list;
  }
  // A run that was missed because the dashboard was down is NOT caught up: a server must not go off at a surprising time.
  function tick(t = Date.now()) {
    const n = berlin(t), key = `${n.date} ${n.time}`; let hit = false;
    for (const s of list) if (s.enabled && s.time === n.time && s.days.includes(n.day) && s.lastRun !== key) { s.lastRun = key; hit = true; run(s); }
    if (hit) store.write('schedules.json', list);
  }
  return { list: () => list, replace, tick };
};
module.exports.berlin = berlin;
