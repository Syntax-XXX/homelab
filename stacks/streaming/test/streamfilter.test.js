const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

test('streamfilter', async t => {
  const seen = [];
  const up = http.createServer((req, res) => {
    seen.push(req.url);
    const J = (o, c = 200) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(typeof o === 'string' ? o : JSON.stringify(o)); };
    if (req.url === '/u/geheim/stream/movie/tt1.json') return J({ cacheMaxAge: 5, streams: [{ name: '⚡ 1080p' }, { name: '⏳ 4K' }, { url: 'x' }, null] });
    if (req.url.endsWith('/stream/movie/err.json')) return J({ error: 'kaputt' }, 500);
    if (req.url.endsWith('/stream/movie/bad.json')) return J('{"streams":');
    if (req.url === '/play') { res.writeHead(302, { Location: 'https://debrid.example/video.mkv' }); return res.end(); }
    if (req.url === '/manifest.json') return J({ id: 'm' });
    res.writeHead(404); res.end('nö');
  });
  await new Promise(r => up.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'streamfilter', 'server.js')], { env: { PORT: '0', UPSTREAM: `http://127.0.0.1:${up.address().port}` } });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  t.after(() => { child.kill('SIGKILL'); up.close(); });
  while (!/streamfilter :(\d+)/.test(out)) await new Promise(r => setTimeout(r, 50));
  const get = (p, o) => fetch(`http://127.0.0.1:${/streamfilter :(\d+)/.exec(out)[1]}${p}`, { redirect: 'manual', ...o });

  assert.deepEqual(await (await get('/u/geheim/stream/movie/tt1.json')).json(), { cacheMaxAge: 5, streams: [{ name: '⚡ 1080p' }] });
  const e = await get('/u/geheim/stream/movie/err.json'); assert.equal(e.status, 500); assert.deepEqual(await e.json(), { error: 'kaputt' });
  assert.equal((await get('/u/geheim/stream/movie/bad.json')).status, 502);
  const r = await get('/play'); assert.equal(r.status, 302); assert.equal(r.headers.get('location'), 'https://debrid.example/video.mkv'); // nicht selbst laden
  assert.deepEqual(await (await get('/manifest.json')).json(), { id: 'm' });
  assert.equal((await get('/x')).status, 404);
  assert.equal((await get('/manifest.json', { method: 'HEAD' })).status, 200);
  const n = seen.length; assert.equal((await get('/x', { method: 'POST', body: 'a' })).status, 405); assert.equal(seen.length, n);
  up.close(); up.closeAllConnections();
  const down = await get('/manifest.json'); assert.equal(down.status, 502); assert.ok(!(await down.text()).includes('127.0.0.1'));
  assert.ok(!out.includes('geheim'), out);
  child.kill('SIGTERM'); assert.equal(await new Promise(r => child.once('exit', r)), 0);
});
