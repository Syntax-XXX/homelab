# 11 · Server und Geräte verwalten

Das Dashboard schaltet und überwacht beliebig viele Geräte. Jeder Hardware-Typ ist ein **Treiber**, also eine einzelne Datei in `stacks/dashboard/drivers/`.

| Treiber | Hardware | Kann |
|---|---|---|
| `ilo-ribcl` | HP ProLiant mit **iLO 3 oder iLO 4** (G6, G7, Gen8, Gen9) | Ein/Aus/Reset, Sensoren, Watt, UID-Licht, einmaliger Boot, virtuelle CD, Protokolle, iLO-Neustart |
| `ipmi` | Fujitsu iRMC, Supermicro, ältere iDRAC, IBM/Lenovo IMM, jeder BMC mit IPMI 2.0 | Ein/Aus/Reset, Sensoren, Watt, UID-Licht, einmaliger Boot, Protokoll, BMC-Neustart |
| `redfish` | iLO 5 und neuer, iDRAC 7+, Supermicro, Lenovo XCC, OpenBMC | je nach BMC wie oben |
| `wol` | PCs und Server ohne Management-Controller | Einschalten per Wake-on-LAN, Erreichbarkeit |
| `shelly`, `tasmota` | Schaltsteckdosen | Ein/Aus, Watt |
| `snmp` | Switches, Router, Access Points, USV, Drucker | Ports, Durchsatz, Laufzeit (nur lesen) |
| `synology`, `rackpanel` | NAS mit DSM 6/7 oder RackPanel | Platten, Volumes, RAID, Temperatur |
| `reach` | alles andere mit einem offenen TCP-Port | nur „antwortet / antwortet nicht“ |

## Einrichten

1. In `dashboard.env` ein `ADMIN_PASSWORD` setzen (`setup.sh` erzeugt eins). Ohne Passwort ist das Dashboard nur lesbar.
2. Der Container läuft als Benutzer 1000 und muss nach `data/` schreiben dürfen: `sudo mkdir -p data && sudo chown -R 1000 data`. Fehlt das, meldet das Dashboard „Nichts wird gespeichert“
3. Container neu bauen: `docker compose build --pull && docker compose up -d` (`--pull` holt Sicherheitsupdates von Node und Alpine)
4. Im Dashboard anmelden → **Geräte** → Gerät anlegen → **Testen** → Speichern

Die Geräte stehen danach in `data/devices.json`, **mit Passwörtern im Klartext** (Dateirechte 0600). Sichere den Ordner entsprechend. In der Oberfläche werden gespeicherte Passwörter nie wieder angezeigt. Wer die Adresse eines Geräts ändert, muss sein Passwort neu eingeben.

### HP iLO 3 / iLO 4

- Als Adresse die **IP des iLO** eintragen, nicht die des Servers. Am besten im Router fest vergeben, sonst wechselt sie per DHCP.
- Lege im iLO einen eigenen Benutzer an. Nötig sind *Login*, *Virtual Power and Reset* und für ISO-Dateien *Virtual Media*; der iLO-Neustart braucht *Configure iLO Settings*.
- Das Passwort darf kein `"` enthalten.
- Spiele vorher die letzte iLO-Firmware ein. Sehr alte Stände bieten nur Verschlüsselungen an, die auch das Dashboard ablehnt.
- Virtuelle CD und Watt-Werte brauchen je nach Modell eine *iLO-Advanced*-Lizenz.
- iLO 3 spricht nur TLS 1.0. Moderne Browser lehnen das ab, das Dashboard kann es trotzdem.

### IPMI

„IPMI over LAN“ muss im BMC eingeschaltet sein. Der bisherige Weg über `BMC_HOST` in `dashboard.env` geht weiter.

- Lege im BMC einen eigenen Benutzer für das Dashboard an. Zum Schalten braucht er mindestens das Recht *Operator*; wähle dann beim Gerät unter *Rechte* auch „Operator“.
- IPMI erlaubt höchstens 16 Zeichen für den Benutzer und 20 für das Passwort. Längere lehnt das Dashboard beim Speichern ab.
- Der Zustand der Netzteile wird alle 5 Minuten gelesen, die übrigen Sensoren häufiger.

### Redfish

Meldet ein Controller mehrere Systeme (Blade- oder Mehrknoten-Gehäuse), trage die *System-ID* ein. Das Dashboard rät hier nicht, welcher Server gemeint ist, sondern zeigt die gefundenen IDs in der Fehlermeldung.

### Schaltsteckdosen

Als Adresse nur IP oder Namen eintragen, ohne `http://`. Antwortet eine Tasmota-Steckdose, ohne geschaltet zu haben, erscheint ein Fehler. Shelly und Tasmota sprechen unverschlüsseltes HTTP; bei Tasmota steht das Passwort sogar in der Adresse der Anfrage. Beides gehört nur ins eigene LAN.

### SNMP

- v1 und v2c übertragen die Community im Klartext. Nimm v3 mit Passwort **und** Schlüssel, wenn das Gerät es kann. Beide brauchen mindestens 8 Zeichen.
- Lesezugriff genügt, das Dashboard schreibt nie.
- „Keine SNMP-Antwort“ kann auch eine falsche Community oder ein falscher v3-Schlüssel sein: Geräte antworten darauf gar nicht.

### Synology

- Lege einen eigenen Benutzer in der Gruppe *administrators* an, **ohne** zweiten Faktor. Ein Konto mit 2FA kann das Dashboard nicht benutzen.
- Ist die automatische Blockierung an, trage die IP des Dashboards unter *Systemsteuerung → Sicherheit* in die Liste der erlaubten Adressen ein.
- Eine laufende Abfrage kann verhindern, dass die Platten in den Ruhezustand gehen.

### Wake-on-LAN

Ein Container kann kein Magic Packet ins LAN senden. Deshalb schickt es der Stats-Agent eines eingeschalteten Knotens. Dafür `host/agent/agent.py` auf den Knoten **aktualisieren** und `selfhost-dash-agent` neu starten.

Das Paket geht nur ins eigene LAN-Segment. Ob es ankam, meldet kein Gerät zurück: „gesendet“ heißt nicht „eingeschaltet“. Trage deshalb zusätzlich die IP des Rechners ein, dann zeigt das Dashboard, ob er antwortet.

## Schutz vor Fehlbedienung

- Aktionen gehen nur nach Anmeldung. Server ausschalten, Reset und Löschen brauchen zusätzlich den eingetippten Namen.
- Vor jeder Schaltaktion wird der echte Zustand gelesen. Ein „Herunterfahren“ auf einem ausgeschalteten Server wird abgelehnt, denn der Tastendruck würde ihn einschalten.
- Das Zertifikat eines Geräts wird beim ersten Kontakt gemerkt. Ändert es sich, sendet das Dashboard kein Passwort mehr, bis du das neue Zertifikat unter **Geräte** bestätigst.
- Nach einem abgelehnten Passwort wartet das Dashboard 15 Minuten, damit der Controller das Konto nicht sperrt.
- Zeitpläne können nur einschalten und sauber herunterfahren, nie hart ausschalten.
- Ist der Controller beim Zeitplan kurz nicht erreichbar, versucht es das Dashboard nach einer und nach zwei Minuten noch einmal, aber nur solange der Befehl nicht gesendet wurde. War das Dashboard zur geplanten Zeit aus, fällt der Lauf aus.
- Bei der Umstellung auf Sommerzeit laufen Zeitpläne zwischen 02:00 und 02:59 einmal um 03:00.
- Jede Aktion steht im Protokoll (`data/audit.jsonl`), auch die aus Telegram und Zeitplänen.

`PROTECT_GUESTS` und `PROTECT_CONTAINERS` gelten weiterhin.

## Zugriff und Netz

- Nach fünf falschen Passwörtern ist die Adresse erst 30 Sekunden, dann bis zu 15 Minuten gesperrt. Hinter einem Reverse-Proxy braucht das Dashboard dafür `TRUSTED_PROXIES`, sonst sperrt ein Gerät alle anderen mit aus.
- Mit `PUBLIC_READ=1` sieht jeder im LAN Status, Container, Gäste und die letzten Warnungen aus den Logs. `PUBLIC_READ=0` verlangt auch dafür eine Anmeldung.
- Unter einem fremden Hostnamen zeigt das Dashboard ohne Anmeldung nichts (Schutz vor DNS-Rebinding). Eigene Domains kommen in `ALLOWED_HOSTS`.
- Der Container hat keine Sonderrechte und ein schreibgeschütztes Dateisystem. Über den Docker-Socket kann er trotzdem alles, was Docker kann. Port 3000 deshalb nicht ins Internet freigeben, sondern per VPN oder SSO-Proxy mit HTTPS erreichbar machen.

## Daten, Sicherung, Update

| Datei in `data/` | Inhalt |
|---|---|
| `devices.json`, `pins.json` | Geräte mit Passwörtern, gemerkte Zertifikate |
| `schedules.json`, `audit.jsonl` | Zeitpläne, Protokoll (die letzten 5000 Einträge) |
| `power-<Gerät>.json`, `power.totals.json` | Stromverlauf (alle 10 Minuten geschrieben), Zählerstände (jede Minute) |
| `nodes.json` | letzter Stand der Proxmox-Knoten, entbehrlich |

- Sichern: `docker compose stop && sudo tar czf dashboard-data.tar.gz data && docker compose start`. Das Archiv enthält Passwörter.
- Zurückspielen: Container stoppen, Ordner entpacken, `sudo chown -R 1000 data`, starten.
- Update von der alten Version: `data/power.json` wird beim ersten Start nach `power-<BMC_NODE>.json` übernommen und bleibt liegen. Ohne `ADMIN_PASSWORD` in `dashboard.env` lässt sich danach nichts mehr schalten.
- Eine beschädigte JSON-Datei benennt das Dashboard in `….kaputt-<Zeit>` um und fängt mit einer leeren an.

## Anmeldung über SSO

Statt des Passworts kann ein Proxy die Anmeldung übernehmen:

```bash
PROXY_SECRET=<langer Zufallswert>
ADMIN_USERS=anna,ben
# AUTH_HEADER=x-forwarded-preferred-username
```

Der Proxy muss beide Header bei **jeder** Anfrage selbst setzen, damit niemand sie fälschen kann. Für Caddy hinter einer Anmeldung, die den Benutzernamen liefert:

```
reverse_proxy 192.168.1.21:3000 {
    header_up X-Dash-Secret {env.DASH_SECRET}
    header_up X-Forwarded-Preferred-Username {http.auth.user.id}
}
```

## Eigener Treiber

Datei nach `drivers-custom/` legen, den Mount in `compose.yaml` einkommentieren, Container neu starten:

```js
// die Hilfsfunktionen liegen im Container unter /app/lib
const { DeviceError, request } = require('/app/lib/net');
module.exports = {
  id: 'meine-usv', name: 'Meine USV', kind: 'other',        // server | plug | nas | network | other
  desc: 'USV mit HTTP-Schnittstelle',
  fields: [                                                  // daraus entsteht das Formular
    { key: 'host', label: 'Adresse', type: 'text', required: true, address: true },
    { key: 'password', label: 'Passwort', type: 'password' },
  ],
  create(cfg, ctx) {
    return {
      interval: 30,                                          // Sekunden zwischen zwei Abfragen
      async poll() {
        const r = await request(`http://${cfg.host}/status`);
        if (r.status === 401) throw new DeviceError('Anmeldung fehlgeschlagen', 'auth');
        const j = JSON.parse(r.body);
        return { model: j.model, power: j.on ? 'on' : 'off', watts: j.watts, caps: ['power', 'watts'], powerOps: ['on', 'off'] };
      },
      async power(op) { await request(`http://${cfg.host}/power?on=${op === 'on'}`, { method: 'POST' }); },
    };
  },
};
```

- `caps` sagt der Oberfläche, was das Gerät kann: `power`, `watts`, `uid`, `boot`, `media`, `logs`, `reset`.
- Felder mit `address: true` binden das gespeicherte Passwort an diese Adresse.
- Ein Treiber läuft mit allen Rechten des Dashboards. Nimm nur Dateien, die du gelesen hast.

## Tests

```bash
cd stacks/dashboard && node --test
```

Die Tests simulieren ein iLO 3 (TLS 1.0, zerstückelte XML-Antworten), IPMI, Redfish, Shelly, Tasmota, SNMP, Synology, RackPanel und Docker. Sie brauchen `openssl` und kein echtes Gerät. Die Treiber-Tests allein: `node --test test/driver-*.test.js`.

Sie ersetzen keinen Versuch am echten Gerät. Prüfe nach dem Einrichten einmal: Werte plausibel? Zeigt das Dashboard „aus“, wenn der Server aus ist? Teste das Schalten zuerst an einem Server, der ausfallen darf.
