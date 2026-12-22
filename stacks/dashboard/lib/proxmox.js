// Proxmox nodes through the stats agent: seed nodes + auto-discovery from the cluster.
module.exports = ({ state, seeds, agentToken: AGENT_TOKEN, actionToken: ACTION_TOKEN, agentPort: AGENT_PORT, every, request, urlOpts, getUrl, store, protect }) => {
function ensureNode(name, url) {
  if (state.nodes[name]) { if (url && state.nodes[name].url !== url) state.nodes[name].url = url; return; }
  const n = state.nodes[name] = { name, url, online: false, live: null, slow: null, history: [], error: null, lastSeen: null };
  let histAt = 0;
  const loop = async () => {
    try {
      const s = JSON.parse(await getUrl(n.url + '/stats', { Authorization: 'Bearer ' + AGENT_TOKEN }, 4000));
      n.live = s.live; n.slow = s.slow; n.online = true; n.error = null; n.lastSeen = Date.now();
      if (Date.now() - histAt > 10000) {
        const h = JSON.parse(await getUrl(n.url + '/history', { Authorization: 'Bearer ' + AGENT_TOKEN }, 4000));
        const step = Math.max(1, Math.ceil(h.length / 180));
        n.history = h.filter((_, i) => i % step === 0 || i === h.length - 1);
        histAt = Date.now();
      }
      // discover other cluster members from this node's view
      for (const m of (s.slow?.quorum || []).filter(x => x.type === 'node' && x.ip)) ensureNode(m.name, `http://${m.ip}:${AGENT_PORT}`);
    } catch (e) { n.online = false; n.error = e.message; }
    setTimeout(loop, n.online ? 2000 : 15000);
  };
  loop();
}
seeds.forEach(a => ensureNode(a.name, a.url));
// last known node data survives dashboard restarts (so an offline node still shows its storage/guests)
for (const c of Object.values(store.read('nodes.json', {}))) {
  if (!c?.name || !c.url) continue;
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
  if (members.length) for (const k of Object.keys(state.nodes)) if (!members.includes(k)) delete state.nodes[k];
}, 30000);
const primaryNode = () => Object.values(state.nodes).find(n => n.online && n.slow) || null;
const guests = () => primaryNode()?.slow?.guests || [];

async function agentPost(name, path, data) {
  const node = state.nodes[name];
  if (!node) throw new Error(`Knoten ${name} ist unbekannt`);
  if (!node.online) throw new Error(`Knoten ${name} ist nicht erreichbar`);
  if (!ACTION_TOKEN) throw new Error('ACTION_TOKEN fehlt in dashboard.env');
  const body = JSON.stringify(data);
  let res;
  try {
    res = JSON.parse(await request(urlOpts(node.url + path, { method: 'POST', timeout: 70000, headers: {
      Authorization: 'Bearer ' + AGENT_TOKEN, 'X-Action-Token': ACTION_TOKEN, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }), body));
  } catch (e) {
    if (e.status === 404) throw new Error(`Der Agent auf ${name} ist zu alt – bitte aktualisieren`);
    if (e.status === 401) throw new Error(`Der Agent auf ${name} lehnt den ACTION_TOKEN ab`);
    const m = /\{.*\}/s.exec(e.message); let j = null; try { j = JSON.parse(m?.[0]); } catch {}
    throw new Error(j?.error || e.message);
  }
  if (!res.ok) throw new Error(res.error || 'Agent meldet einen Fehler');
  return res;
}
async function guestAction(vmid, op) {
  if (!['start', 'shutdown', 'stop', 'reboot'].includes(op)) throw new Error('Ungültige Aktion');
  const g = guests().find(x => x.vmid === +vmid);
  if (!g) throw new Error(`Gast ${vmid} nicht gefunden`);
  if (op !== 'start' && protect.includes(g.vmid)) throw new Error(`Gast ${vmid} ist geschützt (PROTECT_GUESTS)`);
  const node = state.nodes[g.node]?.online ? state.nodes[g.node] : primaryNode();
  if (!node) throw new Error('Kein Proxmox-Knoten erreichbar');
  const res = await agentPost(node.name, '/guest', { vmid: g.vmid, type: g.type, op, node: g.node });
  return { guest: g, task: res.task };
}
return { primaryNode, guests, guestAction, agentPost };
};
