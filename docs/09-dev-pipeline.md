# 9 · Dev-Pipeline: Forgejo → Runner → KI-Review → GitHub

```mermaid
flowchart LR
  A[Code schreiben<br/>VS Code / Code-Server] -->|git push| B[Forgejo<br/>git.local]
  B -->|Actions-Job| C[Runner<br/>Docker]
  C -->|dist/ → /builds| D[(NAS)]
  B --> E[Release-Center<br/>release.local]
  E -->|gitleaks| E
  E -->|Groq-KI-Review| E
  E -->|Telegram| F[Handy]
  E -->|„Pushen“| G[(GitHub)]
```

## 1. Forgejo + Code-Server (`stacks/dev`)

```bash
cd stacks/dev && docker compose up -d
docker exec -u git forgejo forgejo admin user create --admin --username du --password '…' --email du@example.com
```

- `GIT_STORAGE` = Ort für Repos + Workspace (bei mir ein NFS-Ordner auf der NAS)
- **NFS + Synology:** Die Freigabe muss für den Container-User schreibbar sein. Synology-ACLs erlauben standardmäßig nur die NAS-Gruppe *administrators*; Abhilfe: `synoacltool -add /volumeX/Git "everyone::allow:rwxpdDaARWc--:fd--"` (NFS-Export auf die Docker-Host-IP beschränken!)
- **ROOT_URL** muss zur Adresse passen, unter der du Forgejo öffnest (sonst Warnbanner). Container (Runner-Jobs, Code-Server) kennen `git.local` nicht per mDNS → `extra_hosts`/`--add-host=git.local:<ip>`

### Code-Server – `http://code.local`
VS Code im Browser, Workspace = `${GIT_STORAGE}/workspace`. Git-Login einmal speichern:

```bash
docker exec -u abc code-server sh -c 'git config --global credential.helper store && git config --global user.name "Du"'
```

### Lieber dein eigenes VS Code?
Remote-SSH auf den Docker-Host, Ordner `~/workspace` (Symlink auf den Workspace):

```
Host homelab-dev
    HostName 192.168.1.21
    User du
    IdentityFile ~/.ssh/id_homelab
```

## 2. Runner (`host/runner/setup-runner.sh`)

Läuft bei mir als LXC auf dem großen Server (16 Kerne, 32 GB). Ist der Server aus, warten Jobs einfach.

```bash
# Token: Forgejo → Site-Administration → Actions → Runner
FORGEJO_URL=http://192.168.1.21:3300 RUNNER_TOKEN=… ./setup-runner.sh
```

Später aktualisieren: `RUNNER_VERSION=… ./setup-runner.sh` (Registrierung und `config.yml` bleiben).

Labels: `debian` (node:22-bookworm, hat gcc/make/python), `ubuntu-latest` (GitHub-kompatibles Image), `docker`.
Jeder Job bekommt `/builds` (= NAS-Ordner) gemountet und den Docker-Socket (für `docker build`). Damit ist jeder Workflow praktisch root auf dem Runner: eigenen LXC/VM dafür nehmen und nur eigene Repos bauen lassen.

### Beispiel-Workflow

```yaml
# .forgejo/workflows/build.yml
name: Build
on: [push, workflow_dispatch]
jobs:
  build:
    runs-on: debian
    steps:
      - uses: actions/checkout@v4
      - run: make -j"$(nproc)"
      - name: Auf NAS ablegen
        run: |
          ZIEL="/builds/${GITHUB_REPOSITORY#*/}/$(date +%Y-%m-%d_%H-%M)_${GITHUB_SHA::7}"
          mkdir -p "$ZIEL" && cp -r dist/. "$ZIEL/"
          ln -sfn "$(basename "$ZIEL")" "/builds/${GITHUB_REPOSITORY#*/}/latest"
```

## 3. Release-Center (`stacks/release-center`)

Kleines Node-Programm (+ git + gitleaks im Image):

1. fragt Forgejo jede Minute nach **fertigen Builds**
2. prüft den Stand, der gepusht würde:
   - **gitleaks** – findet Passwörter/Tokens/Keys, in den Dateien **und** in allen Commits, die GitHub noch nicht hat. Schlägt der Scan fehl, gilt der Build als „nicht geprüft“, nie als sauber
   - **KI-Review** über Groq (kostenlos, Modell `openai/gpt-oss-120b`) – Secrets, Sicherheitslücken, Bugs, „bereit zum Veröffentlichen?“ → Urteil ✅ / ⚠️ / ⛔ mit Fundstellen
3. schickt eine Telegram-Nachricht
4. Web-Oberfläche `http://release.local`: **„Auf GitHub pushen“** legt das Repo bei Bedarf an (privat/öffentlich wählbar) und pusht genau den geprüften Commit (Tags nur, wenn sie in dessen Historie liegen)

Einrichtung:

| Variable | Woher |
|---|---|
| `FORGEJO_TOKEN` | Forgejo → Einstellungen → Anwendungen (Scopes: repository read/write, user read) |
| `GROQ_API_KEY` | https://console.groq.com/keys (kostenlos) |
| `GITHUB_USER` / `GITHUB_TOKEN` | GitHub → Settings → Developer settings → **Fine-grained token**, Repository access „All repositories“, Permissions: *Administration* + *Contents* = Read and write |
| `UI_USER` / `UI_PASSWORD` | Anmeldung für die Oberfläche (setup.sh erzeugt ein Passwort). Ohne Passwort ist sie nur lesbar |

Bei gitleaks-Treffern, ⛔ oder fehlendem Scan verlangt der Server eine ausdrückliche Bestätigung („trotzdem pushen“), im Web wie in Telegram. Treffer „nur in der Historie“ verschwinden erst, wenn die Historie bereinigt ist (z. B. `git filter-repo`) – und das betroffene Passwort gehört in jedem Fall gewechselt.

Betrieb:

- Der Container läuft als `PUID:PGID` aus `.env` und braucht Schreibrecht auf `stacks/release-center/data` und `${GIT_STORAGE}/workspace` (setup.sh legt beides an).
- `data/state.json` weiß, welcher Commit zuletzt auf GitHub ging – mitsichern. `data/cache` ist nur Zwischenspeicher.
- Aktualisieren: `git pull && docker compose up -d --build`. Unterbrochene Prüfungen laufen nach dem Neustart weiter.

> **Update von einer Version vor Dezember 2026:** Dort lief der Secret-Scan nie wirklich (gitleaks konnte seinen Bericht nicht schreiben, angezeigt wurde „keine Secrets“). Wartende Builds prüft das Release-Center nach dem Update selbst neu. **Schon veröffentlichte Repos bitte einmal von Hand prüfen:** `docker run --rm -v "$PWD:/r" ghcr.io/gitleaks/gitleaks:v8.28.0 git /r` im Klon des Repos.

## 4. Telegram-Bot (eigener Bot nur für Builds)

Das Release-Center hat einen eingebauten Bot (Token von @BotFather in `TELEGRAM_BOT_TOKEN`, deine Chat-ID in `TELEGRAM_CHAT_ID` – nur diese Chats dürfen steuern):

| Befehl / Knopf | Wirkung |
|---|---|
| automatisch | Nachricht nach jedem Build: KI-Urteil, gitleaks, Knöpfe |
| 🚀 Pushen | pusht den geprüften Commit (fragt beim ersten Mal öffentlich/privat, bei Secrets/⛔ extra nach) |
| ❌ Ablehnen · 🔄 Neu prüfen · 📄 Details | wie im Web |
| `/pending` | alles, was auf Freigabe wartet |
| `/builds` | letzte Builds aller Projekte |
| `/repos` | Projekte mit Knopf „▶️ bauen“ |
| `/run <repo>` | Workflow manuell starten (braucht `workflow_dispatch`) |
