// Darstellung: erster Start, ohne Internet, Ausfall, Barrierefreiheit, Breiten, sehr viele Geräte, TV-Modus
'use strict';
const { describe, test, before, after } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), H = require('./harness');
let b; before(async () => { b = await H.launch(); }); after(() => b?.close());
const pageOf = w => async (o, fn) => { const pg = await H.open(b, w(), o); try { await fn(pg); await H.clean(pg); } finally { await pg.context().close(); } };
const PAGES = ['/#/', '/#/server', '/#/server/pve4', '/#/gaeste', '/#/container', '/#/logs/alle', '/#/strom', '/#/strom/plug', '/#/zeitplaene', '/#/protokoll', '/#/geraete', '/#/geraete/plug'];

// Kontrast nach WCAG AA, für jeden sichtbaren Text; Hintergrund = erster deckender Vorfahre
const lowContrast = () => {
  const rgb = s => { const m = s.match(/[\d.]+/g).map(Number); return m.length < 4 ? [...m, 1] : m; }, mix = (a, b) => [0, 1, 2].map(i => a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
  const lum = c => { const [r, g, b] = c.map(v => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; };
  const out = new Set();
  for (const el of document.querySelectorAll('body *')) {
    if (![...el.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim()) || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || el.closest(':disabled, .vh, script, style')) continue;
    const st = getComputedStyle(el); let layers = [], op = 1, x = el;
    for (; x; x = x.parentElement) { const s = getComputedStyle(x), c = rgb(s.backgroundColor); op *= +s.opacity; layers.push(c); if (c[3] === 1) break; }
    let bg = [0, 0, 0, 1]; for (const c of layers.reverse()) bg = mix(c, bg);
    const f = rgb(st.color); f[3] *= op; const a = lum(mix(f, bg)), d = lum(bg), k = (Math.max(a, d) + .05) / (Math.min(a, d) + .05), big = parseFloat(st.fontSize) >= 24 || parseFloat(st.fontSize) >= 18.66 && +st.fontWeight >= 700;
    if (k < (big ? 3 : 4.5)) out.add(`${k.toFixed(2)} ${el.localName}.${el.className} "${el.textContent.trim().slice(0, 30)}"`);
  }
  return [...out].slice(0, 8);
};
const structure = () => {
  const bad = [], name = e => (e.getAttribute('aria-label') || e.labels?.[0]?.textContent || e.textContent || e.title || '').trim();
  for (const e of document.querySelectorAll('a[href], button, input, select, summary')) if (e.checkVisibility() && !name(e)) bad.push('ohne Namen: ' + e.outerHTML.slice(0, 100));
  const ids = [...document.querySelectorAll('[id]')].map(e => e.id); for (const i of ids) if (ids.indexOf(i) !== ids.lastIndexOf(i)) bad.push('doppelte id ' + i);
  if (document.querySelectorAll('h1').length !== 1) bad.push('h1 fehlt oder doppelt');
  if (document.documentElement.scrollWidth > innerWidth) bad.push(`Seite ist ${document.documentElement.scrollWidth} px breit`);
  for (const e of document.querySelectorAll('#page *, header *')) if (e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('.scroll, .vh')) { bad.push('ragt heraus: ' + e.outerHTML.slice(0, 100)); break; }
  return bad;
};

describe('Erster Start', () => {
  let w; const page = pageOf(() => w); before(async () => { w = await H.start({ hardware: false }); }); after(() => w?.stop());
  test('führt zu Anmeldung und erstem Gerät', () => page({}, async pg => {
    const first = pg.locator('[data-k=first]'); await first.waitFor(); assert.equal(await pg.getByText('Keine Störungen').count(), 0);
    await first.getByRole('button', { name: 'Gerät hinzufügen' }).click(); await pg.locator('.gate').getByRole('button', { name: 'Anmelden' }).click();
    await pg.D.locator('[name=password]').fill(H.PASSWORD); await pg.submit.click(); await pg.getByRole('heading', { name: 'Gerät hinzufügen' }).waitFor();
    const shelly = await H.fakeShelly(); w.closers.push(() => { shelly.server.closeAllConnections(); shelly.server.close(); });
    await pg.D.locator('[name=driver]').selectOption('shelly'); await pg.D.locator('[name=name]').fill('Steckdose'); await pg.D.locator('[name="cfg.host"]').fill(`127.0.0.1:${H.port(shelly.server)}`); await pg.submit.click();
    await pg.locator('[data-k=dv-steckdose]').waitFor(); await pg.go('/#/'); assert.equal(await first.count(), 0); await pg.locator('.thing', { hasText: 'Steckdose' }).waitFor();
  }));
  test('ohne ADMIN_PASSWORD steht dort, was zu tun ist', async () => { await w.down(); fs.rmSync(w.dir + '/devices.json'); await w.up({ ADMIN_PASSWORD: '' }); await page({}, async pg => {
    await pg.locator('[data-k=first]').getByText('Passwort setzen').waitFor(); await pg.go('/#/geraete'); await pg.getByText('ADMIN_PASSWORD in dashboard.env setzen').waitFor(); }); });
  test('TV sagt, dass noch nichts eingerichtet ist', () => page({ path: '/tv' }, async pg => { await pg.getByText('Noch keine Proxmox-Knoten').waitFor(); await pg.getByText('Live', { exact: true }).waitFor(); }));
});

describe('Störungen', () => {
  let w; const page = pageOf(() => w); before(async () => { w = await H.start(); }); after(() => w?.stop());
  for (const cdn of ['down', 'hang']) test(`Symbolserver ${cdn}: Buchstaben statt Bilder, alles bedienbar`, () => page({ cdn, login: true }, async pg => {
    await pg.locator('.svc', { hasText: 'Jellyfin' }).waitFor(); assert.equal(await pg.locator('.svc', { hasText: 'Jellyfin' }).locator('.icon').innerText(), 'J');
    await pg.fill('#svcq', 'jelly'); await pg.waitForFunction(() => document.querySelectorAll('.svc').length === 1); await pg.click('a[href="#/container"]'); await pg.getByRole('heading', { name: 'Container', exact: true }).waitFor();
  }));
  test('Dashboard-Server weg: letzter Stand bleibt sichtbar, danach geht es weiter', () => page({}, async pg => {
    await pg.locator('.unit').waitFor(); await w.down(); await pg.locator('#banner .crit').waitFor({ timeout: 20000 }); assert(await pg.locator('.unit').isVisible()); assert.deepEqual(await pg.evaluate(lowContrast), []); await w.up(); await pg.locator('#banner .crit').waitFor({ state: 'detached', timeout: 20000 });
  }));
  test('unerwartete Daten halten die Abfragen nicht an', () => page({}, async pg => {
    await pg.route('**/api/state', async r => { const j = await (await r.fetch()).json(); j.servers = [{ id: 'x', caps: [], sensors: [null] }]; await r.fulfill({ json: j }); });
    await pg.locator('#oops').waitFor(); await pg.unroute('**/api/state'); await pg.locator('#oops').waitFor({ state: 'detached' }); await pg.locator('.unit', { hasText: 'DL380' }).waitFor(); pg.problems.length = 0;
  }));
  test('fehlgeschlagener Abruf lässt sich wiederholen', () => page({ login: true }, async pg => {
    await pg.route('**/api/drivers', r => r.fulfill({ status: 502, json: { ok: false, error: 'kaputt' } })); await pg.go('/#/geraete'); await pg.getByText('kaputt').waitFor(); await pg.unroute('**/api/drivers');
    await pg.getByRole('button', { name: 'Erneut versuchen' }).click(); await pg.locator('[data-k=dv-pve4]').waitFor();
  }));
  test('Datenordner nicht beschreibbar: „Nichts wird gespeichert“ steht als Störung oben', () => page({}, async pg => {
    await pg.route('**/api/state', async r => { const j = await (await r.fetch()).json(); j.errors.Datenordner = 'Nichts wird gespeichert: EACCES. Auf dem Host …'; await r.fulfill({ json: j }); });
    await pg.locator('.find.crit li', { hasText: 'Nichts wird gespeichert' }).locator('.sev.crit').waitFor(); await pg.go('/tv'); await pg.locator('#overall.bad, #overall.warn').getByText('Daten werden nicht gespeichert').waitFor();
  }));
  test('Lesen nur nach Anmeldung (PUBLIC_READ=0)', async () => { await w.down(); await w.up({ PUBLIC_READ: '0' }); await page({ path: '/#/server' }, async pg => {
    await pg.getByRole('heading', { name: 'Anmeldung nötig' }).waitFor(); assert.equal(await pg.locator('.unit').count(), 0); await pg.locator('.gate button').click(); await pg.D.locator('[name=password]').fill(H.PASSWORD); await pg.submit.click(); await pg.locator('.unit').first().waitFor();
  }); await page({ path: '/tv' }, pg => pg.getByText('Nur nach Anmeldung sichtbar').waitFor()); await w.down(); await w.up(); await w.until(s => s.servers.some(d => d.online) && s.containers.length); });
});

describe('Bedienung und Aussehen', () => {
  let w; const page = pageOf(() => w); before(async () => { w = await H.start(); }); after(() => w?.stop());
  for (const [width, height] of [[390, 844], [820, 1180], [1440, 900]]) for (const colorScheme of ['dark', 'light']) test(`alle Seiten ${width} px ${colorScheme}: Kontrast AA, Beschriftungen, nichts ragt heraus`, () => page({ width, height, colorScheme, login: true }, async pg => {
    for (const p of PAGES) { await pg.go(p); await pg.waitForFunction(() => !document.querySelector('#page')?.innerText.includes('Lade')); assert.deepEqual([await pg.evaluate(structure), await pg.evaluate(lowContrast)], [[], []], p); }
  }));
  test('Zurück: alte Stelle, Fokus auf der Überschrift, offener Dialog geht zu', () => page({ login: true, height: 500 }, async pg => {
    await pg.evaluate(() => scrollTo(0, 300)); await H.sleep(400); await pg.evaluate(() => { location.hash = '#/server/pve4'; }); await pg.getByRole('heading', { name: 'DL380 G7' }).waitFor(); assert.equal(await pg.evaluate(() => scrollY), 0); assert.equal(await pg.evaluate(() => document.activeElement.id), 'h1');
    await pg.row('c-power', 'Hart ausschalten').click(); await pg.D.waitFor(); await pg.goBack(); await pg.getByRole('heading', { name: 'Übersicht' }).waitFor(); assert.equal(await pg.locator('dialog').count(), 0); assert.equal(await pg.evaluate(() => scrollY), 300);
  }));
  test('Dialog hält den Fokus, Anmeldung über einem Formular ist richtig beschriftet', () => page({ path: '/#/geraete', login: true }, async pg => {
    await pg.getByRole('button', { name: 'Gerät hinzufügen' }).click(); for (let i = 0; i < 25; i++) { await pg.keyboard.press('Tab'); assert(await pg.evaluate(() => document.activeElement === document.body || !!document.activeElement.closest('dialog')), 'Fokus hat den Dialog verlassen'); }
    await pg.D.locator('[name=driver]').selectOption('shelly'); await pg.D.locator('[name=name]').fill('X'); await pg.D.locator('[name="cfg.host"]').fill('192.0.2.1'); await pg.context().clearCookies(); await pg.submit.click();
    await pg.getByRole('dialog', { name: 'Anmelden' }).waitFor(); assert.deepEqual(await pg.evaluate(structure), []);
  }));
  test('Handy: Menü mit Tastatur, Fehlermeldung im langen Formular ist sichtbar', () => page({ path: '/#/geraete', login: true, width: 390, height: 600 }, async pg => {
    await pg.locator('#menu').press('Enter'); await pg.locator('#nav a').first().waitFor(); await pg.keyboard.press('Escape'); assert.equal(await pg.evaluate(() => document.activeElement.id), 'menu');
    await pg.getByRole('button', { name: 'Gerät hinzufügen' }).click(); await pg.submit.click(); await pg.waitForFunction(() => { const r = document.querySelector('.dlg-err').getBoundingClientRect(); return r.height && r.top >= 0 && r.bottom <= innerHeight; });
  }));
  test('reduzierte Bewegung', () => page({ reducedMotion: 'reduce', path: '/tv' }, async pg => { await pg.waitForTimeout(500); assert.equal(await pg.evaluate(() => document.getAnimations().length), 0); }));
  test('TV: mehr als zwei Knoten wechseln sich ab, nichts läuft über', () => page({ path: '/tv?page=1&interval=5', width: 3840, height: 2160 }, async pg => {
    await pg.route('**/api/state', async r => { const j = await (await r.fetch()).json(), n = j.nodes.pve4; j.nodes = Object.fromEntries(['a', 'b', 'c'].map(k => [k, { ...n, name: k }])); await r.fulfill({ json: j }); });
    await pg.getByText('Ressourcen 1/2').waitFor(); await pg.locator('#node-a .nm', { hasText: /^c$/ }).waitFor(); assert.deepEqual(await pg.evaluate(lowContrast), []);
    assert.deepEqual(await pg.evaluate(() => [...document.querySelectorAll('.page.on .panel')].filter(e => e.scrollHeight > e.clientHeight + 1).map(e => e.id)), []);
  }));
});

describe('Sehr viel', () => {
  let w; const page = pageOf(() => w); before(async () => { w = await H.start({ containers: Array.from({ length: 300 }, (_, i) => `container-mit-einem-sehr-langen-namen-${i}`), guests: 120, devices: w => Array.from({ length: 100 }, (_, i) => ({ id: 'd' + i, name: `Steckdose mit einem sehr langen Namen Nummer ${i} ${'x'.repeat(40)}`, driver: 'shelly', node: '', mgmtUrl: '', enabled: true, config: { host: `127.0.0.1:${H.port(w.plug.server)}`, channel: 0, user: 'admin', password: '' } })) }); }); after(() => w?.stop());
  for (const width of [390, 1440]) test(`300 Container, 120 Gäste, 100 Geräte bei ${width} px`, () => page({ login: true, width }, async pg => {
    for (const p of ['/#/', '/#/container', '/#/gaeste', '/#/geraete', '/#/strom', '/#/logs/alle']) { await pg.go(p); await pg.waitForFunction(() => !document.querySelector('#page')?.innerText.includes('Lade')); assert.deepEqual(await pg.evaluate(structure), [], p); const ms = await pg.evaluate(() => { const t = performance.now(); draw(); return performance.now() - t; }); assert(ms < 400, `${p}: Neuzeichnen dauert ${ms} ms`); }
  }));
  test('TV: Kacheln passen auf den Schirm, Gestörtes bleibt sichtbar', () => page({ path: '/tv?page=3', width: 1920, height: 1080 }, async pg => {
    const c = w.docker.list[299]; c.State = 'exited'; c.Status = 'Exited (1) 1 second ago'; await pg.locator('#ctrs .tile.bad').waitFor({ timeout: 15000 }); await pg.locator('#ctrs .morefit').waitFor();
    assert(await pg.evaluate(() => ['ctrs', 'guests'].every(i => { const e = document.getElementById(i); return e.scrollHeight <= e.clientHeight + 1; })));
  }));
});
