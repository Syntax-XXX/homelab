// Anmelden und Schalten: Server (iLO), Gäste, Container, Geräteverwaltung, Zeitpläne, Logs, Protokoll
'use strict';
const { describe, test, before, after } = require('node:test'), assert = require('node:assert/strict'), H = require('./harness');
let w, b; before(async () => { w = await H.start(); b = await H.launch(); }); after(async () => { await b?.close(); await w?.stop(); });
const page = async (o, fn) => { const pg = await H.open(b, w, o); try { await fn(pg); await H.clean(pg); } finally { await pg.context().close(); } };
const cmds = n => w.ilo.cmds.filter(c => c.startsWith(n)).length;
const focused = pg => pg.evaluate(() => { const a = document.activeElement; return a === document.body ? 'body' : a.textContent.trim().slice(0, 60); });
const until = async (fn, ms = 12000) => { for (const end = Date.now() + ms; ;) { if (await fn()) return; assert(Date.now() < end, 'Zeitüberschreitung: ' + fn); await H.sleep(50); } };

test('Aktion ohne Anmeldung fragt nach dem Passwort und wird danach ausgeführt', () => page({ path: '/#/server/pve4' }, async pg => {
  assert.equal(await pg.locator('.gate').count(), 3, 'Startgerät, Laufwerk und Protokoll brauchen eine Anmeldung');
  await pg.row('c-uid', 'Einschalten').click(); await pg.D.locator('[name=password]').fill('falsch'); await pg.submit.click(); await pg.D.getByRole('alert').getByText('falsch').waitFor(); assert.equal(w.ilo.uid, 'OFF');
  await pg.D.locator('[name=password]').fill(H.PASSWORD); await pg.keyboard.press('Enter'); await until(() => w.ilo.uid === 'ON');
  await pg.getByRole('button', { name: 'Abmelden' }).waitFor(); await pg.getByText('Fan 2 failed').waitFor();
}));

test('Server: hartes Schalten nur mit getipptem Namen, Fokus geht nicht verloren', () => page({ path: '/#/server/pve4', login: true }, async pg => {
  const soft = pg.row('c-power', 'Herunterfahren'), off = pg.row('c-power', 'Hart ausschalten');
  await off.click(); await pg.keyboard.press('Escape'); await pg.waitForSelector('dialog', { state: 'detached' }); assert.equal(await focused(pg), 'Hart ausschalten');
  await off.click(); assert.match(await pg.D.innerText(), /Betroffen sind 2 laufende Gäste: opnsense/); await pg.D.locator('[name=word]').fill('pve'); await pg.keyboard.press('Enter'); assert(await pg.submit.isDisabled()); await pg.keyboard.press('Escape');
  await soft.dblclick(); await pg.submit.focus(); await pg.keyboard.press('Enter'); await pg.keyboard.press('Enter'); await pg.locator('[data-k=c-power] .pend').waitFor(); assert.match(await focused(pg), /Herunterfahren/);
  await until(() => w.ilo.power === 'OFF'); assert.equal(cmds('PRESS_PWR_BTN'), 1);
  await pg.row('c-power', 'Einschalten').waitFor({ timeout: 30000 });
  w.ilo.power = 'ON';
}));

test('Hat sich der Zustand geändert, während der Dialog offen war, wird nicht geschaltet', () => page({ path: '/#/container', login: true }, async pg => {
  const c = w.docker.byName('sonarr'); await pg.row('c-selfhost/sonarr', 'Stoppen').click(); c.State = 'exited'; c.Status = 'Exited (0) 1 second ago';
  await pg.waitForFunction(() => containers().find(c => c.name === 'sonarr').state === 'exited', null, { timeout: 12000 }); await pg.submit.click();
  await pg.locator('.toast.warn', { hasText: 'Zustand hat sich inzwischen geändert' }).waitFor(); assert(!w.docker.posts.includes('stop sonarr')); c.State = 'running'; c.Status = 'Up 5 days';
}));

test('Container und Gäste: starten, stoppen, geschützt, Fehlermeldung', () => page({ path: '/#/container', login: true }, async pg => {
  assert.equal(await pg.locator('[data-k="c-selfhost/dashboard"] button').count(), 0);
  await pg.row('c-selfhost/altlast', 'Starten').click(); await pg.submit.click(); await pg.row('c-selfhost/altlast', 'Stoppen').waitFor(); assert(w.docker.posts.includes('start altlast'));
  w.docker.fail = 'Platte voll'; await pg.row('c-selfhost/jellyfin', 'Neu starten').click(); await pg.submit.click(); await pg.locator('.toast.bad[role=alert]', { hasText: 'Platte voll' }).waitFor(); w.docker.fail = null;
  await pg.go('/#/gaeste'); assert.match(await pg.locator('[data-k="g-100"]').innerText(), /geschützt/);
  await pg.row('g-102', 'Starten').click(); await pg.submit.click(); await pg.row('g-102', 'Hart stoppen').waitFor(); await pg.row('g-102', 'Hart stoppen').click(); await pg.confirmWord('102'); await pg.row('g-102', 'Starten').waitFor();
  assert.deepEqual(w.agent.posts.map(p => p.op), ['start', 'stop']);
}));

test('Gast: Aufgabe läuft nach 30 s noch (pending) ist kein Fehler', () => page({ path: '/#/gaeste', login: true }, async pg => {
  w.agent.slow = true; await pg.row('g-101', 'Herunterfahren').click(); await pg.submit.click(); await pg.locator('.toast.ok', { hasText: 'angenommen, läuft noch' }).waitFor();
  await pg.locator('[data-k="g-101"] .pend', { hasText: 'läuft noch' }).waitFor(); assert.equal(await pg.locator('.toast.bad').count(), 0);
  w.agent.slow = false; w.agent.guests[1].status = 'stopped'; await pg.row('g-101', 'Starten').waitFor(); w.agent.guests[1].status = 'running';
}));

test('Zweite Schaltaktion während einer laufenden: Hinweis statt Fehler', () => page({ path: '/#/geraete/plug', login: true }, async pg => {
  await pg.route('**/api/devices/plug/power', r => r.fulfill({ status: 409, json: { ok: false, error: 'Es läuft schon eine Schaltaktion' } }));
  await pg.row('c-power', 'Hart ausschalten').click(); await pg.confirmWord('plug'); await pg.locator('.toast.warn', { hasText: 'Es läuft schon eine Schaltaktion' }).waitFor(); await pg.row('c-power', 'Hart ausschalten').waitFor();
}));

test('Startgerät und Abbild: Auswahl übersteht Aktualisierung, Doppelklick sendet einmal', () => page({ path: '/#/server/pve4', login: true }, async pg => {
  await pg.selectOption('#bootdev', 'NETWORK'); await H.sleep(3300); assert.equal(await pg.inputValue('#bootdev'), 'NETWORK');
  const n = cmds('SET_ONE_TIME_BOOT'); await pg.row('c-boot', 'Festlegen').dblclick(); await pg.locator('[data-k=c-boot] b', { hasText: 'Netzwerk' }).waitFor(); assert.equal(cmds('SET_ONE_TIME_BOOT') - n, 1);
  await pg.fill('#isourl', 'ftp://x/a.iso'); await pg.row('c-media', 'Einlegen').click(); await pg.locator('.toast.bad', { hasText: 'http://' }).waitFor(); assert.equal(w.ilo.vm, '');
  await pg.fill('#isourl', 'http://192.0.2.9/a.iso'); await pg.row('c-media', 'Einlegen').click(); await pg.row('c-media', 'Auswerfen').click(); assert.equal(w.ilo.vm, 'http://192.0.2.9/a.iso'); await pg.submit.click(); await pg.waitForSelector('#isourl'); assert.equal(w.ilo.vm, '');
}));

test('Gerät anlegen, prüfen, bearbeiten, löschen', () => page({ path: '/#/geraete', login: true }, async pg => {
  await pg.getByRole('button', { name: 'Gerät hinzufügen' }).click(); await pg.submit.click(); await pg.D.getByText('Bitte eine Anbindung wählen.').waitFor(); assert.equal(await pg.locator('[name=driver]').getAttribute('aria-invalid'), 'true');
  await pg.D.locator('[name=driver]').selectOption('ilo-ribcl'); await pg.D.locator('[name=name]').fill('Größer Pve4'); assert.equal(await pg.D.locator('[name=id]').inputValue(), 'groesser-pve4');
  await pg.D.locator('[name=name]').fill('pve4'); assert.equal(await pg.D.locator('[name=id]').inputValue(), 'pve4-2', 'vergebene Kurznamen werden umgangen'); await pg.D.locator('[name=id]').fill('neu'); await pg.D.locator('[name=name]').fill('Neuer Server'); assert.equal(await pg.D.locator('[name=id]').inputValue(), 'neu');
  await pg.D.locator('[name="cfg.host"]').fill('127.0.0.1'); await pg.D.locator('[name="cfg.port"]').fill(String(w.ilo.port)); await pg.D.locator('[name="cfg.user"]').fill('Administrator'); await pg.submit.click(); await pg.D.getByText('„Passwort“ fehlt.').waitFor();
  await pg.D.locator('[name="cfg.password"]').fill(w.iloConfig.password); await pg.D.getByRole('button', { name: 'Verbindung testen' }).click(); await pg.D.getByText('Verbindung steht: ProLiant DL380 G7').waitFor(); await pg.submit.click();
  await pg.row('dv-neu', 'Bearbeiten').click(); assert.equal(await pg.D.locator('[name="cfg.password"]').inputValue(), ''); await pg.D.locator('[name=name]').fill('Umbenannt'); await pg.submit.click(); await pg.locator('[data-k=dv-neu]', { hasText: 'Umbenannt' }).waitFor();
  await pg.row('dv-neu', 'Löschen').click(); await pg.confirmWord('neu'); await pg.locator('[data-k=dv-neu]').waitFor({ state: 'detached' });
}));

test('Zeitpläne: speichern, verwerfen, fremde Änderung nicht still überschreiben', () => page({ path: '/#/zeitplaene', login: true }, async pg => {
  const save = pg.getByRole('button', { name: 'Speichern', exact: true }), add = pg.getByRole('button', { name: 'Zeitplan hinzufügen' }), get = async () => (await (await pg.request.get(w.url + '/api/schedules')).json()).schedules;
  await add.click(); await pg.locator('.scheds [type=time]').fill('06:45'); await H.sleep(3300); assert.equal(await pg.locator('.scheds [type=time]').inputValue(), '06:45'); await save.click(); await pg.locator('.toast', { hasText: 'gespeichert' }).waitFor();
  assert.deepEqual((await get()).map(s => s.time), ['06:45']);
  await pg.locator('.scheds [type=time]').fill('01:00'); await pg.getByRole('button', { name: 'Verwerfen' }).click(); assert.equal(await pg.locator('.scheds [type=time]').inputValue(), '06:45');
  await pg.locator('.scheds [type=time]').fill('02:00'); const l = await get(); await pg.request.put(w.url + '/api/schedules', { headers: { 'X-Dash': '1' }, data: { schedules: [{ ...l[0], time: '09:09' }] } });
  await save.click(); await pg.D.getByText('anderswo geändert').waitFor(); await pg.keyboard.press('Escape'); assert.equal((await get())[0].time, '09:09'); assert.equal(await pg.locator('.scheds [type=time]').inputValue(), '02:00');
  await save.click(); await pg.submit.click(); await until(async () => (await get())[0].time === '02:00');
}));

test('Logs: Strom, Filter, Suche; endet bei Abmeldung in einem anderen Tab', () => page({ path: '/#/logs/selfhost/jellyfin', login: true }, async pg => {
  await pg.waitForFunction(() => document.querySelectorAll('.ln').length === 60); await pg.getByRole('button', { name: 'Fehler', exact: true }).click(); assert.equal(await pg.locator('.ln:not([hidden])').count(), 3); await pg.getByRole('button', { name: 'Alle', exact: true }).click();
  w.docker.log('WARN live-zeile'); await pg.locator('.ln', { hasText: 'live-zeile' }).waitFor(); await pg.fill('#lq', 'live-z'); await pg.locator('mark').waitFor(); await pg.fill('#lq', '');
  await pg.request.post(w.url + '/api/logout', { headers: { 'X-Dash': '1' }, data: {} }); await pg.locator('#lines .gate').waitFor({ timeout: 30000 }); assert.equal(await pg.getByText('live-zeile').count(), 0);
}));

test('Protokoll zeigt Aktionen auf Deutsch', () => page({ path: '/#/protokoll', login: true }, async pg => {
  const t = await pg.locator('.audit').innerText(); for (const x of ['Herunterfahren', 'Container starten', 'Gast hart stoppen', 'Gerät löschen', 'Zeitpläne speichern', 'Platte voll']) assert(t.includes(x), x + ' fehlt'); assert.doesNotMatch(t, /container start|device save/);
}));

describe('Sitzung', () => {
  test('Server neu gestartet: Sitzung weg, Aktion fragt neu und läuft danach', () => page({ path: '/#/geraete/plug', login: true }, async pg => {
    await pg.row('c-power', 'Hart ausschalten').waitFor(); await w.down(); await pg.locator('#banner .crit').waitFor({ timeout: 20000 }); await w.up(); await pg.locator('#banner .crit').waitFor({ state: 'detached', timeout: 20000 });
    await pg.row('c-power', 'Hart ausschalten').click(); await pg.confirmWord('plug'); await pg.D.locator('[name=password]').fill(H.PASSWORD); await pg.submit.click(); await until(() => !w.plug.on);
  }));
});
