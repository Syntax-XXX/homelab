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
2. Container neu bauen: `docker compose up -d --build`
3. Im Dashboard anmelden → **Geräte** → Gerät anlegen → **Testen** → Speichern

Die Geräte stehen danach in `data/devices.json`, **mit Passwörtern im Klartext** (Dateirechte 0600). Sichere den Ordner entsprechend. In der Oberfläche werden gespeicherte Passwörter nie wieder angezeigt. Wer die Adresse eines Geräts ändert, muss sein Passwort neu eingeben.

### HP iLO 3 / iLO 4

- Als Adresse die **IP des iLO** eintragen, nicht die des Servers. Am besten im Router fest vergeben, sonst wechselt sie per DHCP.
- Lege im iLO einen eigenen Benutzer an. Nötig sind *Login*, *Virtual Power and Reset* und für ISO-Dateien *Virtual Media*; der iLO-Neustart braucht *Configure iLO Settings*.
- Das Passwort darf kein `"` enthalten.
- Virtuelle CD und Watt-Werte brauchen je nach Modell eine *iLO-Advanced*-Lizenz.
- iLO 3 spricht nur TLS 1.0. Moderne Browser lehnen das ab, das Dashboard kann es trotzdem.

### IPMI

„IPMI over LAN“ muss im BMC eingeschaltet sein. Der bisherige Weg über `BMC_HOST` in `dashboard.env` geht weiter.

### Wake-on-LAN

Ein Container kann kein Magic Packet ins LAN senden. Deshalb schickt es der Stats-Agent eines eingeschalteten Knotens. Dafür `host/agent/agent.py` auf den Knoten **aktualisieren** und `selfhost-dash-agent` neu starten.

## Schutz vor Fehlbedienung

- Aktionen gehen nur nach Anmeldung. Server ausschalten, Reset und Löschen brauchen zusätzlich den eingetippten Namen.
- Vor jeder Schaltaktion wird der echte Zustand gelesen. Ein „Herunterfahren“ auf einem ausgeschalteten Server wird abgelehnt, denn der Tastendruck würde ihn einschalten.
- Das Zertifikat eines Geräts wird beim ersten Kontakt gemerkt. Ändert es sich, sendet das Dashboard kein Passwort mehr, bis du das neue Zertifikat unter **Geräte** bestätigst.
- Nach einem abgelehnten Passwort wartet das Dashboard 15 Minuten, damit der Controller das Konto nicht sperrt.
- Zeitpläne können nur einschalten und sauber herunterfahren, nie hart ausschalten.
- Jede Aktion steht im Protokoll (`data/audit.jsonl`), auch die aus Telegram und Zeitplänen.

`PROTECT_GUESTS` und `PROTECT_CONTAINERS` gelten weiterhin.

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

Die Tests simulieren ein iLO 3 (TLS 1.0, zerstückelte XML-Antworten), Redfish, Shelly, Tasmota, RackPanel und Docker. Sie brauchen `openssl` und kein echtes Gerät.
