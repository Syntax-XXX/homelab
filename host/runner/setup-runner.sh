#!/usr/bin/env bash
# Build-Runner für Forgejo Actions einrichten (Debian 12 LXC/VM mit Docker).
# Proxmox-LXC: unprivilegiert, Features nesting=1,keyctl=1 – optional Mountpoint für Build-Artefakte (/mnt/builds).
#   FORGEJO_URL=http://192.168.1.21:3300 RUNNER_TOKEN=xxx ./setup-runner.sh
# Token: Forgejo → Site-Administration → Actions → Runner → "Neuen Runner erstellen"
# Erneut ausführen = Runner-Programm aktualisieren (RUNNER_VERSION=…). Registrierung und config.yml bleiben, Token ist dann nicht nötig.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "bitte als root ausführen" >&2; exit 1; }
HOME_DIR=/var/lib/forgejo-runner
REGISTERED=; [ ! -f "$HOME_DIR/.runner" ] || REGISTERED=1
[ -n "$REGISTERED" ] || : "${FORGEJO_URL:?FORGEJO_URL setzen}" "${RUNNER_TOKEN:?RUNNER_TOKEN setzen}"
RUNNER_VERSION=${RUNNER_VERSION:-13.2.1}
NAME=${RUNNER_NAME:-$(hostname)}
CAPACITY=${CAPACITY:-4}
export DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg git python3 >/dev/null
install_docker() ( # offizielles Docker-APT-Repo (GPG-signiert) statt "curl | sh"; Subshell, weil os-release viele Variablen setzt
  # shellcheck source=/dev/null
  . /etc/os-release
  distro=debian; [[ "$ID ${ID_LIKE:-}" != *ubuntu* ]] || distro=ubuntu
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$distro/gpg" | gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/$distro ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" >/etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
)
command -v docker >/dev/null || install_docker
case "$(dpkg --print-architecture)" in amd64) ARCH=amd64 ;; arm64) ARCH=arm64 ;; *) echo "Architektur nicht unterstützt" >&2; exit 1 ;; esac
BIN="forgejo-runner-${RUNNER_VERSION}-linux-${ARCH}"; URL="https://code.forgejo.org/forgejo/runner/releases/download/v${RUNNER_VERSION}"
TMP=$(mktemp -d); TOKFILE=; trap 'rm -rf "$TMP" ${TOKFILE:+"$TOKFILE"}' EXIT
curl -fsSL -o "$TMP/$BIN" "$URL/$BIN"; curl -fsSL -o "$TMP/$BIN.sha256" "$URL/$BIN.sha256"
(cd "$TMP" && sha256sum -c "$BIN.sha256") || { echo "Prüfsumme falsch – Abbruch"; exit 1; }
install -m 755 "$TMP/$BIN" /usr/local/bin/forgejo-runner
id runner >/dev/null 2>&1 || useradd -r -m -d /var/lib/forgejo-runner -s /bin/bash -G docker runner
cd "$HOME_DIR"
if [ ! -f config.yml ]; then
/usr/local/bin/forgejo-runner generate-config > config.yml.neu
python3 - "$CAPACITY" <<'PY'
import sys,re
p="config.yml.neu"; s=open(p).read()
def must(old, new):
    # Format der Vorlage geändert? Dann lieber abbrechen als still ohne /builds oder Docker laufen
    global s
    if old not in s: sys.exit(f"config.yml: Stelle nicht gefunden: {old.strip()!r} – RUNNER_VERSION prüfen")
    s=s.replace(old,new,1)
must("  capacity: 1\n",f"  capacity: {int(sys.argv[1])}\n")
s=re.sub(r"\n  envs:\n(?:    [A-Z_0-9]+: [^\n]*\n)*", "\n  envs:\n    TZ: Europe/Berlin\n", s, 1)
must("  options:\n  # The parent","  options: \"-v /mnt/builds:/builds\"\n  # The parent")
must("  valid_volumes: []\n","  valid_volumes:\n    - /mnt/builds\n")
must('  docker_host: "-"\n','  docker_host: "automount"\n')
open(p,"w").write(s)
PY
mv config.yml.neu config.yml
fi
mkdir -p /mnt/builds
if [ -z "$REGISTERED" ]; then
TOKFILE=$(mktemp); chmod 600 "$TOKFILE"; printf '%s' "$RUNNER_TOKEN" > "$TOKFILE"; unset RUNNER_TOKEN
# Hinweis: Der Registrierungs-Token ist ein Einmal-Token und nach dem Register wertlos.
/usr/local/bin/forgejo-runner register --no-interactive --config config.yml --instance "$FORGEJO_URL" --token "$(cat "$TOKFILE")" --name "$NAME" \
  --labels "ubuntu-latest:docker://ghcr.io/catthehacker/ubuntu:act-24.04,debian:docker://node:22-bookworm,docker:docker://node:22-bookworm"
fi
chown -R runner:runner "$HOME_DIR"
cat > /etc/systemd/system/forgejo-runner.service <<UNIT
[Unit]
Description=Forgejo Actions Runner
After=docker.service network-online.target
Requires=docker.service
[Service]
User=runner
Group=runner
WorkingDirectory=/var/lib/forgejo-runner
ExecStart=/usr/local/bin/forgejo-runner daemon --config /var/lib/forgejo-runner/config.yml
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable forgejo-runner
systemctl restart forgejo-runner
echo "Runner '$NAME' läuft. Builds legen ihre Artefakte unter /builds ab (= /mnt/builds auf dem Runner)."
