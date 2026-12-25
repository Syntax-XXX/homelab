# 2 · Schnellstart auf einem Debian-Server (ohne Proxmox)

Du brauchst **nur einen Rechner** mit Debian 12/13 (oder Ubuntu 22.04+). Proxmox ist optional – alles hier läuft auch direkt auf dem Blech.

**Empfehlung Hardware:** 4 Kerne, 8 GB RAM (16 GB, wenn du Cloud + Media + Dev gleichzeitig willst), SSD für das System + `APPDATA`, große Platte für Medien.

## 1. Repo holen und Setup starten

```bash
sudo apt install -y git curl openssl
git clone https://github.com/<dein-user>/homelab.git ~/homelab
cd ~/homelab
./setup.sh
```

`setup.sh` macht:

1. installiert Docker, falls nötig, aus dem offiziellen Docker-APT-Repo (dabei auch: Container-Logs auf 3 × 10 MB begrenzen)
2. fragt IP, Zeitzone und Admin-Namen, schreibt `.env` mit **zufälligen Passwörtern**
3. legt pro Stack die passende `*.env` an (aus `*.env.example`)
4. legt fehlende Ordner an (`/opt/appdata`, `/srv/media/data/...`, `/srv/data`, `/srv/git`) und das Docker-Netz `media`
5. startet die Stacks, die du auswählst; beim Cloud-Stack richtet es vorher Nextcloud, Guacamole-Tabellen und CouchDB ein (`stacks/cloud/init.sh`)

Du kannst das Skript jederzeit **noch einmal ausführen**: Vorhandene `.env`-Dateien, Passwörter und Ordner (samt Besitzer) bleiben, wie sie sind. Startet ein Stack nicht, laufen die anderen weiter, und am Ende steht, welcher fehlt.

> `sudo` fehlt auf einem frischen Debian ohne Desktop oft: als root `apt install sudo && usermod -aG sudo <benutzer>`, dann neu anmelden.
> Nach der Docker-Installation einmal ab- und wieder anmelden (Gruppe `docker`); setup.sh nimmt bis dahin `sudo docker`.
> **Docker umgeht `ufw`:** Die Ports der Container sind im ganzen LAN offen, auch wenn ufw sie sperrt. Diese Anleitung ist für ein Heimnetz hinter einem Router gedacht, nicht für einen gemieteten Server mit öffentlicher IP.

## 2. Ordnerstruktur für Medien

```
/srv/media/data
├── downloads/{complete,incomplete}
└── library/{movies,tv,anime,docs}
```

Downloads und Bibliothek liegen **auf demselben Dateisystem** → Sonarr/Radarr können Hardlinks benutzen (sofort, kein doppelter Platz). Alle Container sehen den Ordner als `/data`.

## 3. Namen (*.local) einrichten

```bash
sudo ./host/avahi/install.sh        # veröffentlicht jellyfin.local, git.local, …
```

Danach erreichst du alles über `http://<name>.local` – der `proxy`-Stack (Caddy) verteilt die Anfragen.

## 4. Reihenfolge der Einrichtung

| Schritt | Was | Anleitung |
|---|---|---|
| 1 | Dashboard öffnen: `http://<server-ip>` | [08](08-monitoring-dashboard.md) |
| 2 | Media: Jellyfin, *arr, qBittorrent | [04](04-media-stack.md) + `presets/arr-bootstrap.sh` |
| 3 | Streaming mit Debrid (optional) | [05](05-streaming-debrid.md) |
| 4 | Cloud (Nextcloud, Paperless, Obsidian) | [06](06-cloud.md) |
| 5 | VPN für unterwegs | [07](07-remote-vpn.md) |
| 6 | Git + Build-Pipeline | [09](09-dev-pipeline.md) |

## 5. Ein Server statt drei – was ändert sich?

| Bei mir | Bei dir auf einem Server |
|---|---|
| VM `selfhost` + VM `cloud` | alles auf einem Docker-Host – `CLOUD_HTTP_PORT=8081` (Standard in `.env.example`), der `proxy`-Stack leitet `nextcloud.local` & Co. weiter |
| Build-Runner auf pve1 | Runner auf demselben Server: `sudo FORGEJO_URL=http://127.0.0.1:3300 RUNNER_TOKEN=… host/runner/setup-runner.sh` |
| NAS per NFS | lokale Platte; `GIT_STORAGE`/`MEDIA_DATA` einfach auf die große Platte zeigen lassen |
| Stats-Agent auf Proxmox | Agent läuft auch auf jedem normalen Linux (siehe [08](08-monitoring-dashboard.md)) |
| Tailscale auf pve2 | Tailscale auf dem Server installieren, gleiches Vorgehen |

## 6. Updates

```bash
cd ~/homelab && git pull
./setup.sh --env-only     # ergänzt neue Passwörter, meldet neue Einstellungen, ändert nichts Vorhandenes
cd stacks/<name> && docker compose pull --ignore-buildable && docker compose up -d --build
docker image prune -f
```

Alle Images haben eine feste Version bzw. einen Digest (Comet, MediathekArr: dort gibt es keine Versionen). Aktualisieren heißt: Version in `compose.yaml` hochsetzen, vorher Backup, Changelog lesen. Zwei Fälle brauchen mehr als das:

- **Postgres, neue Hauptversion** (18 → 19): Der Datenordner ist nicht kompatibel. Erst `pg_dumpall`, dann mit leerem Ordner neu starten und zurückspielen.
- **Nextcloud**: immer nur eine Hauptversion auf einmal. **Uptime Kuma** 1 → 2 baut die Datenbank um, der Weg zurück geht nur über das Backup.

Umstieg von einer älteren Fassung dieses Repos: Der Caddy im Cloud-Stack heißt jetzt `cloud-caddy` (vorher `caddy`, das kollidierte mit dem proxy-Stack). `docker compose up -d` in `stacks/cloud` tauscht ihn aus.

## 7. Backups

Wichtig sind `.env` und `stacks/*/*.env` (alle Passwörter), `/opt/appdata`, `/srv/data`, `/srv/git`, `stacks/dashboard/data` und `stacks/release-center/data`. Uptime Kuma liegt im Docker-Volume `core_uptime_kuma_data`. Medien lassen sich neu laden.

Datenbanken im laufenden Betrieb zu kopieren ergibt oft kaputte Kopien. Deshalb Postgres als Dump und den Rest bei gestoppten Containern:

```bash
cd ~/homelab; umask 077; Z=/pfad/zum/backup/$(date +%F); mkdir -p "$Z"
docker exec postgres pg_dumpall -U postgres | gzip > "$Z/postgres.sql.gz" && gzip -t "$Z/postgres.sql.gz"
docker ps -q > "$Z/liefen.txt"; docker stop $(cat "$Z/liefen.txt")
sudo tar czpf "$Z/appdata.tar.gz" -C / opt/appdata var/lib/docker/volumes/core_uptime_kuma_data
sudo tar czpf "$Z/repo.tar.gz" -C ~ homelab
docker start $(cat "$Z/liefen.txt")
# /srv/data und /srv/git sind groß: besser mit restic oder borg sichern
```

Das Ziel gehört auf ein anderes Gerät, und es enthält alle Passwörter.

**Zurückspielen:** Repo und Ordner mit `sudo tar xzpf … -C /` (bzw. `-C ~`) auspacken, dann `./setup.sh`. Nur die Datenbank: Apps stoppen, `gunzip -c postgres.sql.gz | docker exec -i postgres psql -U postgres` in ein **leeres** Postgres. Probier das einmal aus, bevor du es brauchst.
