// iLO 3 simulator: TLS 1.0, small key, several XML documents per answer, chunks cut at odd places – like the real firmware.
const tls = require('node:tls'), { execFileSync } = require('node:child_process'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
function cert() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ilo-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:1024', '-sha1', '-nodes', '-days', '30', '-subj', '/CN=ILOSIM', '-keyout', `${d}/k`, '-out', `${d}/c`], { stdio: 'ignore' });
  const r = { key: fs.readFileSync(`${d}/k`), cert: fs.readFileSync(`${d}/c`) }; fs.rmSync(d, { recursive: true }); return r;
}
const OK = `<RESPONSE\n    STATUS="0x0000"\n    MESSAGE='No error'\n     />`, doc = x => `<?xml version="1.0"?>\r\n<RIBCL VERSION="2.23">\r\n${x}\r\n</RIBCL>\r\n`;
const HEALTH = `<GET_EMBEDDED_HEALTH_DATA><FANS><FAN><ZONE VALUE = "System"/><LABEL VALUE = "Fan 1"/><STATUS VALUE = "OK"/><SPEED VALUE = "29" UNIT="Percentage"/></FAN><FAN><ZONE VALUE = "System"/><LABEL VALUE = "Fan 2"/><STATUS VALUE = "Failed"/><SPEED VALUE = "0" UNIT="Percentage"/></FAN></FANS>
<TEMPERATURE><TEMP><LABEL VALUE = "01-Inlet Ambient"/><LOCATION VALUE = "Ambient"/><STATUS VALUE = "OK"/><CURRENTREADING VALUE = "20" UNIT="Celsius"/><CAUTION VALUE = "42" UNIT="Celsius"/><CRITICAL VALUE = "46" UNIT="Celsius"/></TEMP><TEMP><LABEL VALUE = "03-CPU 2"/><LOCATION VALUE = "CPU"/><STATUS VALUE = "Not Installed"/><CURRENTREADING VALUE = "N/A"/><CAUTION VALUE = "N/A"/><CRITICAL VALUE = "N/A"/></TEMP></TEMPERATURE>
<POWER_SUPPLIES><POWER_SUPPLY_SUMMARY><PRESENT_POWER_READING VALUE = "109 Watts"/></POWER_SUPPLY_SUMMARY><SUPPLY><LABEL VALUE = "Power Supply 1"/><PRESENT VALUE = "Yes"/><STATUS VALUE = "Good, In Use"/><CAPACITY VALUE = "460 Watts"/></SUPPLY><SUPPLY><LABEL VALUE = "Power Supply 2"/><PRESENT VALUE = "No"/><STATUS VALUE = "Unknown"/></SUPPLY></POWER_SUPPLIES>
<HEALTH_AT_A_GLANCE><FANS STATUS= "Degraded"/><FANS REDUNDANCY= "Not Redundant"/><TEMPERATURE STATUS= "OK"/></HEALTH_AT_A_GLANCE></GET_EMBEDDED_HEALTH_DATA>`;
module.exports = (password = 'gut&<pass') => new Promise(resolve => {
  const sim = { power: 'ON', uid: 'OFF', boot: 'Normal', vm: '', cmds: [], logins: 0, tlsErrors: [], errors: {}, bodies: [], protocols: new Set() };
  const srv = tls.createServer({ ...cert(), minVersion: 'TLSv1', maxVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' }, s => {
    let buf = ''; s.on('error', () => {}); sim.protocols.add(s.getProtocol());
    s.on('data', c => {
      buf += c.toString('latin1'); const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
      const len = +/content-length: (\d+)/i.exec(buf)?.[1]; if (buf.length < i + 4 + len) return;
      const body = buf.slice(i + 4); sim.bodies.push(body);
      let m = /<LOGIN USER_LOGIN="([^"]*)" PASSWORD="([^"]*)">\s*<(\w+) MODE="(\w+)">\s*<(\w+)([^>]*?)\/?>([\s\S]*?)<\/\3>/.exec(body);
      let out = doc(OK) + doc(OK); sim.logins++;
      if (!m) out = doc(`<RESPONSE STATUS="0x0001" MESSAGE='Syntax error: Line #0'/>`);
      else if (m[1] !== 'Administrator' || m[2] !== password) out = doc(OK) + doc(`<RESPONSE STATUS="0x005F" MESSAGE='Login failed.'/>`);
      else for (const one of m[4] === 'read' ? [...(`<${m[5]}${m[6]}/>` + m[7]).matchAll(/<(\w+)([^>]*?)\/?>/g)] : [null]) {   // several reads per login
        if (one) m = [m[0], m[1], m[2], m[3], m[4], one[1], one[2], ''];
        const [, , , block, mode, cmd, attr] = m; const a = k => new RegExp(k + '="([^"]*)"', 'i').exec(m[6] + m[7])?.[1];
        if (mode === 'write') sim.cmds.push(cmd + attr.trimEnd());
        const R = {
          GET_FW_VERSION: () => `<GET_FW_VERSION\n FIRMWARE_VERSION = "1.94"\n FIRMWARE_DATE = "Dec 07 2020"\n MANAGEMENT_PROCESSOR = "iLO3"\n LICENSE_TYPE = "iLO 3 Advanced"\n />`,
          GET_PRODUCT_NAME: () => '<GET_PRODUCT_NAME><PRODUCT_NAME VALUE ="ProLiant DL380 G7"/></GET_PRODUCT_NAME>',
          GET_HOST_POWER_STATUS: () => `<GET_HOST_POWER\n HOST_POWER="${sim.power}"\n />`, GET_UID_STATUS: () => `<GET_UID_STATUS UID="${sim.uid}"/>`,
          GET_EMBEDDED_HEALTH: () => { sim.onHealth?.(); return sim.health || HEALTH; }, GET_POWER_READINGS: () => '<GET_POWER_READINGS><PRESENT_POWER_READING VALUE="108" UNIT="Watts"/><AVERAGE_POWER_READING VALUE="106" UNIT="Watts"/><MAXIMUM_POWER_READING VALUE="157" UNIT="Watts"/></GET_POWER_READINGS>',
          GET_ONE_TIME_BOOT: () => `<ONE_TIME_BOOT>\n<BOOT_TYPE VALUE="${sim.boot}"/>\n</ONE_TIME_BOOT>`, GET_PERSISTENT_BOOT: () => '<PERSISTENT_BOOT>\n<DEVICE value="CDROM"/>\n<DEVICE value="HDD"/>\n</PERSISTENT_BOOT>',
          GET_VM_STATUS: () => `<GET_VM_STATUS VM_APPLET="DISCONNECTED" DEVICE="CDROM" BOOT_OPTION="NO_BOOT" WRITE_PROTECT="NO" IMAGE_INSERTED="${sim.vm ? 'YES' : 'NO'}" IMAGE_URL="${sim.vm}"/>`,
          GET_EVENT_LOG: () => `<EVENT_LOG DESCRIPTION="${block}">\n<EVENT\n SEVERITY="Caution"\n CLASS="POST Message"\n LAST_UPDATE="05/06/2011 22:41"\n INITIAL_UPDATE="05/05/2011 00:04"\n COUNT="2"\n DESCRIPTION="POST Error: 1785 &lt;b&gt;"\n />\n<EVENT SEVERITY="Critical" CLASS="Fan" LAST_UPDATE="[NOT SET]" INITIAL_UPDATE="[NOT SET]" COUNT="1" DESCRIPTION="Fan 2 failed > now"/>\n</EVENT_LOG>`,
        };
        const W = { PRESS_PWR_BTN: () => { sim.power = sim.power === 'ON' ? 'OFF' : 'ON'; }, HOLD_PWR_BTN: () => { sim.power = 'OFF'; }, SET_HOST_POWER: () => { sim.power = a('HOST_POWER') === 'Yes' ? 'ON' : 'OFF'; }, UID_CONTROL: () => { sim.uid = a('UID') === 'Yes' ? 'ON' : 'OFF'; }, SET_ONE_TIME_BOOT: () => { sim.boot = a('VALUE'); }, INSERT_VIRTUAL_MEDIA: () => { sim.vm = a('IMAGE_URL'); }, EJECT_VIRTUAL_MEDIA: () => { sim.vm = ''; } };
        if (sim.errors[cmd]) { out += doc(`<RESPONSE STATUS="${sim.errors[cmd][0]}" MESSAGE='${sim.errors[cmd][1]}'/>`); if (sim.errors[cmd][2]) break; continue; }
        W[cmd]?.(); out += doc(OK + (R[cmd] ? '\n' + R[cmd]() : '')) + doc(OK);
      }
      s.write('HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n');
      for (let k = 0; k < out.length; k += 511) { const p = out.slice(k, k + 511); s.write(p.length.toString(16).padStart(3, '0') + '\r\n' + p + '\r\n'); }
      s.end('000\r\n\r\n');
    });
  });
  srv.on('tlsClientError', e => sim.tlsErrors.push(e.code));   // e.g. a client that talks plain HTTP
  sim.newCert = () => srv.setSecureContext({ ...cert(), minVersion: 'TLSv1', maxVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' });
  sim.close = () => srv.close();
  srv.listen(0, '127.0.0.1', () => { sim.port = srv.address().port; resolve(sim); });
});
