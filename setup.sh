#!/usr/bin/env bash
# Homelab-Setup für einen einzelnen Debian/Ubuntu-Server (mit oder ohne Proxmox).
#   ./setup.sh            -> interaktiv: Docker prüfen, .env erzeugen, Stacks auswählen und starten
#   ./setup.sh --env-only -> nur .env-Dateien anlegen (Passwörter zufällig), kein Docker, kein sudo
# Mehrfach ausführbar: vorhandene .env-Dateien, Passwörter, Ordner und deren Rechte bleiben unverändert.
set -euo pipefail
cd "$(dirname "$0")"
B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'
say() { echo "${B}==>${N} $*"; }
warn() { echo "${Y}Hinweis:${N} $*" >&2; }
die() { echo "${R}Abbruch:${N} $*" >&2; exit 1; }
ask() { # ask <Variable> <Frage> <Standard> <Regex>
  local a
  while :; do
    read -rp "$2 [$3]: " a || die "keine Eingabe"
    a=${a:-$3}
    [[ $a =~ $4 ]] && { printf -v "$1" '%s' "$a"; return; }
    echo "  Ungültige Eingabe."
  done
}

if [ "$(id -u)" = 0 ]; then SUDO=(); else SUDO=(sudo); fi
need_sudo() { [ ${#SUDO[@]} = 0 ] || command -v sudo >/dev/null || die "sudo fehlt. Als root: apt install sudo && usermod -aG sudo $(id -un) – dann neu anmelden."; }

install_docker() ( # offizielles Docker-APT-Repo (GPG-signiert) statt "curl | sh"; Subshell, weil os-release viele Variablen setzt
  # shellcheck source=/dev/null
  . /etc/os-release
  distro=debian; [[ "$ID ${ID_LIKE:-}" != *ubuntu* ]] || distro=ubuntu
  "${SUDO[@]}" apt-get update -qq
  "${SUDO[@]}" apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  "${SUDO[@]}" install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$distro/gpg" | "${SUDO[@]}" gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
  "${SUDO[@]}" chmod a+r /etc/apt/keyrings/docker.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/$distro ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" | "${SUDO[@]}" tee /etc/apt/sources.list.d/docker.list >/dev/null
  # Container-Logs begrenzen, sonst füllen sie irgendwann die Platte
  if [ ! -e /etc/docker/daemon.json ]; then
    "${SUDO[@]}" install -m 0755 -d /etc/docker
    echo '{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" } }' | "${SUDO[@]}" tee /etc/docker/daemon.json >/dev/null
  fi
  "${SUDO[@]}" apt-get update -qq
  "${SUDO[@]}" apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
)

rand() { # nur Buchstaben und Ziffern, damit nichts gequotet werden muss
  local s=""
  while [ ${#s} -lt "$1" ]; do s+=$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9'); done
  printf '%s' "${s:0:$1}"
}
TMP=""; trap '[ -z "$TMP" ] || rm -f "$TMP"' EXIT
fill_line() { # ersetzt __RANDOM__ / __HEX64__ / __HOST_IP__
  local line=$1
  while [[ $line == *__RANDOM__* ]]; do line=${line/__RANDOM__/$(rand 24)}; done
  while [[ $line == *__HEX64__* ]]; do line=${line/__HEX64__/$(openssl rand -hex 32)}; done
  printf '%s\n' "${line//__HOST_IP__/$HOST_IP}"
}
create_env() { # create_env <Vorlage> <Ziel> [KEY=Wert …] – erst fertig schreiben, dann umbenennen (Abbruch lässt nichts Halbes zurück)
  local ex=$1 f=$2 line kv; shift 2
  TMP=$(mktemp "$(dirname "$f")/neu.XXXXXX.env")   # mktemp: Rechte 600
  while IFS= read -r line || [ -n "$line" ]; do
    for kv in "$@"; do [[ $line == "${kv%%=*}="* ]] && line=$kv; done
    fill_line "$line"
  done <"$ex" >"$TMP"
  mv "$TMP" "$f"; TMP=""
}
keys() { sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$1" | sort -u; }
missing_keys() { comm -23 <(keys "$1") <(keys "$2"); }   # in der Vorlage, aber nicht in der Datei

# ---------- 1. Docker
if [ "${1:-}" != "--env-only" ]; then
  need_sudo
  if ! command -v docker >/dev/null 2>&1; then
    say "Docker ist nicht installiert."
    read -rp "Jetzt aus dem offiziellen Docker-APT-Repo installieren? [J/n] " a || die "keine Eingabe"
    [[ ${a:-j} =~ ^[JjYy] ]] || die "ohne Docker geht es nicht weiter"
    install_docker
    [ ${#SUDO[@]} = 0 ] || "${SUDO[@]}" usermod -aG docker "$(id -un)" || true
  fi
  docker compose version >/dev/null 2>&1 || die "docker compose (v2) fehlt – Paket docker-compose-plugin installieren"
  # direkt nach der Installation gilt die Gruppe "docker" in dieser Sitzung noch nicht
  DOCKER=(docker)
  if ! docker info >/dev/null 2>&1; then
    DOCKER=("${SUDO[@]}" docker)
    "${DOCKER[@]}" info >/dev/null 2>&1 || die "Der Docker-Dienst antwortet nicht (systemctl status docker)."
  fi
fi
command -v openssl >/dev/null || die "openssl fehlt: apt install openssl"

# ---------- 2. globale .env
if [ ! -f .env ]; then
  DEF_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
  U=$(id -u); GR=$(id -g); [ "$U" != 0 ] || { U=${SUDO_UID:-1000}; GR=${SUDO_GID:-1000}; }   # Apps nicht als root laufen lassen
  WHO=$(id -un); [ "$WHO" != root ] || WHO=${SUDO_USER:-admin}
  ask HOST_IP "IP dieses Servers im LAN" "${DEF_IP:-192.168.1.21}" '^([0-9]{1,3}\.){3}[0-9]{1,3}$'
  ask TZV "Zeitzone" "Europe/Berlin" '^[A-Za-z0-9_+/-]+$'
  ask ADM "Admin-Benutzername für die Apps" "$WHO" '^[A-Za-z0-9][A-Za-z0-9._-]*$'
  SET=("HOST_IP=$HOST_IP" "TZ=$TZV" "ADMIN_USER=$ADM" "PUID=$U" "PGID=$GR")
  DGID=$(getent group docker | cut -d: -f3 || true); [ -z "$DGID" ] || SET+=("DOCKER_GID=$DGID")
  create_env .env.example .env "${SET[@]}"
  say "${G}.env erstellt${N} (Passwörter zufällig, chmod 600)"
else
  ! grep -Eq '^[^#]*__(RANDOM|HEX64|HOST_IP)__' .env || die ".env enthält noch Platzhalter (früherer Lauf abgebrochen?). Lief noch kein Stack: .env löschen und neu starten. Sonst die Werte von Hand ersetzen."
  HOST_IP=$(sed -n 's/^HOST_IP=\([^ #]*\).*/\1/p' .env)
  # nach einem Update: neue Passwörter ergänzen, vorhandene Zeilen nie ändern
  for k in $(missing_keys .env.example .env); do
    line=$(grep -m1 "^$k=" .env.example)
    if [[ $line == *__RANDOM__* ]]; then
      [ -z "$(tail -c1 .env)" ] || echo >>.env
      fill_line "$line" >>.env; say ".env: $k ergänzt (zufällig)"
    else warn ".env: $k fehlt, es gilt der Standard aus der Compose-Datei (siehe .env.example)"; fi
  done
fi
set -a
# shellcheck source=/dev/null
. ./.env
set +a
: "${HOST_IP:?fehlt in .env}" "${PUID:?fehlt in .env}" "${PGID:?fehlt in .env}" "${APPDATA:?fehlt in .env}" "${MEDIA_DATA:?fehlt in .env}" "${CLOUD_DATA:?fehlt in .env}" "${GIT_STORAGE:?fehlt in .env}"

# ---------- 3. stack-spezifische env-Dateien + gemeinsame .env verlinken
for ex in stacks/*/*.env.example; do
  f=${ex%.example}
  if [ ! -f "$f" ]; then create_env "$ex" "$f"; echo "  angelegt: $f"
  else m=$(missing_keys "$ex" "$f" | tr '\n' ' '); [ -z "$m" ] || warn "$f: neu seit dem letzten Update: $m(Bedeutung: $ex)"; fi
done
for d in stacks/*/; do
  if [ -e "$d.env" ] && [ ! -L "$d.env" ]; then warn "${d}.env ist eine eigene Datei und bleibt so (sonst: Link auf ../../.env)"
  else ln -sfn ../../.env "$d.env"; fi
done
[ "${1:-}" != "--env-only" ] || exit 0

DGID=$(getent group docker | cut -d: -f3 || true)
[ -z "$DGID" ] || [ "${DOCKER_GID:-}" = "$DGID" ] || warn "DOCKER_GID in .env ist ${DOCKER_GID:-leer}, die Gruppe docker hat aber $DGID – sonst sieht das Dashboard keine Container."

# ---------- 4. Ordner + Docker-Netz
# Nur FEHLENDE Ordner anlegen. Nie rekursiv chown: Datenbanken, Nextcloud & Co. gehören eigenen Benutzern.
mk() { # mk <owner:group> <mode> <Ordner…>
  local own=$1 mode=$2 d; shift 2
  for d in "$@"; do
    "${SUDO[@]}" test -d "$d" || "${SUDO[@]}" install -d -o "${own%:*}" -g "${own#*:}" -m "$mode" "$d" || warn "$d konnte nicht angelegt werden (NFS ohne Root-Rechte?) – bitte selbst anlegen"
  done
}
say "Lege fehlende Ordner an"
mk "$PUID:$PGID" 755 "$APPDATA" "$MEDIA_DATA" "$MEDIA_DATA"/{downloads,library} "$MEDIA_DATA"/downloads/{complete,incomplete} "$MEDIA_DATA"/library/{movies,tv,anime,docs} \
  "$GIT_STORAGE" "$GIT_STORAGE"/{repositories,workspace} "$PWD/stacks/release-center/data"
mk 1000:1000 755 "$APPDATA/seerr" "$PWD/stacks/dashboard/data"   # diese Images laufen fest als UID 1000
mk 0:0 755 "$CLOUD_DATA"
"${DOCKER[@]}" network inspect media >/dev/null 2>&1 || "${DOCKER[@]}" network create media >/dev/null

# ---------- 5. Stacks wählen
ALL=(core proxy media-server media-management downloaders streaming cloud dev release-center dashboard)
echo; say "Verfügbare Stacks:"
for i in "${!ALL[@]}"; do printf "  %2d) %s\n" "$((i+1))" "${ALL[$i]}"; done
CHOSEN=()
while [ ${#CHOSEN[@]} = 0 ]; do
  read -rp "Welche starten? (z. B. 1 2 3, Enter = alle): " sel || die "keine Eingabe"
  [ -n "${sel// /}" ] || CHOSEN=("${ALL[@]}")
  for n in $sel; do
    if [[ $n =~ ^[0-9]{1,2}$ ]] && ((10#$n >= 1 && 10#$n <= ${#ALL[@]})); then CHOSEN+=("${ALL[$((10#$n-1))]}")
    else echo "  Unbekannte Nummer: $n"; CHOSEN=(); break; fi
  done
done
FAILED=()
for s in "${CHOSEN[@]}"; do
  say "Starte $s"
  if [ "$s" = cloud ]; then DOCKER_CMD="${DOCKER[*]}" ./stacks/cloud/init.sh || { FAILED+=("$s"); continue; }; fi
  (cd "stacks/$s" && "${DOCKER[@]}" compose up -d --build) || FAILED+=("$s")
done

echo
if [ ${#FAILED[@]} -gt 0 ]; then
  echo "${R}Nicht gestartet:${N} ${FAILED[*]} – Fehler oben beheben und ./setup.sh erneut ausführen (oder: cd stacks/<name> && docker compose up -d)." >&2
  exit 1
fi
say "${G}Fertig.${N} Dashboard: http://$HOST_IP:3000 (mit proxy-Stack auch http://$HOST_IP)  ·  weitere Schritte: docs/02-schnellstart-debian.md"
echo "  Passwörter: .env (CODE_PASSWORD, NEXTCLOUD_ADMIN_PASSWORD …), stacks/dashboard/dashboard.env (ADMIN_PASSWORD), stacks/release-center/release-center.env (UI_PASSWORD)"
echo "  ${Y}Tipp:${N} mDNS-Namen (*.local) mit sudo ./host/avahi/install.sh einrichten."
[ "${DOCKER[0]}" = docker ] || echo "  ${Y}Tipp:${N} einmal ab- und wieder anmelden, dann geht docker ohne sudo."
