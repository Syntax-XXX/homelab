# Hält die interne Kuma-Status-Seite "tv" synchron mit allen Monitoren (für Uptime-% im TV-Modus).
# Für Uptime Kuma 1.x. Umgebung: KUMA_URL, bei eingeschalteter Anmeldung zusätzlich KUMA_USER und KUMA_PASS.
import os
from uptime_kuma_api import UptimeKumaApi
api = UptimeKumaApi(os.environ.get("KUMA_URL", "http://127.0.0.1:3001"), timeout=30)
try:  # ohne disconnect bliebe der Prozess nach einem Fehler hängen und Cron würde sie ansammeln
    if os.environ.get("KUMA_USER"): api.login(os.environ["KUMA_USER"], os.environ["KUMA_PASS"])
    else: api.login()  # Anmeldung in Kuma ausgeschaltet
    mons = sorted(api.get_monitors(), key=lambda m: m["name"].lower())
    if "tv" not in [p["slug"] for p in api.get_status_pages()]:
        api.add_status_page("tv", "TV")
    api.save_status_page(slug="tv", title="TV", description="Intern fuer den TV-Modus",
        publicGroupList=[{"name": "Alle", "monitorList": [{"id": m["id"]} for m in mons]}])
    print("tv status page:", len(mons), "monitors")
finally:
    api.disconnect()
