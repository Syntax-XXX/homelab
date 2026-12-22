// Uptime Kuma: current status from /metrics, 24 h uptime from the internal status page "tv".
module.exports = ({ state, url: KUMA_URL, every, getUrl }) => {
every('kuma', 15000, async () => {
  const text = (await getUrl(KUMA_URL + '/metrics')).toString();
  const kuma = Object.create(null);   // monitor names are free text, also "__proto__"
  for (const line of text.split('\n')) {
    const m = /^(monitor_status|monitor_response_time)\{([^}]*)\}\s+([\d.eE+-]+)/.exec(line);
    if (!m) continue;
    const name = /monitor_name="([^"]*)"/.exec(m[2])?.[1]; if (!name) continue;
    kuma[name] ??= {};
    if (m[1] === 'monitor_status') kuma[name].status = +m[3]; else kuma[name].ms = +m[3];
  }
  state.kuma = kuma;
});

// 24h uptime + recent heartbeats from the internal Kuma status page "tv" (kept in sync by tv-statuspage.py)
every('kumaUptime', 60000, async () => {
  const [page, hb] = await Promise.all([getUrl(KUMA_URL + '/api/status-page/tv'), getUrl(KUMA_URL + '/api/status-page/heartbeat/tv')]).then(r => r.map(b => JSON.parse(b)));
  const uptime = Object.create(null);
  for (const g of page.publicGroupList || []) for (const m of g.monitorList || []) {
    const beats = hb.heartbeatList?.[m.id] || [];
    uptime[m.name] = { u24: hb.uptimeList?.[`${m.id}_24`] ?? null, beats: beats.slice(-48).map(b => b.status), ping: beats.at(-1)?.ping ?? null };
  }
  state.uptime = uptime;
}, 4000);

};
