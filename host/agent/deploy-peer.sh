#!/bin/bash
# Installiert/aktualisiert den Stats-Agent auf allen anderen erreichbaren Proxmox-Knoten.
# Läuft per Timer als root. Vor dem Austausch wird die Datei auf dem Zielknoten geprüft; antwortet der neue
# Agent danach nicht, kommt die vorherige Version zurück.
set -uo pipefail
AGENT=${AGENT_DIR:-/opt/selfhost-dash-agent}/agent.py
CONF=${SELFHOST_DASH_DIR:-/etc/selfhost-dash}
UNIT=${UNIT_DIR:-/etc/systemd/system}/selfhost-dash-agent.service
PORT=${PORT:-9101}
SELF=$(hostname)

for f in "$AGENT" "$UNIT" "$CONF/token" "$CONF/action_token"; do
  [ -s "$f" ] || { echo "$f fehlt oder ist leer – Abbruch" >&2; exit 1; }
done
# nie eine kaputte Datei auf die anderen Knoten verteilen
python3 -c 'import sys; compile(open(sys.argv[1]).read(), sys.argv[1], "exec")' "$AGENT" || { echo "$AGENT ist fehlerhaft – Abbruch" >&2; exit 1; }

probe() { curl -s -o /dev/null -m 4 -w '%{http_code}' "http://$1:$PORT/stats" || true; }   # 401 = läuft
LOCAL=$(sha256sum "$AGENT" "$UNIT" "$CONF/token" "$CONF/action_token" | cut -d' ' -f1)
PEERS=$(pvesh get /cluster/status --output-format json | SELF="$SELF" python3 -c '
import ipaddress, json, os, sys
for n in json.load(sys.stdin):
    if n["type"] == "node" and n.get("ip") and n["name"] != os.environ["SELF"]: print(ipaddress.ip_address(n["ip"]))') || { echo "Cluster-Status nicht lesbar" >&2; exit 1; }

# Läuft auf dem Zielknoten; die Dateien kommen als tar über stdin (Tokens tauchen so in keiner Prozessliste auf)
# shellcheck disable=SC2016
REMOTE='set -eu
umask 077
D=/opt/selfhost-dash-agent; C=/etc/selfhost-dash; U=/etc/systemd/system/selfhost-dash-agent.service
T=$(mktemp -d /run/selfhost-dash.XXXXXX); trap '\''rm -rf "$T"'\'' EXIT
tar -xf - -C "$T"
python3 -c "import sys; compile(open(sys.argv[1]).read(), sys.argv[1], \"exec\")" "$T/agent.py"
install -d -m 755 "$D"; install -d -m 700 "$C"
[ ! -f "$D/agent.py" ] || cp -p "$D/agent.py" "$D/agent.py.old"
[ ! -f "$U" ] || cp -p "$U" "$D/agent.service.old"
put() { install -m "$1" "$T/$2" "$3.new"; mv -f "$3.new" "$3"; }
put 600 token "$C/token"; put 600 action_token "$C/action_token"
put 755 agent.py "$D/agent.py"; put 644 selfhost-dash-agent.service "$U"
systemctl daemon-reload; systemctl enable selfhost-dash-agent >/dev/null 2>&1; systemctl restart selfhost-dash-agent'
# shellcheck disable=SC2016
ROLLBACK='D=/opt/selfhost-dash-agent; U=/etc/systemd/system/selfhost-dash-agent.service
[ -f "$D/agent.py.old" ] && [ -f "$D/agent.service.old" ] || exit 1
mv -f "$D/agent.py.old" "$D/agent.py"; mv -f "$D/agent.service.old" "$U"
systemctl daemon-reload; systemctl restart selfhost-dash-agent'

RC=0
for PEER in $PEERS; do
  SSH=(ssh -o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=yes
       -o UserKnownHostsFile=/etc/pve/priv/known_hosts "root@$PEER")
  ping -c1 -W2 "$PEER" >/dev/null 2>&1 || continue   # ausgeschaltet: normal
  THERE=$("${SSH[@]}" "sha256sum /opt/selfhost-dash-agent/agent.py /etc/systemd/system/selfhost-dash-agent.service /etc/selfhost-dash/token /etc/selfhost-dash/action_token 2>/dev/null | cut -d' ' -f1" </dev/null) \
    || { echo "$PEER: SSH geht nicht" >&2; RC=1; continue; }
  CODE=$(probe "$PEER")
  [ "$LOCAL" = "$THERE" ] && [ "$CODE" = 401 ] && continue
  # dieselbe Version nicht alle 5 Minuten erneut versuchen, wenn sie dort schon einmal zurückgenommen wurde
  MARK=/run/selfhost-dash-failed-$PEER
  [ "$(cat "$MARK" 2>/dev/null)" != "$LOCAL" ] || { echo "$PEER: diese Version lief dort nicht – übersprungen ($MARK löschen für neuen Versuch)" >&2; RC=1; continue; }
  echo "$PEER: Agent wird verteilt (HTTP vorher: $CODE)"
  if tar -cf - -C "$(dirname "$AGENT")" agent.py -C "$(dirname "$UNIT")" selfhost-dash-agent.service -C "$CONF" token action_token | "${SSH[@]}" "$REMOTE"; then
    for _ in 1 2 3 4 5; do sleep 2; CODE=$(probe "$PEER"); [ "$CODE" = 401 ] && break; done
    if [ "$CODE" = 401 ]; then echo "$PEER: Agent läuft"; rm -f "$MARK"; continue; fi
    echo "$PEER: neuer Agent antwortet nicht (HTTP $CODE) – vorherige Version wird zurückgeholt" >&2
    echo "$LOCAL" >"$MARK"
    "${SSH[@]}" "$ROLLBACK" </dev/null || echo "$PEER: keine vorherige Version vorhanden" >&2
  else echo "$PEER: Verteilen fehlgeschlagen" >&2; fi
  RC=1
done
exit $RC
