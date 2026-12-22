// Docker containers across all hosts (local socket or remote docker-agent), log parsing and live streams.
const http = require('node:http');
module.exports = ({ state, hosts: DOCKER_HOSTS, agentToken: AGENT_TOKEN, actionToken: ACTION_TOKEN, every, request, urlOpts, protect }) => {
// ---------- Docker (local socket or remote docker-agent with the same API paths)
function dockerOpts(host, method, p) {
  if (host.local) return { socketPath: '/var/run/docker.sock', path: p, method };
  const headers = { Authorization: 'Bearer ' + AGENT_TOKEN };
  if (method === 'POST') headers['X-Action-Token'] = ACTION_TOKEN;
  return urlOpts(host.url + p, { method, headers });
}
const docker = (host, p, raw, method = 'GET') => request({ ...dockerOpts(host, method, p), timeout: 30000 }).then(b => raw ? b : (b.length ? JSON.parse(b) : null));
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
  let buf = Buffer.alloc(0); const partial = { 1: '', 2: '' };
  const text = (s, stream) => { const parts = (partial[stream] + s).split('\n'); partial[stream] = parts.pop(); for (const l of parts) if (l) onLine(l, stream); };
  return chunk => {
    if (tty) return text(chunk.toString('utf8'), 1);
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 8) {
      const len = buf.readUInt32BE(4);
      if (buf.length < 8 + len) break;
      text(buf.subarray(8, 8 + len).toString('utf8'), buf[0] === 2 ? 2 : 1);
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
      const list = await docker(host, '/containers/json?all=1');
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
  for (const k of Object.keys(statsCache)) if (!keys.has(k)) { delete statsCache[k]; delete statsHist[k]; delete logCache[k]; }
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
  if (!['start', 'stop', 'restart'].includes(op)) throw new Error('Ungültige Aktion');
  const c = state.containers.find(x => x.key === key);
  if (!c) throw new Error(`Container ${key} nicht gefunden`);
  if (op !== 'start' && isProtected(c)) throw new Error(`${c.name} ist geschützt (PROTECT_CONTAINERS)`);
  await docker(hostByName(c.host), `/containers/${c.id}/${op}${op === 'start' ? '' : '?t=20'}`, true, 'POST');
  return c;
}

// ---------- Live log stream (SSE)
async function streamLogs(req, res, key, tail) {
  const c = state.containers.find(x => x.key === key);
  if (!c) { res.writeHead(404); res.end('unknown container'); return; }
  const host = hostByName(c.host);
  const tty = await isTty(host, c.id);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  const dreq = http.request({ ...dockerOpts(host, 'GET', `/containers/${c.id}/logs?stdout=1&stderr=1&timestamps=1&follow=1&tail=${tail}`) }, dres => {
    const split = lineSplitter(tty, (line, stream) => {
      const e = parseLine(line);
      res.write(`data: ${JSON.stringify({ ts: e.ts, level: e.level, msg: e.msg.slice(0, 4000), stderr: stream === 2 })}\n\n`);
    });
    dres.on('data', split);
    dres.on('end', () => { res.write('event: end\ndata: {}\n\n'); res.end(); });
  });
  dreq.on('error', e => { res.write(`event: error\ndata: ${JSON.stringify({ msg: e.message })}\n\n`); res.end(); });
  dreq.end();
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); dreq.destroy(); });
}

return { tailLogs, containerAction, streamLogs, isProtected };
};
