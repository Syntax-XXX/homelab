// Proxmox discovery, Kuma parsing and the Telegram bot against fake services.
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const wait = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('Zeitüberschreitung: ' + fn); await sleep(20); } };
const quiet = t => { for (const k of ['error', 'warn', 'log']) t.mock.method(console, k, () => {}); };

function pve(t, { seeds, answer, cache = {} }) {
  const state = { nodes: Object.create(null) }, jobs = {}, asked = []; let over = false; t.after(() => { over = true; for (const k of Object.keys(state.nodes)) delete state.nodes[k]; });
  const m = require('../lib/proxmox')({ state, seeds, agentToken: 'a', actionToken: 'b', agentPort: 9101, protect: [], every: (n, ms, fn) => { jobs[n] = fn; }, request: async () => '{}', urlOpts: () => ({}), store: { read: () => cache, write() {} },
    getUrl: async url => { if (over) throw new Error('Ende'); asked.push(url); const h = new URL(url).hostname; if (url.endsWith('/history')) return '[]'; const a = answer(h); if (!a) throw new Error('timed out'); return JSON.stringify(a); } });
  return { m, state, jobs, asked };
}
const stats = (node, quorum = []) => ({ live: { node }, slow: { quorum, guests: quorum.length ? [{ vmid: 100 }] : [] } });
const cluster = [{ type: 'cluster', quorate: 1 }, { type: 'node', name: 'pve1', ip: '10.9.9.1' }, { type: 'node', name: 'pve2', ip: 'fd00::2' }];

test('Proxmox: Adresse aus AGENTS gewinnt, IPv6, Linux-Host bleibt und verdrängt den Cluster nicht', async t => {
  const { m, state, jobs } = pve(t, { seeds: [{ name: 'nas', url: 'http://192.0.2.5:9101' }, { name: 'pve1', url: 'http://192.0.2.1:9101' }, { name: 'alias', url: 'http://192.0.2.3:9101' }], cache: { pve1: { name: 'pve1', url: 'http://10.9.9.1:9101', slow: { guests: [] } }, alt: { name: 'alt', url: 'http://192.0.2.9:9101', slow: {} }, x: { name: 'x', url: 'kaputt' } },
    answer: h => ({ '192.0.2.5': stats('nas'), '192.0.2.1': stats('pve1', cluster), '192.0.2.3': stats('pve2', cluster) })[h] });
  await wait(() => state.nodes.pve2 && state.nodes.nas.online && state.nodes.alias.online); await jobs.nodePrune();
  assert.equal(state.nodes.pve1.url, 'http://192.0.2.1:9101'); assert.equal(new URL(state.nodes.pve2.url).hostname, '[fd00::2]');
  assert.deepEqual(Object.keys(state.nodes).sort(), ['nas', 'pve1', 'pve2'], '„alias“ ist pve2, „alt“ ist nicht mehr im Cluster');
  assert.equal(m.primaryNode().name, 'pve1'); assert.equal(m.guests().length, 1);
});
test('Proxmox: eine verlorene Antwort ist kein Ausfall', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); let up = true;
  const { state } = pve(t, { seeds: [{ name: 'a', url: 'http://192.0.2.1:9101' }], answer: () => up && stats('a') });
  const next = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(r => setImmediate(r)); t.mock.timers.tick(2000); await new Promise(r => setImmediate(r)); };
  await next(); assert.equal(state.nodes.a.online, true); up = false; await next(); assert.equal(state.nodes.a.online, true); up = true; await next(); up = false;
  for (let i = 0; i < 4; i++) await next(); assert.equal(state.nodes.a.online, false);
});
test('Kuma: Monitorname „__proto__“ verändert nichts', async () => {
  const state = {}, jobs = {}; require('../lib/kuma')({ state, url: 'http://k', every: (n, ms, fn) => { jobs[n] = fn; }, getUrl: async () => 'monitor_status{monitor_name="__proto__"} 1\nmonitor_status{monitor_name="web"} 0\n' });
  await jobs.kuma(); assert.equal({}.status, undefined); assert.equal(state.kuma.web.status, 0);
});

async function bot(t, over = {}) {
  quiet(t); const tg = { calls: [], updates: [], down: false, limit: 0 };
  const s = http.createServer((q, r) => { let b = ''; q.on('data', c => { b += c; }); q.on('end', async () => {
    const method = q.url.split('/').pop(), p = JSON.parse(b), J = o => r.end(JSON.stringify(o)); tg.calls.push([method, p, Date.now()]);
    if (tg.down) return q.socket.destroy();
    if (method === 'getUpdates') { if (tg.token401) return J({ ok: false, error_code: 401, description: 'Unauthorized' }); await sleep(20); return J({ ok: true, result: tg.updates.splice(0) }); }
    if (tg.limit > 0 && method === 'sendMessage') { tg.limit--; return J({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 0.05 } }); }
    // like Telegram: too long or broken HTML is rejected
    if (p.text && (p.text.length > 4096 || (p.text.match(/<(\w+)[^>]*>/g) || []).length !== (p.text.match(/<\/\w+>/g) || []).length || /&(?!amp;|lt;|gt;)/.test(p.text))) return J({ ok: false, error_code: 400, description: "can't parse entities" });
    if (p.reply_markup) for (const row of p.reply_markup.inline_keyboard) for (const k of row) if (Buffer.byteLength(k.callback_data) > 64) return J({ ok: false, error_code: 400, description: 'BUTTON_DATA_INVALID' });
    (tg.ok ??= []).push(p); J({ ok: true, result: {} });
  }); });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const state = { nodes: {}, containers: [], kuma: {}, events: [], hosts: {} }, acts = [];
  const ctx = { state, guests: () => [], primaryNode: () => null, buildServices: () => [], servers: () => [], protect: { guests: [], containers: [] }, token: 'T', chatIds: [7], apiHost: `http://127.0.0.1:${s.address().port}`, checkMs: 30, settleMs: 100, tailLogs: async () => [], containerAction: async (key, op) => { acts.push([key, op]); return { key, name: key }; }, ...over };
  const b = require('../telegram')(ctx); t.after(() => { b.stop(); s.closeAllConnections(); s.close(); });
  return { b, tg, state, acts, say: text => tg.updates.push({ update_id: Date.now(), message: { chat: { id: 7 }, text } }), press: data => tg.updates.push({ update_id: Date.now(), callback_query: { id: '1', data, message: { message_id: 1, chat: { id: 7 } } } }) };
}
const ctr = (name, o = {}) => ({ key: `host/${name}`, host: 'host', name, image: 'i', state: 'running', status: 'Up', ...o });

test('Telegram: lange Listen und Logs mit Sonderzeichen kommen an', async t => {
  const svc = Array.from({ length: 120 }, (_, i) => ({ group: 'G', name: `Dienst & <${i}>`, url: `http://dienst-${i}.local/a?b=1&c=2` }));
  const { b, tg, say, state } = await bot(t, { buildServices: () => svc, tailLogs: async () => Array.from({ length: 60 }, () => ({ ts: 0, level: 'info', msg: '<&>'.repeat(60) })) });
  state.containers = [ctr('web')]; say('/services'); await wait(() => (tg.ok || []).filter(p => /Dienst/.test(p.text)).map(p => p.text).join('').includes('&lt;119&gt;'));
  say('/logs web 60'); await wait(() => tg.ok.some(p => p.text?.includes('<pre>'))); assert.ok(b._test.pages('x'.repeat(9000)).every(p => p.length <= 4000));
  assert.ok(b._test.pages('<b>' + '&amp;'.repeat(2000) + '</b>').every(p => p.length <= 4000));
});
test('Telegram: Container mit langem Namen lässt sich bedienen, fremde Chats nicht', async t => {
  const { tg, say, press, state, acts } = await bot(t); const n = 'x'.repeat(70); state.containers = [ctr(n), ctr(n + 'b')];
  say(`/c ${n}`); const p = await wait(() => (tg.ok || []).find(x => x.reply_markup?.inline_keyboard[0][0].text.includes('Neustart')));
  press(p.reply_markup.inline_keyboard[0][0].callback_data); const q = await wait(() => tg.ok.find(x => /Wirklich ausführen/.test(x.text)));
  const ok = q.reply_markup.inline_keyboard[0][0].callback_data;
  tg.updates.push({ update_id: Date.now(), callback_query: { id: '2', data: ok, message: { message_id: 1, chat: { id: 8 } } } }); await wait(() => tg.calls.some(c => c[1].text === 'Nicht erlaubt')); assert.equal(acts.length, 0);
  press(ok); await wait(() => acts.length); press(ok); await sleep(150); assert.deepEqual(acts.map(a => a[1]), ['restart']);
});
test('Telegram: Alarme auch ohne Proxmox und Kuma; Alarm während einer Störung wird nachgeliefert, 429 beachtet', async t => {
  const { b, tg, state } = await bot(t); state.containers = [ctr('web')]; state.hosts = { host: { online: true } }; await sleep(250);
  tg.down = true; state.containers = [ctr('web', { state: 'exited', status: 'Exited (1)' })]; await wait(() => b._test.outbox.length); await sleep(100); assert.equal(b._test.outbox.length, 1);
  tg.limit = 1; tg.down = false; await wait(() => (tg.ok || []).some(p => /web.*exited/.test(p.text)), 12000); await wait(() => !b._test.outbox.length);
  assert.equal(tg.ok.filter(p => /exited/.test(p.text)).length, 1);
});
test('Telegram: unvollständige Daten im Alarm-Lauf beenden den Prozess nicht; falscher Token wird nicht dauernd gemeldet', async t => {
  const { tg, state } = await bot(t); tg.token401 = true; state.nodes = { a: { name: 'a', online: true, live: {} } }; await sleep(300);
  assert.ok(console.error.mock.callCount() > 0); const n = tg.calls.filter(c => c[0] === 'getUpdates').length; await sleep(300); assert.equal(tg.calls.filter(c => c[0] === 'getUpdates').length, n);
});
