# 6 · Cloud-Dienste

Stack `cloud`: ein Postgres + Redis für alle, dazu Nextcloud, Paperless-ngx, CouchDB (Obsidian LiveSync), Guacamole und ein eigener Caddy.

```bash
cd stacks/cloud && ./init.sh && docker compose up -d    # setup.sh macht beides
```

`init.sh` erledigt, was die Images nicht selbst tun: Besitzer des Nextcloud-Ordners, Paperless-Inbox (erst nach der Nextcloud-Installation), Guacamole-Tabellen und die CouchDB-Einstellungen für LiveSync. Es ist mehrfach ausführbar.

Die Datenbanken legt `postgres-init/10-create-dbs.sh` beim **ersten** Start automatisch an (ein User + eine DB pro App, Passwörter aus `.env`).

## Nextcloud – `http://nextcloud.local`
- Admin: `ADMIN_USER` / `NEXTCLOUD_ADMIN_PASSWORD` aus `.env`
- Große Uploads (10 GB) sind in Caddy + PHP freigeschaltet
- Nach dem Start einmal: `docker exec -u www-data nextcloud php occ maintenance:repair --include-expensive`
- Hintergrundjobs per Cron: `*/5 * * * * docker exec -u www-data nextcloud php -f /var/www/html/cron.php`

## Paperless-ngx – `http://paperless.local`
- OCR auf Deutsch + Englisch
- **Trick:** Der Consume-Ordner ist der Nextcloud-Ordner `Paperless-Inbox`. Handy-Scan → in Nextcloud ablegen → Paperless liest es automatisch ein. Unterordner werden zu Tags.
- Läuft mit 1 Worker – reicht für ein Homelab und spart RAM

## Obsidian LiveSync – `http://obsidian.local`
1. CouchDB-Admin: `obsidian` / `COUCHDB_PASSWORD`
2. `init.sh` legt bei einer neuen Installation `couchdb/obsidian.ini` nach `${APPDATA}/couchdb/etc` (Anmeldung Pflicht, CORS für Obsidian, große Dokumente, System-Datenbanken). Bestehende Installationen bleiben unverändert.
3. In Obsidian: Community-Plugin „Self-hosted LiveSync“ → URI `http://obsidian.local`, User/Passwort von oben, Datenbank z. B. `vault`
4. Unterwegs über Tailscale: URI `http://<cloud-ip>` mit Host-Header geht nicht in der App → dort die IP der Cloud-VM in Caddy zusätzlich eintragen

## Guacamole – `http://guacamole.local`
- Remote-Desktop/SSH im Browser, **TOTP (2FA) erzwungen**
- Erster Login: `guacadmin` / `guacadmin`. Bis das geändert ist, kann sich jeder im LAN anmelden und sogar das TOTP einrichten: **direkt nach dem Start** eigenen Admin anlegen und `guacadmin` löschen
- `host/agent/guac-sync.py` legt automatisch SSH-Verbindungen für alle Proxmox-Knoten, VMs und LXCs an (Timer alle 5 min auf einem Proxmox-Knoten). Einrichten: `STATIC` im Skript anpassen, nach `/opt/selfhost-dash-agent/` kopieren, `GUAC_SSH=user@<cloud-vm>` und `GUAC_ADMIN=<guacamole-admin>` in `/etc/default/guac-sync` schreiben, SSH-Schlüssel `/root/.ssh/guacamole_rsa` anlegen, dann `host/agent/guac-sync.{service,timer}` nach `/etc/systemd/system/` und `systemctl enable --now guac-sync.timer`

## Speicher

| Pfad | Inhalt |
|---|---|
| `${APPDATA}/postgres` | Datenbanken |
| `${APPDATA}/nextcloud` | Nextcloud-Programm + Config |
| `${CLOUD_DATA}/nextcloud` | Nutzerdateien (bei mir eine zweite VM-Platte auf der NAS) |
| `${CLOUD_DATA}/paperless` | Dokumente + Export |
| `${APPDATA}/couchdb` | Obsidian-Datenbank + Einstellungen |

Backup und Updates: [Schnellstart, Abschnitt 6 und 7](02-schnellstart-debian.md#6-updates).
