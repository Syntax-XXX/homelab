// PCs and servers without a management controller: switch on by Wake-on-LAN, state by TCP check.
const dgram = require('node:dgram');
const { isIPv4 } = require('node:net');
const { DeviceError, tcpOpen } = require('../lib/net');
const MAC = /^[0-9a-f]{2}([:-]?[0-9a-f]{2}){5}$/i;
const packet = mac => { const m = Buffer.from(mac.replace(/[:-]/g, ''), 'hex'); return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(m)]); };
module.exports = {
  id: 'wol', name: 'Wake-on-LAN', kind: 'server', desc: 'Rechner ohne iLO, iDRAC oder iRMC: einschalten per Magic Packet',
  fields: [
    { key: 'mac', label: 'MAC-Adresse', type: 'text', required: true, help: 'z. B. aa:bb:cc:dd:ee:ff' },
    { key: 'via', label: 'Senden über Knoten', type: 'text', help: 'Name eines Proxmox-Knotens mit Agent (empfohlen, weil Rundrufe nicht aus dem Docker-Netz kommen). Leer = direkt.' },
    { key: 'broadcast', label: 'Broadcast-Adresse', type: 'text', default: '255.255.255.255', help: 'Nur beim direkten Senden' },
    { key: 'host', label: 'Prüf-Adresse', type: 'text', help: 'IP des Rechners, um „an“ zu erkennen' },
    { key: 'port', label: 'Prüf-Port', type: 'number', default: 22, help: 'z. B. 22 (SSH), 3389 (RDP), 8006 (Proxmox)' },
  ],
  validate(c) {
    if (!MAC.test(c.mac)) throw Object.assign(new Error('Ungültige MAC-Adresse'), { status: 400 });
    if (c.broadcast && !isIPv4(c.broadcast)) throw Object.assign(new Error('Broadcast-Adresse: IPv4-Adresse erwartet, z. B. 192.168.1.255'), { status: 400 });
  },
  create(cfg, ctx) {
    return {
      interval: 20,
      // "not reachable" is not proof of "off", so it is reported as unknown
      async poll() { const up = cfg.host ? await tcpOpen(cfg.host, cfg.port || 22) : null; return { online: true, power: up ? 'on' : 'unknown', bmcName: 'Wake-on-LAN', caps: ['power'], powerOps: ['on'] }; },
      async power() {
        if (cfg.via) { if (!ctx.agentPost) throw new DeviceError('Kein Agent verfügbar'); await ctx.agentPost(cfg.via, '/wol', { mac: cfg.mac }); return; }
        const s = dgram.createSocket('udp4'), p = packet(cfg.mac);
        try {
          await new Promise((ok, no) => { s.once('error', no); s.bind(0, () => { s.setBroadcast(true); ok(); }); });
          for (const port of [9, 7]) await new Promise((ok, no) => s.send(p, port, cfg.broadcast || '255.255.255.255', e => (e ? no(e) : ok())));
        } catch (e) { throw new DeviceError('Magic Packet nicht gesendet: ' + e.message); } finally { s.close(); }
      },
    };
  },
  _test: { packet },
};
