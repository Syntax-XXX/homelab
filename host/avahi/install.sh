#!/bin/sh
# Veröffentlicht <name>.local per mDNS für jeden Dienst (Debian/Ubuntu). Erneut ausführbar.
# Aufruf: sudo ./install.sh [interface]   – Standard: Interface der Default-Route
#   NAMES="git code" sudo -E ./install.sh – nur bestimmte Namen
set -eu
[ "$(id -u)" = 0 ] || { echo "bitte mit sudo ausführen" >&2; exit 1; }
IFACE=${1:-$(ip route show default | awk '{for (i = 1; i < NF; i++) if ($i == "dev") {print $(i+1); exit}}')}
[ -d "/sys/class/net/$IFACE" ] && [ -n "$IFACE" ] || { echo "Interface '$IFACE' gibt es nicht" >&2; exit 1; }
if [ -z "${NAMES:-}" ]; then
  NAMES="jellyfin seerr sonarr radarr prowlarr bazarr qbittorrent mediathekarr aiostreams comet uptime dozzle git code release"
  [ "$(hostname -s)" = selfhost ] || NAMES="$NAMES selfhost"   # Dashboard; den eigenen Rechnernamen veröffentlicht avahi selbst
  # Cloud-Namen nur, wenn der Cloud-Stack auf diesem Rechner läuft (sonst zeigen sie auf den falschen Server)
  if docker inspect nextcloud >/dev/null 2>&1; then NAMES="$NAMES nextcloud paperless guacamole obsidian"; fi
fi
apt-get update -qq
apt-get install -y avahi-daemon avahi-utils >/dev/null
cd "$(dirname "$0")"
sed "s/ens18/$IFACE/g" avahi-alias >/usr/local/bin/avahi-alias.neu
chmod 755 /usr/local/bin/avahi-alias.neu && mv /usr/local/bin/avahi-alias.neu /usr/local/bin/avahi-alias
cp avahi-alias@.service /etc/systemd/system/
systemctl daemon-reload
RC=0
for n in $NAMES; do
  if systemctl enable "avahi-alias@$n" >/dev/null 2>&1 && systemctl restart "avahi-alias@$n"; then echo "  $n.local"
  else echo "  $n.local: Fehler (journalctl -u avahi-alias@$n)" >&2; RC=1; fi
done
exit $RC
