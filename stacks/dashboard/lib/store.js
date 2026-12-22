// Small JSON files in data/, written atomically and readable only by the owner.
const fs = require('node:fs');
const path = require('node:path');
module.exports = dir => {
  const file = n => path.join(dir, n);
  return {
    dir,
    read(name, fallback) {
      let raw; try { raw = fs.readFileSync(file(name), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
      try { return JSON.parse(raw); }
      catch (e) { const bad = `${file(name)}.kaputt-${Date.now()}`; fs.renameSync(file(name), bad); console.error(`${name} ist kein gültiges JSON (${e.message}) – gesichert als ${bad}`); return fallback; }
    },
    write(name, data) {
      fs.mkdirSync(path.dirname(file(name)), { recursive: true });
      const tmp = file(name) + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 }); fs.renameSync(tmp, file(name));
    },
    append(name, line) { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(file(name), line + '\n', { mode: 0o600 }); },
    lines(name) { try { return fs.readFileSync(file(name), 'utf8').split('\n').filter(Boolean); } catch { return []; } },
    replace(name, lines) { const tmp = file(name) + '.tmp'; fs.writeFileSync(tmp, lines.map(l => l + '\n').join(''), { mode: 0o600 }); fs.renameSync(tmp, file(name)); },
    exists: name => fs.existsSync(file(name)),
  };
};
