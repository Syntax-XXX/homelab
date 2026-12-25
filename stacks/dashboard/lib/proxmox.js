// Proxmox nodes through the stats agent: seed nodes + auto-discovery from the cluster.
module.exports = ({ state, seeds, agentToken: AGENT_TOKEN, actionToken: ACTION_TOKEN, agentPort: AGENT_PORT, every, request, urlOpts, getUrl, store, protect }) => {
const err = (msg, status) => Object.assign(new Error(msg), { status });
const seedNames = new Set(seeds.map(s => s.name)), hostOf = url => new URL(url).hostname;
function ensureNode(name, url) {
  // an address from dashboard.env always wins: the cluster address may be in a network the dashboard cannot reach
  if (state.nodes[name]) { if (url && !seedNames.has(name)) state.nodes[name].url = url; return; }
  const n = state.nodes[name] = { name, url, online: false, live: null, slow: null, history: [], error: null, lastSeen: null };
  let histAt = 0, misses = 0;
  const loop = async () => {
    try {
      const s = JSON.parse(await getUrl(n.url + '/stats', { Authorization: 'Bearer ' + AGENT_TOKEN }, 4000));
      n.live = s.live; n.slow = s.slow; n.online = true; misses = 0; n.error = null; n.lastSeen = Date.now();
      if (Date.now() - histAt > 10000) {
        const h = JSON.parse(await getUrl(n.url + '/history', { Authorization: 'Bearer ' + AGENT_TOKEN }, 4000));
        const step = Math.max(1, Math.ceil(h.length / 180));
        n.history = h.filter((_, i) => i % step === 0 || i === h.length - 1);
        histAt = Date.now();
      }
      // discover other cluster members from this node's view
      for (const m of (s.slow?.quorum || []).filter(x => x.type === 'node' && x.ip)) ensureNode(m.name, `http://${m.ip.includes(':') ? `[${m.ip}]` : m.ip}:${AGENT_PORT}`);
    } catch (e) { n.error = e.message; if (++misses >= 3) n.online = false; }   // one lost answer is no outage (and no alarm)
    if (state.nodes[name] === n) setTimeout(loop, n.online ? 2000 : 15000);   // removed nodes are not polled any more
  };
  loop();
}
seeds.forEach(a => ensureNode(a.name, a.url));
// last known node data survives dashboard restarts (so an offline node still shows its storage/guests)
for (const c of Object.values(store.read('nodes.json', {}) || {})) {
  if (!c?.name || !c.url || !URL.canParse(c.url)) continue;
  ensureNode(c.name, c.url);
  const n = state.nodes[c.name];
  if (!n.slow) Object.assign(n, { slow: c.slow, live: n.live || c.live, history: n.history.length ? n.history : (c.history || []), lastSeen: n.lastSeen || c.lastSeen });
}
every('nodeCache', 60000, async () => {
  const out = {};
  for (const n of Object.values(state.nodes)) if (n.slow) out[n.name] = { name: n.name, url: n.url, slow: n.slow, live: n.live, lastSeen: n.lastSeen, history: n.history.slice(-60) };
  store.write('nodes.json', out);
}, 20000);
// nodes removed from the cluster disappear from the dashboard
every('nodePrune', 60000, async () => {
  const p = primaryNode(); const members = (p?.slow?.quorum || []).filter(x => x.type === 'node').map(x => x.name);
  // a host from AGENTS that is no cluster member (plain Linux) stays, unless it is a member under another name
  const ips = (p?.slow?.quorum || []).map(x => x.ip).filter(Boolean);
  if (members.length) for (const [k, n] of Object.entries(state.nodes)) if (!members.includes(k) && !(seedNames.has(k) && !ips.includes(hostOf(n.url)) && !members.includes(n.live?.node))) delete state.nodes[k];
}, 30000);
const primaryNode = () => { const up = Object.values(state.nodes).filter(n => n.online && n.slow); return up.find(n => n.slow.quorum?.length) || up[0] || null; };   // prefer a real Proxmox node over a plain Linux host
const guests = () => primaryNode()?.slow?.guests || [];

async function agentPost(name, path, data) {
  const node = state.nodes[name];
  if (!node) throw err(`Knoten ${name} ist unbekannt`, 502);
  if (!node.online) throw err(`Knoten ${name} ist nicht erreichbar`, 502);
  if (!ACTION_TOKEN) throw err('ACTION_TOKEN fehlt in dashboard.env', 502);
  const body = JSON.stringify(data);
  let res;
  try {
    res = JSON.parse(await request(urlOpts(node.url + path, { method: 'POST', timeout: 70000, headers: {
      Authorization: 'Bearer ' + AGENT_TOKEN, 'X-Action-Token': ACTION_TOKEN, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }), body));
  } catch (e) {
    if (e.upstream === 404) throw err(`Der Agent auf ${name} ist zu alt – bitte aktualisieren`, 502);
    if (e.upstream === 401) throw err(`Der Agent auf ${name} lehnt den ACTION_TOKEN ab`, 502);
    const m = /\{.*\}/s.exec(e.message); let j = null; try { j = JSON.parse(m?.[0]); } catch {}
    throw err(j?.error || e.message, 502);
  }
  if (!res.ok) throw err(res.error || 'Agent meldet einen Fehler', 502);
  return res;
}
async function guestAction(vmid, op) {
  if (!['start', 'shutdown', 'stop', 'reboot'].includes(op)) throw err('Ungültige Aktion', 400);
  const g = guests().find(x => x.vmid === +vmid);
  if (!g) throw err(`Gast ${vmid} nicht gefunden`, 404);
  if (op !== 'start' && protect.includes(g.vmid)) throw err(`Gast ${vmid} ist geschützt (PROTECT_GUESTS)`, 403);
  const node = state.nodes[g.node]?.online ? state.nodes[g.node] : primaryNode();
  if (!node) throw err('Kein Proxmox-Knoten erreichbar', 502);
  const res = await agentPost(node.name, '/guest', { vmid: g.vmid, type: g.type, op, node: g.node });
  return { guest: g, task: res.task, pending: !!res.pending };   // pending: accepted, still running after 30 s
}
return { primaryNode, guests, guestAction, agentPost };
};
