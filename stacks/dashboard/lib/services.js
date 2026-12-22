// Automatic service list: Docker labels > overrides.json > published ports, plus Proxmox nodes and leftover Kuma monitors.
module.exports = ({ state, overrides }) => {
const title = s => s.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
function buildServices() {
  const out = [];
  const usedKuma = new Set();
  // Proxmox nodes
  for (const n of Object.values(state.nodes)) {
    const ip = new URL(n.url).hostname;
    out.push({ group: 'Infrastructure', name: `Proxmox ${n.name}`, url: `https://${ip}:8006`, pveNode: n.name, desc: `Hypervisor · ${ip}`, icon: 'proxmox' });
  }
  // containers
  for (const c of state.containers) {
    const o = { ...(overrides.containers?.[c.key] || overrides.containers?.[c.name] || {}) };
    const L = c.labels;
    if (L['dashboard.hide'] === 'true' || (o.hide && L['dashboard.hide'] !== 'false')) continue;
    const url = L['dashboard.url'] || o.url || (c.ports.length && c.hostIp ? `http://${c.hostIp}:${c.ports[0]}` : null);
    if (!url) continue; // internal containers only appear in the container list
    const kuma = L['dashboard.kuma'] || o.kuma || [c.name, c.name + '-web'].find(k => state.kuma[k]);
    if (kuma) usedKuma.add(kuma);
    out.push({ group: L['dashboard.group'] || o.group || title(L['com.docker.compose.project'] || c.host),
      name: L['dashboard.name'] || o.name || title(c.name), url, icon: L['dashboard.icon'] || o.icon || c.name,
      desc: L['dashboard.description'] || o.desc || `${c.host} · ${c.image.split('/').pop().split(':')[0]}`, container: c.key, kuma, auto: !o.name && !L['dashboard.name'] });
  }
  // static links (e.g. TV mode)
  for (const l of overrides.links || []) out.push(l);
  // Kuma monitors that belong to nothing above
  for (const name of Object.keys(state.kuma)) {
    if (usedKuma.has(name) || state.containers.some(c => c.name === name)) continue;
    out.push({ group: 'Monitors', name: title(name), url: null, icon: name, desc: 'Uptime Kuma monitor', kuma: name });
  }
  const order = overrides.groupOrder || [];
  const gi = g => { const i = order.indexOf(g); return i < 0 ? 999 : i; };
  return out.sort((a, b) => gi(a.group) - gi(b.group) || a.group.localeCompare(b.group));
}

return buildServices;
};
