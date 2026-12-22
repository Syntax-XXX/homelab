#!/bin/sh
# Läuft einmal beim ersten Anlegen der Datenbank: ein Postgres für alle Apps, je App ein Benutzer + eine DB.
# psql liest die Passwörter aus der Umgebung (nicht aus Argumenten, die stünden in der Prozessliste) und quotet sie (:'pw').
set -e
for app in nextcloud paperless guacamole; do
  pw_var=$(echo "${app}_DB_PASS" | tr '[:lower:]' '[:upper:]')
  pw=$(printenv "$pw_var" || true)
  [ -n "$pw" ] || { echo "$pw_var ist leer" >&2; exit 1; }
  APP_PW=$pw psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -v app="$app" <<'SQL'
\getenv pw APP_PW
CREATE USER :"app" WITH PASSWORD :'pw';
CREATE DATABASE :"app" OWNER :"app";
SQL
done
