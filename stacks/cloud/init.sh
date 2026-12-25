#!/usr/bin/env bash
# Vorbereitung des Cloud-Stacks. setup.sh ruft das Skript auf; ohne setup.sh einmal vor "docker compose up -d" ausführen.
# Mehrfach ausführbar: erledigt nur, was fehlt.
#   - Nextcloud-Datenordner mit dem richtigen Besitzer
#   - Paperless-Inbox in Nextcloud. Erst NACH der Nextcloud-Installation, denn gibt es den Benutzerordner schon
#     vorher, bricht die Installation ab ("Benutzername wird bereits verwendet").
#   - Tabellen für Guacamole (das Image legt sie nicht selbst an)
#   - Einstellungen für Obsidian LiveSync in CouchDB
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo "stacks/cloud/.env fehlt – zuerst ./setup.sh --env-only ausführen" >&2; exit 1; }
set -a
# shellcheck source=/dev/null
. ./.env
set +a
APPDATA=${APPDATA:-/opt/appdata}; CLOUD_DATA=${CLOUD_DATA:-/srv/data}; ADMIN_USER=${ADMIN_USER:-admin}
if [ "$(id -u)" = 0 ]; then SUDO=(); else SUDO=(sudo); fi
read -ra DOCKER <<<"${DOCKER_CMD:-docker}"
dc() { "${DOCKER[@]}" compose "$@"; }
WAIT=${WAIT_SECONDS:-600}
wait_for() { # wait_for <Text> <Befehl…>
  local what=$1 end=$((SECONDS + WAIT)); shift
  until "$@" >/dev/null 2>&1; do
    [ $SECONDS -lt $end ] || { echo "$what: nach $WAIT s nicht bereit – siehe: docker compose logs" >&2; return 1; }
    sleep 3
  done
}

"${SUDO[@]}" test -d "$CLOUD_DATA/nextcloud" || "${SUDO[@]}" install -d -o 33 -g 33 -m 750 "$CLOUD_DATA/nextcloud"

if ! "${SUDO[@]}" test -d "$APPDATA/couchdb/etc"; then
  "${SUDO[@]}" install -d -m 755 "$APPDATA/couchdb/etc"
  "${SUDO[@]}" install -m 644 couchdb/obsidian.ini "$APPDATA/couchdb/etc/obsidian.ini"
fi

dc up -d postgres
wait_for Postgres dc exec -T postgres pg_isready -h 127.0.0.1 -U postgres -d guacamole

INBOX="$CLOUD_DATA/nextcloud/$ADMIN_USER/files/Paperless-Inbox"
if ! "${SUDO[@]}" test -d "$INBOX"; then
  echo "  Nextcloud wird installiert (dauert beim ersten Mal einige Minuten) …"
  dc up -d redis nextcloud
  installed() { [[ $(dc exec -T -u www-data nextcloud php occ status --output=json) == *'"installed":true'* ]]; }
  wait_for Nextcloud installed
  dc exec -T -u www-data nextcloud mkdir -p "/var/www/html/data/$ADMIN_USER/files/Paperless-Inbox"
  dc exec -T -u www-data nextcloud php occ files:scan --path="/$ADMIN_USER/files" >/dev/null || echo "  Hinweis: Ordner Paperless-Inbox erscheint erst nach 'occ files:scan $ADMIN_USER' in Nextcloud" >&2
  echo "  Paperless-Inbox angelegt"
fi

has_schema() { [ "$(dc exec -T postgres psql -U postgres -d guacamole -Atc "SELECT to_regclass('public.guacamole_user') IS NOT NULL")" = t ]; }
if ! has_schema; then
  # erst vollständig holen, dann in einer Transaktion einspielen
  SQL=$(dc run --rm -T --no-deps guacamole /opt/guacamole/bin/initdb.sh --postgresql)
  [[ $SQL == *"CREATE TABLE guacamole_user "* ]] || { echo "Guacamole-Tabellen konnten nicht gelesen werden" >&2; exit 1; }
  dc exec -T postgres psql -q -1 -v ON_ERROR_STOP=1 -U guacamole -d guacamole <<<"$SQL" >/dev/null
  echo "  Guacamole-Tabellen angelegt – erster Login guacadmin/guacadmin, bitte sofort ändern (docs/06-cloud.md)"
fi
