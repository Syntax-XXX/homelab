// Docker containers across all hosts (local socket or remote docker-agent), log parsing and live streams.
const http = require('node:http');
const { StringDecoder } = require('node:string_decoder');
const err = (msg, status) => Object.assign(new Error(msg), { status });
module.exports = ({ state, hosts: DOCKER_HOSTS, agentToken: AGENT_TOKEN, actionToken: ACTION_TOKEN, every, request, urlOpts, protect }) => {
// ---------- Docker (local socket or remote docker-agent with the same API paths)
function dockerOpts(host, method, p) {
  if (host.local) return { socketPath: '/var/run/docker.sock', path: p, method };
  const headers = { Authorization: 'Bearer ' + AGENT_TOKEN };
  if (method === 'POST') headers['X-Action-Token'] = ACTION_TOKEN;
  return urlOpts(host.url + p, { method, headers });
}
const docker = (host, p, raw, method = 'GET', timeout = 30000) => request({ ...dockerOpts(host, method, p), timeout }).then(b => raw ? b : (b.length ? JSON.parse(b) : null));
const hostByName = n => DOCKER_HOSTS.find(h => h.name === n);

// ---------- log parsing
const ERR = /\b(error|err|fatal|exception|crit(ical)?|panic)\b|\[(error|err|ftl|fatal)\]/i;
const WARN = /\b(warn|warning|wrn)\b|\[(warn|wrn)\]/i;
const DEBUG = /\b(debug|dbg|trace|trc)\b|\[(debug|dbg|trace)\]/i;
const NOISE = /No available indexers|0 errors|error_?count=0/i;
const levelOf = msg => ERR.test(msg) ? 'error' : WARN.test(msg) ? 'warn' : DEBUG.test(msg) ? 'debug' : 'info';
const stripAnsi = s => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
function parseLine(line) {
  const sp = line.indexOf(' ');
  const ts = Date.parse(line.slice(0, sp));
  const msg = stripAnsi(line.slice(sp + 1)).replace(/\r$/, '');
  return { ts: isNaN(ts) ? Date.now() : ts, msg, level: levelOf(msg) };
}
function lineSplitter(tty, onLine) {
  let buf = Buffer.alloc(0); const partial = { 1: '', 2: '' }, dec = { 1: new StringDecoder('utf8'), 2: new StringDecoder('utf8') };   // characters may be cut between two chunks
  const text = (b, stream) => {
    const parts = (partial[stream] + dec[stream].write(b)).split('\n'); partial[stream] = parts.pop();
    if (partial[stream].length > 64e3) { parts.push(partial[stream]); partial[stream] = ''; }   // output without any line break
    for (const l of parts) if (l) onLine(l, stream);
  };
  return chunk => {
    if (tty) return text(chunk, 1);
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 8) {
      const len = buf.readUInt32BE(4);
      if (buf.length < 8 + len) break;
      text(buf.subarray(8, 8 + len), buf[0] === 2 ? 2 : 1);
      buf = buf.subarray(8 + len);
    }
  };
}
const ttyCache = {};
async function isTty(host, id) {
  const k = host.name + id;
  if (!(k in ttyCache)) ttyCache[k] = !!(await docker(host, `/containers/${id}/json`)).Config.Tty;
  return ttyCache[k];
}
async function tailLogs(c, lines = 30) {
  const host = hostByName(c.host);
  const raw = await docker(host, `/containers/${c.id}/logs?stdout=1&stderr=1&timestamps=1&tail=${lines}`, true);
  const out = []; lineSplitter(await isTty(host, c.id), l => out.push(parseLine(l)))(raw);
  return out;
}

// ---------- Docker containers across all hosts
const statsCache = {}, statsHist = {}, logCache = {};
every('docker', 5000, async () => {
  const all = [];
  await Promise.all(DOCKER_HOSTS.map(async host => {
    try {
      const list = (await docker(host, '/containers/json?all=1', false, 'GET', 8000)).filter(c => c.Names?.length);   // a container being removed has no name; a dead host must not hold up the others
      state.hosts[host.name] = { online: true, error: null, ip: host.ip, lastSeen: Date.now() };
      // last known container names per host, so the TV can show "no connection" when the host goes away
      state.hostSnapshot[host.name] = list.map(c => ({ name: c.Names[0].replace(/^\//, ''), image: c.Image })).sort((a, b) => a.name.localeCompare(b.name));
      for (const c of list) {
        const name = c.Names[0].replace(/^\//, '');
        const key = `${host.name}/${name}`;
        const health = /\((healthy|unhealthy|health: starting)\)/.exec(c.Status)?.[1] || null;
        const ports = [...new Set((c.Ports || []).filter(p => p.PublicPort && p.Type === 'tcp').map(p => p.PublicPort))].sort((a, b) => a - b);
        const labels = Object.fromEntries(Object.entries(c.Labels || {}).filter(([k]) => k.startsWith('dashboard.') || k === 'com.docker.compose.project'));
        all.push({ key, host: host.name, hostIp: host.ip, id: c.Id.slice(0, 12), name, image: c.Image, state: c.State, status: c.Status, health,
          created: c.Created, ports, labels, stats: statsCache[key] || null, hist: statsHist[key] || [], logs: logCache[key] || null });
      }
    } catch (e) { state.hosts[host.name] = { online: false, error: e.message, ip: host.ip, lastSeen: state.hosts[host.name]?.lastSeen || null }; }
  }));
  state.containers = all.sort((a, b) => a.host.localeCompare(b.host) || a.name.localeCompare(b.name));
  const errs = Object.entries(state.hosts).filter(([, h]) => !h.online).map(([k, h]) => `${k}: ${h.error}`);
  if (errs.length) throw new Error('docker host unreachable – ' + errs.join('; '));
});
every('dockerStats', 10000, async () => {
  await Promise.all(state.containers.filter(c => c.state === 'running').map(async c => {
    try {
      const s = await docker(hostByName(c.host), `/containers/${c.id}/stats?stream=false`);
      const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
      const sysDelta = s.cpu_stats.system_cpu_usage - s.precpu_stats.system_cpu_usage;
      const cpus = s.cpu_stats.online_cpus || 1;
      const mem = s.memory_stats.usage - (s.memory_stats.stats?.inactive_file ?? s.memory_stats.stats?.cache ?? 0);
      const v = { cpu: sysDelta > 0 ? (cpuDelta / sysDelta) * cpus : 0, mem, memLimit: s.memory_stats.limit };
      statsCache[c.key] = v;
      const h = statsHist[c.key] ??= [];
      h.push({ t: Math.floor(Date.now() / 1000), cpu: +v.cpu.toFixed(4), mem: v.mem }); if (h.length > 90) h.shift();
    } catch { /* stopped meanwhile */ }
  }));
  // forget stats of containers that no longer exist
  const keys = new Set(state.containers.map(c => c.key));
  for (const m of [statsCache, statsHist, logCache]) for (const k of Object.keys(m)) if (!keys.has(k)) delete m[k];
  const ids = new Set(state.containers.map(c => c.host + c.id)); for (const k of Object.keys(ttyCache)) if (!ids.has(k)) delete ttyCache[k];
}, 3000);
every('logs', 60000, async () => {
  const since = Math.floor(Date.now() / 1000) - 3600;
  const events = [];
  for (const c of state.containers) {
    const host = hostByName(c.host);
    try {
      const raw = await docker(host, `/containers/${c.id}/logs?stdout=1&stderr=1&timestamps=1&since=${since}&tail=3000`, true);
      let errors = 0, warnings = 0;
      lineSplitter(await isTty(host, c.id), line => {
        const e = parseLine(line);
        if (e.level !== 'error' && e.level !== 'warn') return;
        e.level === 'error' ? errors++ : warnings++;
        events.push({ ts: e.ts, container: c.name, host: c.host, key: c.key, id: c.id, level: e.level, msg: e.msg.slice(0, 240), noise: NOISE.test(e.msg) });
      })(raw);
      logCache[c.key] = { errors, warnings };
    } catch { logCache[c.key] = null; }
  }
  const seen = new Set();
  state.events = events.sort((a, b) => b.ts - a.ts).filter(e => {
    const k = e.key + e.msg.replace(/\d+/g, '#'); if (seen.has(k)) return false; seen.add(k); return true;
  }).slice(0, 60);
}, 8000);

const isProtected = c => protect.includes(c.key) || protect.includes(c.name);
async function containerAction(key, op) {
  if (!['start', 'stop', 'restart'].includes(op)) throw err('Ungültige Aktion', 400);
  const c = state.containers.find(x => x.key === key);
  if (!c) throw err(`Container ${String(key).slice(0, 80)} nicht gefunden`, 404);
  if (op !== 'start' && isProtected(c)) throw err(`${c.name} ist geschützt (PROTECT_CONTAINERS)`, 403);
  await docker(hostByName(c.host), `/containers/${c.id}/${op}${op === 'start' ? '' : '?t=20'}`, true, 'POST', 60000)
    .catch(e => { let m = null; try { m = JSON.parse(/\{.*\}/s.exec(e.message)[0]).message; } catch {} throw err(m || e.message, 502); });   // not the status of Docker: a 401 of the agent is no logout
  return c;
}

// ---------- Live log stream (SSE)
const streams = new Set(), MAX_STREAMS = 50;
// allowed() is asked again with every ping: after a logout the stream must not go on
async function streamLogs(req, res, key, tail, { allowed = () => true, pingMs = 20000 } = {}) {
  const c = state.containers.find(x => x.key === key);
  if (!c) throw err('Container nicht gefunden', 404);
  if (streams.size >= MAX_STREAMS) throw err('Zu viele offene Log-Ansichten', 429);
  let dreq = null, dres = null, ping = null, stalled = 0;
  const cleanup = () => { clearInterval(ping); dreq?.destroy(); streams.delete(finish); };
  // event "error"/"end" tells the browser why it is over; "retry" lets it come back by itself
  function finish(event, data = {}) { if (!streams.has(finish)) return; cleanup(); setTimeout(() => { if (!res.writableFinished) res.destroy(); }, 10e3).unref(); res.end(event ? `event: ${event}\ndata: ${JSON.stringify(data)}\n\n` : ''); }
  streams.add(finish); res.on('close', cleanup); res.on('error', cleanup);
  let tty; const host = hostByName(c.host);
  try { tty = await isTty(host, c.id); } catch (e) { cleanup(); throw err(e.message, 502); }
  if (!streams.has(finish) || res.destroyed) return cleanup();   // browser already gone
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
  // a browser that reads slower than the container writes: stop reading from Docker instead of filling the memory
  const write = s => { if (!res.write(s) && !stalled) { stalled = Date.now(); dres?.pause(); } };
  res.on('drain', () => { stalled = 0; dres?.resume(); });
  write('retry: 3000\n\n');
  ping = setInterval(() => {
    if (!allowed()) return finish('error', { msg: 'Abgemeldet' });
    if (stalled) { if (Date.now() - stalled > pingMs * 3) { cleanup(); res.destroy(); } return; }
    write(': ping\n\n');
  }, pingMs);
  dreq = http.request(dockerOpts(host, 'GET', `/containers/${c.id}/logs?stdout=1&stderr=1&timestamps=1&follow=1&tail=${tail}`), r => {
    dres = r;
    if (r.statusCode !== 200) { r.resume(); return finish('error', { msg: `Docker antwortet mit HTTP ${r.statusCode}` }); }
    r.on('data', lineSplitter(tty, (line, stream) => {
      const e = parseLine(line);
      if (streams.has(finish)) write(`data: ${JSON.stringify({ ts: e.ts, level: e.level, msg: e.msg.slice(0, 4000), stderr: stream === 2 })}\n\n`);
    }));
    r.on('end', () => finish('end'));
    r.on('error', () => finish('error', { msg: 'Verbindung zu Docker abgebrochen' }));
    if (stalled) r.pause();
  });
  dreq.on('error', e => finish('error', { msg: e.message }));
  dreq.end();
}

return { tailLogs, containerAction, streamLogs, isProtected, streams: () => streams.size, closeStreams: () => { for (const f of [...streams]) f(); } };
};
