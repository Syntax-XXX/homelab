// Small JSON files in data/, written atomically and readable only by the owner.
const fs = require('node:fs');
const path = require('node:path');
module.exports = dir => {
  const file = n => path.join(dir, n);
  // temp file, flushed, then renamed: a power cut leaves either the old or the new file, never an empty one
  function put(name, text) {
    const tmp = file(name) + '.tmp';
    try {
      const fd = fs.openSync(tmp, 'w', 0o600);
      try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file(name));
    } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  }
  return {
    dir,
    read(name, fallback) {
      let raw; try { raw = fs.readFileSync(file(name), 'utf8'); } catch (e) { if (['ENOENT', 'ENOTDIR'].includes(e.code)) return fallback; throw e; }
      try { return JSON.parse(raw); }
      catch (e) { const bad = `${file(name)}.kaputt-${Date.now()}`; let kept = ''; try { fs.renameSync(file(name), bad); kept = ` – gesichert als ${bad}`; } catch (x) { kept = ` – Sicherung fehlgeschlagen: ${x.message}`; } console.error(`${name} ist kein gültiges JSON (${e.message})${kept}`); return fallback; }
    },
    write(name, data) {
      fs.mkdirSync(path.dirname(file(name)), { recursive: true });
      put(name, JSON.stringify(data));
    },
    append(name, line) { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(file(name), line + '\n', { mode: 0o600 }); },
    lines(name) { try { return fs.readFileSync(file(name), 'utf8').split('\n').filter(Boolean); } catch { return []; } },
    replace(name, lines) { put(name, lines.map(l => l + '\n').join('')); },
    // null = fine, otherwise the reason. Docker creates a missing bind mount as root, then nothing can be saved.
    check() { try { fs.mkdirSync(dir, { recursive: true }); put('.schreibtest', 'x'); fs.unlinkSync(file('.schreibtest')); return null; } catch (e) { return e.message; } },
    exists: name => fs.existsSync(file(name)),
  };
};
