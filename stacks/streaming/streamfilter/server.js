// Tiny read-only proxy in front of AIOStreams: passes everything through, but /stream/ responses
// only keep cached (⚡) results, so Jellyfin/Gelato never offers torrents that are not instantly playable.
const http = require('node:http');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const UP = (process.env.UPSTREAM || 'http://aiostreams:3000').replace(/\/$/, '');
const KEEP = new RegExp(process.env.KEEP || '⚡');
const MAX_JSON = 20 << 20;
const CORS = { 'access-control-allow-origin': '*' };
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function readLimited(body) {
  const parts = []; let n = 0;
  for await (const c of body) { n += c.length; if (n > MAX_JSON) throw new Error('Antwort zu groß'); parts.push(c); }
  return Buffer.concat(parts).toString('utf8');
}
async function handle(req, res) {
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { allow: 'GET, HEAD', ...CORS }); return res.end(); }
  if (!req.url.startsWith('/')) { res.writeHead(400); return res.end(); }
  const ac = new AbortController();
  res.once('close', () => ac.abort()); // client gone: stop asking
  // redirects go to the client: following them here would pull whole videos through this container
  const r = await fetch(UP + req.url, { method: req.method, redirect: 'manual', headers: { 'user-agent': req.headers['user-agent'] || 'streamfilter' }, signal: AbortSignal.any([ac.signal, AbortSignal.timeout(120000)]) });
  const ct = r.headers.get('content-type') || '';
  const h = { ...CORS, ...(ct && { 'content-type': ct }) };
  for (const k of ['location', 'cache-control']) if (r.headers.get(k)) h[k] = r.headers.get(k);
  if (r.body && r.status === 200 && req.url.includes('/stream/') && ct.includes('json')) {
    const j = JSON.parse(await readLimited(r.body));
    if (Array.isArray(j?.streams)) {
      const all = j.streams.length;
      j.streams = j.streams.filter(s => KEEP.test(s?.name || ''));
      log(`${req.url.split('/stream/')[1].slice(0, 80)} ${all} -> ${j.streams.length}`);
    }
    res.writeHead(200, h); return res.end(JSON.stringify(j));
  }
  res.writeHead(r.status, h);
  if (!r.body) return res.end();
  await pipeline(Readable.fromWeb(r.body), res);
}
const server = http.createServer((req, res) => handle(req, res).catch(e => {
  if (res.destroyed) return;
  log('Fehler:', e.cause?.code || e.message); // never the URL: it contains the AIOStreams login
  if (res.headersSent) return res.destroy();
  res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', ...CORS }); res.end('AIOStreams antwortet nicht richtig');
}));
server.listen(process.env.PORT ?? 3000, () => log(`streamfilter :${server.address().port} -> ${UP}`));
for (const s of ['SIGTERM', 'SIGINT']) process.once(s, () => { server.close(() => process.exit(0)); server.closeIdleConnections(); setTimeout(() => process.exit(0), 5000).unref(); });
