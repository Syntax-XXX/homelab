// Anything with an open TCP port: only shows whether it answers.
const { tcpOpen, DeviceError } = require('../lib/net');
module.exports = {
  id: 'reach', name: 'Erreichbarkeit', kind: 'other', desc: 'Alles andere mit einem offenen TCP-Port: nur Anzeige, ob es antwortet',
  fields: [{ key: 'host', label: 'Adresse', type: 'text', required: true, address: true }, { key: 'port', label: 'TCP-Port', type: 'number', required: true, default: 80, address: true }],
  create: cfg => ({ interval: 20, async poll() { if (!await tcpOpen(cfg.host, cfg.port)) throw new DeviceError(`${cfg.host}:${cfg.port} antwortet nicht`); return { caps: [], powerOps: [] }; } }),
};
