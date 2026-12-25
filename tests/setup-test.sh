#!/usr/bin/env bash
# Prüft setup.sh und stacks/cloud/init.sh ohne Docker (docker wird nachgestellt):  tests/setup-test.sh
# Gibt es "docker compose", wird zusätzlich jede Compose-Datei geprüft (kein Dienst nötig).
set -uo pipefail
SRC=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); trap '[ -n "${KEEP:-}" ] || rm -rf "$T"' EXIT
# shellcheck disable=SC2329
FAIL=0; ok() { if "${@:2}"; then echo "ok   $1"; else echo "FAIL $1"; FAIL=1; fi; }
# shellcheck disable=SC2329  # laufen über ok()
not() { ! "$@"; }
# shellcheck disable=SC2329
has() { grep -q -- "$1" "$2"; }
mkdir -p "$T/repo" "$T/bin"
(cd "$SRC" && tar cf - --exclude=node_modules --exclude=.git --exclude='*/data' --exclude='.env' --exclude='*.env' .) | tar xf - -C "$T/repo"
cd "$T/repo" || exit 1
# alle Speicherorte nach $T umlenken
sed -i "s#=/opt/appdata#=$T/appdata#; s#=/srv/#=$T/srv/#" .env.example
REAL_DOCKER=$(command -v docker || true)
cat >"$T/bin/docker" <<X
#!/bin/bash
echo "\$*" >>"$T/calls"
case "\$*" in
  *"occ status"*) echo '{"installed":true}' ;;
  *"mkdir -p /var/www/html/data/"*) d=\${@: -1}; mkdir -p "$T/srv/data/nextcloud/\${d#/var/www/html/data/}" ;;
  *to_regclass*) [ -f "$T/schema" ] && echo t || echo f ;;
  *initdb.sh*) echo "CREATE TABLE guacamole_user (" ;;
  *"psql -q -1"*) cat >"$T/schema" ;;
  "compose up -d --build") [ ! -f "$T/fail-\${PWD##*/}" ] ;;
esac
X
cat >"$T/bin/sudo" <<'X'
#!/bin/bash
[ "$1" = install ] || exec "$@"
a=(); while [ $# -gt 0 ]; do case $1 in -o | -g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; exec "${a[@]}"
X
chmod +x "$T/bin/"*; export PATH="$T/bin:$PATH"

# --- Abbruch mitten in den Fragen darf keine halbe .env hinterlassen
printf '192.0.2.5\n' | ./setup.sh --env-only >/dev/null 2>&1
ok "Abbruch bei den Fragen: keine .env" not test -e .env
printf 'quatsch\n192.0.2.5\n\nanna\n' | ./setup.sh --env-only >"$T/out" 2>&1
ok "env-only läuft ohne Docker" test ! -e "$T/calls" -a -f .env
ok "keine Platzhalter übrig" not grep -rEl '^[^#]*__(RANDOM|HEX64|HOST_IP)__' .env stacks --include='*.env'
ok "Eingaben übernommen" has '^HOST_IP=192.0.2.5$' .env
ok "Admin übernommen" has '^ADMIN_USER=anna$' .env
ok "Rechte 600" test "$(stat -c %a .env stacks/release-center/release-center.env | sort -u)" = 600
ok "Passwörter verschieden" test "$(sed -n 's/.*\(PASS\|PASSWORD\)=//p' .env | sort | uniq -d | wc -l)" = 0

# --- zweiter Lauf ändert nichts; eigene .env in einem Stack bleibt
sum() { cat .env stacks/*/*.env | sha256sum; }
rm stacks/cloud/.env; echo "EIGENE=1" >stacks/cloud/.env
A=$(sum); ./setup.sh --env-only </dev/null >"$T/out" 2>&1
ok "zweiter Lauf ändert keine Datei" test "$A" = "$(sum)"
ok "eigene stacks/cloud/.env bleibt" has EIGENE stacks/cloud/.env
ln -sfn ../../.env stacks/cloud/.env
# --- Update: neues Passwort wird ergänzt, anderes nur gemeldet
sed -i '/^COUCHDB_PASSWORD=/d; /^CLOUD_HTTP_PORT=/d' .env; OLD=$(grep '^REDIS_PASSWORD=' .env)
./setup.sh --env-only </dev/null >"$T/out" 2>&1
ok "fehlendes Passwort ergänzt" grep -Eq '^COUCHDB_PASSWORD=[A-Za-z0-9]{24}$' .env
ok "Port nur gemeldet" test "$(grep -c '^CLOUD_HTTP_PORT' .env)" = 0 -a -n "$(grep CLOUD_HTTP_PORT "$T/out")"
ok "bestehende Werte gleich" has "^$OLD\$" .env
echo 'CLOUD_HTTP_PORT=8081' >>.env

# --- voller Lauf: ungültige Auswahl, dann alle; Besitzer vorhandener Ordner bleibt
mkdir -p "$T/appdata/postgres"; touch "$T/appdata/postgres/PG_VERSION"; [ "$(id -u)" != 0 ] || chown -R 70:70 "$T/appdata/postgres"
B4=$(stat -c %u "$T/appdata/postgres/PG_VERSION"); touch "$T/fail-dev"
printf '99\n0\n\n' | ./setup.sh >"$T/out" 2>&1; RC=$?
ok "Besitzer der Datenbank unverändert" test "$(stat -c %u "$T/appdata/postgres/PG_VERSION")" = "$B4"
ok "fehlgeschlagener Stack wird gemeldet" test $RC = 1 -a -n "$(grep 'Nicht gestartet.*dev' "$T/out")"
ok "die übrigen Stacks starten trotzdem" test "$(grep -c '^compose up -d --build$' "$T/calls")" = 10
ok "Paperless-Inbox erst nach Nextcloud" test -d "$T/srv/data/nextcloud/anna/files/Paperless-Inbox"
ok "Guacamole-Tabellen eingespielt" has 'CREATE TABLE guacamole_user' "$T/schema"
rm "$T/fail-dev"; : >"$T/calls"
printf '7 1\n' | ./setup.sh >"$T/out" 2>&1; ok "zweiter voller Lauf" test $? = 0
ok "nichts doppelt eingerichtet" not grep -Eq 'initdb|mkdir' "$T/calls"

# --- Compose-Dateien
if [ -n "$REAL_DOCKER" ] && "$REAL_DOCKER" compose version >/dev/null 2>&1; then
  for d in stacks/*/; do ok "compose config $d" bash -c 'cd "$1" && "$2" compose config -q' _ "$d" "$REAL_DOCKER"; done
  sed -i '/^REDIS_PASSWORD=/d' .env
  ok "fehlendes Passwort stoppt den Cloud-Stack" not bash -c 'cd stacks/cloud && "$1" compose config -q 2>/dev/null' _ "$REAL_DOCKER"
fi
# feste Namen und Host-Ports dürfen sich nicht überschneiden (alles muss auf einen Server passen)
ok "container_name eindeutig" test -z "$(grep -rhoE 'container_name: *[a-z0-9-]+' stacks/*/compose.yaml | sort | uniq -d)"
exit $FAIL
