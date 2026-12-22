# 8 · Monitoring, Dashboard & TV-Modus

## Das Dashboard (`stacks/dashboard`)

Eigenes Node.js-Dashboard, **ohne Abhängigkeiten** (nur Node-Bordmittel):

- **Startseite** `http://selfhost.local` – alle Dienste automatisch aus Docker erkannt (Labels > `overrides.json` > veröffentlichte Ports), mit Status aus Uptime Kuma, Container-Logs live (wie Dozzle), Start/Stop/Neustart von Containern und Proxmox-Gästen
- **TV-Modus** `/tv` – Playlist aus 3 Seiten (alle 20 s): *Ressourcen* (CPU/RAM/Disk/Netz pro Knoten, jede NIC, Speicher, SMART, NAS), *Uptime & Fehler*, *VMs & Container*. Optionen: `?interval=30`, `?page=2`, Pfeiltasten, Leertaste = Pause
- **Stromzähler** `/strom` – Watt aus iLO, IPMI, Redfish und Schaltsteckdosen, Graph, kWh pro Tag, Kosten, pro Gerät und gesamt
- **Server & Geräte** – iLO 3/4, IPMI, Redfish, Wake-on-LAN, Steckdosen, Switches, NAS: schalten, Sensoren, Protokolle, Zeitpläne → [Server und Geräte verwalten](11-management.md)
- **Anmeldung** – ohne `ADMIN_PASSWORD` ist das Dashboard nur lesbar
- **Telegram-Bot** – Ausfälle melden, `/status`, `/server` (alle Server ein/aus), Logs, Neustarts

### Dienste ins Dashboard bringen

Am einfachsten per Labels im Compose-File:

```yaml
labels:
  dashboard.name: Forgejo
  dashboard.group: Development
  dashboard.description: Git-Server
  dashboard.url: http://git.local
  # dashboard.hide: "true"   # ausblenden
```

### Agents

| Agent | Läuft auf | Port | Aufgabe |
|---|---|---|---|
| `host/agent/agent.py` | jedem Proxmox-/Linux-Host | 9101 | CPU, RAM, Disks, SMART, NICs, Gäste, Gast-Aktionen |
| `host/agent/docker-agent.py` | weiteren Docker-Hosts | 9102 | Container-Liste + Start/Stop (Allow-List) |

Installation des Stats-Agents (als root). Die Tokens stehen in `stacks/dashboard/dashboard.env`; per Editor eintragen, dann landen sie nicht in der Shell-History:

```bash
install -d -m 755 /opt/selfhost-dash-agent && install -d -m 700 /etc/selfhost-dash
install -m 755 host/agent/agent.py /opt/selfhost-dash-agent/
( umask 077; touch /etc/selfhost-dash/token /etc/selfhost-dash/action_token )
nano /etc/selfhost-dash/token          # Wert von AGENT_TOKEN
nano /etc/selfhost-dash/action_token   # Wert von ACTION_TOKEN (Datei löschen = keine Aktionen)
cp host/agent/selfhost-dash-agent.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now selfhost-dash-agent
journalctl -u selfhost-dash-agent -n 5   # zeigt Adresse und ob Aktionen an sind
```

- Auf Proxmox lauscht der Agent nur auf der IP von `vmbr0`, sonst auf allen Schnittstellen. Einschränken: `BIND=<LAN-IP>` in `/etc/default/selfhost-dash-agent`.
- **Docker-Agent** auf weiteren Docker-Hosts: genauso, mit `docker-agent.py` und `docker-agent.service` (dort `BIND` setzen). Umgebungsvariablen der Container gibt er nicht heraus.
- **Weitere Cluster-Knoten:** `deploy-peer.sh` nach `/opt/selfhost-dash-agent/` kopieren (`chmod 755`), dazu `selfhost-dash-deploy-peer.service` und `.timer`, dann `systemctl enable --now selfhost-dash-deploy-peer.timer`. Das Skript verteilt Agent, Unit und Tokens per SSH und holt die vorherige Version zurück, wenn der neue Agent nicht antwortet. Achtung: Es überschreibt die Unit auf den anderen Knoten; eigene Anpassungen gehören nach `/etc/default/selfhost-dash-agent` oder in `systemctl edit`.

**Aktualisieren:** Datei(en) neu kopieren, `systemctl daemon-reload && systemctl restart selfhost-dash-agent`. Fehlen danach Werte (Speicher, SMART), zeigt `journalctl -u selfhost-dash-agent` bzw. `errors` in der Antwort von `/stats` den Grund.

### Sicherheit der Agents

- Lesen braucht den Token, Aktionen (Gast starten/stoppen, Wake-on-LAN) zusätzlich den Action-Token. Ohne `action_token` sind Aktionen aus, mit leerer Datei startet der Agent nicht.
- Die Agents sprechen **HTTP ohne Verschlüsselung**: Wer im LAN mitlesen kann, sieht die Tokens. Deshalb per Firewall nur den Dashboard-Host zulassen, z. B. auf Proxmox unter *Datacenter → Firewall* oder mit nftables:
  `nft add rule inet filter input tcp dport 9101 ip saddr != <dashboard-ip> drop`
- Der Stats-Agent läuft als root (pvesh und smartctl brauchen das), die Unit schränkt ihn ein. Aktionen auf Gästen startet er als eigene systemd-Einheit, damit VMs die Einschränkungen nicht erben und einen Neustart des Agents überstehen.
- Herunterfahren kann Minuten dauern: Nach 30 s antwortet der Agent mit „läuft noch“ (`pending`), die Aktion geht weiter. Ein späterer Fehler steht im Journal.

## TV-Kiosk (`host/kiosk`)

Ein Monitor am Server zeigt den TV-Modus:

```bash
apt install -y xserver-xorg xinit chromium unclutter ddcutil
useradd -m kiosk
install -m 755 host/kiosk/xinitrc /home/kiosk/.xinitrc
echo 'DASHBOARD_URL=http://192.168.1.21/tv' > /etc/default/kiosk
cp host/kiosk/kiosk.service host/kiosk/kiosk-display-on.* /etc/systemd/system/
install -m 755 host/kiosk/kiosk-display /usr/local/bin/
systemctl enable --now kiosk.service kiosk-display-on.timer
```

- `kiosk-display off` / `on` schaltet den Monitor per DDC/CI (Helligkeit: `ddcutil setvcp 10 0`)
- Timer schaltet morgens um 8 Uhr ein
- Auf Proxmox-Hosts: den GPU-Treiber (z. B. `amdgpu`) aus `/etc/modprobe.d/pve-blacklist.conf` entfernen

## Uptime Kuma

`http://uptime.local` – HTTP-Checks für jeden Dienst. `host/kuma/tv-statuspage.py` hält eine interne Statusseite „tv“ synchron, aus der das Dashboard die 24-h-Uptime liest (Cron stündlich, braucht `pip install uptime-kuma-api`, Kuma 1.x; bei eingeschalteter Anmeldung `KUMA_USER`/`KUMA_PASS` setzen).
