# Browsertests der Oberfläche

Startet das echte `server.js` mit simulierter iLO 3 (`test/sim-ilo.js`), einem kleinen Docker- und Proxmox-Agenten und einer Shelly-Steckdose. Es wird nie echte Hardware angesprochen. Der Ordner kommt nicht ins Docker-Image, und `node --test` ohne Pfad führt diese Tests nicht aus.

Voraussetzungen: Node 22, `openssl` und Playwright. Playwright gehört nicht zum Dashboard, deshalb ohne Eintrag in einer `package.json`:

```sh
cd stacks/dashboard
npm install --no-save --no-package-lock playwright
npx playwright install --with-deps chromium
node --test --test-concurrency=1 e2e/*.e2e.js
```

- `aktionen.e2e.js`: Anmelden, Schalten, Geräte, Zeitpläne, Logs, Protokoll
- `seiten.e2e.js`: erster Start, Ausfälle, ohne Internet, Kontrast, Handy bis 4K, sehr viele Geräte, TV-Modus
- `BROWSER=firefox` oder `BROWSER=webkit` nimmt einen anderen installierten Browser
- einzelner Test: `--test-name-pattern="Zeitpläne"`
