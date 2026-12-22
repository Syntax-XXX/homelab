#!/usr/bin/env bash
# Richtet die *arr-Apps nach dem ersten Start automatisch ein:
#   - Sonarr:  Root-Ordner /data/library/tv      + qBittorrent (Kategorie tv-sonarr)
#   - Radarr:  Root-Ordner /data/library/movies  + qBittorrent (Kategorie radarr)
#   - Prowlarr: Sonarr + Radarr als "Apps" -> Indexer werden automatisch synchronisiert
# Voraussetzung: Stacks media-management + downloaders laufen, qBittorrent-Login ist gesetzt.
#   QBIT_USER=admin QBIT_PASS=... ./presets/arr-bootstrap.sh
# Das qBittorrent-Startpasswort steht im Log: docker logs qbittorrent | grep -i password
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo ".env fehlt – zuerst ./setup.sh ausführen" >&2; exit 1; }
set -a
# shellcheck source=/dev/null
. ./.env
set +a
if [ "$(id -u)" = 0 ]; then SUDO=(); else SUDO=(sudo); fi
: "${QBIT_USER:?QBIT_USER setzen}" "${QBIT_PASS:?QBIT_PASS setzen}"
H=${HOST_IP:-127.0.0.1}

key() { "${SUDO[@]}" sed -n 's:.*<ApiKey>\(.*\)</ApiKey>.*:\1:p' "$APPDATA/$1/config.xml" 2>/dev/null || true; }
api() { # api <port> <apikey> <method> <path> [json] – Key und Body nicht in der Prozessliste
  local cfg; cfg=$(printf 'header = "X-Api-Key: %s"\nmax-time = 60' "$2")
  if [ -n "${5:-}" ]; then
    printf '%s' "$5" | curl -fsS -X "$3" "http://$H:$1/api/$4" -K <(echo "$cfg") -H 'Content-Type: application/json' --data-binary @-
  else
    curl -fsS -X "$3" "http://$H:$1/api/$4" -K <(echo "$cfg")
  fi
}
has() { python3 -c "import json,sys; d=json.load(sys.stdin); sys.exit(0 if any($1 for x in d) else 1)"; }

SONARR=$(key sonarr); RADARR=$(key radarr); PROWLARR=$(key prowlarr)
[ -n "$SONARR" ] && [ -n "$RADARR" ] && [ -n "$PROWLARR" ] || { echo "API-Keys nicht gefunden – laufen die Apps schon einmal?"; exit 1; }


ensure() { # ensure <Text> <port> <key> <Pfad> <Bedingung> <JSON> – legt den Eintrag nur an, wenn er fehlt
  local list
  list=$(api "$2" "$3" GET "$4") || { echo "  $1: App antwortet nicht (Port $2)" >&2; exit 1; }
  if ! has "$5" <<<"$list"; then
    api "$2" "$3" POST "$4" "$6" >/dev/null || { echo "  $1: anlegen fehlgeschlagen – bei qBittorrent meist falscher Login, sonst: docker logs" >&2; exit 1; }
  fi
  echo "  $1 ok"
}
# JSON baut Python, damit Anführungszeichen o. ä. im Passwort nichts kaputt machen; Werte kommen aus der Umgebung
qbit() { # <Kategorie-Feld> <Kategorie>
  FIELD=$1 CAT=$2 QBIT_USER=$QBIT_USER QBIT_PASS=$QBIT_PASS python3 -c '
import json, os
e = os.environ
f = {"host": "qbittorrent", "port": 8080, "useSsl": False, "username": e["QBIT_USER"], "password": e["QBIT_PASS"], e["FIELD"]: e["CAT"]}
print(json.dumps({"enable": True, "protocol": "torrent", "priority": 1, "name": "qBittorrent", "implementation": "QBittorrent",
                  "configContract": "QBittorrentSettings", "fields": [{"name": k, "value": v} for k, v in f.items()]}))'
}
app() { # <Name> <Port> <API-Key>
  NAME=$1 PORT=$2 KEY=$3 python3 -c '
import json, os
n = os.environ["NAME"]
f = {"prowlarrUrl": "http://prowlarr:9696", "baseUrl": f"http://{n.lower()}:" + os.environ["PORT"], "apiKey": os.environ["KEY"]}
print(json.dumps({"name": n, "syncLevel": "fullSync", "implementation": n, "configContract": n + "Settings",
                  "fields": [{"name": k, "value": v} for k, v in f.items()]}))'
}

QB='x["implementation"]=="QBittorrent"'
echo "== Sonarr"
ensure Root-Ordner 8989 "$SONARR" v3/rootfolder 'x["path"].rstrip("/")=="/data/library/tv"' '{"path":"/data/library/tv"}'
ensure qBittorrent 8989 "$SONARR" v3/downloadclient "$QB" "$(qbit tvCategory tv-sonarr)"
echo "== Radarr"
ensure Root-Ordner 7878 "$RADARR" v3/rootfolder 'x["path"].rstrip("/")=="/data/library/movies"' '{"path":"/data/library/movies"}'
ensure qBittorrent 7878 "$RADARR" v3/downloadclient "$QB" "$(qbit movieCategory radarr)"
echo "== Prowlarr -> Apps"
ensure Sonarr 9696 "$PROWLARR" v1/applications 'x["implementation"]=="Sonarr"' "$(app Sonarr 8989 "$SONARR")"
ensure Radarr 9696 "$PROWLARR" v1/applications 'x["implementation"]=="Radarr"' "$(app Radarr 7878 "$RADARR")"

echo "Fertig. Jetzt noch in Prowlarr Indexer hinzufügen (Indexers -> Add) – sie landen automatisch in Sonarr/Radarr."
echo "Seerr: http://$H:5055 -> mit Jellyfin anmelden -> Sonarr/Radarr mit den API-Keys oben verbinden."
